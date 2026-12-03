(() => {
  const $ = (id) => document.getElementById(id);
  let token = sessionStorage.getItem('pulse_admin');
  const api = async (path, method = 'GET', body) => {
    const res = await fetch(path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: body && JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || 'Request failed'), { status: res.status });
    return data;
  };
  const cell = (tr, text, cls) => { const td = document.createElement('td'); td.textContent = text; if (cls) td.className = cls; tr.append(td); };
  function table(el, heads, rows, onDelete) {
    el.replaceChildren();
    const thead = el.createTHead().insertRow();
    for (const h of [...heads, '']) { const th = document.createElement('th'); th.textContent = h; thead.append(th); }
    const body = el.createTBody();
    for (const r of rows) {
      const tr = body.insertRow();
      r.cells.forEach((c, i) => cell(tr, c, r.textCol === i ? 'text' : ''));
      const td = document.createElement('td');
      if (r.canDelete !== false) {
        const b = document.createElement('button'); b.className = 'del'; b.textContent = 'Delete';
        b.onclick = () => confirm(r.confirm) && onDelete(r.id).then(load).catch((e) => alert(e.message));
        td.append(b);
      }
      tr.append(td);
    }
  }
  const fmt = (t) => new Date(t).toLocaleString();
  async function load() {
    let d;
    try { d = await api('/api/admin/overview'); } catch (e) { if (e.status === 401) return showLogin(); throw e; }
    $('login').classList.add('hidden'); $('panel').classList.remove('hidden');
    $('stats').replaceChildren(...[['Users', d.stats.users], ['Rooms', d.stats.rooms], ['Messages', d.stats.messages], ['Last 24h', d.stats.messages24h], ['Online now', d.stats.online]].map(([l, v]) => {
      const s = document.createElement('div'); s.className = 'stat';
      const b = document.createElement('b'); b.textContent = v; const sp = document.createElement('span'); sp.textContent = l; s.append(b, sp); return s;
    }));
    table($('rooms'), ['Room', 'Topic', 'Messages'], d.rooms.map((r) => ({ id: r.id, cells: ['# ' + r.name, r.topic, r.messages], canDelete: r.name !== 'general', confirm: `Delete #${r.name} and all its messages?` })), (id) => api('/api/admin/rooms/' + id, 'DELETE'));
    table($('users'), ['User', 'Joined', 'Messages'], d.users.map((u) => ({ id: u.id, cells: [u.username, fmt(u.createdAt), u.messages], confirm: `Remove ${u.username} and their messages?` })), (id) => api('/api/admin/users/' + id, 'DELETE'));
    table($('messages'), ['Room', 'User', 'Message', 'Time'], d.messages.map((m) => ({ id: m.id, cells: ['# ' + m.room, m.username, m.text, fmt(m.at)], textCol: 2, confirm: 'Delete this message?' })), (id) => api('/api/admin/messages/' + id, 'DELETE'));
  }
  async function showLogin() {
    token = null; sessionStorage.removeItem('pulse_admin');
    $('panel').classList.add('hidden'); $('login').classList.remove('hidden');
    const { configured } = await api('/api/admin/status');
    $('login-sub').textContent = configured ? 'Enter the admin password.' : 'First run: the password you choose now becomes the admin password.';
    $('login-btn').textContent = configured ? 'Log in' : 'Set password and continue';
    $('pw').autocomplete = configured ? 'current-password' : 'new-password';
  }
  $('login-form').onsubmit = async (e) => {
    e.preventDefault(); $('login-err').textContent = '';
    try {
      const r = await api('/api/admin/login', 'POST', { password: $('pw').value });
      token = r.token; sessionStorage.setItem('pulse_admin', token); $('pw').value = ''; load();
    } catch (err) { $('login-err').textContent = err.message; }
  };
  $('logout').onclick = showLogin;
  token ? load() : showLogin();
})();
