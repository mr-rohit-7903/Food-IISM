'use strict';

const fs = require('fs');
const path = require('path');
const { loadConfig } = require('./config');
const { openDb } = require('./db');
const { createStore } = require('./store');
const { createApp } = require('./app');

const config = loadConfig();
const db = openDb(path.join(config.dataDir, 'food-token.db'));
const store = createStore(db, { tz: config.tz, sessionHours: config.sessionHours });

try { new Intl.DateTimeFormat('en-CA', { timeZone: config.tz }); }
catch { console.error(`APP_TIMEZONE "${config.tz}" is not a valid IANA time zone (example: Asia/Kolkata).`); process.exit(1); }

// ---- first-run admin account ----
if (!store.hasAdmin() || config.adminPasswordReset) {
  if (config.adminPassword.length < 10) {
    console.error('Set ADMIN_PASSWORD (at least 10 characters) in your .env file before first start.');
    process.exit(1);
  }
  const r = store.ensureAdmin(config.adminUsername, config.adminPassword, config.adminPasswordReset);
  console.log(`[init] admin "${config.adminUsername}" ${r}`);
  if (config.adminPasswordReset) console.log('[init] Remember to set ADMIN_PASSWORD_RESET=false again.');
}

const app = createApp({ store, db, config });
const server = app.listen(config.port, () => {
  console.log(`[ready] listening on :${config.port}, time zone ${config.tz}, today is ${store.t.dayKey(Date.now())}`);
});
server.keepAliveTimeout = 65000;

// ---- periodic jobs ----
const backupDir = path.join(config.dataDir, 'backups');
async function backup() {
  try {
    fs.mkdirSync(backupDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    await db.backup(path.join(backupDir, `food-token-${stamp}.db`));
    const files = fs.readdirSync(backupDir).filter((f) => f.endsWith('.db')).sort();
    for (const f of files.slice(0, Math.max(0, files.length - config.backupKeep))) fs.unlinkSync(path.join(backupDir, f));
  } catch (e) { console.error('[backup] failed:', e.message); }
}
const timers = [setInterval(() => store.pruneSessions(), 60 * 60 * 1000)];
if (config.backupEveryHours > 0) {
  setTimeout(backup, 5000).unref();
  timers.push(setInterval(backup, config.backupEveryHours * 3600 * 1000));
}

// ---- graceful shutdown ----
let stopping = false;
function shutdown(sig) {
  if (stopping) return;
  stopping = true;
  console.log(`[shutdown] ${sig}`);
  timers.forEach(clearInterval);
  server.close(() => { try { db.close(); } catch { /* ignore */ } process.exit(0); });
  setTimeout(() => process.exit(1), 10000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
