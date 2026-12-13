'use strict';

const MEALS = ['B', 'L', 'D'];
const MEAL_NAMES = { B: 'Breakfast', L: 'Lunch', D: 'Dinner' };
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const USERNAME_RE = /^[a-zA-Z0-9._-]{3,32}$/;

/** Normalise a token typed by a volunteer: "007" -> "7", " ab-12 " -> "AB-12". */
function normToken(raw) {
  let s = String(raw == null ? '' : raw)
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, '')
    .slice(0, 20);
  if (/^\d+$/.test(s)) s = String(parseInt(s, 10));
  return s;
}

function isValidDay(s) {
  if (typeof s !== 'string' || !DAY_RE.test(s)) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function addDays(day, n) {
  const d = new Date(day + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Date/time helpers pinned to one IANA time zone, so every phone agrees on "today". */
function timeHelpers(tz) {
  const dayFmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
  });
  const hourFmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz, hour: '2-digit', hourCycle: 'h23',
  });
  return {
    tz,
    dayKey: (ms) => dayFmt.format(new Date(ms)),
    hour: (ms) => parseInt(hourFmt.format(new Date(ms)), 10) % 24,
  };
}

function suggestMeal(hour) {
  return hour < 11 ? 'B' : hour < 16 ? 'L' : 'D';
}

const DEFAULT_CONFIG = Object.freeze({
  open: true,
  meals: { B: true, L: true, D: true },
  from: null,
  to: null,
  min: null,
  max: null,
});

function mergeConfig(stored) {
  const c = stored && typeof stored === 'object' ? stored : {};
  return {
    open: c.open !== false,
    meals: {
      B: !(c.meals && c.meals.B === false),
      L: !(c.meals && c.meals.L === false),
      D: !(c.meals && c.meals.D === false),
    },
    from: isValidDay(c.from) ? c.from : null,
    to: isValidDay(c.to) ? c.to : null,
    min: Number.isInteger(c.min) ? c.min : null,
    max: Number.isInteger(c.max) ? c.max : null,
  };
}

/** Validate an admin-submitted config. Returns { value } or { error }. */
function validateConfig(body) {
  if (!body || typeof body !== 'object') return { error: 'Invalid settings.' };
  const out = { open: body.open !== false, meals: {}, from: null, to: null, min: null, max: null };
  for (const m of MEALS) out.meals[m] = !(body.meals && body.meals[m] === false);

  for (const k of ['from', 'to']) {
    const v = body[k];
    if (v === null || v === undefined || v === '') continue;
    if (!isValidDay(v)) return { error: 'Dates must look like 2026-12-31.' };
    out[k] = v;
  }
  if (out.from && out.to && out.to < out.from) return { error: 'The last day must be on or after the first day.' };

  const hasMin = body.min !== null && body.min !== undefined && body.min !== '';
  const hasMax = body.max !== null && body.max !== undefined && body.max !== '';
  if (hasMin || hasMax) {
    const mn = Number(body.min), mx = Number(body.max);
    if (!hasMin || !hasMax || !Number.isInteger(mn) || !Number.isInteger(mx) || mn < 0 || mx < mn || mx > 1e9) {
      return { error: 'Enter whole numbers for both ends of the range (last token at least the first).' };
    }
    out.min = mn;
    out.max = mx;
  }
  return { value: out };
}

function inRange(cfg, token) {
  if (cfg.min === null || cfg.max === null) return true;
  if (!/^\d+$/.test(token)) return false;
  const n = parseInt(token, 10);
  return n >= cfg.min && n <= cfg.max;
}

function readCookie(header, name) {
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

function escapeLike(tok) {
  return '%' + tok.replace(/[\\%_]/g, '\\$&') + '%';
}

function countsFromDayRows(rows) {
  const counts = { B: 0, L: 0, D: 0 };
  const people = new Set();
  for (const r of rows) {
    counts[r.meal]++;
    people.add(r.token);
  }
  return { counts, total: counts.B + counts.L + counts.D, people: people.size };
}

function summarizeDay({ day, today, cfg, rows, daysRows, duplicatesBlocked, allTimeTotal, t }) {
  const counts = { B: 0, L: 0, D: 0 };
  const people = new Set();
  const usedInRange = { B: 0, L: 0, D: 0 };
  const hours = { A: Array(24).fill(0), B: Array(24).fill(0), L: Array(24).fill(0), D: Array(24).fill(0) };
  for (const r of rows) {
    counts[r.meal]++;
    people.add(r.token);
    if (inRange(cfg, r.token)) usedInRange[r.meal]++;
    const h = t.hour(r.at);
    hours.A[h]++;
    hours[r.meal][h]++;
  }
  const size = cfg.min !== null && cfg.max !== null ? cfg.max - cfg.min + 1 : null;
  const left = size === null ? null : {
    B: Math.max(0, size - usedInRange.B),
    L: Math.max(0, size - usedInRange.L),
    D: Math.max(0, size - usedInRange.D),
  };

  const perDay = {};
  for (const r of daysRows) {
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
    usedInRange, hours, days, duplicatesBlocked, allTimeTotal, config: cfg,
  };
}

module.exports = {
  MEALS, MEAL_NAMES, USERNAME_RE, normToken, isValidDay, addDays, timeHelpers, suggestMeal,
  DEFAULT_CONFIG, mergeConfig, validateConfig, inRange,
  readCookie, csvCell, escapeLike, countsFromDayRows, summarizeDay,
};
