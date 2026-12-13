'use strict';

const crypto = require('crypto');
const {
  MEALS, MEAL_NAMES, normToken, addDays, timeHelpers, suggestMeal,
  mergeConfig, inRange,
} = require('./util');

// ---------- password hashing (scrypt, no native deps) ----------
function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(pw, salt, 64);
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
}
const DUMMY_HASH = hashPassword('not-a-real-password');

function checkPassword(pw, stored) {
  try {
    const [alg, saltB64, keyB64] = String(stored).split('$');
    if (alg !== 'scrypt') return false;
    const expected = Buffer.from(keyB64, 'base64');
    const actual = crypto.scryptSync(pw, Buffer.from(saltB64, 'base64'), expected.length);
    return crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const USERNAME_RE = /^[a-zA-Z0-9._-]{3,32}$/;

function createStore(db, { tz, sessionHours = 12 }) {
  const t = timeHelpers(tz);

  const q = {
    getSetting: db.prepare('SELECT value FROM settings WHERE key = ?'),
    putSetting: db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'),
    insertServed: db.prepare('INSERT INTO served(token,day,meal,at,user_id) VALUES (?,?,?,?,?)'),
    findServed: db.prepare('SELECT at FROM served WHERE token=? AND day=? AND meal=?'),
    insertAttempt: db.prepare('INSERT INTO attempts(at,user_id,token,day,meal,result) VALUES (?,?,?,?,?,?)'),
    dayRows: db.prepare('SELECT token, meal, at FROM served WHERE day = ?'),
    daysRange: db.prepare('SELECT day, meal, COUNT(*) AS c FROM served WHERE day BETWEEN ? AND ? GROUP BY day, meal'),
    dupes: db.prepare("SELECT COUNT(*) AS c FROM attempts WHERE day = ? AND result = 'used'"),
    allTotal: db.prepare('SELECT COUNT(*) AS c FROM served'),
    recent: db.prepare(`SELECT s.id, s.token, s.meal, s.at, s.day, u.username AS by
      FROM served s LEFT JOIN users u ON u.id = s.user_id
      WHERE s.day = ? ORDER BY s.at DESC, s.id DESC LIMIT ?`),
    delServed: db.prepare('DELETE FROM served WHERE id = ?'),
    userByName: db.prepare('SELECT * FROM users WHERE username = ?'),
    userById: db.prepare('SELECT * FROM users WHERE id = ?'),
    insertUser: db.prepare('INSERT INTO users(username,pass_hash,role,active,created_at) VALUES (?,?,?,1,?)'),
    listUsers: db.prepare(`SELECT u.id, u.username, u.role, u.active, u.created_at,
        (SELECT COUNT(*) FROM served s WHERE s.user_id = u.id) AS served
      FROM users u ORDER BY u.role, u.username COLLATE NOCASE`),
    setPass: db.prepare('UPDATE users SET pass_hash = ? WHERE id = ?'),
    setActive: db.prepare('UPDATE users SET active = ? WHERE id = ?'),
    insertSession: db.prepare('INSERT INTO sessions(id,user_id,expires_at) VALUES (?,?,?)'),
    getSession: db.prepare(`SELECT u.id, u.username, u.role FROM sessions s
      JOIN users u ON u.id = s.user_id
      WHERE s.id = ? AND s.expires_at > ? AND u.active = 1`),
    delSession: db.prepare('DELETE FROM sessions WHERE id = ?'),
    delUserSessions: db.prepare('DELETE FROM sessions WHERE user_id = ?'),
    pruneSessions: db.prepare('DELETE FROM sessions WHERE expires_at <= ?'),
    adminCount: db.prepare("SELECT COUNT(*) AS c FROM users WHERE role='admin' AND active=1"),
  };

  // ---------- settings ----------
  function getConfig() {
    const row = q.getSetting.get('config');
    let parsed = null;
    try { parsed = row ? JSON.parse(row.value) : null; } catch { parsed = null; }
    return mergeConfig(parsed);
  }
  function setConfig(cfg) {
    q.putSetting.run('config', JSON.stringify(cfg));
    return getConfig();
  }

  // ---------- users & sessions ----------
  function ensureAdmin(username, password, reset) {
    const existing = q.userByName.get(username);
    if (!existing) {
      q.insertUser.run(username, hashPassword(password), 'admin', Date.now());
      return 'created';
    }
    if (reset) {
      q.setPass.run(hashPassword(password), existing.id);
      q.setActive.run(1, existing.id);
      q.delUserSessions.run(existing.id);
      return 'reset';
    }
    return 'exists';
  }
  function hasAdmin() { return q.adminCount.get().c > 0; }

  function login(username, password) {
    const u = q.userByName.get(String(username || ''));
    const ok = checkPassword(String(password || ''), u ? u.pass_hash : DUMMY_HASH);
    if (!u || !ok || !u.active) return null;
    const token = crypto.randomBytes(32).toString('base64url');
    q.insertSession.run(sha256(token), u.id, Date.now() + sessionHours * 3600 * 1000);
    return { token, user: { id: u.id, username: u.username, role: u.role } };
  }
  const sessionUser = (token) => (token ? q.getSession.get(sha256(token), Date.now()) || null : null);
  const logout = (token) => { if (token) q.delSession.run(sha256(token)); };
  const pruneSessions = () => q.pruneSessions.run(Date.now()).changes;

  function createUser(username, password, role) {
    if (!USERNAME_RE.test(username || '')) return { error: 'Username must be 3–32 letters, numbers, dot, dash or underscore.' };
    if (typeof password !== 'string' || password.length < 8) return { error: 'Password must be at least 8 characters.' };
    if (!['admin', 'volunteer'].includes(role)) return { error: 'Invalid role.' };
    if (q.userByName.get(username)) return { error: 'That username already exists.' };
    q.insertUser.run(username, hashPassword(password), role, Date.now());
    return { ok: true };
  }
  function changePassword(userId, password) {
    if (typeof password !== 'string' || password.length < 8) return { error: 'Password must be at least 8 characters.' };
    q.setPass.run(hashPassword(password), userId);
    return { ok: true };
  }
  function verifyOwnPassword(userId, password) {
    const u = q.userById.get(userId);
    return !!u && checkPassword(String(password || ''), u.pass_hash);
  }
  function setUserActive(id, active) {
    const u = q.userById.get(id);
    if (!u) return { error: 'User not found.' };
    if (!active && u.role === 'admin' && q.adminCount.get().c <= 1) return { error: 'You cannot deactivate the only admin.' };
    q.setActive.run(active ? 1 : 0, id);
    if (!active) q.delUserSessions.run(id);
    return { ok: true };
  }
  const listUsers = () => q.listUsers.all();
  const getUser = (id) => q.userById.get(id);
  const killSessions = (id) => q.delUserSessions.run(id);

  // ---------- verification ----------
  const txServe = db.transaction((token, day, meal, at, userId) => {
    q.insertServed.run(token, day, meal, at, userId);
    q.insertAttempt.run(at, userId, token, day, meal, 'ok');
  });

  function verify({ userId, token: raw, meal, now = Date.now() }) {
    const day = t.dayKey(now);
    const base = { day, meal };
    if (!MEALS.includes(meal)) return { ...base, ok: false, status: 'bad_meal', message: 'Choose breakfast, lunch or dinner.' };
    const token = normToken(raw);
    if (!token) return { ...base, ok: false, status: 'bad_token', message: 'Enter a token number.' };

    const cfg = getConfig();
    if (!cfg.open) return { ...base, token, ok: false, status: 'closed', message: 'The counter is paused by the admin.' };
    if (cfg.from && day < cfg.from) return { ...base, token, ok: false, status: 'not_started', message: `Tokens are valid from ${cfg.from}.` };
    if (cfg.to && day > cfg.to) return { ...base, token, ok: false, status: 'ended', message: `Tokens were valid until ${cfg.to}.` };
    if (!cfg.meals[meal]) return { ...base, token, ok: false, status: 'meal_closed', message: `${MEAL_NAMES[meal]} is not open right now.` };

    if (!inRange(cfg, token)) {
      q.insertAttempt.run(now, userId, token, day, meal, 'invalid');
      return {
        ...base, token, ok: false, status: 'invalid',
        message: `Token ${token} is outside the valid range ${cfg.min}–${cfg.max}.`,
      };
    }

    try {
      txServe(token, day, meal, now, userId);
      return { ...base, token, ok: true, status: 'ok', at: now, message: `Token ${token} is now marked as used for ${MEAL_NAMES[meal].toLowerCase()} today.` };
    } catch (e) {
      if (e && String(e.code).startsWith('SQLITE_CONSTRAINT')) {
        const prev = q.findServed.get(token, day, meal);
        q.insertAttempt.run(now, userId, token, day, meal, 'used');
        return {
          ...base, token, ok: false, status: 'used', at: prev ? prev.at : null,
          message: `Token ${token} already had ${MEAL_NAMES[meal].toLowerCase()} today.`,
        };
      }
      throw e;
    }
  }

  // ---------- reads ----------
  function countsForDay(day) {
    const counts = { B: 0, L: 0, D: 0 };
    const people = new Set();
    for (const r of q.dayRows.all(day)) { counts[r.meal]++; people.add(r.token); }
    return { counts, total: counts.B + counts.L + counts.D, people: people.size };
  }

  function stateFor(user, now = Date.now()) {
    const day = t.dayKey(now);
    const { counts, total } = countsForDay(day);
    const isAdmin = user.role === 'admin';
    return {
      user: { username: user.username, role: user.role },
      tz, now, today: day,
      suggestedMeal: suggestMeal(t.hour(now)),
      config: getConfig(),
      counts, total,
      recent: q.recent.all(day, 8).map((r) => ({
        id: isAdmin ? r.id : undefined, token: r.token, meal: r.meal, at: r.at,
        by: isAdmin ? r.by : undefined,
      })),
    };
  }

  function summary(day, now = Date.now()) {
    const cfg = getConfig();
    const rows = q.dayRows.all(day);
    const counts = { B: 0, L: 0, D: 0 };
    const people = new Set();
    const usedInRange = { B: 0, L: 0, D: 0 };
    const hours = { A: Array(24).fill(0), B: Array(24).fill(0), L: Array(24).fill(0), D: Array(24).fill(0) };
    for (const r of rows) {
      counts[r.meal]++;
      people.add(r.token);
      if (inRange(cfg, r.token)) usedInRange[r.meal]++;
      const h = t.hour(r.at);
      hours.A[h]++; hours[r.meal][h]++;
    }
    const size = cfg.min !== null && cfg.max !== null ? cfg.max - cfg.min + 1 : null;
    const left = size === null ? null : {
      B: Math.max(0, size - usedInRange.B),
      L: Math.max(0, size - usedInRange.L),
      D: Math.max(0, size - usedInRange.D),
    };

    const today = t.dayKey(now);
    const from = addDays(today, -6);
    const perDay = {};
    for (const r of q.daysRange.all(from, today)) {
      (perDay[r.day] = perDay[r.day] || { B: 0, L: 0, D: 0 })[r.meal] = r.c;
    }
    const days = [];
    for (let i = 0; i < 7; i++) {
      const d = addDays(today, -i);
      const p = perDay[d] || { B: 0, L: 0, D: 0 };
      days.push({ day: d, B: p.B, L: p.L, D: p.D });
    }

    return {
      day, counts, meals: rows.length, people: people.size, rangeSize: size, left,
      usedInRange, hours, days,
      duplicatesBlocked: q.dupes.get(day).c,
      allTimeTotal: q.allTotal.get().c,
      config: cfg,
    };
  }

  function records({ day, meal, search, limit = 30, offset = 0 }) {
    const where = [];
    const args = [];
    if (day) { where.push('s.day = ?'); args.push(day); }
    if (MEALS.includes(meal)) { where.push('s.meal = ?'); args.push(meal); }
    const tok = normToken(search);
    if (tok) { where.push("s.token LIKE ? ESCAPE '\\'"); args.push('%' + tok.replace(/[\\%_]/g, '\\$&') + '%'); }
    const w = where.length ? 'WHERE ' + where.join(' AND ') : '';
    const total = db.prepare(`SELECT COUNT(*) AS c FROM served s ${w}`).get(...args).c;
    const rows = db.prepare(`SELECT s.id, s.token, s.meal, s.day, s.at, u.username AS by
      FROM served s LEFT JOIN users u ON u.id = s.user_id ${w}
      ORDER BY s.at DESC, s.id DESC LIMIT ? OFFSET ?`)
      .all(...args, Math.min(Math.max(limit | 0, 1), 200), Math.max(offset | 0, 0));
    return { total, rows };
  }

  function* exportRows() {
    const stmt = db.prepare(`SELECT s.token, s.day, s.meal, s.at, u.username AS by
      FROM served s LEFT JOIN users u ON u.id = s.user_id ORDER BY s.at ASC, s.id ASC`);
    for (const r of stmt.iterate()) yield r;
  }

  const deleteServed = (id) => q.delServed.run(id).changes > 0;

  return {
    t, getConfig, setConfig,
    ensureAdmin, hasAdmin, login, sessionUser, logout, pruneSessions,
    createUser, changePassword, verifyOwnPassword, setUserActive, listUsers, getUser, killSessions,
    verify, stateFor, summary, records, exportRows, deleteServed,
  };
}

module.exports = { createStore };
