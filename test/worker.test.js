'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { getPlatformProxy } = require('wrangler');

const MIGRATION_SQL = fs.readFileSync(path.join(__dirname, '..', 'migrations', '0001_init.sql'), 'utf8');

async function applySql(db, sql) {
  const stmts = sql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const stmt of stmts) {
    await db.prepare(stmt).run();
  }
}

async function bootWorker(envOverrides = {}, { skipMigration = false } = {}) {
  const persistDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-d1-test-'));
  const platform = await getPlatformProxy({
    configPath: path.join(__dirname, '..', 'wrangler.jsonc'),
    persist: { path: persistDir },
  });
  const mod = await import('../src/worker.mjs');
  if (!skipMigration) await applySql(platform.env.DB, MIGRATION_SQL);

  const env = {
    ...platform.env,
    ADMIN_USERNAME: 'admin',
    ADMIN_PASSWORD: 'correct-horse-battery',
    ADMIN_PASSWORD_RESET: 'false',
    LOGIN_LIMIT: '5',
    ...envOverrides,
  };

  async function call(method, reqPath, body, headers = {}) {
    const req = new Request(`http://127.0.0.1:8787${reqPath}`, {
      method,
      headers: {
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const res = await mod.default.fetch(req, env);
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* csv/sql/text */ }
    return { status: res.status, headers: res.headers, text, json };
  }

  async function loginAs(username, password) {
    let cookie = '';
    const authed = async (method, reqPath, body, extraHeaders = {}) => {
      const res = await call(method, reqPath, body, {
        ...(cookie ? { Cookie: cookie } : {}),
        ...extraHeaders,
      });
      const sc = res.headers.get('set-cookie');
      if (sc) cookie = sc.split(';')[0];
      return res;
    };
    const r = await authed('POST', '/api/login', { username, password });
    assert.equal(r.status, 200, `login failed for ${username}: ${r.text}`);
    return authed;
  }

  async function close() {
    await platform.dispose();
    fs.rmSync(persistDir, { recursive: true, force: true });
  }

  return { mod, env, call, loginAs, close };
}

test('worker: healthz, CSP headers, admin bootstrap, and role auth', async () => {
  const w = await bootWorker();
  try {
    const hz = await w.call('GET', '/healthz');
    assert.equal(hz.status, 200);
    assert.equal(hz.text, 'ok');
    const csp = hz.headers.get('content-security-policy');
    assert.match(csp, /script-src 'self'/);
    assert.doesNotMatch(csp, /upgrade-insecure-requests/);

    assert.equal((await w.call('GET', '/api/state')).status, 401);
    assert.equal((await w.call('POST', '/api/login', { username: 'admin', password: 'wrong-password' })).status, 401);

    const admin = await w.loginAs('admin', 'correct-horse-battery');
    assert.equal((await admin('POST', '/api/admin/users', { username: 'vol1', password: 'volunteer-pass-1' })).status, 201);

    const vol = await w.loginAs('vol1', 'volunteer-pass-1');
    assert.equal((await vol('GET', '/api/state')).status, 200);
    assert.equal((await vol('GET', '/api/admin/summary')).status, 403);
    assert.equal((await vol('GET', '/api/admin/backup')).status, 403);

    const csrf = await w.call('POST', '/api/login', { username: 'admin', password: 'correct-horse-battery' }, { Origin: 'https://evil.example' });
    assert.equal(csrf.status, 403);
  } finally {
    await w.close();
  }
});

test('worker D1: verify, parallel double-spend, dashboard, undo, backup restore, and rate limit', async () => {
  const w = await bootWorker({ LOGIN_LIMIT: '3' });
  try {
    const admin = await w.loginAs('admin', 'correct-horse-battery');
    await admin('POST', '/api/admin/users', { username: 'vol1', password: 'volunteer-pass-1' });
    await admin('POST', '/api/admin/users', { username: 'vol2', password: 'volunteer-pass-2' });
    const vol1 = await w.loginAs('vol1', 'volunteer-pass-1');
    const vol2 = await w.loginAs('vol2', 'volunteer-pass-2');

    assert.equal((await admin('PUT', '/api/admin/config', { min: 1, max: 100 })).status, 200);
    assert.equal((await vol1('POST', '/api/verify', { token: '101', meal: 'B' })).json.status, 'invalid');

    const race = [];
    for (let i = 0; i < 20; i++) {
      race.push(vol1('POST', '/api/verify', { token: '007', meal: 'B' }));
      race.push(vol2('POST', '/api/verify', { token: '7', meal: 'B' }));
    }
    const statuses = (await Promise.all(race)).map((r) => r.json.status);
    assert.equal(statuses.filter((s) => s === 'ok').length, 1);
    assert.equal(statuses.filter((s) => s === 'used').length, 39);

    const sum = (await admin('GET', '/api/admin/summary')).json;
    assert.equal(sum.counts.B, 1);
    assert.equal(sum.duplicatesBlocked, 39);
    assert.equal(sum.left.B, 99);

    const csv = await admin('GET', '/api/admin/export.csv');
    assert.equal(csv.status, 200);
    assert.match(csv.text, /^token,date,meal,time,verified_by\r\n"7",/);

    const backup = await admin('GET', '/api/admin/backup');
    assert.equal(backup.status, 200);
    assert.match(backup.text, /INSERT INTO users/);
    assert.match(backup.text, /INSERT INTO served/);

    // Verify generated SQL backup restores cleanly into a fresh D1 database
    const w2 = await bootWorker();
    try {
      await applySql(w2.env.DB, backup.text);
      const admin2 = await w2.loginAs('admin', 'correct-horse-battery');
      const restoredSum = (await admin2('GET', '/api/admin/summary')).json;
      assert.equal(restoredSum.counts.B, 1);
    } finally {
      await w2.close();
    }

    // Undo and user deactivation
    const recs = (await admin('GET', '/api/admin/records')).json;
    assert.equal(recs.total, 1);
    assert.equal((await admin('DELETE', `/api/admin/records/${recs.rows[0].id}`)).status, 200);
    assert.equal((await admin('GET', '/api/admin/records')).json.total, 0);

    const users = (await admin('GET', '/api/admin/users')).json.users;
    const v1 = users.find((u) => u.username === 'vol1');
    assert.equal((await admin('PATCH', `/api/admin/users/${v1.id}`, { active: false })).status, 200);
    assert.equal((await vol1('GET', '/api/state')).status, 401);

    // Rate limit per CF-Connecting-IP
    for (let i = 0; i < 3; i++) {
      assert.equal((await w.call('POST', '/api/login', { username: 'admin', password: 'bad' }, { 'CF-Connecting-IP': '203.0.113.9' })).status, 401);
    }
    assert.equal((await w.call('POST', '/api/login', { username: 'admin', password: 'correct-horse-battery' }, { 'CF-Connecting-IP': '203.0.113.9' })).status, 429);

    // Scheduled cleanup runs cleanly
    await w.mod.default.scheduled({}, w.env);
  } finally {
    await w.close();
  }
});

test('worker: ADMIN_PASSWORD_RESET runs once per password change and requires 10+ chars', async () => {
  const wMissing = await bootWorker({ ADMIN_PASSWORD: 'short' });
  try {
    const r = await wMissing.call('POST', '/api/login', { username: 'admin', password: 'short' });
    assert.equal(r.status, 503);
  } finally {
    await wMissing.close();
  }

  const w = await bootWorker({ ADMIN_PASSWORD: 'first-long-password', ADMIN_PASSWORD_RESET: 'true' });
  try {
    const admin = await w.loginAs('admin', 'first-long-password');
    assert.equal((await admin('GET', '/api/state')).status, 200);
    // Second login with reset still 'true' must NOT kill existing session
    await w.loginAs('admin', 'first-long-password');
    assert.equal((await admin('GET', '/api/state')).status, 200);

    // Changing ADMIN_PASSWORD while ADMIN_PASSWORD_RESET=true resets once and revokes prior session
    w.env.ADMIN_PASSWORD = 'second-long-password';
    const admin2 = await w.loginAs('admin', 'second-long-password');
    assert.equal((await admin('GET', '/api/state')).status, 401);
    assert.equal((await admin2('GET', '/api/state')).status, 200);
    // Subsequent login keeps admin2 alive
    await w.loginAs('admin', 'second-long-password');
    assert.equal((await admin2('GET', '/api/state')).status, 200);
  } finally {
    await w.close();
  }
});

test('worker: auto-initializes schema on empty unmigrated D1 database', async () => {
  const w = await bootWorker({}, { skipMigration: true });
  try {
    assert.equal((await w.call('GET', '/api/state', undefined, { Cookie: 'sid=stale-cookie' })).status, 401);
    const admin = await w.loginAs('admin', 'correct-horse-battery');
    assert.equal((await admin('POST', '/api/verify', { token: '12', meal: 'L' })).json.status, 'ok');
    assert.equal((await admin('GET', '/api/admin/summary')).json.counts.L, 1);
    await w.mod.default.scheduled({}, w.env);
  } finally {
    await w.close();
  }
});
