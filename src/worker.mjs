import util from './util.js';
import d1Store from './d1-store.js';

const { MEALS, MEAL_NAMES, isValidDay, validateConfig, readCookie, csvCell } = util;
const { createD1Store } = d1Store;

const COOKIE = 'sid';
const MAX_BODY_BYTES = 20 * 1024;
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "form-action 'self'",
  "base-uri 'self'",
  "object-src 'none'",
].join('; ');

function intEnv(v, d) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : d;
}

function loadWorkerConfig(env, req, url) {
  const isHttps = url.protocol === 'https:' || req.headers.get('x-forwarded-proto') === 'https';
  const cookieSecure = env.COOKIE_SECURE === 'true' ? true : env.COOKIE_SECURE === 'false' ? false : isHttps;
  return {
    tz: env.APP_TIMEZONE || 'Asia/Kolkata',
    adminUsername: env.ADMIN_USERNAME || 'admin',
    adminPassword: env.ADMIN_PASSWORD || '',
    adminPasswordReset: env.ADMIN_PASSWORD_RESET === 'true',
    sessionHours: intEnv(env.SESSION_HOURS, 12),
    loginLimit: intEnv(env.LOGIN_LIMIT, 20),
    cookieSecure,
  };
}

function applySecurityHeaders(headers, { cookieSecure, isApi, assetPath }) {
  headers.set('Content-Security-Policy', CSP);
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('X-Frame-Options', 'DENY');
  headers.set('Referrer-Policy', 'no-referrer');
  if (cookieSecure) headers.set('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
  if (isApi) {
    headers.set('Cache-Control', 'no-store');
  } else if (assetPath === '/' || (assetPath && assetPath.endsWith('.html'))) {
    headers.set('Cache-Control', 'no-cache');
  } else if (assetPath) {
    headers.set('Cache-Control', 'public, max-age=3600');
  }
}

function jsonResponse(data, status, cfg, extraHeaders) {
  const headers = new Headers(extraHeaders || {});
  headers.set('Content-Type', 'application/json; charset=utf-8');
  applySecurityHeaders(headers, { cookieSecure: cfg.cookieSecure, isApi: true });
  return new Response(JSON.stringify(data), { status, headers });
}

function textResponse(text, status, cfg, contentType = 'text/plain; charset=utf-8', isApi = false) {
  const headers = new Headers({ 'Content-Type': contentType });
  applySecurityHeaders(headers, { cookieSecure: cfg.cookieSecure, isApi });
  return new Response(text, { status, headers });
}

function sessionCookieHeader(token, cfg, maxAgeSec) {
  return `${COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}${cfg.cookieSecure ? '; Secure' : ''}`;
}

async function readJsonBody(req) {
  const len = parseInt(req.headers.get('content-length') || '0', 10);
  if (len > MAX_BODY_BYTES) return { error: 'Request too large.', status: 413 };
  const raw = await req.text();
  if (new TextEncoder().encode(raw).length > MAX_BODY_BYTES) return { error: 'Request too large.', status: 413 };
  if (!raw) return { body: {} };
  try {
    const parsed = JSON.parse(raw);
    return { body: parsed && typeof parsed === 'object' ? parsed : {} };
  } catch {
    return { error: 'Bad request.', status: 400 };
  }
}

async function handleApi(req, url, env, cfg) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    const origin = req.headers.get('origin');
    if (origin) {
      let host = '';
      try { host = new URL(origin).host; } catch { /* invalid */ }
      if (host !== (req.headers.get('host') || url.host)) {
        return jsonResponse({ error: 'Cross-site request blocked.' }, 403, cfg);
      }
    }
  }

  try { new Intl.DateTimeFormat('en-CA', { timeZone: cfg.tz }); }
  catch { return jsonResponse({ error: `APP_TIMEZONE "${cfg.tz}" is not a valid IANA time zone.` }, 500, cfg); }

  const store = createD1Store(env.DB, { tz: cfg.tz, sessionHours: cfg.sessionHours, loginLimit: cfg.loginLimit });
  const p = url.pathname;
  const m = req.method;

  const parseBody = async () => {
    const r = await readJsonBody(req);
    if (r.error) return { res: jsonResponse({ error: r.error }, r.status, cfg) };
    return { body: r.body };
  };

  if (m === 'POST' && p === '/api/login') {
    await store.ensureSchema();
    await store.ensureBootstrapAdmin({
      username: cfg.adminUsername,
      password: cfg.adminPassword,
      reset: cfg.adminPasswordReset,
    });
    const ip = req.headers.get('cf-connecting-ip') || 'unknown';
    if (await store.isLoginBlocked(ip)) {
      return jsonResponse({ error: 'Too many failed attempts. Try again in a few minutes.' }, 429, cfg);
    }
    const { body, res } = await parseBody();
    if (res) return res;
    const r = await store.login(body.username, body.password);
    if (!r) {
      await store.recordFailedLogin(ip);
      return jsonResponse({ error: 'Wrong username or password.' }, 401, cfg);
    }
    return jsonResponse(
      { user: { username: r.user.username, role: r.user.role } },
      200,
      cfg,
      { 'Set-Cookie': sessionCookieHeader(r.token, cfg, cfg.sessionHours * 3600) }
    );
  }

  const sid = readCookie(req.headers.get('cookie'), COOKIE);
  const user = await store.sessionUser(sid);
  if (!user) return jsonResponse({ error: 'Please sign in.' }, 401, cfg);

  if (m === 'POST' && p === '/api/logout') {
    await store.logout(sid);
    return jsonResponse({ ok: true }, 200, cfg, { 'Set-Cookie': sessionCookieHeader('', cfg, 0) });
  }

  if (m === 'POST' && p === '/api/me/password') {
    const { body, res } = await parseBody();
    if (res) return res;
    if (!(await store.verifyOwnPassword(user.id, body.current))) {
      return jsonResponse({ error: 'Current password is wrong.' }, 400, cfg);
    }
    const r = await store.changePassword(user.id, body.next);
    if (r.error) return jsonResponse(r, 400, cfg);
    await store.killSessions(user.id);
    const again = await store.login(user.username, body.next);
    return jsonResponse({ ok: true }, 200, cfg, {
      'Set-Cookie': sessionCookieHeader(again.token, cfg, cfg.sessionHours * 3600),
    });
  }

  if (m === 'GET' && p === '/api/state') {
    return jsonResponse(await store.stateFor(user), 200, cfg);
  }

  if (m === 'POST' && p === '/api/verify') {
    const { body, res } = await parseBody();
    if (res) return res;
    const r = await store.verify({ userId: user.id, token: body.token, meal: body.meal });
    return jsonResponse({ ...r, mealName: MEAL_NAMES[r.meal] }, 200, cfg);
  }

  // ---------- admin routes ----------
  if (p === '/api/admin' || p.startsWith('/api/admin/')) {
    if (user.role !== 'admin') return jsonResponse({ error: 'Admins only.' }, 403, cfg);

    if (m === 'GET' && p === '/api/admin/config') {
      return jsonResponse(await store.getConfig(), 200, cfg);
    }
    if (m === 'PUT' && p === '/api/admin/config') {
      const { body, res } = await parseBody();
      if (res) return res;
      const v = validateConfig(body);
      if (v.error) return jsonResponse(v, 400, cfg);
      return jsonResponse(await store.setConfig(v.value), 200, cfg);
    }

    if (m === 'GET' && p === '/api/admin/summary') {
      const qDate = url.searchParams.get('date');
      const day = isValidDay(qDate) ? qDate : store.t.dayKey(Date.now());
      return jsonResponse({ ...(await store.summary(day)), tz: store.t.tz }, 200, cfg);
    }

    if (m === 'GET' && p === '/api/admin/records') {
      const qDate = url.searchParams.get('date');
      const qMeal = url.searchParams.get('meal');
      const day = isValidDay(qDate) ? qDate : undefined;
      const meal = MEALS.includes(qMeal) ? qMeal : undefined;
      return jsonResponse(await store.records({
        day,
        meal,
        search: String(url.searchParams.get('q') || ''),
        limit: parseInt(url.searchParams.get('limit'), 10) || 30,
        offset: parseInt(url.searchParams.get('offset'), 10) || 0,
      }), 200, cfg);
    }

    const delMatch = m === 'DELETE' && p.match(/^\/api\/admin\/records\/([^/]+)$/);
    if (delMatch) {
      const id = parseInt(delMatch[1], 10);
      if (!Number.isInteger(id) || !(await store.deleteServed(id))) {
        return jsonResponse({ error: 'Record not found.' }, 404, cfg);
      }
      return jsonResponse({ ok: true }, 200, cfg);
    }

    if (m === 'GET' && p === '/api/admin/users') {
      const users = await store.listUsers();
      return jsonResponse({ users: users.map((u) => ({ ...u, active: !!u.active })) }, 200, cfg);
    }

    if (m === 'POST' && p === '/api/admin/users') {
      const { body, res } = await parseBody();
      if (res) return res;
      const r = await store.createUser(String(body.username || '').trim(), body.password, body.role || 'volunteer');
      if (r.error) return jsonResponse(r, 400, cfg);
      return jsonResponse({ ok: true }, 201, cfg);
    }

    const patchMatch = m === 'PATCH' && p.match(/^\/api\/admin\/users\/([^/]+)$/);
    if (patchMatch) {
      const id = parseInt(patchMatch[1], 10);
      const u = Number.isInteger(id) ? await store.getUser(id) : null;
      if (!u) return jsonResponse({ error: 'User not found.' }, 404, cfg);
      const { body, res } = await parseBody();
      if (res) return res;
      const { password, active } = body;
      let setCookie = null;
      if (typeof password === 'string') {
        const r = await store.changePassword(id, password);
        if (r.error) return jsonResponse(r, 400, cfg);
        await store.killSessions(id);
        if (id === user.id) {
          const again = await store.login(u.username, password);
          setCookie = sessionCookieHeader(again.token, cfg, cfg.sessionHours * 3600);
        }
      }
      if (typeof active === 'boolean') {
        if (id === user.id && !active) return jsonResponse({ error: 'You cannot deactivate yourself.' }, 400, cfg);
        const r = await store.setUserActive(id, active);
        if (r.error) return jsonResponse(r, 400, cfg);
      }
      return jsonResponse({ ok: true }, 200, cfg, setCookie ? { 'Set-Cookie': setCookie } : undefined);
    }

    if (m === 'GET' && p === '/api/admin/export.csv') {
      const time = new Intl.DateTimeFormat('en-GB', {
        timeZone: store.t.tz, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
      });
      const rows = await store.exportRows();
      const lines = ['token,date,meal,time,verified_by'];
      for (const r of rows) {
        lines.push([r.token, r.day, MEAL_NAMES[r.meal], time.format(new Date(r.at)), r.by || ''].map(csvCell).join(','));
      }
      const headers = new Headers({
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="served-tokens-${store.t.dayKey(Date.now())}.csv"`,
      });
      applySecurityHeaders(headers, { cookieSecure: cfg.cookieSecure, isApi: true });
      return new Response(lines.join('\r\n') + '\r\n', { status: 200, headers });
    }

    if (m === 'GET' && p === '/api/admin/backup') {
      const sql = await store.sqlBackup();
      const headers = new Headers({
        'Content-Type': 'application/sql; charset=utf-8',
        'Content-Disposition': `attachment; filename="food-token-${store.t.dayKey(Date.now())}.sql"`,
      });
      applySecurityHeaders(headers, { cookieSecure: cfg.cookieSecure, isApi: true });
      return new Response(sql, { status: 200, headers });
    }
  }

  return jsonResponse({ error: 'Not found.' }, 404, cfg);
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const cfg = loadWorkerConfig(env, req, url);

    try {
      if (req.method === 'GET' && url.pathname === '/healthz') {
        try {
          await env.DB.prepare('SELECT 1').first();
          return textResponse('ok', 200, cfg);
        } catch {
          return textResponse('db error', 503, cfg);
        }
      }

      if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
        return await handleApi(req, url, env, cfg);
      }

      if (!env.ASSETS) return textResponse('Not found.', 404, cfg);
      const assetRes = await env.ASSETS.fetch(req);
      const headers = new Headers(assetRes.headers);
      applySecurityHeaders(headers, { cookieSecure: cfg.cookieSecure, isApi: false, assetPath: url.pathname });
      return new Response(assetRes.body, {
        status: assetRes.status,
        statusText: assetRes.statusText,
        headers,
      });
    } catch (err) {
      if (err && err.status === 503) return jsonResponse({ error: err.message }, 503, cfg);
      console.error(JSON.stringify({
        message: 'worker error',
        error: err instanceof Error ? err.message : String(err),
        path: url.pathname,
      }));
      return jsonResponse({ error: 'Server error. Please try again.' }, 500, cfg);
    }
  },

  async scheduled(controller, env) {
    const tz = env.APP_TIMEZONE || 'Asia/Kolkata';
    const store = createD1Store(env.DB, { tz });
    await store.ensureSchema();
    await store.pruneExpired();
  },
};
