'use strict';

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { openDb } = require('../src/db');
const { createStore } = require('../src/store');
const { createApp } = require('../src/app');
const { normToken, validateConfig } = require('../src/util');

function boot() {
  const db = openDb(':memory:');
  const store = createStore(db, { tz: 'Asia/Kolkata' });
  store.ensureAdmin('admin', 'correct-horse-battery', false);
  store.createUser('vol1', 'volunteer-pass-1', 'volunteer');
  store.createUser('vol2', 'volunteer-pass-2', 'volunteer');
  const quiet = { error() {}, log() {} };
  const app = createApp({ store, db, config: { cookieSecure: false, sessionHours: 1, trustProxy: false, loginLimit: 1000 }, logger: quiet });
  return new Promise((resolve) => {
    const server = http.createServer(app).listen(0, () => resolve({ db, store, server, base: `http://127.0.0.1:${server.address().port}` }));
  });
}

async function client(base, username, password) {
  let cookie = '';
  const call = async (method, path, body) => {
    const res = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const sc = res.headers.get('set-cookie');
    if (sc) cookie = sc.split(';')[0];
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch { /* csv etc */ }
    return { status: res.status, json, text };
  };
  if (username) {
    const r = await call('POST', '/api/login', { username, password });
    assert.equal(r.status, 200, 'login should work');
  }
  return call.bind(null) && Object.assign(call, { raw: () => cookie });
}

test('token normalisation', () => {
  assert.equal(normToken(' 007 '), '7');
  assert.equal(normToken('ab-12'), 'AB-12');
  assert.equal(normToken('1 2/3'), '123');
  assert.equal(normToken(''), '');
});

test('config validation', () => {
  assert.ok(validateConfig({ min: 1, max: 500 }).value);
  assert.ok(validateConfig({ min: 10, max: 5 }).error);
  assert.ok(validateConfig({ min: 1 }).error);
  assert.ok(validateConfig({ from: '2026-12-20', to: '2026-12-19' }).error);
  assert.ok(validateConfig({ from: 'nope' }).error);
  assert.deepEqual(validateConfig({ meals: { L: false } }).value.meals, { B: true, L: false, D: true });
});

test('auth: needs login, wrong password rejected, volunteers cannot use admin API', async () => {
  const { server, base } = await boot();
  try {
    const anon = await client(base);
    assert.equal((await anon('GET', '/api/state')).status, 401);
    assert.equal((await anon('POST', '/api/verify', { token: '1', meal: 'L' })).status, 401);
    assert.equal((await anon('POST', '/api/login', { username: 'admin', password: 'wrong-password' })).status, 401);

    const vol = await client(base, 'vol1', 'volunteer-pass-1');
    assert.equal((await vol('GET', '/api/state')).status, 200);
    assert.equal((await vol('GET', '/api/admin/summary')).status, 403);
    assert.equal((await vol('PUT', '/api/admin/config', { min: 1, max: 5 })).status, 403);
    assert.equal((await vol('GET', '/api/admin/export.csv')).status, 403);
  } finally { server.close(); }
});

test('verify: once per meal per day, different meals allowed, normalised tokens match', async () => {
  const { server, base } = await boot();
  try {
    const vol = await client(base, 'vol1', 'volunteer-pass-1');
    const a = (await vol('POST', '/api/verify', { token: '128', meal: 'L' })).json;
    assert.equal(a.ok, true);
    const b = (await vol('POST', '/api/verify', { token: '0128', meal: 'L' })).json;
    assert.equal(b.ok, false); assert.equal(b.status, 'used');
    const c = (await vol('POST', '/api/verify', { token: '128', meal: 'D' })).json;
    assert.equal(c.ok, true, 'same token, different meal is fine');
    const d = (await vol('POST', '/api/verify', { token: '128', meal: 'D' })).json;
    assert.equal(d.status, 'used');
    assert.equal((await vol('POST', '/api/verify', { token: '5', meal: 'X' })).json.status, 'bad_meal');
    assert.equal((await vol('POST', '/api/verify', { token: '', meal: 'L' })).json.status, 'bad_token');

    const st = (await vol('GET', '/api/state')).json;
    assert.deepEqual(st.counts, { B: 0, L: 1, D: 1 });
    assert.equal(st.total, 2);
    assert.equal(st.recent[0].by, undefined, 'volunteers do not see who served');
  } finally { server.close(); }
});

test('double-spend: 40 parallel checks of one token from two volunteers -> exactly one success', async () => {
  const { server, base, db } = await boot();
  try {
    const v1 = await client(base, 'vol1', 'volunteer-pass-1');
    const v2 = await client(base, 'vol2', 'volunteer-pass-2');
    const calls = [];
    for (let i = 0; i < 20; i++) {
      calls.push(v1('POST', '/api/verify', { token: '77', meal: 'B' }));
      calls.push(v2('POST', '/api/verify', { token: '77', meal: 'B' }));
    }
    const results = (await Promise.all(calls)).map((r) => r.json.status);
    assert.equal(results.filter((s) => s === 'ok').length, 1);
    assert.equal(results.filter((s) => s === 'used').length, 39);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM served').get().c, 1);
  } finally { server.close(); }
});

