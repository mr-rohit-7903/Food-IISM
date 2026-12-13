'use strict';

function int(v, d) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : d;
}

function trustProxy(v) {
  if (v === undefined || v === '' || v === 'false') return false;
  if (v === 'true') return 1;
  if (/^\d+$/.test(v)) return parseInt(v, 10);
  return v; // e.g. "loopback", "uniquelocal" or a CIDR list
}

function loadConfig(env = process.env) {
  return {
    port: int(env.PORT, 3000),
    dataDir: env.DATA_DIR || '/data',
    tz: env.APP_TIMEZONE || env.TZ || 'Asia/Kolkata',
    adminUsername: env.ADMIN_USERNAME || 'admin',
    adminPassword: env.ADMIN_PASSWORD || '',
    adminPasswordReset: env.ADMIN_PASSWORD_RESET === 'true',
    cookieSecure: env.COOKIE_SECURE === 'true',
    sessionHours: int(env.SESSION_HOURS, 12),
    trustProxy: trustProxy(env.TRUST_PROXY),
    backupKeep: int(env.BACKUP_KEEP, 14),
    backupEveryHours: int(env.BACKUP_EVERY_HOURS, 6),
  };
}

module.exports = { loadConfig };
