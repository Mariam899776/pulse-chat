const http = require('http');
const path = require('path');
const express = require('express');
const { WebSocketServer } = require('ws');
const { openDb } = require('./db');
const { createAuth } = require('./auth');
const { createLimiter } = require('./ratelimit');

const MAX_TEXT = 1000;

function createApp({ dbFile = ':memory:' } = {}) {
  const db = openDb(dbFile);
  const auth = createAuth(db);
  const authLimit = createLimiter(20, 5 * 60 * 1000);
  const q = {
    rooms: db.prepare(`SELECT r.id, r.name, r.topic FROM rooms r ORDER BY r.name`),
    roomByName: db.prepare('SELECT id FROM rooms WHERE name = ?'),
    roomById: db.prepare('SELECT id, name, topic FROM rooms WHERE id = ?'),
    insRoom: db.prepare('INSERT INTO rooms (name, topic, created_by, created_at) VALUES (?, ?, ?, ?)'),
    history: db.prepare(`SELECT m.id, m.room_id AS roomId, m.text, m.created_at AS at, u.username, u.color
      FROM messages m JOIN users u ON u.id = m.user_id
      WHERE m.room_id = ? AND (? IS NULL OR m.id < ?) ORDER BY m.id DESC LIMIT ?`),
    insMsg: db.prepare('INSERT INTO messages (room_id, user_id, text, created_at) VALUES (?, ?, ?, ?)'),
  };

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '10kb' }));
  app.use((req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy':
        "default-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws: wss:; img-src 'self' data:",
    });
    next();
  });

  const bearer = (req) => (req.headers.authorization || '').replace(/^Bearer /, '');
  const requireUser = (req, res, next) => {
    const user = auth.userFromToken(bearer(req));
    if (!user) return res.status(401).json({ error: 'Please log in.' });
    req.user = user;
    next();
  };
  const limited = (req, res, next) =>
    authLimit(req.ip) ? next() : res.status(429).json({ error: 'Too many attempts. Try again in a few minutes.' });

  app.get('/healthz', (req, res) => res.json({ ok: true, online: onlineCount() }));

  app.post('/api/register', limited, (req, res) => {
    const r = auth.register(req.body?.username, req.body?.password);
    if (r.error) return res.status(r.status).json({ error: r.error });
    res.status(201).json({ user: r.user, token: r.token });
  });
  app.post('/api/login', limited, (req, res) => {
    const r = auth.login(req.body?.username, req.body?.password);
    if (r.error) return res.status(r.status).json({ error: r.error });
    res.json({ user: r.user, token: r.token });
  });
  app.post('/api/logout', (req, res) => {
    auth.logout(bearer(req));
    res.json({ ok: true });
  });
  app.get('/api/me', requireUser, (req, res) => res.json({ user: req.user }));
  app.get('/api/rooms', requireUser, (req, res) => res.json({ rooms: q.rooms.all() }));
  app.post('/api/rooms', requireUser, (req, res) => {
    const name = String(req.body?.name || '').trim().toLowerCase();
    const topic = String(req.body?.topic || '').trim().slice(0, 80);
    if (!/^[a-z0-9-]{2,24}$/.test(name))
      return res.status(400).json({ error: 'Room names are 2-24 characters: letters, numbers, dashes.' });
    if (q.roomByName.get(name)) return res.status(409).json({ error: 'That room already exists.' });
    const id = q.insRoom.run(name, topic, req.user.id, Date.now()).lastInsertRowid;
    const room = q.roomById.get(id);
    broadcast({ type: 'room', room });
    res.status(201).json({ room });
  });
  app.get('/api/rooms/:id/messages', requireUser, (req, res) => {
    const roomId = Number(req.params.id);
    if (!q.roomById.get(roomId)) return res.status(404).json({ error: 'No such room.' });
    const before = req.query.before ? Number(req.query.before) : null;
    const limit = Math.min(Number(req.query.limit) || 50, 100);
    const rows = q.history.all(roomId, before, before, limit).reverse();
    res.json({ messages: rows });
  });

  app.use(express.static(path.join(__dirname, '..', 'public'), { maxAge: '1h' }));

  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 4 * 1024 });

  // socket -> { user, alive, sendWindow }
  const clients = new Map();
  const online = () => {
    const names = new Map();
    for (const c of clients.values()) if (c.user) names.set(c.user.username, c.user.color);
    return [...names].map(([username, color]) => ({ username, color }));
  };
  const onlineCount = () => online().length;

  function send(ws, obj) {
    if (ws.readyState === 1) ws.send(JSON.stringify(obj));
  }
  function broadcast(obj, except) {
    const data = JSON.stringify(obj);
    for (const [ws, c] of clients) if (c.user && ws !== except && ws.readyState === 1) ws.send(data);
  }
  const broadcastPresence = () => broadcast({ type: 'presence', users: online() });

  wss.on('connection', (ws) => {
    const state = { user: null, alive: true, sent: [], typingAt: 0 };
    clients.set(ws, state);
    const authTimer = setTimeout(() => state.user || ws.close(4001, 'auth timeout'), 10000);

    ws.on('pong', () => (state.alive = true));
    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }
      if (!msg || typeof msg.type !== 'string') return;

      if (msg.type === 'auth') {
        const user = auth.userFromToken(msg.token);
        if (!user) { send(ws, { type: 'auth_error' }); return ws.close(4003, 'bad token'); }
        state.user = user;
        send(ws, { type: 'ready', user });
        broadcastPresence();
        return;
      }
      if (!state.user) return;

      if (msg.type === 'send') {
        const text = String(msg.text ?? '').trim();
        const room = q.roomById.get(Number(msg.roomId));
        if (!room || !text) return;
        if (text.length > MAX_TEXT) return send(ws, { type: 'error', error: `Messages are limited to ${MAX_TEXT} characters.` });
        const now = Date.now();
        state.sent = state.sent.filter((t) => now - t < 10000);
        if (state.sent.length >= 10) return send(ws, { type: 'error', error: 'Slow down a little.' });
        state.sent.push(now);
        const id = q.insMsg.run(room.id, state.user.id, text, now).lastInsertRowid;
        broadcast({
          type: 'message',
          message: { id, roomId: room.id, text, at: now, username: state.user.username, color: state.user.color },
          clientId: msg.clientId,
        });
        send(ws, { type: 'ack', clientId: msg.clientId, id });
      } else if (msg.type === 'typing') {
        const now = Date.now();
        if (now - state.typingAt < 1500) return;
        state.typingAt = now;
        broadcast({ type: 'typing', roomId: Number(msg.roomId), username: state.user.username }, ws);
      }
    });
    ws.on('close', () => {
      clearTimeout(authTimer);
      const had = state.user;
      clients.delete(ws);
      if (had) broadcastPresence();
    });
    ws.on('error', () => {});
  });

  // Drop dead connections (phones that went to sleep, closed laptops).
  const heartbeat = setInterval(() => {
    for (const [ws, c] of clients) {
      if (!c.alive) { ws.terminate(); continue; }
      c.alive = false;
      ws.ping();
    }
  }, 30000);
  heartbeat.unref();

  function close() {
    clearInterval(heartbeat);
    for (const ws of clients.keys()) ws.terminate();
    return new Promise((resolve) => wss.close(() => server.close(() => { db.close(); resolve(); })));
  }

  return { app, server, close };
}

module.exports = { createApp };
