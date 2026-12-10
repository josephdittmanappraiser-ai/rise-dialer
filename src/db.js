// SQLite database (built into Node 22). On Railway, mount a volume and the file survives deploys.
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const config = require('./config');

fs.mkdirSync(config.dataDir, { recursive: true });
const db = new DatabaseSync(path.join(config.dataDir, 'dialer.db'));
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');

db.exec(`
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  email TEXT UNIQUE COLLATE NOCASE,            -- blank = tracked-only teammate with no login
  password_hash TEXT,
  role TEXT NOT NULL DEFAULT 'agent',          -- admin | agent
  identity TEXT NOT NULL UNIQUE,               -- Twilio client identity for the browser phone
  default_number_id INTEGER,                   -- caller ID used for this user's outbound calls/texts
  cell_phone TEXT,                             -- used for click-to-call and as a ring fallback
  ring_cell INTEGER NOT NULL DEFAULT 0,        -- also ring their cell on inbound calls
  status TEXT NOT NULL DEFAULT 'available',    -- available | away
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS phone_numbers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  number TEXT NOT NULL UNIQUE,
  friendly_name TEXT,
  twilio_sid TEXT,
  inbound_mode TEXT NOT NULL DEFAULT 'ring_all', -- user | ring_all | ai
  assigned_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  ai_agent_id INTEGER,                           -- answers when mode = ai, or after hours / no answer
  ai_on_no_answer INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS contacts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT,
  phone TEXT NOT NULL UNIQUE,
  email TEXT,
  company TEXT,
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS ai_agents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  greeting TEXT,
  instructions TEXT NOT NULL,
  voice TEXT,
  transfer_number TEXT,          -- E.164 number, or blank = ring the team in the browser
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  call_sid TEXT UNIQUE,
  direction TEXT NOT NULL,        -- inbound | outbound
  kind TEXT NOT NULL DEFAULT 'human', -- human | ai | click_to_call
  from_number TEXT,
  to_number TEXT,
  our_number TEXT,
  other_number TEXT,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  ai_agent_id INTEGER,
  ai_context TEXT,                -- extra instructions for this one AI call (who, why, goal)
  status TEXT,
  duration INTEGER,
  recording_sid TEXT,
  recording_url TEXT,
  voicemail INTEGER NOT NULL DEFAULT 0,
  transcript TEXT,                -- JSON array of {role, text}
  summary TEXT,
  outcome TEXT,
  notes TEXT,
  started_at TEXT NOT NULL DEFAULT (datetime('now')),
  ended_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_calls_other ON calls(other_number);
CREATE INDEX IF NOT EXISTS idx_calls_started ON calls(started_at);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sid TEXT UNIQUE,
  direction TEXT NOT NULL,        -- inbound | outbound
  our_number TEXT NOT NULL,
  other_number TEXT NOT NULL,
  body TEXT,
  media TEXT,                     -- JSON array of media URLs
  status TEXT,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  sent_by TEXT,                   -- name of person / 'Claude' / 'AI agent'
  is_read INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(other_number, our_number, created_at);
`);

// ---- migrations for databases created by earlier versions ---------------
function addColumn(table, column, ddl) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (!cols.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
}
// Ring groups: ring several teammates (and optionally their cells / extra numbers) at once.
addColumn('phone_numbers', 'ring_group_enabled', 'INTEGER NOT NULL DEFAULT 0');
addColumn('phone_numbers', 'ring_group_user_ids', "TEXT NOT NULL DEFAULT '[]'");
addColumn('phone_numbers', 'ring_group_cells', 'INTEGER NOT NULL DEFAULT 0');
addColumn('phone_numbers', 'ring_group_extra', "TEXT NOT NULL DEFAULT '[]'");
// AI scheduling calls: a structured result per call, a do-not-call flag, and a per-agent business name.
addColumn('calls', 'result', 'TEXT');                                  // JSON from the record_result tool
addColumn('contacts', 'do_not_call', 'INTEGER NOT NULL DEFAULT 0');
addColumn('contacts', 'do_not_call_at', 'TEXT');
addColumn('ai_agents', 'business_name', 'TEXT');                       // who the agent says it calls for
// Call forwarding / tracking numbers (CallRail-style): a number that forwards every call to another
// phone, while the app records, transcribes and logs it under a tracking source (e.g. "Google Ads").
addColumn('phone_numbers', 'forward_to', 'TEXT');                      // E.164 number calls are sent to
addColumn('phone_numbers', 'tracking_source', 'TEXT');                 // label shown on every call, e.g. "Google Ads"
addColumn('phone_numbers', 'forward_whisper', 'INTEGER NOT NULL DEFAULT 1');    // tell the person answering where the call came from
addColumn('phone_numbers', 'forward_screen', 'INTEGER NOT NULL DEFAULT 0');     // they must press 1 (so their voicemail can't take it)
addColumn('phone_numbers', 'forward_disclosure', 'INTEGER NOT NULL DEFAULT 1'); // caller hears "this call may be recorded"
addColumn('calls', 'tracking_source', 'TEXT');
addColumn('calls', 'forwarded_to', 'TEXT');
db.exec(`
CREATE TABLE IF NOT EXISTS call_transcript_parts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  call_id INTEGER NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
  seq INTEGER,
  role TEXT NOT NULL,             -- caller | team
  text TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_transcript_parts_call ON call_transcript_parts(call_id);
`);

