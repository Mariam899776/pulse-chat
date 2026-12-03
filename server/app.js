const http = require('http');
const path = require('path');
const express = require('express');
const { WebSocketServer } = require('ws');
const { openDb } = require('./db');
const crypto = require('crypto');
const { createAuth, hashPassword, verifyPassword } = require('./auth');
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

  // ---------- admin ----------
  // First-run password: whoever sets it first owns the admin page, so the owner does it right after deploying.
  const adminLimit = createLimiter(10, 5 * 60 * 1000);
  const adminTokens = new Map(); // token -> expiry (in memory: admin logs in again after a restart)
  const getHash = db.prepare("SELECT value FROM settings WHERE key = 'admin_hash'");
  const setHash = db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('admin_hash', ?)");
  const adminLimited = (req, res, next) =>
    adminLimit(req.ip) ? next() : res.status(429).json({ error: 'Too many attempts. Try again in a few minutes.' });
  const issueAdmin = () => {
    const t = crypto.randomBytes(32).toString('hex');
    adminTokens.set(t, Date.now() + 8 * 3600 * 1000);
    return t;
  };
  const requireAdmin = (req, res, next) => {
    const exp = adminTokens.get(bearer(req));
    if (!exp || exp < Date.now()) return res.status(401).json({ error: 'Admin login required.' });
    next();
  };
  app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'admin.html')));
  app.get('/api/admin/status', (req, res) => res.json({ configured: !!getHash.get() }));
  app.post('/api/admin/login', adminLimited, (req, res) => {
    const pw = String(req.body?.password ?? '');
    const row = getHash.get();
    if (!row) {
      if (pw.length < 10) return res.status(400).json({ error: 'Choose an admin password of at least 10 characters.' });
      setHash.run(hashPassword(pw));
      return res.status(201).json({ token: issueAdmin(), firstRun: true });
    }
    if (!verifyPassword(pw, row.value)) return res.status(401).json({ error: 'Wrong admin password.' });
    res.json({ token: issueAdmin() });
  });
  app.get('/api/admin/overview', requireAdmin, (req, res) => {
    const one = (sql) => db.prepare(sql).get();
    const day = Date.now() - 24 * 3600 * 1000;
    res.json({
      stats: {
        users: one('SELECT COUNT(*) c FROM users').c,
        rooms: one('SELECT COUNT(*) c FROM rooms').c,
        messages: one('SELECT COUNT(*) c FROM messages').c,
        messages24h: db.prepare('SELECT COUNT(*) c FROM messages WHERE created_at > ?').get(day).c,
        online: onlineCount(),
      },
      users: db.prepare(`SELECT u.id, u.username, u.created_at AS createdAt,
        (SELECT COUNT(*) FROM messages m WHERE m.user_id = u.id) AS messages FROM users u ORDER BY u.id DESC LIMIT 200`).all(),
      rooms: db.prepare(`SELECT r.id, r.name, r.topic,
        (SELECT COUNT(*) FROM messages m WHERE m.room_id = r.id) AS messages FROM rooms r ORDER BY r.name`).all(),
      messages: db.prepare(`SELECT m.id, r.name AS room, u.username, m.text, m.created_at AS at
        FROM messages m JOIN users u ON u.id = m.user_id JOIN rooms r ON r.id = m.room_id ORDER BY m.id DESC LIMIT 100`).all(),
    });
  });
  app.delete('/api/admin/messages/:id', requireAdmin, (req, res) => {
    const m = db.prepare('SELECT id, room_id FROM messages WHERE id = ?').get(Number(req.params.id));
    if (!m) return res.status(404).json({ error: 'No such message.' });
    db.prepare('DELETE FROM messages WHERE id = ?').run(m.id);
    broadcast({ type: 'message_deleted', id: m.id, roomId: m.room_id });
    res.json({ ok: true });
  });
  app.delete('/api/admin/rooms/:id', requireAdmin, (req, res) => {
    const r = q.roomById.get(Number(req.params.id));
    if (!r) return res.status(404).json({ error: 'No such room.' });
    if (r.name === 'general') return res.status(400).json({ error: 'The general room cannot be deleted.' });
    db.prepare('DELETE FROM rooms WHERE id = ?').run(r.id);
    broadcast({ type: 'room_deleted', id: r.id });
    res.json({ ok: true });
  });
  app.delete('/api/admin/users/:id', requireAdmin, (req, res) => {
    const u = db.prepare('SELECT id, username FROM users WHERE id = ?').get(Number(req.params.id));
    if (!u) return res.status(404).json({ error: 'No such user.' });
    db.prepare('DELETE FROM users WHERE id = ?').run(u.id); // cascades to sessions and messages
    for (const [ws, c] of clients) if (c.user && c.user.id === u.id) ws.close(4003, 'removed');
    res.json({ ok: true });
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
