// SQLite (built into Node 22). On Railway the file lives on the mounted volume, so it survives deploys.
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const config = require('./config');

fs.mkdirSync(config.dataDir, { recursive: true });
const db = new DatabaseSync(path.join(config.dataDir, 'instagram.db'));
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');

db.exec(`
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);

CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, expires_at TEXT NOT NULL);

-- Keyword workflows: a comment or DM containing a keyword gets the set reply, then the AI takes over.
CREATE TABLE IF NOT EXISTS rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  keywords TEXT NOT NULL DEFAULT '[]',     -- JSON array, matched as whole words, any case
  on_comments INTEGER NOT NULL DEFAULT 1,  -- trigger on comments on posts/reels
  on_dms INTEGER NOT NULL DEFAULT 1,       -- trigger when someone DMs the keyword
  media_ids TEXT NOT NULL DEFAULT '[]',    -- JSON array; empty = every post
  comment_replies TEXT NOT NULL DEFAULT '[]', -- JSON array of public replies (one picked at random); empty = none
  dm_text TEXT NOT NULL DEFAULT '',        -- first DM sent
  ai_context TEXT NOT NULL DEFAULT '',     -- what the AI should know about this post / listing
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS conversations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ig_user_id TEXT NOT NULL UNIQUE,
  username TEXT,
  name TEXT,
  mode TEXT NOT NULL DEFAULT 'bot',        -- bot | human | closed
  rule_id INTEGER REFERENCES rules(id) ON DELETE SET NULL,
  last_inbound_at TEXT,
  last_outbound_at TEXT,
  followup_sent INTEGER NOT NULL DEFAULT 0,
  unread INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  mid TEXT UNIQUE,
  direction TEXT NOT NULL,                 -- in | out
  sent_by TEXT NOT NULL,                   -- user | bot | keyword | follow-up | team | team (Instagram app)
  text TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id, id);

CREATE TABLE IF NOT EXISTS comments (
  comment_id TEXT PRIMARY KEY,
  ig_user_id TEXT,
  username TEXT,
  media_id TEXT,
  text TEXT,
  rule_id INTEGER,
  result TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS leads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id INTEGER NOT NULL UNIQUE REFERENCES conversations(id) ON DELETE CASCADE,
  name TEXT, phone TEXT, email TEXT, move_date TEXT, budget TEXT, bedrooms TEXT, area TEXT, notes TEXT,
  qualified INTEGER NOT NULL DEFAULT 0,
  pipedrive_ref TEXT,                      -- e.g. "deal:123" or "lead:uuid"
  pipedrive_error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`);

const cache = new Map();
const prep = (sql) => { let s = cache.get(sql); if (!s) { s = db.prepare(sql); cache.set(sql, s); } return s; };
const all = (sql, ...p) => prep(sql).all(...p);
const get = (sql, ...p) => prep(sql).get(...p);
const run = (sql, ...p) => prep(sql).run(...p);

function getSetting(key, dflt = null) {
  const r = get('SELECT value FROM settings WHERE key = ?', key);
  return r ? r.value : dflt;
}
function setSetting(key, value) {
  run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, value == null ? null : String(value));
}

module.exports = { db, all, get, run, getSetting, setSetting };