// Teammates don't need an email: someone added only so their calls are tracked gets no login.
// Older databases required email + password, so rebuild the users table once (data is kept).
const emailCol = db.prepare('PRAGMA table_info(users)').all().find((c) => c.name === 'email');
if (emailCol && emailCol.notnull) {
  const cols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name).join(', ');
  db.exec('PRAGMA foreign_keys = OFF');
  try {
    db.exec('BEGIN');
    db.exec(`
      CREATE TABLE users_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        email TEXT UNIQUE COLLATE NOCASE,
        password_hash TEXT,
        role TEXT NOT NULL DEFAULT 'agent',
        identity TEXT NOT NULL UNIQUE,
        default_number_id INTEGER,
        cell_phone TEXT,
        ring_cell INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'available',
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      INSERT INTO users_new (${cols}) SELECT ${cols} FROM users;
      DROP TABLE users;
      ALTER TABLE users_new RENAME TO users;
    `);
    db.exec('COMMIT');
    console.log('[db] Users can now be added without an email (tracked-only teammates)');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}
// Team ringing places one call per phone ("leg"). The first person to take it wins (taken_leg);
// when nobody does, taken_leg = 'none' so a late press of 1 can't grab a call that already moved on.
addColumn('calls', 'taken_leg', 'TEXT');
db.exec(`
CREATE TABLE IF NOT EXISTS call_legs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  call_id INTEGER NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
  sid TEXT,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  target TEXT NOT NULL,           -- client:identity or a phone number
  kind TEXT NOT NULL,             -- app | cell | extra
  status TEXT NOT NULL DEFAULT 'queued',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_call_legs_call ON call_legs(call_id);
`);
// One phone (usually a teammate's cell) can be dialed first in line when a number rings the team.
addColumn('phone_numbers', 'ring_first', 'TEXT');
// A tracking number can forward to a teammate's cell, so its calls are logged under them.
addColumn('phone_numbers', 'forward_user_id', 'INTEGER REFERENCES users(id) ON DELETE SET NULL');

// New-lead alerts and auto-reply texts (see src/leads.js).
addColumn('phone_numbers', 'lead_alerts', 'INTEGER NOT NULL DEFAULT 1');      // text an alert when a new lead calls/texts
addColumn('phone_numbers', 'lead_alert_to', "TEXT NOT NULL DEFAULT '[]'");    // phones to alert; empty = admins' cells
addColumn('phone_numbers', 'auto_reply', 'INTEGER NOT NULL DEFAULT 0');       // text new leads back once
addColumn('phone_numbers', 'auto_reply_text', 'TEXT');
addColumn('calls', 'new_lead', 'INTEGER NOT NULL DEFAULT 0');              // first-ever call from this phone

// Team calls ring people's cell phones, not just the app. Turned on once for every
// existing number (each number can still switch it off); new numbers start with it on.
if (!db.prepare("SELECT 1 FROM settings WHERE key = 'ring_cells_default_v1'").get()) {
  db.exec('UPDATE phone_numbers SET ring_group_cells = 1');
  db.prepare("INSERT INTO settings (key, value) VALUES ('ring_cells_default_v1', '1')").run();
}

// ---- tiny helpers -------------------------------------------------------
const stmtCache = new Map();
function prep(sql) {
  let s = stmtCache.get(sql);
  if (!s) { s = db.prepare(sql); stmtCache.set(sql, s); }
  return s;
}
const all = (sql, ...p) => prep(sql).all(...p);
const get = (sql, ...p) => prep(sql).get(...p);
const run = (sql, ...p) => prep(sql).run(...p);

function getSetting(key) {
  const row = get('SELECT value FROM settings WHERE key = ?', key);
  return row ? row.value : null;
}
function setSetting(key, value) {
  run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, value);
}

// Build an UPDATE from an object of allowed columns.
function update(table, id, fields, allowed) {
  const keys = Object.keys(fields).filter((k) => allowed.includes(k) && fields[k] !== undefined);
  if (!keys.length) return;
  const sql = `UPDATE ${table} SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`;
  db.prepare(sql).run(...keys.map((k) => fields[k]), id);
}

module.exports = { db, all, get, run, getSetting, setSetting, update };
