// Usage: node scripts/loadtest.js <base-url> [clients=100] [seconds=15]
// Connects N WebSocket clients to one room; each sends a message every ~2s and
// measures how long a message takes to come back to the sender (round trip via broadcast).
const WebSocket = require('ws');
const base = process.argv[2] || 'http://127.0.0.1:3000';
const N = Number(process.argv[3]) || 100;
const secs = Number(process.argv[4]) || 15;
const ws_url = base.replace(/^http/, 'ws') + '/ws';
const j = async (p, body, token) => {
  const r = await fetch(base + p, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: body && JSON.stringify(body) });
  return r.json();
};
(async () => {
  const tag = Math.random().toString(36).slice(2, 6);
  // One account, many sockets: avoids the per-IP registration limit and tests the socket layer itself.
  const reg = await j('/api/register', { username: 'load_' + tag, password: 'loadtest-pass' });
  const rooms = (await j('/api/rooms', null, reg.token)).rooms;
  const room = rooms.find((r) => r.name === 'general').id;
  const lat = [], pending = new Map();
  let received = 0, errors = 0, open = 0, sent = 0;
  const socks = [];
  await Promise.all(Array.from({ length: N }, (_, i) => new Promise((resolve) => {
    const ws = new WebSocket(ws_url);
    ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', token: reg.token })));
    ws.on('message', (d) => {
      const m = JSON.parse(d);
      if (m.type === 'ready') { open++; resolve(); }
      else if (m.type === 'message') {
        received++;
        const t = pending.get(m.clientId);
        if (t) { lat.push(Date.now() - t); pending.delete(m.clientId); }
      } else if (m.type === 'error') errors++;
    });
    ws.on('error', () => { errors++; resolve(); });
    socks.push(ws);
  })));
  const end = Date.now() + secs * 1000;
  const timers = socks.map((ws, i) => setInterval(() => {
    if (ws.readyState !== 1 || Date.now() > end) return;
    const clientId = `${i}-${sent++}`;
    pending.set(clientId, Date.now());
    ws.send(JSON.stringify({ type: 'send', roomId: room, text: 'load ' + clientId, clientId }));
  }, 2000 + Math.random() * 500));
  await new Promise((r) => setTimeout(r, secs * 1000 + 1500));
  timers.forEach(clearInterval); socks.forEach((s) => s.close());
  lat.sort((a, b) => a - b);
  const p = (q) => lat[Math.min(lat.length - 1, Math.floor(lat.length * q))] ?? 0;
  console.log(JSON.stringify({ clients: N, connected: open, sent, roundTripsMeasured: lat.length, deliveredToSockets: received, errors, p50_ms: p(0.5), p95_ms: p(0.95), max_ms: lat.at(-1) }));
  process.exit(0);
})();
