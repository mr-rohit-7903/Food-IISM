'use strict';

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  username    TEXT NOT NULL UNIQUE COLLATE NOCASE,
  pass_hash   TEXT NOT NULL,
  role        TEXT NOT NULL CHECK (role IN ('admin','volunteer')),
  active      INTEGER NOT NULL DEFAULT 1,
  created_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id          TEXT PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL
);

-- One row per meal actually served. The UNIQUE constraint is what makes
-- "one token, once per meal per day" impossible to bypass, even with many
-- phones hitting the server at the same instant.
CREATE TABLE IF NOT EXISTS served (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  token    TEXT NOT NULL,
  day      TEXT NOT NULL,
  meal     TEXT NOT NULL CHECK (meal IN ('B','L','D')),
  at       INTEGER NOT NULL,
  user_id  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  UNIQUE (token, day, meal)
);
CREATE INDEX IF NOT EXISTS idx_served_day_meal ON served(day, meal);
CREATE INDEX IF NOT EXISTS idx_served_at ON served(at);

-- Audit log of verification attempts (ok / used / invalid).
CREATE TABLE IF NOT EXISTS attempts (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  at       INTEGER NOT NULL,
  user_id  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  token    TEXT NOT NULL,
  day      TEXT NOT NULL,
  meal     TEXT NOT NULL,
  result   TEXT NOT NULL CHECK (result IN ('ok','used','invalid'))
);
CREATE INDEX IF NOT EXISTS idx_attempts_day ON attempts(day, result);
`;

function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  db.exec(SCHEMA);
  return db;
}

module.exports = { openDb };
