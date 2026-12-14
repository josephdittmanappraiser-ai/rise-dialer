// The locating pipeline: deals, stages, texts through JustCall, stage automations and follow-ups.
// Everything here is plain rules (free). Claude only writes replies when someone texts in (sms-ai.js).
const config = require('./config');
const { all, get, run, getSetting, setSetting } = require('./db');
const jc = require('./justcall');

const now = () => new Date().toISOString();
const DEAL_FIELDS = [
  'name', 'phone', 'email', 'source', 'owner', 'move_date', 'budget', 'bedrooms', 'area', 'notes',
  'property_name', 'property_email', 'tour_at', 'unit_number', 'rent', 'commission_rate', 'move_in_date',
  'invoice_number', 'invoice_amount', 'invoice_sent_at', 'paid_at', 'collections_at', 'ai_on', 'do_not_text', 'lost_reason', 'tour_confirmed_at',
];
const OPT_OUT = /^\s*(stop|stopall|unsubscribe|cancel|end|quit|opt out|optout)\s*[.!]*\s*$/i;

let notify = async () => {};
const setNotifier = (fn) => { notify = fn; };
let stageHook = async () => {};
const setStageHook = (fn) => { stageHook = fn; };

// ---- stages ----------------------------------------------------------------
const DEFAULT_STAGES = [
  {
    name: 'New lead',
    auto_text: 'Hey {first_name}! This is Rise Apartments 🏙️ Thanks for reaching out. I’m pulling the best Houston specials for you now. To narrow it down: what’s your budget, how many bedrooms, and what part of town?',
    followup_days: 1, max_followups: 2,
    followup_text: 'Hey {first_name}, still looking for a place? Send me your budget and area and I’ll send over the best deals (often 2–3 months free, plus cash back up to $500, depending on the place you pick).',
  },
  { name: 'Sending options', auto_text: '', followup_days: 0, max_followups: 0, followup_text: '' },
  {
    name: 'List sent', auto_text: '', followup_days: 2, max_followups: 3,
    followup_text: 'Hey {first_name}! Did any of those catch your eye? I can set up tours for you. Just tell me which ones and what day works 🙌',
  },
  {
    name: 'Tour scheduled',
    auto_text: 'You’re all set{tour_line}! I’m sending the property your info so they know you’re with Rise. Let me know if anything changes.',
    followup_days: 0, max_followups: 0, followup_text: '',
  },
  {
    name: 'Toured',
    auto_text: 'How did the tour{property_line} go? If you liked it, I can walk you through applying and make sure you get the best special.',
    followup_days: 2, max_followups: 3,
    followup_text: 'Hey {first_name}, any thoughts on the places you toured? Happy to compare specials or line up more tours.',
  },
  {
    name: 'Applied',
    auto_text: 'Congrats on applying! 🎉 Important: on your application, list Rise Apartments HTX as your referral/locator so you get your cash back. What’s your move-in date and unit number?',
    followup_days: 3, max_followups: 2,
    followup_text: 'Hey {first_name}! Any update on your approval? And did you get your move-in date and unit number?',
  },
  { name: 'Moved in – invoice sent', auto_text: '', followup_days: 0, max_followups: 0, followup_text: '' },
  { name: 'Paid', auto_text: '', followup_days: 0, max_followups: 0, followup_text: '', is_won: 1 },
  { name: 'Collections', auto_text: '', followup_days: 0, max_followups: 0, followup_text: '' },
];

function seedStages() {
  if (getSetting('seeded_stages_v1')) return;
  if (!get('SELECT 1 FROM stages LIMIT 1')) {
    DEFAULT_STAGES.forEach((s, i) => run(
      'INSERT INTO stages (name, position, auto_text, followup_days, followup_text, max_followups, is_won) VALUES (?, ?, ?, ?, ?, ?, ?)',
      s.name, i, s.auto_text, s.followup_days, s.followup_text, s.max_followups, s.is_won || 0,
    ));
  }
  setSetting('seeded_stages_v1', '1');
}
const listStages = () => all('SELECT * FROM stages ORDER BY position, id');
const stageById = (id) => get('SELECT * FROM stages WHERE id = ?', id);
const stageByName = (name) => get('SELECT * FROM stages WHERE lower(name) = lower(?)', String(name || '').trim());
const firstStage = () => get('SELECT * FROM stages ORDER BY position, id LIMIT 1');

