// AI control center: master switches, flags, usage/cost tracking and performance stats.
// Flags cover four things: a lead needs a person, a lead is waiting on us too long,
// tours and guest cards that aren't done, and AI messages that break the rules.
// Everything here is plain rules and costs nothing to run.
const config = require('./config');
const { db, all, get, run, getSetting, setSetting } = require('./db');

db.exec(`
CREATE TABLE IF NOT EXISTS ai_flags (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,                      -- needs_person | waiting | ig_waiting | tour | guest_card | tour_passed | mistake
  severity TEXT NOT NULL DEFAULT 'medium', -- high | medium | low
  channel TEXT,                            -- text | instagram
  deal_id INTEGER REFERENCES deals(id) ON DELETE CASCADE,
  conversation_id INTEGER REFERENCES conversations(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  detail TEXT,
  quote TEXT,                              -- the AI message a mistake flag is about
  rule TEXT,                               -- which mistake check fired
  auto_key TEXT UNIQUE,                    -- one flag per situation; a cleared flag is not raised again
  created_at TEXT NOT NULL,
  resolved_at TEXT, resolved_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_ai_flags_open ON ai_flags(resolved_at, kind);
CREATE INDEX IF NOT EXISTS idx_ai_flags_created ON ai_flags(created_at);

CREATE TABLE IF NOT EXISTS ai_usage (
  day TEXT NOT NULL,                       -- Central date, YYYY-MM-DD
  channel TEXT NOT NULL,                   -- text | instagram
  model TEXT NOT NULL,
  calls INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, channel, model)
);
`);
{
  const cols = db.prepare('PRAGMA table_info(deals)').all().map((c) => c.name);
  if (!cols.includes('tour_confirmed_at')) db.exec('ALTER TABLE deals ADD COLUMN tour_confirmed_at TEXT');
}

const now = () => new Date().toISOString();
const ms = (iso) => { const t = Date.parse(iso || ''); return Number.isNaN(t) ? null : t; };
let notify = async () => {};
const setNotifier = (fn) => { notify = fn; };

// ---- master switches --------------------------------------------------------
function switches() {
  return {
    text: getSetting('ai_master_text', '1') !== '0',
    instagram: getSetting('ai_master_instagram', '1') !== '0',
    text_changed_at: getSetting('ai_master_text_changed_at'),
    instagram_changed_at: getSetting('ai_master_instagram_changed_at'),
  };
}
function setSwitch(channel, on) {
  if (!['text', 'instagram'].includes(channel)) throw new Error('Channel must be text or instagram');
  setSetting(`ai_master_${channel}`, on ? '1' : '0');
  setSetting(`ai_master_${channel}_changed_at`, now());
  return switches();
}

// ---- settings ----------------------------------------------------------------
const DEFAULT_PRICES = {
  // Dollars per million tokens (Claude API list prices; edit on the AI page if they change).
  'claude-haiku-5-5': { input: 0.10, output: 0.50 },
  'claude-sonnet-5-5': { input: 2, output: 10 },
};
function settings() {
  let prices = {};
  try { prices = JSON.parse(getSetting('ai_prices') || '{}'); } catch { prices = {}; }
  return {
    waiting_minutes: Number(getSetting('ai_waiting_minutes', '60')) || 60,
    prices: { ...DEFAULT_PRICES, ...prices },
    models: { text: config.crm.smsModel, instagram: config.ai.model },
  };
}
function saveSettings(b = {}) {
  if (b.waiting_minutes !== undefined) setSetting('ai_waiting_minutes', Math.max(5, Math.min(24 * 60, Number(b.waiting_minutes) || 60)));
  if (b.prices && typeof b.prices === 'object') {
    const clean = {};
    for (const [model, p] of Object.entries(b.prices)) {
      if (!p) continue;
      clean[String(model)] = { input: Math.max(0, Number(p.input) || 0), output: Math.max(0, Number(p.output) || 0) };
    }
    setSetting('ai_prices', JSON.stringify(clean));
  }
  return settings();
}

