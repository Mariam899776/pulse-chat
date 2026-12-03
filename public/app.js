(() => {
  const $ = (id) => document.getElementById(id);
  const state = {
    token: localStorage.getItem('pulse_token'),
    user: null, rooms: [], current: null, unread: {}, online: [],
    msgs: new Map(), // roomId -> array
    typing: new Map(), // username -> timeout id (current room only)
    ws: null, retry: 0, mode: 'login',
  };

  async function api(path, opts = {}) {
    const res = await fetch(path, {
      method: opts.body ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json', ...(state.token ? { authorization: 'Bearer ' + state.token } : {}) },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || 'Something went wrong.'), { status: res.status });
    return data;
  }

  const initial = (n) => n[0].toUpperCase();
  function avatar(name, color) {
    const a = document.createElement('span');
    a.className = 'avatar';
    a.style.background = color;
    a.textContent = initial(name);
    return a;
  }
  const fmtTime = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const fmtDay = (t) => new Date(t).toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric' });

  // ---------- auth ----------
  function showAuth() {
    $('app').classList.add('hidden');
    $('auth').classList.remove('hidden');
    $('username').focus();
  }
  function setMode(mode) {
    state.mode = mode;
    const reg = mode === 'register';
    $('auth-submit').textContent = reg ? 'Create account' : 'Log in';
    $('auth-toggle').textContent = reg ? 'Have an account? Log in' : 'New here? Create an account';
    $('password').autocomplete = reg ? 'new-password' : 'current-password';
    $('auth-error').textContent = '';
  }
  $('auth-toggle').onclick = () => setMode(state.mode === 'login' ? 'register' : 'login');
  $('auth-form').onsubmit = async (e) => {
    e.preventDefault();
    $('auth-error').textContent = '';
    try {
      const r = await api(state.mode === 'register' ? '/api/register' : '/api/login', {
        body: { username: $('username').value.trim(), password: $('password').value },
      });
      state.token = r.token;
      localStorage.setItem('pulse_token', r.token);
      $('password').value = '';
      start();
    } catch (err) { $('auth-error').textContent = err.message; }
  };
  $('logout').onclick = async () => {
    try { await api('/api/logout', { body: {} }); } catch {}
    localStorage.removeItem('pulse_token');
    state.token = null;
    if (state.ws) { state.ws.onclose = null; state.ws.close(); }
    state.msgs.clear(); state.current = null;
    showAuth();
  };

  // ---------- rooms ----------
  function renderRooms() {
    const nav = $('rooms');
    nav.replaceChildren();
    for (const r of state.rooms) {
      const b = document.createElement('button');
      b.className = 'room' + (state.current === r.id ? ' active' : '');
      const label = document.createElement('span');
      label.textContent = '# ' + r.name;
      b.append(label);
      if (state.unread[r.id]) {
        const n = document.createElement('span');
        n.className = 'badge';
        n.textContent = state.unread[r.id] > 99 ? '99+' : state.unread[r.id];
        b.append(n);
      }
      b.onclick = () => openRoom(r.id);
      nav.append(b);
    }
  }
  async function openRoom(id) {
    state.current = id;
    state.unread[id] = 0;
    state.typing.forEach((t) => clearTimeout(t)); state.typing.clear(); renderTyping();
    $('sidebar').classList.remove('open');
    const room = state.rooms.find((r) => r.id === id);
    $('room-title').textContent = '# ' + room.name;
    $('room-topic').textContent = room.topic;
    renderRooms();
    try {
      const { messages } = await api(`/api/rooms/${id}/messages?limit=60`);
      // Keep anything that arrived live while history was loading.
      const live = (state.msgs.get(id) || []).filter((m) => m.pending || !messages.some((h) => h.id === m.id));
      state.msgs.set(id, [...messages, ...live.filter((m) => m.id == null || m.id > (messages.at(-1)?.id ?? 0))]);
    } catch (e) { if (e.status === 401) return showAuth(); }
    if (state.current === id) renderMessages();
    $('text').focus();
  }
  function renderMessages() {
    const box = $('messages');
    const list = state.msgs.get(state.current) || [];
    box.replaceChildren();
    if (!list.length) {
      const e = document.createElement('div');
      e.className = 'empty';
      e.textContent = 'No messages yet. Say something.';
      box.append(e);
      return;
    }
    let prev = null;
    for (const m of list) {
      if (!prev || new Date(prev.at).toDateString() !== new Date(m.at).toDateString()) {
        const d = document.createElement('div');
        d.className = 'day';
        d.textContent = fmtDay(m.at);
        box.append(d);
        prev = null;
      }
      const first = !prev || prev.username !== m.username || m.at - prev.at > 5 * 60000;
      const row = document.createElement('div');
      row.className = 'msg' + (first ? ' first' : '') + (m.pending ? ' pending' : '') + (m.username === state.user.username ? ' mine' : '');
      const gutter = document.createElement('div');
      gutter.className = 'gutter';
      if (first) gutter.append(avatar(m.username, m.color));
      const col = document.createElement('div');
      if (first) {
        const meta = document.createElement('div');
        meta.className = 'meta';
        const name = document.createElement('span');
        name.className = 'name';
        name.style.color = m.color;
        name.textContent = m.username;
        const t = document.createElement('time');
        t.textContent = fmtTime(m.at);
        meta.append(name, t);
        col.append(meta);
      }
      const body = document.createElement('div');
      body.className = 'body';
      body.textContent = m.text; // textContent: user input is never parsed as HTML
      col.append(body);
      row.append(gutter, col);
      box.append(row);
      prev = m;
    }
    box.scrollTop = box.scrollHeight;
  }
  function renderOnline() {
    const ul = $('online');
    ul.replaceChildren();
    $('online-count').textContent = state.online.length;
    for (const u of state.online) {
      const li = document.createElement('li');
      const d = document.createElement('span');
      d.className = 'dot';
      const n = document.createElement('span');
      n.textContent = u.username + (u.username === state.user.username ? ' (you)' : '');
      li.append(d, n);
      ul.append(li);
    }
  }
  function renderTyping() {
    const names = [...state.typing.keys()];
    $('typing').textContent = !names.length ? '' :
      names.length === 1 ? `${names[0]} is typing...` :
      names.length === 2 ? `${names[0]} and ${names[1]} are typing...` : 'Several people are typing...';
  }

  $('new-room').onclick = () => { $('room-error').textContent = ''; $('room-dialog').showModal(); $('room-name').focus(); };
  $('room-cancel').onclick = () => $('room-dialog').close();
  $('room-form').onsubmit = async (e) => {
    e.preventDefault();
    try {
      const { room } = await api('/api/rooms', { body: { name: $('room-name').value, topic: $('room-topic-input').value } });
      $('room-name').value = ''; $('room-topic-input').value = '';
      $('room-dialog').close();
      addRoom(room);
      openRoom(room.id);
    } catch (err) { $('room-error').textContent = err.message; }
  };
  function addRoom(room) {
    if (state.rooms.some((r) => r.id === room.id)) return;
    state.rooms.push(room);
    state.rooms.sort((a, b) => a.name.localeCompare(b.name));
    renderRooms();
  }
  $('menu').onclick = () => $('sidebar').classList.toggle('open');

  // ---------- sending ----------
  let seq = 0;
  $('composer').onsubmit = (e) => {
    e.preventDefault();
    const text = $('text').value.trim();
    if (!text || !state.ws || state.ws.readyState !== 1) return;
    const clientId = `${Date.now()}-${++seq}`;
    const list = state.msgs.get(state.current) || [];
    list.push({ clientId, pending: true, roomId: state.current, text, at: Date.now(), username: state.user.username, color: state.user.color });
    state.msgs.set(state.current, list);
    state.ws.send(JSON.stringify({ type: 'send', roomId: state.current, text, clientId }));
    $('text').value = '';
    renderMessages();
  };
  let lastTyping = 0;
  $('text').addEventListener('input', () => {
    if (Date.now() - lastTyping > 2000 && state.ws?.readyState === 1) {
      lastTyping = Date.now();
      state.ws.send(JSON.stringify({ type: 'typing', roomId: state.current }));
    }
  });

  // ---------- websocket ----------
  function setConn(kind, label) {
    $('conn').className = 'conn ' + kind;
    $('conn').lastElementChild.textContent = label;
  }
  function connect() {
    setConn('', 'Connecting');
    const ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
    state.ws = ws;
    ws.onopen = () => ws.send(JSON.stringify({ type: 'auth', token: state.token }));
    ws.onmessage = (ev) => handle(JSON.parse(ev.data));
    ws.onclose = (ev) => {
      if (ev.code === 4003) { localStorage.removeItem('pulse_token'); return showAuth(); }
      setConn('off', 'Reconnecting');
      // Exponential backoff with jitter, capped at 15s.
      const wait = Math.min(15000, 500 * 2 ** state.retry++) * (0.7 + Math.random() * 0.6);
      setTimeout(() => state.token && connect(), wait);
    };
  }
  function handle(m) {
    if (m.type === 'ready') {
      state.retry = 0;
      setConn('on', 'Live');
      // After a reconnect, pull anything we missed.
      if (state.current) openRoom(state.current);
    } else if (m.type === 'presence') {
      state.online = m.users; renderOnline();
    } else if (m.type === 'room') {
      addRoom(m.room);
    } else if (m.type === 'message') {
      const msg = m.message;
      const list = state.msgs.get(msg.roomId) || [];
      const pend = list.findIndex((x) => x.clientId && x.clientId === m.clientId);
      if (pend >= 0) list[pend] = msg;
      else if (!list.some((x) => x.id === msg.id)) list.push(msg);
      state.msgs.set(msg.roomId, list);
      if (msg.roomId === state.current) {
        if (msg.username !== state.user.username) {
          clearTimeout(state.typing.get(msg.username)); state.typing.delete(msg.username); renderTyping();
        }
        renderMessages();
      } else if (msg.username !== state.user.username) {
        state.unread[msg.roomId] = (state.unread[msg.roomId] || 0) + 1;
        renderRooms();
      }
    } else if (m.type === 'message_deleted') {
      const list = state.msgs.get(m.roomId);
      if (list) { state.msgs.set(m.roomId, list.filter((x) => x.id !== m.id)); if (m.roomId === state.current) renderMessages(); }
    } else if (m.type === 'room_deleted') {
      state.rooms = state.rooms.filter((r) => r.id !== m.id);
      if (state.current === m.id) { renderRooms(); openRoom((state.rooms.find((r) => r.name === 'general') || state.rooms[0]).id); }
      else renderRooms();
    } else if (m.type === 'typing') {
      if (m.roomId !== state.current) return;
      clearTimeout(state.typing.get(m.username));
      state.typing.set(m.username, setTimeout(() => { state.typing.delete(m.username); renderTyping(); }, 3500));
      renderTyping();
    } else if (m.type === 'error') {
      $('typing').textContent = m.error;
    }
  }

  async function start() {
    try {
      state.user = (await api('/api/me')).user;
      state.rooms = (await api('/api/rooms')).rooms;
    } catch { localStorage.removeItem('pulse_token'); state.token = null; return showAuth(); }
    $('auth').classList.add('hidden');
    $('app').classList.remove('hidden');
    $('me-name').textContent = state.user.username;
    $('me-avatar').replaceWith(Object.assign(avatar(state.user.username, state.user.color), { id: 'me-avatar' }));
    renderRooms();
    await openRoom((state.rooms.find((r) => r.name === 'general') || state.rooms[0]).id);
    connect();
  }

  state.token ? start() : showAuth();
})();
