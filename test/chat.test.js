const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const WebSocket = require('ws');
const { createApp } = require('../server/app');

let srv, base, wsUrl;
before(async () => {
  srv = createApp();
  await new Promise((r) => srv.server.listen(0, r));
  const { port } = srv.server.address();
  base = `http://127.0.0.1:${port}`;
  wsUrl = `ws://127.0.0.1:${port}/ws`;
});
after(() => srv.close());

const api = async (p, body, token, method) => {
  const res = await fetch(base + p, {
    method: method || (body ? 'POST' : 'GET'),
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
};

function connect(token) {
  const ws = new WebSocket(wsUrl);
  const inbox = [];
  const waiters = [];
  ws.on('message', (d) => {
    const m = JSON.parse(d);
    const i = waiters.findIndex((w) => w.pred(m));
    if (i >= 0) waiters.splice(i, 1)[0].resolve(m);
    else inbox.push(m);
  });
  ws.next = (pred) =>
    new Promise((resolve, reject) => {
      const i = inbox.findIndex(pred);
      if (i >= 0) return resolve(inbox.splice(i, 1)[0]);
      const t = setTimeout(() => reject(new Error('timeout waiting for message')), 2000);
      waiters.push({ pred, resolve: (m) => { clearTimeout(t); resolve(m); } });
    });
  return new Promise((resolve) => ws.on('open', () => { ws.send(JSON.stringify({ type: 'auth', token })); resolve(ws); }));
}

test('register validates input and rejects duplicates', async () => {
  assert.equal((await api('/api/register', { username: 'a', password: 'longenough' })).status, 400);
  assert.equal((await api('/api/register', { username: 'alice', password: 'short' })).status, 400);
  assert.equal((await api('/api/register', { username: 'alice', password: 'longenough' })).status, 201);
  assert.equal((await api('/api/register', { username: 'ALICE', password: 'longenough' })).status, 409);
});

test('login works, wrong password fails, token is required', async () => {
  assert.equal((await api('/api/login', { username: 'alice', password: 'nope-nope' })).status, 401);
  const ok = await api('/api/login', { username: 'alice', password: 'longenough' });
  assert.equal(ok.status, 200);
  assert.equal((await api('/api/me', null, ok.body.token)).body.user.username, 'alice');
  assert.equal((await api('/api/rooms')).status, 401);
  await api('/api/logout', {}, ok.body.token);
  assert.equal((await api('/api/me', null, ok.body.token)).status, 401);
});

test('seeded rooms exist and new rooms can be created once', async () => {
  const { body: { token } } = await api('/api/login', { username: 'alice', password: 'longenough' });
  const rooms = (await api('/api/rooms', null, token)).body.rooms;
  assert.ok(rooms.some((r) => r.name === 'general'));
  assert.equal((await api('/api/rooms', { name: 'Bad Name!' }, token)).status, 400);
  assert.equal((await api('/api/rooms', { name: 'music' }, token)).status, 201);
  assert.equal((await api('/api/rooms', { name: 'MUSIC' }, token)).status, 409);
});

test('messages reach other connected users instantly and are stored', async () => {
  const bob = (await api('/api/register', { username: 'bob_1', password: 'longenough' })).body;
  const alice = (await api('/api/login', { username: 'alice', password: 'longenough' })).body;
  const general = (await api('/api/rooms', null, alice.token)).body.rooms.find((r) => r.name === 'general');

  const wa = await connect(alice.token);
  const wb = await connect(bob.token);
  await wa.next((m) => m.type === 'ready');
  await wb.next((m) => m.type === 'ready');

  const presence = await wb.next((m) => m.type === 'presence' && m.users.length === 2);
  assert.deepEqual(presence.users.map((u) => u.username).sort(), ['alice', 'bob_1']);

  wa.send(JSON.stringify({ type: 'send', roomId: general.id, text: '  hello <b>bob</b>  ', clientId: 'c1' }));
  const got = await wb.next((m) => m.type === 'message');
  assert.equal(got.message.text, 'hello <b>bob</b>');
  assert.equal(got.message.username, 'alice');
  const ack = await wa.next((m) => m.type === 'ack');
  assert.equal(ack.clientId, 'c1');

  const hist = (await api(`/api/rooms/${general.id}/messages`, null, bob.token)).body.messages;
  assert.equal(hist.at(-1).text, 'hello <b>bob</b>');

  wa.send(JSON.stringify({ type: 'typing', roomId: general.id }));
  assert.equal((await wb.next((m) => m.type === 'typing')).username, 'alice');

  wa.close();
  const after = await wb.next((m) => m.type === 'presence' && m.users.length === 1);
  assert.equal(after.users[0].username, 'bob_1');
  wb.close();
});

test('bad tokens are rejected, long and rapid messages are limited', async () => {
  const bad = await connect('0'.repeat(64));
  await bad.next((m) => m.type === 'auth_error');

  const { body: { token } } = await api('/api/login', { username: 'alice', password: 'longenough' });
  const general = (await api('/api/rooms', null, token)).body.rooms.find((r) => r.name === 'general');
  const ws = await connect(token);
  await ws.next((m) => m.type === 'ready');
  ws.send(JSON.stringify({ type: 'send', roomId: general.id, text: 'x'.repeat(1001) }));
  assert.match((await ws.next((m) => m.type === 'error')).error, /limited/);
  for (let i = 0; i < 12; i++) ws.send(JSON.stringify({ type: 'send', roomId: general.id, text: `m${i}` }));
  assert.match((await ws.next((m) => m.type === 'error')).error, /Slow down/);
  ws.close();
});

test('history pagination returns older messages', async () => {
  const { body: { token } } = await api('/api/login', { username: 'alice', password: 'longenough' });
  const rooms = (await api('/api/rooms', null, token)).body.rooms;
  const general = rooms.find((r) => r.name === 'general');
  const all = (await api(`/api/rooms/${general.id}/messages?limit=100`, null, token)).body.messages;
  assert.ok(all.length > 3);
  const older = (await api(`/api/rooms/${general.id}/messages?before=${all[2].id}`, null, token)).body.messages;
  assert.ok(older.every((m) => m.id < all[2].id));
});