// ---- usage & cost -------------------------------------------------------------
const dayKey = (d = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: config.timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);

function recordUsage(channel, model, usage) {
  if (!usage) return;
  const input = (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0);
  const output = usage.output_tokens || 0;
  try {
    run(`INSERT INTO ai_usage (day, channel, model, calls, input_tokens, output_tokens) VALUES (?, ?, ?, 1, ?, ?)
      ON CONFLICT(day, channel, model) DO UPDATE SET calls = calls + 1, input_tokens = input_tokens + excluded.input_tokens, output_tokens = output_tokens + excluded.output_tokens`,
    dayKey(), channel, String(model || 'unknown'), input, output);
  } catch (e) { console.warn('[ai-usage]', e.message); }
}
function costOf(row, prices) {
  const p = prices[row.model];
  if (!p) return null;
  return (row.input_tokens * p.input + row.output_tokens * p.output) / 1e6;
}

// ---- flags --------------------------------------------------------------------
function addFlag(f) {
  const r = run(`INSERT OR IGNORE INTO ai_flags (kind, severity, channel, deal_id, conversation_id, title, detail, quote, rule, auto_key, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  f.kind, f.severity || 'medium', f.channel || null, f.deal_id || null, f.conversation_id || null, f.title,
  f.detail || null, f.quote || null, f.rule || null, f.auto_key || null, f.created_at || now());
  return r.changes ? Number(r.lastInsertRowid) : null;
}
function resolveFlag(id, by = 'team') {
  run('UPDATE ai_flags SET resolved_at = ?, resolved_by = ? WHERE id = ? AND resolved_at IS NULL', now(), by, id);
  return get('SELECT * FROM ai_flags WHERE id = ?', id);
}
const link = (f) => (f.deal_id ? `${config.publicUrl}/#d${f.deal_id}` : f.conversation_id ? `${config.publicUrl}/#c${f.conversation_id}` : `${config.publicUrl}/#ai`);

// The AI handed a lead to the team (text or Instagram).
function flagHandoff({ channel, dealId, conversationId, reason }) {
  return addFlag({
    kind: 'needs_person', severity: 'high', channel, deal_id: dealId, conversation_id: conversationId,
    title: 'Needs a person', detail: reason || 'The AI handed this lead to the team',
    auto_key: `handoff:${channel}:${dealId || conversationId}:${Date.now()}`,
  });
}

// ---- AI mistake checks --------------------------------------------------------
const WORD_NUM = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twelve: 12 };
const num = (s) => (/^\d+$/.test(s) ? Number(s) : WORD_NUM[String(s).toLowerCase()] || null);
const dollars = (text) => [...String(text || '').matchAll(/\$\s?(\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?/g)].map((m) => Number(m[1].replace(/,/g, '')));
const numbersIn = (text) => new Set([...String(text || '').replace(/(\d),(\d{3})/g, '$1$2').matchAll(/\d+(?:\.\d+)?/g)].map((m) => Number(m[0])));
function specials(text) {
  const t = String(text || '').replace(/\b\d+\s*(?:–|-|to|or)\s*\d+\s*(?:months?|weeks?)\b/gi, ' '); // ranges like "2–3 months free" are the general offer
  const out = [];
  for (const m of t.matchAll(/\b(\d+|one|two|three|four|five|six|seven|eight|nine|ten|twelve)\s*(?:full\s+)?(months?|weeks?)\s*(?:of\s+)?(?:free|off|rent free)\b/gi)) {
    const n = num(m[1]);
    if (n) out.push({ n, unit: m[2].toLowerCase().startsWith('m') ? 'month' : 'week', raw: m[0] });
  }
  return out;
}
function specialIn(sp, text) {
  const t = String(text || '').toLowerCase();
  const words = Object.entries(WORD_NUM).filter(([, v]) => v === sp.n).map(([w]) => w);
  return [String(sp.n), ...words].some((n) => new RegExp(`\\b${n}\\s*(?:full\\s+)?${sp.unit}s?\\b`).test(t));
}

// Returns the problems in one AI message. lookups = what the property list returned for this reply;
// context = what the renter said and what we already know (their own budget isn't a made-up price).
function checkReply(text, { channel = 'text', lookups = [], context = '' } = {}) {
  const t = String(text || '');
  const problems = [];
  const add = (rule, severity, title, detail) => problems.push({ rule, severity, title, detail });
  if (!t.trim()) return problems;

  if (/\b(i'?m|i am)\s+(not\s+(a\s+)?(bot|robot|ai|machine)|an?\s+(real|actual)\s+(person|human)|human)\b/i.test(t) || /\bnot\s+an?\s+(bot|ai)\b/i.test(t)) {
    add('human_claim', 'high', 'Said it was a person', 'If asked, it must say it is Rise’s virtual assistant.');
  }

  const sentences = t.split(/(?<=[.!?])\s+|\n+/);
  const CASH = String.raw`(?:cash\s*-?\s*back|cashback|cash|rebate|gift\s*card)`;
  const mentionsCash = new RegExp(String.raw`\b${CASH}\b`, 'i').test(t);
  // Dollar amounts tied to the cash offer: "$300 cash back", "cash back of up to $500", "a $250 gift card".
  const cashAmounts = new Set([
    ...[...t.matchAll(new RegExp(String.raw`\$\s?(\d{1,3}(?:,\d{3})+|\d+)\s*(?:in\s+)?${CASH}`, 'gi'))].map((m) => Number(m[1].replace(/,/g, ''))),
    ...[...t.matchAll(new RegExp(String.raw`${CASH}\s*(?:of\s+|worth\s+|is\s+|:\s*)?(?:up\s+to\s+|upto\s+)?\$\s?(\d{1,3}(?:,\d{3})+|\d+)`, 'gi'))].map((m) => Number(m[1].replace(/,/g, ''))),
  ]);
  if (mentionsCash && /cash\s*-?\s*back|cashback|rebate|gift\s*card|\$\s?\d[\d,]*\s*cash/i.test(t)) {
    const wrongAmount = [...cashAmounts].filter((n) => n !== 500);
    if (wrongAmount.length) add('cash_amount', 'high', 'Promised a different cash-back amount', `Said $${wrongAmount[0]}. The offer is up to $500.`);
    else if (!/up\s*to\s+\$?\s?500/i.test(t)) add('cash_fixed', 'high', 'Cash back not worded “up to $500”', 'It must never sound like a fixed amount.');
    else if (!/depending\s+on/i.test(t)) add('cash_wording', 'medium', 'Offer missing “depending on the place they pick”', 'Use the exact offer wording.');
  }

  const contextNums = numbersIn(context);
  const pool = lookups.join('\n');
  const poolNums = numbersIn(pool);
  const prices = dollars(t).filter((n) => n >= 300 && !cashAmounts.has(n) && n !== 500 && !contextNums.has(n));
  if (prices.length) {
    if (channel === 'instagram') add('ig_price', 'high', 'Quoted a price on Instagram', `Said $${prices[0].toLocaleString()}. Pricing goes out by text, from the property list.`);
    else if (!lookups.length) add('price_unchecked', 'high', 'Quoted a price without checking the property list', `Said $${prices[0].toLocaleString()}.`);
    else {
      const missing = prices.filter((n) => !poolNums.has(n));
      if (missing.length) add('price_not_listed', 'high', 'Price not in the property list', `Said $${missing.map((n) => n.toLocaleString()).join(', $')}.`);
    }
  }
  const sps = specials(t).filter((sp) => !specialIn(sp, context));
  if (sps.length) {
    if (channel === 'instagram') add('ig_special', 'medium', 'Quoted a special on Instagram', `Said “${sps[0].raw}”. Specials go out by text.`);
    else if (!lookups.length) add('special_unchecked', 'high', 'Quoted a special without checking the property list', `Said “${sps[0].raw}”.`);
    else {
      const missing = sps.filter((sp) => !specialIn(sp, pool));
      if (missing.length) add('special_not_listed', 'high', 'Special not in the property list', `Said “${missing[0].raw}”.`);
    }
  }

  if (/\b(tour|appointment|showing)\s+(is\s+)?(all\s+)?confirmed\b|\bconfirmed\s+(your|the)\s+(tour|appointment|showing)\b/i.test(t)) {
    add('tour_confirmed', 'medium', 'Told them the tour is confirmed', 'The team confirms tours with the property first.');
  }

  const isList = /(^|\n)\s*\d+[.)]\s/.test(t);
  const limit = channel === 'instagram' ? 500 : isList ? 700 : 400;
  const sentenceCount = sentences.filter((s) => s.trim()).length;
  if (t.length > limit) add('too_long', 'low', 'Message too long', `${t.length} characters. Keep texts to 1–3 short sentences.`);
  else if (!isList && sentenceCount > 4) add('too_long', 'low', 'Too many sentences', `${sentenceCount} sentences. Keep it to 1–3.`);
  if (/\*\*|__|(^|\n)\s*#{1,3}\s|(^|\n)\s*[-•*]\s/.test(t)) add('formatting', 'low', 'Formatting symbols in a text', 'Bullets, bold or headings show up as raw symbols on a phone.');
  return problems;
}

// Check one AI message and raise a flag per problem. High-severity mistakes alert Slack.
async function reviewReply({ channel, dealId, conversationId, messageId, text, lookups, context, who }) {
  const problems = checkReply(text, { channel, lookups: lookups || [], context });
  const ids = [];
  for (const p of problems) {
    const id = addFlag({
      kind: 'mistake', severity: p.severity, channel, deal_id: dealId, conversation_id: conversationId,
      title: p.title, detail: p.detail, quote: String(text).slice(0, 1000), rule: p.rule,
      auto_key: `mistake:${channel}:${messageId || `${dealId || conversationId}:${Date.now()}`}:${p.rule}`,
    });
    if (id) ids.push(id);
    if (id && p.severity === 'high') {
      await notify(`:warning: *AI mistake* (${channel === 'instagram' ? 'Instagram' : 'text'}) with ${who || 'a lead'}: ${p.title}. ${p.detail || ''}\n> ${String(text).slice(0, 200).replace(/\n/g, ' ')}\n${link({ deal_id: dealId, conversation_id: conversationId })}`);
    }
  }
  return ids;
}

// ---- tour time ------------------------------------------------------------------
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
function centralOffsetMinutes(utcMs) {
  const name = new Intl.DateTimeFormat('en-US', { timeZone: config.timezone, timeZoneName: 'shortOffset' }).formatToParts(new Date(utcMs)).find((p) => p.type === 'timeZoneName');
  const m = /GMT([+-]\d+)(?::(\d+))?/.exec(name ? name.value : '');
  return m ? Number(m[1]) * 60 + Math.sign(Number(m[1])) * Number(m[2] || 0) : -360;
}
// Best effort: "Sat Dec 19, 2 PM", "12/19 2:30pm", "2026-12-19T14:00". Returns ms or null.
function parseTourAt(s, ref = Date.now()) {
  const str = String(s || '').trim();
  if (!str) return null;
  if (/^\d{4}-\d{2}-\d{2}T/.test(str)) return ms(str);
  let month; let day; let year;
  const named = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?/i.exec(str);
  const numeric = /\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/.exec(str);
  if (named) { month = MONTHS.indexOf(named[1].slice(0, 3).toLowerCase()); day = Number(named[2]); year = named[3] && Number(named[3]); }
  else if (numeric) { month = Number(numeric[1]) - 1; day = Number(numeric[2]); year = numeric[3] && Number(numeric[3].length === 2 ? `20${numeric[3]}` : numeric[3]); }
  else return null;
  let hour = 12; let minute = 0;
  const time = /\b(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)/i.exec(str.replace(named ? named[0] : numeric[0], ' '));
  if (time) { hour = Number(time[1]) % 12 + (/p/i.test(time[3]) ? 12 : 0); minute = Number(time[2] || 0); }
  const refYear = Number(dayKey(new Date(ref)).slice(0, 4));
  const build = (y) => { const guess = Date.UTC(y, month, day, hour, minute); return guess - centralOffsetMinutes(guess) * 60e3; };
  if (year) return build(year);
  let t = build(refYear);
  if (t < ref - 200 * 86400e3) t = build(refYear + 1); // "Jan 3" said in December
  return t;
}

// ---- scan: raise and clear the situation flags -----------------------------------
const AUTO_KINDS = ['waiting', 'ig_waiting', 'tour', 'guest_card', 'tour_passed'];
const tourStage = () => get("SELECT * FROM stages WHERE lower(name) LIKE '%tour scheduled%' ORDER BY position LIMIT 1");
const hours = (n) => (n < 1 ? `${Math.max(1, Math.round(n * 60))} min` : n < 48 ? `${Math.round(n * 10) / 10} h` : `${Math.round(n / 24)} days`);

async function scan({ mailReady = true, autoGuestCard = true } = {}) {
  const cfg = settings();
  const sw = switches();
  const t = Date.now();
  const wantMs = cfg.waiting_minutes * 60e3;
  const desired = [];

  // Leads who texted and haven't heard back.
  for (const d of all(`SELECT d.*, (SELECT body FROM texts x WHERE x.deal_id = d.id AND x.direction = 'in' ORDER BY x.id DESC LIMIT 1) AS last_in
    FROM deals d WHERE d.status = 'open' AND d.do_not_text = 0 AND d.last_inbound_at IS NOT NULL AND d.last_inbound_at > COALESCE(d.last_outbound_at, '')`)) {
    const since = ms(d.last_inbound_at);
    if (!since || t - since < wantMs) continue;
    const aiAnswering = d.ai_on && sw.text;
    desired.push({
      kind: 'waiting', severity: t - since > 4 * wantMs ? 'high' : 'medium', channel: 'text', deal_id: d.id,
      title: aiAnswering ? 'Waiting on us: the AI hasn’t answered' : 'Waiting on us: a person needs to reply',
      detail: `${hours((t - since) / 3600e3)} since their text${d.last_in ? `: “${String(d.last_in).slice(0, 140)}”` : ''}${aiAnswering ? '. Check the AI key and JustCall connection.' : !sw.text ? '. Texting AI is switched off.' : ''}`,
      auto_key: `waiting:${d.id}:${d.last_inbound_at}`,
    });
  }

  // Instagram chats a person is handling, still inside Meta's 24-hour reply window.
  for (const c of all(`SELECT c.*, (SELECT text FROM messages m WHERE m.conversation_id = c.id AND m.direction = 'in' ORDER BY m.id DESC LIMIT 1) AS last_in
    FROM conversations c WHERE c.mode != 'closed' AND c.last_inbound_at IS NOT NULL AND c.last_inbound_at > COALESCE(c.last_outbound_at, '')`)) {
    const since = ms(c.last_inbound_at);
    if (!since || t - since < wantMs || t - since > 24 * 3600e3) continue;
    const left = 24 - (t - since) / 3600e3;
    desired.push({
      kind: 'ig_waiting', severity: left < 4 ? 'high' : 'medium', channel: 'instagram', conversation_id: c.id,
      title: c.mode === 'bot' && sw.instagram ? 'Instagram DM waiting: the AI hasn’t answered' : 'Instagram DM waiting on a person',
      detail: `${c.username ? `@${c.username}: ` : ''}${c.last_in ? `“${String(c.last_in).slice(0, 120)}” ` : ''}· reply window closes in ${hours(left)}`,
      auto_key: `ig_waiting:${c.id}:${c.last_inbound_at}`,
    });
  }

  // Tours: confirmed with the property, guest card out, and not stuck after the tour time.
  const ts = tourStage();
  if (ts) {
    for (const d of all("SELECT * FROM deals WHERE status = 'open' AND stage_id = ?", ts.id)) {
      const what = `${d.property_name || 'property not saved'}${d.tour_at ? `, ${d.tour_at}` : ''}`;
      if (!d.tour_confirmed_at) {
        desired.push({
          kind: 'tour', severity: !d.property_name || !d.tour_at ? 'high' : 'medium', channel: 'text', deal_id: d.id,
          title: 'Tour not confirmed with the property', detail: `${what}${!d.property_name || !d.tour_at ? '. Property or time is missing.' : ''}`,
          auto_key: `tour:${d.id}:${d.tour_at || ''}:${d.stage_entered_at || ''}`,
        });
      }
      if (!d.guest_card_sent_at) {
        const why = !d.property_email ? 'No property email on the deal' : !mailReady ? 'Email isn’t set up, so it can’t send' : !autoGuestCard ? 'Automatic guest cards are off' : 'Not sent yet';
        desired.push({
          kind: 'guest_card', severity: 'medium', channel: 'text', deal_id: d.id,
          title: 'Guest card not sent', detail: `${what}. ${why}.`,
          auto_key: `guest:${d.id}:${d.stage_entered_at || ''}`,
        });
      }
      const when = parseTourAt(d.tour_at, ms(d.stage_entered_at) || t);
      if (when && t - when > 3 * 3600e3) {
        desired.push({
          kind: 'tour_passed', severity: 'low', channel: 'text', deal_id: d.id,
          title: 'Tour time has passed', detail: `${what}. Move them to Toured so the “How did it go?” text goes out.`,
          auto_key: `tour_passed:${d.id}:${d.tour_at}`,
        });
      }
    }
  }

  const keys = new Set(desired.map((f) => f.auto_key));
  const raised = [];
  for (const f of desired) { const id = addFlag(f); if (id) raised.push({ ...f, id }); }
  let cleared = 0;
  for (const f of all(`SELECT id, auto_key FROM ai_flags WHERE resolved_at IS NULL AND kind IN (${AUTO_KINDS.map(() => '?').join(',')})`, ...AUTO_KINDS)) {
    if (!keys.has(f.auto_key)) { resolveFlag(f.id, 'auto'); cleared++; }
  }

  // "Needs a person" clears itself once someone answers, the AI is turned back on, or the deal closes.
  for (const f of all("SELECT * FROM ai_flags WHERE resolved_at IS NULL AND kind = 'needs_person'")) {
    if (f.deal_id) {
      const d = get('SELECT * FROM deals WHERE id = ?', f.deal_id);
      if (!d || d.status !== 'open') { resolveFlag(f.id, 'auto: deal closed'); cleared++; continue; }
      if (d.ai_on) { resolveFlag(f.id, 'auto: AI turned back on'); cleared++; continue; }
      const answered = get("SELECT 1 FROM texts WHERE deal_id = ? AND direction = 'out' AND sent_by NOT IN ('AI', 'automation', 'follow-up') AND created_at > ? LIMIT 1", f.deal_id, f.created_at);
      if (answered) { resolveFlag(f.id, 'auto: team replied'); cleared++; }
    } else if (f.conversation_id) {
      const c = get('SELECT * FROM conversations WHERE id = ?', f.conversation_id);
      if (!c || c.mode === 'closed') { resolveFlag(f.id, 'auto: chat closed'); cleared++; continue; }
      if (c.mode === 'bot') { resolveFlag(f.id, 'auto: AI turned back on'); cleared++; continue; }
      const answered = get("SELECT 1 FROM messages WHERE conversation_id = ? AND direction = 'out' AND sent_by LIKE 'team%' AND created_at > ? LIMIT 1", f.conversation_id, f.created_at);
      if (answered) { resolveFlag(f.id, 'auto: team replied'); cleared++; }
    }
  }

  for (const f of raised.filter((x) => x.kind === 'waiting' || x.kind === 'ig_waiting')) {
    const who = f.deal_id ? (get('SELECT name, phone FROM deals WHERE id = ?', f.deal_id) || {}) : {};
    await notify(`:hourglass_flowing_sand: *${f.title}* ${who.name || who.phone || ''} ${f.detail} ${link(f)}`);
  }
  setSetting('ai_last_scan_at', now());
  return { raised: raised.length, cleared };
}

// ---- reading flags --------------------------------------------------------------
const GROUP = { needs_person: 'person', waiting: 'waiting', ig_waiting: 'waiting', tour: 'tours', guest_card: 'tours', tour_passed: 'tours', mistake: 'mistakes' };
const SEV = { high: 0, medium: 1, low: 2 };
function decorate(f) {
  const d = f.deal_id ? get('SELECT id, name, phone, ai_on, status, property_name, tour_at, property_email FROM deals WHERE id = ?', f.deal_id) : null;
  const c = f.conversation_id ? get('SELECT id, username, name, mode FROM conversations WHERE id = ?', f.conversation_id) : null;
  return {
    ...f, group: GROUP[f.kind] || 'other',
    who: d ? (d.name || d.phone || `Deal ${d.id}`) : c ? (c.name || (c.username ? `@${c.username}` : 'Instagram user')) : '',
    ai_on: d ? Boolean(d.ai_on) : c ? c.mode === 'bot' : null,
    property_email: d ? d.property_email : null,
  };
}
function openFlags(limit = 300) {
  return all('SELECT * FROM ai_flags WHERE resolved_at IS NULL ORDER BY created_at DESC LIMIT ?', limit)
    .map(decorate).sort((a, b) => (SEV[a.severity] - SEV[b.severity]) || b.created_at.localeCompare(a.created_at));
}
const recentlyResolved = (limit = 25) => all('SELECT * FROM ai_flags WHERE resolved_at IS NOT NULL ORDER BY resolved_at DESC LIMIT ?', limit).map(decorate);
function counts(flags = openFlags()) {
  const c = { person: 0, waiting: 0, tours: 0, mistakes: 0, high: 0, total: flags.length };
  for (const f of flags) { c[f.group] = (c[f.group] || 0) + 1; if (f.severity === 'high') c.high++; }
  return c;
}

// ---- stats ------------------------------------------------------------------------
const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : null);

function stats(days = 7) {
  days = Math.max(1, Math.min(365, Number(days) || 7));
  const t = Date.now();
  const since = new Date(t - days * 86400e3).toISOString();
  const sinceDay = dayKey(new Date(t - (days - 1) * 86400e3));
  const cfg = settings();

  // Texting AI
  const aiTexts = all("SELECT id, deal_id, created_at FROM texts WHERE sent_by = 'AI' AND created_at >= ? ORDER BY id", since);
  const replySecs = [];
  for (const x of aiTexts) {
    const prev = get("SELECT direction, created_at FROM texts WHERE deal_id = ? AND id < ? ORDER BY id DESC LIMIT 1", x.deal_id, x.id);
    if (prev && prev.direction === 'in') { const s = (ms(x.created_at) - ms(prev.created_at)) / 1000; if (s >= 0 && s < 86400) replySecs.push(s); }
  }
  const textLeads = new Set(aiTexts.map((x) => x.deal_id)).size;
  // Instagram AI
  const igMsgs = all("SELECT id, conversation_id, created_at FROM messages WHERE sent_by = 'bot' AND created_at >= ?", since);
  const igLeads = new Set(igMsgs.map((m) => m.conversation_id)).size;
  const igCaptured = get('SELECT COUNT(*) AS n FROM leads WHERE qualified = 1 AND updated_at >= ? AND phone IS NOT NULL', since).n;
  const igStarted = get('SELECT COUNT(*) AS n FROM conversations WHERE created_at >= ? OR created_at >= ?', since, since.replace('T', ' ').slice(0, 19)).n;

  const flagRows = all('SELECT kind, severity, channel, rule, created_at FROM ai_flags WHERE created_at >= ?', since);
  const handoffs = { text: 0, instagram: 0 };
  const mistakes = { high: 0, medium: 0, low: 0, total: 0, by_rule: {} };
  for (const f of flagRows) {
    if (f.kind === 'needs_person') handoffs[f.channel === 'instagram' ? 'instagram' : 'text']++;
    if (f.kind === 'mistake') { mistakes[f.severity]++; mistakes.total++; mistakes.by_rule[f.rule] = (mistakes.by_rule[f.rule] || 0) + 1; }
  }

  // Funnel for deals created in the range: how far each one has got.
  const stages = all('SELECT * FROM stages ORDER BY position, id');
  const pos = (re) => { const s = stages.find((x) => re.test(x.name)); return s ? s.position : null; };
  const steps = [['List sent', /list sent/i], ['Tour scheduled', /tour scheduled/i], ['Toured', /^toured/i], ['Applied', /applied/i]];
  const created = all("SELECT d.status, s.position, s.is_won FROM deals d LEFT JOIN stages s ON s.id = d.stage_id WHERE d.created_at >= ? AND d.source != 'Pipedrive'", since);
  const funnel = [{ step: 'New leads', count: created.length }];
  for (const [label, re] of steps) {
    const p = pos(re);
    if (p !== null) funnel.push({ step: label, count: created.filter((d) => d.status === 'won' || (d.position !== null && d.position >= p)).length });
  }
  funnel.push({ step: 'Paid', count: created.filter((d) => d.status === 'won' || d.is_won).length });
  const aiMoves = get("SELECT COUNT(*) AS n FROM activities WHERE kind = 'stage' AND text LIKE '%(by AI)%' AND created_at >= ?", since).n;
  const toursByAi = get("SELECT COUNT(*) AS n FROM activities WHERE kind = 'stage' AND text LIKE 'Moved to Tour scheduled (by AI)%' AND created_at >= ?", since).n;

  // Cost
  const usage = all('SELECT * FROM ai_usage WHERE day >= ? ORDER BY day', sinceDay);
  let cost = 0; let unpriced = false; let calls = 0;
  const byDay = new Map();
  for (const u of usage) {
    const c = costOf(u, cfg.prices);
    if (c === null) unpriced = true; else cost += c;
    calls += u.calls;
    const day = byDay.get(u.day) || { cost: 0, calls: 0 };
    day.cost += c || 0; day.calls += u.calls;
    byDay.set(u.day, day);
  }

  // Daily series (Central days)
  const series = [];
  for (let i = days - 1; i >= 0; i--) {
    const key = dayKey(new Date(t - i * 86400e3));
    series.push({ day: key, ai_replies: 0, flags: 0, cost: byDay.has(key) ? Math.round(byDay.get(key).cost * 100) / 100 : 0 });
  }
  const idx = new Map(series.map((s, i) => [s.day, i]));
  for (const x of aiTexts) { const i = idx.get(dayKey(new Date(ms(x.created_at)))); if (i !== undefined) series[i].ai_replies++; }
  for (const m of igMsgs) { const i = idx.get(dayKey(new Date(ms(m.created_at) || t))); if (i !== undefined) series[i].ai_replies++; }
  for (const f of flagRows) { const i = idx.get(dayKey(new Date(ms(f.created_at)))); if (i !== undefined) series[i].flags++; }

  const aiLeads = textLeads + igLeads;
  return {
    days,
    text: { replies: aiTexts.length, leads: textLeads, median_reply_seconds: median(replySecs), handoffs: handoffs.text, handoff_rate: pct(handoffs.text, textLeads) },
    instagram: { replies: igMsgs.length, chats: igLeads, chats_started: igStarted, numbers_captured: igCaptured, capture_rate: pct(igCaptured, igStarted), handoffs: handoffs.instagram },
    mistakes: { ...mistakes, per_100_replies: pct(mistakes.total, aiTexts.length + igMsgs.length) },
    funnel, ai_stage_moves: aiMoves, tours_booked_by_ai: toursByAi,
    cost: { total: Math.round(cost * 100) / 100, per_day: Math.round((cost / days) * 100) / 100, per_lead: aiLeads ? Math.round((cost / aiLeads) * 100) / 100 : null, calls, unpriced },
    series,
  };
}

module.exports = {
  switches, setSwitch, settings, saveSettings, recordUsage, dayKey, setNotifier,
  addFlag, resolveFlag, flagHandoff, checkReply, reviewReply, scan, openFlags, recentlyResolved, counts, stats, parseTourAt,
  DEFAULT_PRICES,
};