// ---- templates & business hours -------------------------------------------
function fill(template, d) {
  const first = String(d.name || '').trim().split(/\s+/)[0] || '';
  const tourWhen = d.tour_at ? ` on ${d.tour_at}` : '';
  return String(template || '')
    .replace(/\{first_name\}/g, first)
    .replace(/\{name\}/g, d.name || '')
    .replace(/\{move_date\}/g, d.move_date || '')
    .replace(/\{area\}/g, d.area || '')
    .replace(/\{property\}/g, d.property_name || 'the property')
    .replace(/\{tour_at\}/g, d.tour_at || '')
    .replace(/\{tour_line\}/g, d.property_name ? ` for ${d.property_name}${tourWhen}` : tourWhen)
    .replace(/\{property_line\}/g, d.property_name ? ` at ${d.property_name}` : '')
    .replace(/\s+([!,.?])/g, '$1').replace(/ {2,}/g, ' ').trim();
}

// Automated texts only go out inside TEXT_HOURS (Central). Returns the next allowed send time.
function nextSendTime(from = new Date()) {
  const [start, end] = String(config.crm.textHours).split('-').map(Number);
  const t = new Date(from.getTime());
  for (let i = 0; i < 48; i++) {
    const h = Number(new Intl.DateTimeFormat('en-US', { timeZone: config.timezone, hour: 'numeric', hourCycle: 'h23' }).format(t));
    if (h >= start && h < end) return t;
    t.setTime(t.getTime() + 15 * 60e3);
    t.setUTCMinutes(Math.floor(t.getUTCMinutes() / 15) * 15, 0, 0);
  }
  return t;
}

// ---- deals ----------------------------------------------------------------
const dealById = (id) => get('SELECT * FROM deals WHERE id = ?', id);
const openDealByPhone = (phone) => get("SELECT * FROM deals WHERE phone = ? AND status = 'open' ORDER BY id DESC LIMIT 1", phone);
const anyDealByPhone = (phone) => get('SELECT * FROM deals WHERE phone = ? ORDER BY (status = \'open\') DESC, id DESC LIMIT 1', phone);

function activity(dealId, kind, text) { run('INSERT INTO activities (deal_id, kind, text, created_at) VALUES (?, ?, ?, ?)', dealId, kind, text, now()); }

function clean(fields) {
  const out = {};
  for (const k of DEAL_FIELDS) {
    if (fields[k] === undefined) continue;
    let v = fields[k];
    if (k === 'phone') v = jc.e164(v) || null;
    if (['rent', 'commission_rate', 'invoice_amount'].includes(k)) v = v === '' || v === null ? null : Number(String(v).replace(/[^\d.]/g, '')) || null;
    if (['ai_on', 'do_not_text'].includes(k)) v = v ? 1 : 0;
    if (typeof v === 'string') v = v.trim() || null;
    out[k] = v;
  }
  return out;
}

function updateDeal(id, fields, { onlyEmpty = false } = {}) {
  const d = dealById(id);
  if (!d) throw new Error('Deal not found');
  const c = clean(fields);
  if (onlyEmpty) for (const k of Object.keys(c)) if (d[k] !== null && d[k] !== '' && k !== 'notes') delete c[k];
  // A new tour time needs confirming with the property again.
  if (c.tour_at !== undefined && c.tour_at !== d.tour_at && c.tour_confirmed_at === undefined) c.tour_confirmed_at = null;
  if (c.notes && onlyEmpty && d.notes && !d.notes.includes(c.notes)) c.notes = `${d.notes}; ${c.notes}`;
  const keys = Object.keys(c);
  if (keys.length) run(`UPDATE deals SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`, ...keys.map((k) => c[k]), now(), id);
  return dealById(id);
}

