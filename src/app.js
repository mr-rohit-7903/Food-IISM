'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const { MEALS, MEAL_NAMES, isValidDay, validateConfig } = require('./util');

const COOKIE = 'sid';

function readCookie(req, name) {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

function csvCell(v) {
  let s = String(v == null ? '' : v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // neutralise spreadsheet formula injection
  return '"' + s.replace(/"/g, '""') + '"';
}

function createApp({ store, db, config, logger = console }) {
  const app = express();
  app.disable('x-powered-by');
  if (config.trustProxy) app.set('trust proxy', config.trustProxy);

  app.use(helmet({
    contentSecurityPolicy: {
      useDefaults: true,
      directives: {
        'default-src': ["'self'"],
        'script-src': ["'self'"],
        'style-src': ["'self'"],
        'img-src': ["'self'", 'data:'],
        'connect-src': ["'self'"],
        'frame-ancestors': ["'none'"],
        'form-action': ["'self'"],
        'upgrade-insecure-requests': null, // keep working when served over plain http on a LAN
      },
    },
    hsts: config.cookieSecure,
    crossOriginOpenerPolicy: config.cookieSecure ? { policy: 'same-origin' } : false,
    originAgentCluster: false,
  }));

  app.get('/healthz', (req, res) => {
    try { db.prepare('SELECT 1').get(); res.type('text').send('ok'); }
    catch { res.status(503).type('text').send('db error'); }
  });

  app.use('/api', (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  app.use(express.json({ limit: '20kb' }));

  // CSRF defence in depth (cookie is also SameSite=Strict): same-origin writes only.
  app.use('/api', (req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD') return next();
    const origin = req.headers.origin;
    if (origin) {
      let host = '';
      try { host = new URL(origin).host; } catch { /* invalid */ }
      if (host !== req.headers.host) return res.status(403).json({ error: 'Cross-site request blocked.' });
    }
    next();
  });

  const setCookie = (res, token) => res.cookie(COOKIE, token, {
    httpOnly: true, sameSite: 'strict', secure: config.cookieSecure,
    maxAge: config.sessionHours * 3600 * 1000, path: '/',
  });

  const auth = (req, res, next) => {
    const sid = readCookie(req, COOKIE);
    const user = store.sessionUser(sid);
    if (!user) return res.status(401).json({ error: 'Please sign in.' });
    req.user = user; req.sid = sid;
    next();
  };
  const adminOnly = (req, res, next) =>
    req.user.role === 'admin' ? next() : res.status(403).json({ error: 'Admins only.' });

  // ---------- auth ----------
  const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, limit: config.loginLimit || 20,
    standardHeaders: true, legacyHeaders: false, skipSuccessfulRequests: true,
    message: { error: 'Too many failed attempts. Try again in a few minutes.' },
  });

  app.post('/api/login', loginLimiter, (req, res) => {
    const { username, password } = req.body || {};
    const r = store.login(username, password);
    if (!r) return res.status(401).json({ error: 'Wrong username or password.' });
    setCookie(res, r.token);
    res.json({ user: { username: r.user.username, role: r.user.role } });
  });

  app.post('/api/logout', auth, (req, res) => {
    store.logout(req.sid);
    res.clearCookie(COOKIE, { path: '/' });
    res.json({ ok: true });
  });

  app.post('/api/me/password', auth, (req, res) => {
    const { current, next } = req.body || {};
    if (!store.verifyOwnPassword(req.user.id, current)) return res.status(400).json({ error: 'Current password is wrong.' });
    const r = store.changePassword(req.user.id, next);
    if (r.error) return res.status(400).json(r);
    store.killSessions(req.user.id);
    const again = store.login(req.user.username, next);
    setCookie(res, again.token);
    res.json({ ok: true });
  });

  // ---------- volunteers + admin ----------
  app.get('/api/state', auth, (req, res) => res.json(store.stateFor(req.user)));

  app.post('/api/verify', auth, (req, res) => {
    const { token, meal } = req.body || {};
    const r = store.verify({ userId: req.user.id, token, meal });
    res.json({ ...r, mealName: MEAL_NAMES[r.meal] });
  });

  // ---------- admin only ----------
  const admin = express.Router();
  admin.use(auth, adminOnly);

  admin.get('/config', (req, res) => res.json(store.getConfig()));
  admin.put('/config', (req, res) => {
    const v = validateConfig(req.body);
    if (v.error) return res.status(400).json(v);
    res.json(store.setConfig(v.value));
  });

  admin.get('/summary', (req, res) => {
    const day = isValidDay(req.query.date) ? req.query.date : store.t.dayKey(Date.now());
    res.json({ ...store.summary(day), tz: store.t.tz });
  });

  admin.get('/records', (req, res) => {
    const day = isValidDay(req.query.date) ? req.query.date : undefined;
    const meal = MEALS.includes(req.query.meal) ? req.query.meal : undefined;
    res.json(store.records({
      day, meal, search: String(req.query.q || ''),
      limit: parseInt(req.query.limit, 10) || 30, offset: parseInt(req.query.offset, 10) || 0,
    }));
  });

  admin.delete('/records/:id', (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || !store.deleteServed(id)) return res.status(404).json({ error: 'Record not found.' });
    res.json({ ok: true });
  });

  admin.get('/users', (req, res) => res.json({ users: store.listUsers().map((u) => ({ ...u, active: !!u.active })) }));
  admin.post('/users', (req, res) => {
    const { username, password, role } = req.body || {};
    const r = store.createUser(String(username || '').trim(), password, role || 'volunteer');
    if (r.error) return res.status(400).json(r);
    res.status(201).json({ ok: true });
  });
  admin.patch('/users/:id', (req, res) => {
    const id = parseInt(req.params.id, 10);
    const u = Number.isInteger(id) ? store.getUser(id) : null;
    if (!u) return res.status(404).json({ error: 'User not found.' });
    const { password, active } = req.body || {};
    if (typeof password === 'string') {
      const r = store.changePassword(id, password);
      if (r.error) return res.status(400).json(r);
      store.killSessions(id);
      if (id === req.user.id) { const again = store.login(u.username, password); setCookie(res, again.token); }
    }
    if (typeof active === 'boolean') {
      if (id === req.user.id && !active) return res.status(400).json({ error: 'You cannot deactivate yourself.' });
      const r = store.setUserActive(id, active);
      if (r.error) return res.status(400).json(r);
    }
    res.json({ ok: true });
  });

  admin.get('/export.csv', (req, res) => {
    const time = new Intl.DateTimeFormat('en-GB', {
      timeZone: store.t.tz, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    });
    res.set({
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="served-tokens-${store.t.dayKey(Date.now())}.csv"`,
    });
    res.write('token,date,meal,time,verified_by\r\n');
    for (const r of store.exportRows()) {
      res.write([r.token, r.day, MEAL_NAMES[r.meal], time.format(new Date(r.at)), r.by || ''].map(csvCell).join(',') + '\r\n');
    }
    res.end();
  });

  admin.get('/backup', async (req, res, next) => {
    const file = path.join(os.tmpdir(), `backup-${Date.now()}.db`);
    try {
      await db.backup(file);
      res.download(file, `food-token-${store.t.dayKey(Date.now())}.db`, () => fs.unlink(file, () => {}));
    } catch (e) { fs.unlink(file, () => {}); next(e); }
  });

  app.use('/api/admin', admin);
  app.use('/api', (req, res) => res.status(404).json({ error: 'Not found.' }));

  // ---------- static front end ----------
  const pub = path.join(__dirname, '..', 'public');
  app.use(express.static(pub, {
    maxAge: '1h',
    setHeaders: (res, file) => { if (file.endsWith('.html')) res.set('Cache-Control', 'no-cache'); },
  }));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Bad request.' });
    logger.error('[error]', err);
    res.status(500).json({ error: 'Server error. Please try again.' });
  });

  return app;
}

module.exports = { createApp };
