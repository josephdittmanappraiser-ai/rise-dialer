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

// ---- CRM (Pipedrive-style pipeline for the locating business) -------------
db.exec(`
CREATE TABLE IF NOT EXISTS stages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  auto_text TEXT NOT NULL DEFAULT '',          -- texted automatically when a deal enters this stage
  followup_days REAL NOT NULL DEFAULT 0,       -- nudge every N days with no reply while in this stage (0 = off)
  followup_text TEXT NOT NULL DEFAULT '',
  max_followups INTEGER NOT NULL DEFAULT 3,
  is_won INTEGER NOT NULL DEFAULT 0,           -- deals here count as won (paid)
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS deals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT,
  phone TEXT,                                  -- E.164
  email TEXT,
  source TEXT NOT NULL DEFAULT 'Manual',       -- Instagram | Text | Manual | ...
  ig_conversation_id INTEGER,
  stage_id INTEGER REFERENCES stages(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'open',         -- open | won | lost
  lost_reason TEXT,
  owner TEXT,
  move_date TEXT, budget TEXT, bedrooms TEXT, area TEXT, notes TEXT,
  property_name TEXT, property_email TEXT, tour_at TEXT,
  unit_number TEXT, rent REAL, commission_rate REAL, move_in_date TEXT,
  invoice_number TEXT, invoice_amount REAL, invoice_sent_at TEXT, paid_at TEXT, collections_at TEXT,
  ai_on INTEGER NOT NULL DEFAULT 1,            -- AI answers their texts
  do_not_text INTEGER NOT NULL DEFAULT 0,
  stage_entered_at TEXT,
  followups_sent INTEGER NOT NULL DEFAULT 0,   -- follow-ups sent in the current stage
  last_inbound_at TEXT, last_outbound_at TEXT,
  unread INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_deals_phone_open ON deals(phone) WHERE phone IS NOT NULL AND status = 'open';

CREATE TABLE IF NOT EXISTS texts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  deal_id INTEGER REFERENCES deals(id) ON DELETE CASCADE,
  justcall_id TEXT UNIQUE,
  direction TEXT NOT NULL,                     -- in | out
  sent_by TEXT,                                -- contact | team | AI | automation | JustCall app
  body TEXT,
  contact_number TEXT,
  justcall_number TEXT,
  status TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_texts_deal ON texts(deal_id, id);

-- Automated texts wait here for business hours.
CREATE TABLE IF NOT EXISTS outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  deal_id INTEGER NOT NULL REFERENCES deals(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  sent_by TEXT NOT NULL,
  send_after TEXT NOT NULL,
  sent_at TEXT, error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS activities (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  deal_id INTEGER NOT NULL REFERENCES deals(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,                          -- stage | note | call | system
  text TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_activities_deal ON activities(deal_id, id);
`);

// ---- invoices (apartment locating commissions; separate from the appraisal/PA invoice app) ----
db.exec(`
CREATE TABLE IF NOT EXISTS invoices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  number TEXT NOT NULL UNIQUE,
  deal_id INTEGER REFERENCES deals(id) ON DELETE SET NULL,
  property_name TEXT, property_email TEXT, property_address TEXT,
  tenant_name TEXT, unit_number TEXT, move_in_date TEXT,
  rent REAL, commission_rate REAL, amount REAL NOT NULL DEFAULT 0,
  issue_date TEXT, due_date TEXT,
  status TEXT NOT NULL DEFAULT 'draft',        -- draft | sent | paid | collections | void
  sent_at TEXT, paid_at TEXT, collections_at TEXT,
  reminders_sent INTEGER NOT NULL DEFAULT 0, last_reminder_at TEXT,
  notes TEXT,
  public_token TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`);
{
  const cols = db.prepare('PRAGMA table_info(deals)').all().map((c) => c.name);
  if (!cols.includes('guest_card_sent_at')) db.exec('ALTER TABLE deals ADD COLUMN guest_card_sent_at TEXT');
}
