'use strict';

const {
  MEALS, MEAL_NAMES, USERNAME_RE, normToken, addDays, timeHelpers, suggestMeal,
  mergeConfig, inRange, escapeLike, countsFromDayRows, summarizeDay,
} = require('./util');

const enc = new TextEncoder();
const PBKDF2_ITERS = 100000;
const DUMMY_HASH = 'pbkdf2$100000$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';

function toB64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}

function fromB64(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function toB64Url(bytes) {
  return toB64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function timingSafeEqualBytes(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function derivePbkdf2(pw, salt, iterations) {
  const key = await crypto.subtle.importKey('raw', enc.encode(pw), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    key,
    256
  );
  return new Uint8Array(bits);
}

async function hashPassword(pw) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const derived = await derivePbkdf2(pw, salt, PBKDF2_ITERS);
  return `pbkdf2$${PBKDF2_ITERS}$${toB64(salt)}$${toB64(derived)}`;
}

async function checkPassword(pw, stored) {
  try {
    const parts = String(stored).split('$');
    if (parts[0] === 'pbkdf2' && parts.length === 4) {
      const iters = parseInt(parts[1], 10);
      if (!Number.isInteger(iters) || iters < 1 || iters > PBKDF2_ITERS) return false;
      const expected = fromB64(parts[3]);
      const actual = await derivePbkdf2(pw, fromB64(parts[2]), iters);
      return timingSafeEqualBytes(actual, expected);
    }
    if (parts[0] === 'scrypt' && parts.length === 4) {
      const nodeCrypto = require('node:crypto');
      const expected = Buffer.from(parts[3], 'base64');
      const actual = nodeCrypto.scryptSync(pw, Buffer.from(parts[2], 'base64'), expected.length);
      return nodeCrypto.timingSafeEqual(actual, expected);
    }
    return false;
  } catch {
    return false;
  }
}

async function sha256Hex(s) {
  const buf = await crypto.subtle.digest('SHA-256', enc.encode(s));
  const bytes = new Uint8Array(buf);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, '0');
  return hex;
}

function isUniqueConstraintError(err) {
  const msg = String((err && err.message) || '');
  const code = String((err && err.code) || '');
  return msg.includes('UNIQUE constraint failed') || code.startsWith('SQLITE_CONSTRAINT');
}

function sqlVal(v) {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return "'" + String(v).replace(/\0/g, '').replace(/'/g, "''") + "'";
}

const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS users (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    username    TEXT NOT NULL UNIQUE COLLATE NOCASE,
    pass_hash   TEXT NOT NULL,
    role        TEXT NOT NULL CHECK (role IN ('admin','volunteer')),
    active      INTEGER NOT NULL DEFAULT 1,
    created_at  INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS sessions (
    id          TEXT PRIMARY KEY,
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at  INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS settings (
    key    TEXT PRIMARY KEY,
    value  TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS served (
    id       INTEGER PRIMARY KEY AUTOINCREMENT,
    token    TEXT NOT NULL,
    day      TEXT NOT NULL,
    meal     TEXT NOT NULL CHECK (meal IN ('B','L','D')),
    at       INTEGER NOT NULL,
    user_id  INTEGER REFERENCES users(id) ON DELETE SET NULL,
    UNIQUE (token, day, meal)
  )`,
  'CREATE INDEX IF NOT EXISTS idx_served_day_meal ON served(day, meal)',
  'CREATE INDEX IF NOT EXISTS idx_served_at ON served(at)',
  `CREATE TABLE IF NOT EXISTS attempts (
    id       INTEGER PRIMARY KEY AUTOINCREMENT,
    at       INTEGER NOT NULL,
    user_id  INTEGER REFERENCES users(id) ON DELETE SET NULL,
    token    TEXT NOT NULL,
    day      TEXT NOT NULL,
    meal     TEXT NOT NULL,
    result   TEXT NOT NULL CHECK (result IN ('ok','used','invalid'))
  )`,
  'CREATE INDEX IF NOT EXISTS idx_attempts_day ON attempts(day, result)',
  `CREATE TABLE IF NOT EXISTS login_limits (
    ip        TEXT PRIMARY KEY,
    failures  INTEGER NOT NULL,
    reset_at  INTEGER NOT NULL
  )`,
];

function createD1Store(db, { tz, sessionHours = 12, loginLimit = 20 }) {
  const t = timeHelpers(tz);

  async function ensureSchema() {
    const row = await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='login_limits'").first();
    if (!row) await db.batch(SCHEMA_STATEMENTS.map((sql) => db.prepare(sql)));
  }

  // ---------- settings ----------
  async function getSetting(key) {
    return db.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first();
  }

  async function putSetting(key, value) {
    await db.prepare(
      'INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'
    ).bind(key, value).run();
  }

  async function getConfig() {
    const row = await getSetting('config');
    let parsed = null;
    try { parsed = row ? JSON.parse(row.value) : null; } catch { parsed = null; }
    return mergeConfig(parsed);
  }

  async function setConfig(cfg) {
    await putSetting('config', JSON.stringify(cfg));
    return getConfig();
  }

  // ---------- users & sessions ----------
  async function hasAdmin() {
    const row = await db.prepare("SELECT COUNT(*) AS c FROM users WHERE role='admin' AND active=1").first();
    return !!(row && row.c > 0);
  }

  async function ensureAdmin(username, password, reset) {
    const existing = await db.prepare('SELECT * FROM users WHERE username = ?').bind(username).first();
    if (!existing) {
      await db.prepare('INSERT INTO users(username,pass_hash,role,active,created_at) VALUES (?,?,?,1,?)')
        .bind(username, await hashPassword(password), 'admin', Date.now()).run();
      return 'created';
    }
    if (reset) {
      const hash = await hashPassword(password);
      await db.batch([
        db.prepare('UPDATE users SET pass_hash = ?, active = 1 WHERE id = ?').bind(hash, existing.id),
        db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(existing.id),
      ]);
      return 'reset';
    }
    return 'exists';
  }

  async function ensureBootstrapAdmin({ username, password, reset }) {
    const exists = await hasAdmin();
    if (!exists) {
      if (String(password || '').length < 10) {
        const err = new Error('Set ADMIN_PASSWORD (at least 10 characters) via wrangler secret put ADMIN_PASSWORD or .dev.vars.');
        err.status = 503;
        throw err;
      }
      const res = await ensureAdmin(username, password, false);
      if (reset) await putSetting('admin_reset_digest', await sha256Hex(`${username}\0${password}`));
      return res;
    }
    if (reset) {
      if (String(password || '').length < 10) {
        const err = new Error('Set ADMIN_PASSWORD (at least 10 characters) to reset the admin password.');
        err.status = 503;
        throw err;
      }
      const digest = await sha256Hex(`${username}\0${password}`);
      const prev = await getSetting('admin_reset_digest');
      if (!prev || prev.value !== digest) {
        const result = await ensureAdmin(username, password, true);
        await putSetting('admin_reset_digest', digest);
        return result;
      }
      return 'exists';
    }
    await db.prepare("DELETE FROM settings WHERE key = 'admin_reset_digest'").run();
    return 'exists';
  }

  async function isLoginBlocked(ip, now = Date.now()) {
    const row = await db.prepare('SELECT failures, reset_at FROM login_limits WHERE ip = ?').bind(ip).first();
    return !!(row && row.reset_at > now && row.failures >= loginLimit);
  }

  async function recordFailedLogin(ip, now = Date.now()) {
    const nextReset = now + 15 * 60 * 1000;
    await db.prepare(`INSERT INTO login_limits(ip, failures, reset_at) VALUES (?, 1, ?)
      ON CONFLICT(ip) DO UPDATE SET
        failures = CASE WHEN login_limits.reset_at <= ? THEN 1 ELSE login_limits.failures + 1 END,
        reset_at = CASE WHEN login_limits.reset_at <= ? THEN ? ELSE login_limits.reset_at END`)
      .bind(ip, nextReset, now, now, nextReset).run();
  }

  async function login(username, password, now = Date.now()) {
    const u = await db.prepare('SELECT * FROM users WHERE username = ?').bind(String(username || '')).first();
    const ok = await checkPassword(String(password || ''), u ? u.pass_hash : DUMMY_HASH);
    if (!u || !ok || !u.active) return null;
    const token = toB64Url(crypto.getRandomValues(new Uint8Array(32)));
    await db.prepare('INSERT INTO sessions(id,user_id,expires_at) VALUES (?,?,?)')
      .bind(await sha256Hex(token), u.id, now + sessionHours * 3600 * 1000).run();
    return { token, user: { id: u.id, username: u.username, role: u.role } };
  }

  async function sessionUser(token, now = Date.now()) {
    if (!token) return null;
    try {
      const row = await db.prepare(`SELECT u.id, u.username, u.role FROM sessions s
        JOIN users u ON u.id = s.user_id
        WHERE s.id = ? AND s.expires_at > ? AND u.active = 1`)
        .bind(await sha256Hex(token), now).first();
      return row || null;
    } catch (e) {
      if (String((e && e.message) || '').includes('no such table')) return null;
      throw e;
    }
  }

  async function logout(token) {
    if (token) await db.prepare('DELETE FROM sessions WHERE id = ?').bind(await sha256Hex(token)).run();
  }

  async function pruneExpired(now = Date.now()) {
    await db.batch([
      db.prepare('DELETE FROM sessions WHERE expires_at <= ?').bind(now),
      db.prepare('DELETE FROM login_limits WHERE reset_at <= ?').bind(now),
    ]);
  }

  async function createUser(username, password, role) {
    if (!USERNAME_RE.test(username || '')) return { error: 'Username must be 3–32 letters, numbers, dot, dash or underscore.' };
    if (typeof password !== 'string' || password.length < 8) return { error: 'Password must be at least 8 characters.' };
    if (!['admin', 'volunteer'].includes(role)) return { error: 'Invalid role.' };
    const existing = await db.prepare('SELECT id FROM users WHERE username = ?').bind(username).first();
    if (existing) return { error: 'That username already exists.' };
    await db.prepare('INSERT INTO users(username,pass_hash,role,active,created_at) VALUES (?,?,?,1,?)')
      .bind(username, await hashPassword(password), role, Date.now()).run();
    return { ok: true };
  }

  async function changePassword(userId, password) {
    if (typeof password !== 'string' || password.length < 8) return { error: 'Password must be at least 8 characters.' };
    await db.prepare('UPDATE users SET pass_hash = ? WHERE id = ?').bind(await hashPassword(password), userId).run();
    return { ok: true };
  }

  async function verifyOwnPassword(userId, password) {
    const u = await db.prepare('SELECT pass_hash FROM users WHERE id = ?').bind(userId).first();
    return !!u && checkPassword(String(password || ''), u.pass_hash);
  }

  async function setUserActive(id, active) {
    const u = await db.prepare('SELECT * FROM users WHERE id = ?').bind(id).first();
    if (!u) return { error: 'User not found.' };
    if (!active && u.role === 'admin') {
      const cnt = await db.prepare("SELECT COUNT(*) AS c FROM users WHERE role='admin' AND active=1").first();
      if (!cnt || cnt.c <= 1) return { error: 'You cannot deactivate the only admin.' };
    }
    const stmts = [db.prepare('UPDATE users SET active = ? WHERE id = ?').bind(active ? 1 : 0, id)];
    if (!active) stmts.push(db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(id));
    await db.batch(stmts);
    return { ok: true };
  }

  async function listUsers() {
    const r = await db.prepare(`SELECT u.id, u.username, u.role, u.active, u.created_at,
        (SELECT COUNT(*) FROM served s WHERE s.user_id = u.id) AS served
      FROM users u ORDER BY u.role, u.username COLLATE NOCASE`).all();
    return r.results || [];
  }

  async function getUser(id) {
    return db.prepare('SELECT * FROM users WHERE id = ?').bind(id).first();
  }

  async function killSessions(id) {
    await db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(id).run();
  }

  // ---------- verification ----------
  async function verify({ userId, token: raw, meal, now = Date.now() }) {
    const day = t.dayKey(now);
    const base = { day, meal };
    if (!MEALS.includes(meal)) return { ...base, ok: false, status: 'bad_meal', message: 'Choose breakfast, lunch or dinner.' };
    const token = normToken(raw);
    if (!token) return { ...base, ok: false, status: 'bad_token', message: 'Enter a token number.' };

    const cfg = await getConfig();
    if (!cfg.open) return { ...base, token, ok: false, status: 'closed', message: 'The counter is paused by the admin.' };
    if (cfg.from && day < cfg.from) return { ...base, token, ok: false, status: 'not_started', message: `Tokens are valid from ${cfg.from}.` };
    if (cfg.to && day > cfg.to) return { ...base, token, ok: false, status: 'ended', message: `Tokens were valid until ${cfg.to}.` };
    if (!cfg.meals[meal]) return { ...base, token, ok: false, status: 'meal_closed', message: `${MEAL_NAMES[meal]} is not open right now.` };

    if (!inRange(cfg, token)) {
      await db.prepare('INSERT INTO attempts(at,user_id,token,day,meal,result) VALUES (?,?,?,?,?,?)')
        .bind(now, userId, token, day, meal, 'invalid').run();
      return {
        ...base, token, ok: false, status: 'invalid',
        message: `Token ${token} is outside the valid range ${cfg.min}–${cfg.max}.`,
      };
    }

    try {
      await db.batch([
        db.prepare('INSERT INTO served(token,day,meal,at,user_id) VALUES (?,?,?,?,?)').bind(token, day, meal, now, userId),
        db.prepare('INSERT INTO attempts(at,user_id,token,day,meal,result) VALUES (?,?,?,?,?,?)').bind(now, userId, token, day, meal, 'ok'),
      ]);
      return { ...base, token, ok: true, status: 'ok', at: now, message: `Token ${token} is now marked as used for ${MEAL_NAMES[meal].toLowerCase()} today.` };
    } catch (e) {
      if (isUniqueConstraintError(e)) {
        const prev = await db.prepare('SELECT at FROM served WHERE token=? AND day=? AND meal=?').bind(token, day, meal).first();
        await db.prepare('INSERT INTO attempts(at,user_id,token,day,meal,result) VALUES (?,?,?,?,?,?)')
          .bind(now, userId, token, day, meal, 'used').run();
        return {
          ...base, token, ok: false, status: 'used', at: prev ? prev.at : null,
          message: `Token ${token} already had ${MEAL_NAMES[meal].toLowerCase()} today.`,
        };
      }
      throw e;
    }
  }

  // ---------- reads ----------
  async function stateFor(user, now = Date.now()) {
    const day = t.dayKey(now);
    const isAdmin = user.role === 'admin';
    const [cfg, dayRowsRes, recentRes] = await Promise.all([
      getConfig(),
      db.prepare('SELECT token, meal, at FROM served WHERE day = ?').bind(day).all(),
      db.prepare(`SELECT s.id, s.token, s.meal, s.at, s.day, u.username AS by
        FROM served s LEFT JOIN users u ON u.id = s.user_id
        WHERE s.day = ? ORDER BY s.at DESC, s.id DESC LIMIT ?`).bind(day, 8).all(),
    ]);
    const { counts, total } = countsFromDayRows(dayRowsRes.results || []);
    return {
      user: { username: user.username, role: user.role },
      tz, now, today: day,
      suggestedMeal: suggestMeal(t.hour(now)),
      config: cfg,
      counts, total,
      recent: (recentRes.results || []).map((r) => ({
        id: isAdmin ? r.id : undefined, token: r.token, meal: r.meal, at: r.at,
        by: isAdmin ? r.by : undefined,
      })),
    };
  }

  async function summary(day, now = Date.now()) {
    const today = t.dayKey(now);
    const from = addDays(today, -6);
    const [cfg, dayRowsRes, daysRangeRes, dupesRow, allTotalRow] = await Promise.all([
      getConfig(),
      db.prepare('SELECT token, meal, at FROM served WHERE day = ?').bind(day).all(),
      db.prepare('SELECT day, meal, COUNT(*) AS c FROM served WHERE day BETWEEN ? AND ? GROUP BY day, meal').bind(from, today).all(),
      db.prepare("SELECT COUNT(*) AS c FROM attempts WHERE day = ? AND result = 'used'").bind(day).first(),
      db.prepare('SELECT COUNT(*) AS c FROM served').first(),
    ]);
    return summarizeDay({
      day,
      today,
      cfg,
      rows: dayRowsRes.results || [],
      daysRows: daysRangeRes.results || [],
      duplicatesBlocked: dupesRow ? dupesRow.c : 0,
      allTimeTotal: allTotalRow ? allTotalRow.c : 0,
      t,
    });
  }

  async function records({ day, meal, search, limit = 30, offset = 0 }) {
    const where = [];
    const args = [];
    if (day) { where.push('s.day = ?'); args.push(day); }
    if (MEALS.includes(meal)) { where.push('s.meal = ?'); args.push(meal); }
    const tok = normToken(search);
    if (tok) { where.push("s.token LIKE ? ESCAPE '\\'"); args.push(escapeLike(tok)); }
    const w = where.length ? 'WHERE ' + where.join(' AND ') : '';
    const lim = Math.min(Math.max(limit | 0, 1), 200);
    const off = Math.max(offset | 0, 0);
    const [totalRow, rowsRes] = await Promise.all([
      db.prepare(`SELECT COUNT(*) AS c FROM served s ${w}`).bind(...args).first(),
      db.prepare(`SELECT s.id, s.token, s.meal, s.day, s.at, u.username AS by
        FROM served s LEFT JOIN users u ON u.id = s.user_id ${w}
        ORDER BY s.at DESC, s.id DESC LIMIT ? OFFSET ?`).bind(...args, lim, off).all(),
    ]);
    return { total: totalRow ? totalRow.c : 0, rows: rowsRes.results || [] };
  }

  async function exportRows() {
    const res = await db.prepare(`SELECT s.token, s.day, s.meal, s.at, u.username AS by
      FROM served s LEFT JOIN users u ON u.id = s.user_id ORDER BY s.at ASC, s.id ASC`).all();
    return res.results || [];
  }

  async function deleteServed(id) {
    const r = await db.prepare('DELETE FROM served WHERE id = ?').bind(id).run();
    return !!(r && r.meta && r.meta.changes > 0);
  }

  async function sqlBackup() {
    const [users, settings, served, attempts] = await Promise.all([
      db.prepare('SELECT id, username, pass_hash, role, active, created_at FROM users ORDER BY id ASC').all(),
      db.prepare('SELECT key, value FROM settings ORDER BY key ASC').all(),
      db.prepare('SELECT id, token, day, meal, at, user_id FROM served ORDER BY id ASC').all(),
      db.prepare('SELECT id, at, user_id, token, day, meal, result FROM attempts ORDER BY id ASC').all(),
    ]);
    const lines = [
      `-- Food Token System backup (${new Date().toISOString()})`,
      'DELETE FROM sessions;',
      'DELETE FROM attempts;',
      'DELETE FROM served;',
      'DELETE FROM settings;',
      'DELETE FROM users;',
    ];
    for (const u of users.results || []) {
      lines.push(`INSERT INTO users(id,username,pass_hash,role,active,created_at) VALUES(${[u.id, u.username, u.pass_hash, u.role, u.active, u.created_at].map(sqlVal).join(',')});`);
    }
    for (const s of settings.results || []) {
      lines.push(`INSERT INTO settings(key,value) VALUES(${[s.key, s.value].map(sqlVal).join(',')});`);
    }
    for (const s of served.results || []) {
      lines.push(`INSERT INTO served(id,token,day,meal,at,user_id) VALUES(${[s.id, s.token, s.day, s.meal, s.at, s.user_id].map(sqlVal).join(',')});`);
    }
    for (const a of attempts.results || []) {
      lines.push(`INSERT INTO attempts(id,at,user_id,token,day,meal,result) VALUES(${[a.id, a.at, a.user_id, a.token, a.day, a.meal, a.result].map(sqlVal).join(',')});`);
    }
    return lines.join('\n') + '\n';
  }

  return {
    t, ensureSchema, getConfig, setConfig,
    ensureBootstrapAdmin, isLoginBlocked, recordFailedLogin,
    login, sessionUser, logout, pruneExpired,
    createUser, changePassword, verifyOwnPassword, setUserActive, listUsers, getUser, killSessions,
    verify, stateFor, summary, records, exportRows, deleteServed, sqlBackup,
  };
}

module.exports = { createD1Store, hashPassword, checkPassword };