// Creates a deal (or updates the open one with the same phone) and puts it in a stage.
function createDeal(fields, { stageId, sendAutoText = true } = {}) {
  const c = clean(fields);
  const existing = c.phone && openDealByPhone(c.phone);
  if (existing) {
    updateDeal(existing.id, c, { onlyEmpty: true });
    return { deal: dealById(existing.id), created: false };
  }
  const keys = Object.keys(c);
  const r = run(`INSERT INTO deals (${keys.join(', ')}, created_at, updated_at) VALUES (${keys.map(() => '?').join(', ')}, ?, ?)`, ...keys.map((k) => c[k]), now(), now());
  const id = Number(r.lastInsertRowid);
  activity(id, 'system', `Deal created (${c.source || 'Manual'})`);
  moveStage(id, stageId || firstStage().id, { by: 'system', sendAutoText });
  return { deal: dealById(id), created: true };
}

function moveStage(dealId, stageId, { by = 'team', sendAutoText = true } = {}) {
  const d = dealById(dealId);
  const s = stageById(stageId);
  if (!d || !s) throw new Error('Deal or stage not found');
  if (d.stage_id === s.id) return d;
  run('UPDATE deals SET stage_id = ?, stage_entered_at = ?, followups_sent = 0, updated_at = ?, status = ? WHERE id = ?',
    s.id, now(), now(), s.is_won ? 'won' : (d.status === 'won' ? 'open' : d.status), dealId);
  if (s.is_won && !d.paid_at) run('UPDATE deals SET paid_at = ? WHERE id = ?', now(), dealId);
  activity(dealId, 'stage', `Moved to ${s.name}${by !== 'team' ? ` (by ${by})` : ''}`);
  // Don't re-fire a stage's text if the deal was already in that stage before.
  run("DELETE FROM outbox WHERE deal_id = ? AND sent_at IS NULL AND sent_by = 'follow-up'", dealId);
  if (sendAutoText && s.auto_text) queueText(dealId, fill(s.auto_text, dealById(dealId)), 'automation');
  Promise.resolve().then(() => stageHook(dealId, s)).catch((e) => activity(dealId, 'system', `Stage action failed: ${e.message}`));
  return dealById(dealId);
}

function setStatus(dealId, status, reason) {
  if (!['open', 'won', 'lost'].includes(status)) throw new Error('Bad status');
  run('UPDATE deals SET status = ?, lost_reason = ?, updated_at = ? WHERE id = ?', status, status === 'lost' ? (reason || null) : null, now(), dealId);
  if (status !== 'open') run('DELETE FROM outbox WHERE deal_id = ? AND sent_at IS NULL', dealId);
  activity(dealId, 'stage', status === 'lost' ? `Marked lost${reason ? `: ${reason}` : ''}` : status === 'won' ? 'Marked won' : 'Reopened');
  return dealById(dealId);
}

