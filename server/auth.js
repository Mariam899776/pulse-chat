const crypto = require('crypto');

const SESSION_MS = 7 * 24 * 3600 * 1000;
const COLORS = ['#c084fc', '#f472b6', '#60a5fa', '#34d399', '#fbbf24', '#fb923c', '#38bdf8', '#a3e635'];

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64);
  return `${salt.toString('hex')}:${hash.toString('hex')}`;
}

function verifyPassword(password, stored) {
  const [saltHex, hashHex] = stored.split(':');
  const expected = Buffer.from(hashHex, 'hex');
  const actual = crypto.scryptSync(password, Buffer.from(saltHex, 'hex'), 64);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');

function createAuth(db) {
  const q = {
    byName: db.prepare('SELECT * FROM users WHERE username = ?'),
    byId: db.prepare('SELECT id, username, color FROM users WHERE id = ?'),
    insUser: db.prepare('INSERT INTO users (username, pass_hash, color, created_at) VALUES (?, ?, ?, ?)'),
    insSession: db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)'),
    session: db.prepare('SELECT user_id, expires_at FROM sessions WHERE token_hash = ?'),
    delSession: db.prepare('DELETE FROM sessions WHERE token_hash = ?'),
    purge: db.prepare('DELETE FROM sessions WHERE expires_at < ?'),
  };

  function validate(username, password) {
    if (typeof username !== 'string' || !/^[A-Za-z0-9_]{3,20}$/.test(username))
      return 'Username must be 3-20 letters, numbers or underscores.';
    if (typeof password !== 'string' || password.length < 8 || password.length > 200)
      return 'Password must be at least 8 characters.';
    return null;
  }

  function startSession(userId) {
    const token = crypto.randomBytes(32).toString('hex');
    q.purge.run(Date.now());
    q.insSession.run(sha(token), userId, Date.now() + SESSION_MS);
    return token;
  }

  return {
    register(username, password) {
      const err = validate(username, password);
      if (err) return { error: err, status: 400 };
      if (q.byName.get(username)) return { error: 'That username is taken.', status: 409 };
      const color = COLORS[crypto.randomInt(COLORS.length)];
      const info = q.insUser.run(username, hashPassword(password), color, Date.now());
      const user = q.byId.get(info.lastInsertRowid);
      return { user, token: startSession(user.id) };
    },
    login(username, password) {
      const row = typeof username === 'string' ? q.byName.get(username) : null;
      // Do the same amount of work whether or not the user exists.
      const ok = row ? verifyPassword(String(password), row.pass_hash) : (hashPassword('x'), false);
      if (!ok) return { error: 'Wrong username or password.', status: 401 };
      return { user: q.byId.get(row.id), token: startSession(row.id) };
    },
    userFromToken(token) {
      if (typeof token !== 'string' || token.length !== 64) return null;
      const s = q.session.get(sha(token));
      if (!s || s.expires_at < Date.now()) return null;
      return q.byId.get(s.user_id) || null;
    },
    logout(token) {
      if (typeof token === 'string') q.delSession.run(sha(token));
    },
  };
}

module.exports = { createAuth, hashPassword, verifyPassword, sha };