test('admin settings: range, paused counter, closed meal, event dates', async () => {
  const { server, base } = await boot();
  try {
    const admin = await client(base, 'admin', 'correct-horse-battery');
    const vol = await client(base, 'vol1', 'volunteer-pass-1');

    assert.equal((await admin('PUT', '/api/admin/config', { min: 10, max: 20 })).status, 200);
    assert.equal((await vol('POST', '/api/verify', { token: '9', meal: 'L' })).json.status, 'invalid');
    assert.equal((await vol('POST', '/api/verify', { token: '21', meal: 'L' })).json.status, 'invalid');
    assert.equal((await vol('POST', '/api/verify', { token: 'ABC', meal: 'L' })).json.status, 'invalid');
    assert.equal((await vol('POST', '/api/verify', { token: '15', meal: 'L' })).json.status, 'ok');

    await admin('PUT', '/api/admin/config', { min: 10, max: 20, meals: { L: false } });
    assert.equal((await vol('POST', '/api/verify', { token: '16', meal: 'L' })).json.status, 'meal_closed');
    assert.equal((await vol('POST', '/api/verify', { token: '16', meal: 'D' })).json.status, 'ok');

    await admin('PUT', '/api/admin/config', { open: false });
    assert.equal((await vol('POST', '/api/verify', { token: '17', meal: 'D' })).json.status, 'closed');

    await admin('PUT', '/api/admin/config', { from: '2999-01-01' });
    assert.equal((await vol('POST', '/api/verify', { token: '17', meal: 'D' })).json.status, 'not_started');
    await admin('PUT', '/api/admin/config', { to: '2000-01-01' });
    assert.equal((await vol('POST', '/api/verify', { token: '17', meal: 'D' })).json.status, 'ended');

    assert.equal((await admin('PUT', '/api/admin/config', { min: 5, max: 1 })).status, 400);
  } finally { server.close(); }
});

test('admin dashboard, records, undo, csv, users', async () => {
  const { server, base } = await boot();
  try {
    const admin = await client(base, 'admin', 'correct-horse-battery');
    const vol = await client(base, 'vol1', 'volunteer-pass-1');
    await admin('PUT', '/api/admin/config', { min: 1, max: 100 });
    for (const [tk, m] of [['1', 'B'], ['2', 'B'], ['1', 'L'], ['=cmd', 'L']]) await vol('POST', '/api/verify', { token: tk, meal: m });
    await vol('POST', '/api/verify', { token: '1', meal: 'B' }); // duplicate attempt

    const s = (await admin('GET', '/api/admin/summary')).json;
    assert.equal(s.counts.B, 2);
    assert.equal(s.counts.L, 1);
    assert.equal(s.meals, 3);
    assert.equal(s.people, 2);
    assert.equal(s.left.B, 98);
    assert.equal(s.duplicatesBlocked, 1);
    assert.equal(s.hours.A.reduce((x, y) => x + y, 0), 3);
    assert.equal(s.days.length, 7);

    const recs = (await admin('GET', '/api/admin/records?meal=B')).json;
    assert.equal(recs.total, 2);
    assert.equal(recs.rows[0].by, 'vol1');
    assert.equal((await admin('GET', '/api/admin/records?q=2')).json.total, 1);

    const id = recs.rows[0].id;
    assert.equal((await admin('DELETE', `/api/admin/records/${id}`)).status, 200);
    assert.equal((await admin('DELETE', `/api/admin/records/${id}`)).status, 404);
    assert.equal((await vol('DELETE', `/api/admin/records/${id}`)).status, 403);

    const csv = (await admin('GET', '/api/admin/export.csv')).text;
    assert.match(csv, /^token,date,meal,time,verified_by/);
    assert.ok(csv.split('\r\n').length >= 3);

    assert.equal((await admin('POST', '/api/admin/users', { username: 'vol3', password: 'short' })).status, 400);
    assert.equal((await admin('POST', '/api/admin/users', { username: 'vol3', password: 'long-enough-pass' })).status, 201);
    assert.equal((await admin('POST', '/api/admin/users', { username: 'VOL3', password: 'long-enough-pass' })).status, 400, 'case-insensitive duplicate');
    const users = (await admin('GET', '/api/admin/users')).json.users;
    const v3 = users.find((u) => u.username === 'vol3');
    assert.equal((await admin('PATCH', `/api/admin/users/${v3.id}`, { active: false })).status, 200);
    const loginAgain = await fetch(base + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'vol3', password: 'long-enough-pass' }) });
    assert.equal(loginAgain.status, 401, 'deactivated user cannot log in');
    const me = users.find((u) => u.username === 'admin');
    assert.equal((await admin('PATCH', `/api/admin/users/${me.id}`, { active: false })).status, 400);
  } finally { server.close(); }
});

test('deactivating a volunteer kills their live session; cross-origin writes blocked', async () => {
  const { server, base } = await boot();
  try {
    const admin = await client(base, 'admin', 'correct-horse-battery');
    const vol = await client(base, 'vol2', 'volunteer-pass-2');
    assert.equal((await vol('GET', '/api/state')).status, 200);
    const users = (await admin('GET', '/api/admin/users')).json.users;
    const v = users.find((u) => u.username === 'vol2');
    await admin('PATCH', `/api/admin/users/${v.id}`, { active: false });
    assert.equal((await vol('GET', '/api/state')).status, 401);

    const res = await fetch(base + '/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: JSON.stringify({ username: 'admin', password: 'correct-horse-battery' }),
    });
    assert.equal(res.status, 403);
  } finally { server.close(); }
});

test('health check and static page', async () => {
  const { server, base } = await boot();
  try {
    assert.equal((await fetch(base + '/healthz')).status, 200);
    const csp = (await fetch(base + '/healthz')).headers.get('content-security-policy');
    assert.match(csp, /script-src 'self'/);
    assert.doesNotMatch(csp, /upgrade-insecure-requests/);
  } finally { server.close(); }
});
