'use strict';
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS posts (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  title         TEXT NOT NULL,
  source_url    TEXT,
  body_markdown TEXT NOT NULL,
  created_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS variants (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  post_id       INTEGER NOT NULL REFERENCES posts(id),
  platform      TEXT NOT NULL,
  text          TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'draft'
                CHECK (status IN ('draft','approved','rejected','published')),
  review_note   TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);

-- Durable job store: one row per (variant, slot). The idempotency key is UNIQUE.
CREATE TABLE IF NOT EXISTS schedules (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  variant_id      INTEGER NOT NULL REFERENCES variants(id),
  slot_at         TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  status          TEXT NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending','claimed','done','failed','needs_review','cancelled')),
  run_at          TEXT NOT NULL,
  attempts        INTEGER NOT NULL DEFAULT 0,
  claimed_by      TEXT,
  lease_until     TEXT,
  last_error      TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  UNIQUE (variant_id, slot_at)
);

-- Written right BEFORE the adapter is called. If it survives a crash, the outcome is unknown.
CREATE TABLE IF NOT EXISTS publish_intents (
  idempotency_key TEXT PRIMARY KEY,
  schedule_id     INTEGER NOT NULL REFERENCES schedules(id),
  adapter         TEXT NOT NULL,
  started_at      TEXT NOT NULL
);

-- The ledger: one slot = one post, enforced by the UNIQUE key.
CREATE TABLE IF NOT EXISTS deliveries (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  idempotency_key TEXT NOT NULL UNIQUE,
  schedule_id     INTEGER NOT NULL REFERENCES schedules(id),
  adapter         TEXT NOT NULL,
  external_id     TEXT,
  external_url    TEXT,
  created_at      TEXT NOT NULL
);

-- Publish history: every attempt, with its result.
CREATE TABLE IF NOT EXISTS publish_attempts (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  schedule_id     INTEGER NOT NULL REFERENCES schedules(id),
  idempotency_key TEXT NOT NULL,
  adapter         TEXT NOT NULL,
  worker_id       TEXT,
  result          TEXT NOT NULL,
  external_url    TEXT,
  detail          TEXT,
  created_at      TEXT NOT NULL
);

-- Store used by mock adapters (what they WOULD have posted).
CREATE TABLE IF NOT EXISTS mock_posts (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  adapter         TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  text            TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  UNIQUE (adapter, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_schedules_due ON schedules(status, run_at);
CREATE INDEX IF NOT EXISTS idx_attempts_schedule ON publish_attempts(schedule_id);
`;

function openDb(dbPath) {
  if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  // db.transaction(fn)() runs fn atomically (BEGIN IMMEDIATE takes the write lock up front).
  db.transaction = (fn) => (...args) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn(...args);
      db.exec('COMMIT');
      return result;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  };
  return db;
}

const now = () => new Date().toISOString();

module.exports = { openDb, now };
