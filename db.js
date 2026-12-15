import { DatabaseSync } from 'node:sqlite';

const db = new DatabaseSync(process.env.DB_PATH || './data.db');

db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS businesses (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  slug          TEXT NOT NULL UNIQUE,
  name          TEXT NOT NULL,
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  phone         TEXT,
  open_hour     INTEGER NOT NULL DEFAULT 9,
  close_hour    INTEGER NOT NULL DEFAULT 18,
  days_open     TEXT NOT NULL DEFAULT '1,2,3,4,5,6',
  deposit_pct   INTEGER NOT NULL DEFAULT 30,
  channels      TEXT NOT NULL DEFAULT 'both',
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sessions (
  token       TEXT PRIMARY KEY,
  business_id INTEGER NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS services (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  business_id  INTEGER NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  duration_min INTEGER NOT NULL,
  price_kobo   INTEGER NOT NULL,
  active       INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS bookings (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  business_id   INTEGER NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  service_id    INTEGER NOT NULL REFERENCES services(id),
  client_name   TEXT NOT NULL,
  client_phone  TEXT NOT NULL,
  client_email  TEXT,
  start_at      TEXT NOT NULL,   -- local Nigeria time, 'YYYY-MM-DDTHH:MM'
  end_at        TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'pending', -- pending | confirmed | cancelled
  reference     TEXT NOT NULL UNIQUE,
  deposit_kobo  INTEGER NOT NULL DEFAULT 0,
  reminded_24h  INTEGER NOT NULL DEFAULT 0,
  reminded_2h   INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_bookings_biz_start ON bookings(business_id, start_at);

CREATE TABLE IF NOT EXISTS messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  booking_id INTEGER,
  channel    TEXT NOT NULL,
  to_phone   TEXT NOT NULL,
  body       TEXT NOT NULL,
  status     TEXT NOT NULL,      -- sent | failed | dry-run
  detail     TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`);

export default db;
