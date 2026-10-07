-- D1 schema for signups. Run once: wrangler d1 execute deloan-signups --remote --file=schema.sql
CREATE TABLE IF NOT EXISTS signups (
  email      TEXT PRIMARY KEY,
  x          TEXT NOT NULL DEFAULT '',
  address    TEXT NOT NULL DEFAULT '',
  interests  TEXT NOT NULL DEFAULT '[]',
  source     TEXT NOT NULL DEFAULT '',
  consent_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
