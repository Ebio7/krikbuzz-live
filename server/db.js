import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.join(__dirname, '..', 'data');
fs.mkdirSync(dataDir, { recursive: true });

const db = new DatabaseSync(path.join(dataDir, 'krikbuzz.db'));

db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'fan' CHECK (role IN ('fan','admin')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS matches (
  id TEXT PRIMARY KEY,
  match_number INTEGER NOT NULL,
  team1 TEXT NOT NULL,
  team2 TEXT NOT NULL,
  overs_per_innings INTEGER NOT NULL DEFAULT 20,
  status TEXT NOT NULL DEFAULT 'live',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS balls (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  match_id TEXT NOT NULL REFERENCES matches(id),
  match_number INTEGER NOT NULL,
  innings INTEGER NOT NULL,
  over_num INTEGER NOT NULL,
  ball_in_over INTEGER NOT NULL,
  batter TEXT NOT NULL,
  bowler TEXT NOT NULL,
  runs INTEGER NOT NULL DEFAULT 0,
  legal INTEGER NOT NULL DEFAULT 1,
  is_wicket INTEGER NOT NULL DEFAULT 0,
  extra TEXT,
  commentary TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_balls_match_seq ON balls(match_id, seq);

CREATE TABLE IF NOT EXISTS predictions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  match_id TEXT NOT NULL,
  match_number INTEGER NOT NULL,
  innings INTEGER NOT NULL,
  over_num INTEGER NOT NULL,
  bucket TEXT NOT NULL,
  points INTEGER NOT NULL DEFAULT 0,
  scored INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(user_id, match_id, match_number, innings, over_num)
);

CREATE TABLE IF NOT EXISTS chat (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  match_id TEXT NOT NULL,
  name TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_chat_match ON chat(match_id, id);

CREATE TABLE IF NOT EXISTS match_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`);

export function getState(key, fallback = null) {
  const row = db.prepare('SELECT value FROM match_state WHERE key = ?').get(key);
  return row ? JSON.parse(row.value) : fallback;
}

export function setState(key, value) {
  db.prepare(
    'INSERT INTO match_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(key, JSON.stringify(value));
}

export { db };