// ---- texts ----------------------------------------------------------------
function logText(dealId, t, sentBy) {
  try {
    run('INSERT INTO texts (deal_id, justcall_id, direction, sent_by, body, contact_number, justcall_number, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      dealId, t.justcall_id || null, t.direction, sentBy, t.body, t.contact_number || null, t.justcall_number || null, t.status || null, t.created_at || now());
    return true;
  } catch (e) {
    if (/UNIQUE/.test(e.message)) return false;
    throw e;
  }
}

async function sendNow(dealId, body, sentBy) {
  const d = dealById(dealId);
  if (!d || !d.phone) throw new Error('This deal has no phone number');
  if (d.do_not_text) throw new Error('This person opted out of texts');
  if (!jc.isConfigured()) throw new Error('JustCall isn’t set up yet (JUSTCALL_API_KEY, JUSTCALL_API_SECRET, JUSTCALL_NUMBER).');
  const rec = await jc.sendText(d.phone, body);
  const t = jc.normalize({ ...rec, direction: 'Outgoing', contact_number: rec.contact_number || d.phone, justcall_number: rec.justcall_number || jc.fromNumber(), sms_info: rec.sms_info || { body } });
  t.created_at = now();
  logText(dealId, t, sentBy);
  run('UPDATE deals SET last_outbound_at = ?, updated_at = ? WHERE id = ?', now(), now(), dealId);
  return t;
}

function queueText(dealId, body, sentBy, delayMs = 0) {
  if (!body || !String(body).trim()) return;
  const when = nextSendTime(new Date(Date.now() + delayMs));
  run('INSERT INTO outbox (deal_id, body, sent_by, send_after) VALUES (?, ?, ?, ?)', dealId, body, sentBy, when.toISOString());
}

async function flushOutbox() {
  let sent = 0;
  if (!jc.isConfigured()) return 0;
  const inHours = nextSendTime(new Date()).getTime() - Date.now() < 60e3;
  if (!inHours) return 0;
  for (const o of all('SELECT * FROM outbox WHERE sent_at IS NULL AND error IS NULL AND send_after <= ? ORDER BY id LIMIT 50', now())) {
    const d = dealById(o.deal_id);
    if (!d || d.status !== 'open' || d.do_not_text || !d.phone) { run('UPDATE outbox SET error = ? WHERE id = ?', 'skipped', o.id); continue; }
    try { await sendNow(o.deal_id, o.body, o.sent_by); run('UPDATE outbox SET sent_at = ? WHERE id = ?', now(), o.id); sent++; }
    catch (e) { run('UPDATE outbox SET error = ? WHERE id = ?', e.message, o.id); activity(o.deal_id, 'system', `Automated text failed: ${e.message}`); }
  }
  return sent;
}

// One follow-up per interval while they haven't replied, up to the stage's max.
function queueFollowups() {
  let n = 0;
  const deals = all(`
    SELECT d.*, s.followup_days, s.followup_text, s.max_followups FROM deals d JOIN stages s ON s.id = d.stage_id
    WHERE d.status = 'open' AND d.do_not_text = 0 AND d.phone IS NOT NULL
      AND s.followup_days > 0 AND s.followup_text != '' AND d.followups_sent < s.max_followups`);
  for (const d of deals) {
    if (get('SELECT 1 FROM outbox WHERE deal_id = ? AND sent_at IS NULL AND error IS NULL', d.id)) continue;
    const lastOut = Date.parse(d.last_outbound_at || 0);
    const lastIn = Date.parse(d.last_inbound_at || 0);
    if (lastIn > lastOut) continue;                       // they replied; a person/AI owes them an answer
    const since = Math.max(lastOut, Date.parse(d.stage_entered_at || 0));
    if (!since || Date.now() - since < d.followup_days * 86400e3) continue;
    queueText(d.id, fill(d.followup_text, d), 'follow-up');
    run('UPDATE deals SET followups_sent = followups_sent + 1 WHERE id = ?', d.id);
    n++;
  }
  return n;
}

// Unpaid 6 months after the invoice went out → Collections stage + alert.
async function checkCollections() {
  const cutoff = new Date(Date.now() - 182 * 86400e3).toISOString();
  const col = stageByName('Collections');
  let n = 0;
  for (const d of all("SELECT * FROM deals WHERE invoice_sent_at IS NOT NULL AND invoice_sent_at < ? AND paid_at IS NULL AND collections_at IS NULL AND status != 'lost' AND NOT EXISTS (SELECT 1 FROM invoices i WHERE i.deal_id = deals.id)", cutoff)) {
    run('UPDATE deals SET collections_at = ? WHERE id = ?', now(), d.id);
    if (col) moveStage(d.id, col.id, { by: 'automation', sendAutoText: false });
    activity(d.id, 'system', 'Invoice unpaid 6 months: moved to Collections');
    await notify(`:money_with_wings: *Send to collections:* ${d.name || d.phone} at ${d.property_name || 'property'} (invoice ${d.invoice_number || ''} sent ${String(d.invoice_sent_at).slice(0, 10)}, $${d.invoice_amount || '?'}) ${config.publicUrl}/#d${d.id}`);
    n++;
  }
  return n;
}

// ---- JustCall webhook ------------------------------------------------------
let onInbound = () => {};
const setInboundHandler = (fn) => { onInbound = fn; };

async function handleJustCall(payload) {
  const type = String(payload.type || payload.event || '');
  if (type && !/^sms\./.test(type)) return { ignored: 'not sms' };
  if (type === 'sms.status_updated') {
    const t = jc.normalize(payload.data || {});
    if (t.justcall_id) run('UPDATE texts SET status = ? WHERE justcall_id = ?', t.status, t.justcall_id);
    return { status: true };
  }
  const t = jc.normalize(payload.data || payload);
  if (!jc.isOurNumber(t.justcall_number)) return { ignored: 'other line' };
  if (!t.contact_number) return { ignored: 'no number' };

  if (t.direction === 'out') {
    if (t.justcall_id && get('SELECT 1 FROM texts WHERE justcall_id = ?', t.justcall_id)) return { ignored: 'ours' };
    await new Promise((r) => setTimeout(r, Number(process.env.ECHO_WAIT_MS ?? 1500)));
    if (t.justcall_id && get('SELECT 1 FROM texts WHERE justcall_id = ?', t.justcall_id)) return { ignored: 'ours' };
    const d = anyDealByPhone(t.contact_number);
    if (!d) return { ignored: 'no deal' };
    if (logText(d.id, t, t.agent ? `${t.agent} (JustCall)` : 'JustCall app')) {
      // A teammate texted from JustCall: let them have the conversation.
      run('UPDATE deals SET last_outbound_at = ?, ai_on = 0, updated_at = ? WHERE id = ?', now(), now(), d.id);
    }
    return { logged: d.id };
  }

  let d = anyDealByPhone(t.contact_number);
  let created = false;
  if (!d && config.crm.autoCreateFromText) {
    ({ deal: d, created } = createDeal({ phone: t.contact_number, source: 'Text' }, { sendAutoText: false }));
  }
  if (!d) return { ignored: 'unknown number' };
  if (!logText(d.id, t, 'contact')) return { duplicate: true };
  run('UPDATE deals SET last_inbound_at = ?, unread = unread + 1, updated_at = ? WHERE id = ?', now(), now(), d.id);
  if (OPT_OUT.test(t.body)) {
    run("UPDATE deals SET do_not_text = 1, ai_on = 0 WHERE id = ?", d.id);
    run('DELETE FROM outbox WHERE deal_id = ? AND sent_at IS NULL', d.id);
    activity(d.id, 'system', 'Opted out of texts (STOP)');
    return { optOut: true };
  }
  if (d.status === 'open' && d.ai_on) onInbound(d.id);
  else if (!d.ai_on) await notify(`:speech_balloon: Text from ${d.name || d.phone}: "${t.body.slice(0, 140)}" ${config.publicUrl}/#d${d.id}`);
  return { logged: d.id, created };
}

// Pull the full history from JustCall (catches anything sent before webhooks were on).
async function syncTexts(dealId) {
  const d = dealById(dealId);
  if (!d || !d.phone || !jc.isConfigured()) return 0;
  let n = 0;
  for (const raw of await jc.listTexts(d.phone)) {
    const t = jc.normalize(raw);
    if (!jc.isOurNumber(t.justcall_number)) continue;
    if (logText(dealId, t, t.direction === 'in' ? 'contact' : (t.agent ? `${t.agent} (JustCall)` : 'JustCall'))) n++;
  }
  if (n) {
    const last = (dir) => (get('SELECT MAX(created_at) AS m FROM texts WHERE deal_id = ? AND direction = ?', dealId, dir) || {}).m;
    run('UPDATE deals SET last_inbound_at = COALESCE(?, last_inbound_at), last_outbound_at = COALESCE(?, last_outbound_at) WHERE id = ?', last('in'), last('out'), dealId);
  }
  return n;
}

module.exports = {
  DEFAULT_STAGES, DEAL_FIELDS, seedStages, listStages, stageById, stageByName, firstStage, fill, nextSendTime,
  dealById, openDealByPhone, anyDealByPhone, createDeal, updateDeal, moveStage, setStatus, activity,
  logText, sendNow, queueText, flushOutbox, queueFollowups, checkCollections, handleJustCall, syncTexts,
  setNotifier, setInboundHandler, setStageHook,
};
