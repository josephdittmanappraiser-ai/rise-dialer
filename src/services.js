// Shared actions used by the dashboard, the Claude connector, and the AI voice agent.
const { all, get, run, update } = require('./db');
const tw = require('./twilio');
const { broadcast } = require('./events');
const { e164, safeJson } = require('./util');
const config = require('./config');

// ---- numbers ------------------------------------------------------------
function listNumbers() {
  return all(`SELECT p.*, u.name AS assigned_user_name, a.name AS ai_agent_name, fu.name AS forward_user_name
              FROM phone_numbers p
              LEFT JOIN users u ON u.id = p.assigned_user_id
              LEFT JOIN users fu ON fu.id = p.forward_user_id
              LEFT JOIN ai_agents a ON a.id = p.ai_agent_id
              ORDER BY p.id`);
}
function numberRow(number) { return get('SELECT * FROM phone_numbers WHERE number = ?', e164(number)); }

// Change how a number handles calls. Used by the dashboard and the Claude connector.
const MODES = ['user', 'ring_all', 'ai', 'forward'];
const bit = (v) => (v === undefined ? undefined : (v ? 1 : 0));
function updateNumber(id, body = {}) {
  const current = get('SELECT * FROM phone_numbers WHERE id = ?', Number(id));
  if (!current) throw new Error('Phone number not found.');
  const { friendly_name, inbound_mode, assigned_user_id, ai_agent_id, ai_on_no_answer,
    ring_group_enabled, ring_group_user_ids, ring_group_cells, ring_group_extra,
    forward_to, forward_user_id, tracking_source, forward_whisper, forward_screen, forward_disclosure, ring_first,
    lead_alerts, lead_alert_to, auto_reply, auto_reply_text } = body;
  if (inbound_mode && !MODES.includes(inbound_mode)) throw new Error('Bad inbound mode');
  // New-lead alerts go to these phones (blank = admins' cells); auto-reply texts new leads once.
  let alertTo;
  if (lead_alert_to !== undefined) {
    const list = Array.isArray(lead_alert_to) ? lead_alert_to : String(lead_alert_to || '').split(/[\n,;]+/);
    alertTo = list.map((s) => String(s).trim()).filter(Boolean).map((s) => {
      const n = e164(s);
      if (!/^\+\d{10,15}$/.test(n)) throw new Error(`"${s}" isn't a valid phone number for lead alerts.`);
      if (get('SELECT id FROM phone_numbers WHERE number = ?', n)) throw new Error('Send lead alerts to a cell, not one of your own Rise Dialer numbers.');
      return n;
    });
  }
  let replyText;
  if (auto_reply_text !== undefined) {
    replyText = String(auto_reply_text || '').trim() || null;
    if (replyText && replyText.length > 480) throw new Error('Keep the auto-reply under 480 characters (about 3 texts).');
  }
  const finalReply = replyText === undefined ? current.auto_reply_text : replyText;
  if (auto_reply && !finalReply) throw new Error('Write the auto-reply message before turning it on.');
  let extra;
  if (ring_group_extra !== undefined) {
    const list = Array.isArray(ring_group_extra) ? ring_group_extra : String(ring_group_extra || '').split(/[\n,;]+/);
    extra = list.map((s) => String(s).trim()).filter(Boolean).map((s) => {
      const n = e164(s);
      if (!/^\+\d{10,15}$/.test(n)) throw new Error(`"${s}" isn't a valid phone number.`);
      return n;
    });
  }
  const userIds = ring_group_user_ids === undefined ? undefined : (Array.isArray(ring_group_user_ids) ? ring_group_user_ids : []).map(Number).filter(Boolean);
  if (ring_group_enabled && userIds && !userIds.length && (!extra || !extra.length)) throw new Error('Pick at least one teammate or extra number for the ring group.');

  // Forward to a teammate: their cell is used and calls are logged under their name.
  let fwdUserId;
  let fwd;
  if (forward_user_id !== undefined) {
    fwdUserId = forward_user_id ? Number(forward_user_id) : null;
    if (fwdUserId) {
      const u = get('SELECT * FROM users WHERE id = ? AND active = 1', fwdUserId);
      if (!u) throw new Error('That teammate was not found.');
      if (!u.cell_phone) throw new Error(`${u.name} has no cell phone saved. Add it under Admin → Team first.`);
      fwd = e164(u.cell_phone);
    }
  }
  if (fwd === undefined && forward_to !== undefined) {
    fwd = String(forward_to || '').trim() ? e164(forward_to) : null;
    if (fwd !== null && !/^\+\d{10,15}$/.test(fwd)) throw new Error(`"${forward_to}" isn't a valid phone number to forward to.`);
    if (fwd && get('SELECT id FROM phone_numbers WHERE number = ?', fwd)) throw new Error('Forward to an outside phone (like a cell), not one of your own Rise Dialer numbers — that would loop.');
  }
  // AI backup turned on without picking an agent: use the Receptionist (or the first active agent).
  let aiAgentId = ai_agent_id;
  const finalAgent = ai_agent_id === undefined ? current.ai_agent_id : (ai_agent_id || null);
  if (ai_on_no_answer && !finalAgent) {
    const a = findAgent('Receptionist') || findAgent();
    if (!a) throw new Error('Create an AI agent first (AI Agents tab), then turn on the AI backup.');
    aiAgentId = a.id;
  }
  let first;
  if (ring_first !== undefined) {
    first = String(ring_first || '').trim() ? e164(ring_first) : null;
    if (first !== null && !/^\+\d{10,15}$/.test(first)) throw new Error(`"${ring_first}" isn't a valid phone number to ring first.`);
  }
  const mode = inbound_mode || current.inbound_mode;
  const finalFwd = fwd === undefined ? current.forward_to : fwd;
  if (mode === 'forward' && !finalFwd) throw new Error('Enter the phone number calls should forward to.');

  update('phone_numbers', current.id, {
    friendly_name, inbound_mode,
    assigned_user_id: assigned_user_id === undefined ? undefined : (assigned_user_id || null),
    ai_agent_id: aiAgentId === undefined ? undefined : (aiAgentId || null),
    ai_on_no_answer: bit(ai_on_no_answer),
    ring_group_enabled: bit(ring_group_enabled),
    ring_group_user_ids: userIds === undefined ? undefined : JSON.stringify(userIds),
    ring_group_cells: bit(ring_group_cells),
    ring_group_extra: extra === undefined ? undefined : JSON.stringify(extra),
    forward_to: fwd,
    forward_user_id: fwdUserId,
    ring_first: first,
    tracking_source: tracking_source === undefined ? undefined : (String(tracking_source || '').trim() || null),
    forward_whisper: bit(forward_whisper),
    forward_screen: bit(forward_screen),
    forward_disclosure: bit(forward_disclosure),
    lead_alerts: bit(lead_alerts),
    lead_alert_to: alertTo === undefined ? undefined : JSON.stringify(alertTo),
    auto_reply: bit(auto_reply),
    auto_reply_text: replyText,
  }, ['friendly_name', 'inbound_mode', 'assigned_user_id', 'ai_agent_id', 'ai_on_no_answer',
    'ring_group_enabled', 'ring_group_user_ids', 'ring_group_cells', 'ring_group_extra',
    'forward_to', 'forward_user_id', 'ring_first', 'tracking_source', 'forward_whisper', 'forward_screen', 'forward_disclosure',
    'lead_alerts', 'lead_alert_to', 'auto_reply', 'auto_reply_text']);
  return listNumbers().find((n) => n.id === current.id);
}

function pickFromNumber(requested, user) {
  if (requested) {
    const n = numberRow(requested);
    if (!n) throw new Error(`${requested} is not one of your phone numbers.`);
    return n.number;
  }
  if (user && user.default_number_id) {
    const n = get('SELECT number FROM phone_numbers WHERE id = ?', user.default_number_id);
    if (n) return n.number;
  }
  if (user) {
    const n = get('SELECT number FROM phone_numbers WHERE assigned_user_id = ? ORDER BY id LIMIT 1', user.id);
    if (n) return n.number;
  }
  const first = get('SELECT number FROM phone_numbers ORDER BY id LIMIT 1');
  if (!first) throw new Error('No phone numbers yet. Buy or sync one under Admin → Phone numbers.');
  return first.number;
}

// ---- contacts -----------------------------------------------------------
function contactByPhone(phone) { return get('SELECT * FROM contacts WHERE phone = ?', e164(phone)) || null; }
function searchContacts(q, limit = 25) {
  const like = `%${q || ''}%`;
  return all(`SELECT * FROM contacts WHERE name LIKE ? OR phone LIKE ? OR company LIKE ? OR email LIKE ?
              ORDER BY name LIMIT ?`, like, like, like, like, limit);
}
// Do-not-call: once someone asks not to be called, AI calls to them are refused.
function setDoNotCall(phone, on = true) {
  const p = e164(phone);
  if (!p) throw new Error('A phone number is required.');
  const c = contactByPhone(p) || upsertContact({ phone: p });
  run('UPDATE contacts SET do_not_call = ?, do_not_call_at = ? WHERE id = ?', on ? 1 : 0, on ? new Date().toISOString() : null, c.id);
  return contactByPhone(p);
}
function isDoNotCall(phone) { const c = contactByPhone(phone); return Boolean(c && c.do_not_call); }

// Is it inside the allowed window for outbound AI calls? ("8-21" = 8:00 AM up to 9:00 PM)
function withinCallHours(date = new Date()) {
  const [start, end] = String(config.ai.callHours || '8-21').split('-').map(Number);
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: config.timezone, hour: 'numeric', minute: 'numeric', hourCycle: 'h23' }).formatToParts(date);
  const h = Number(parts.find((p) => p.type === 'hour').value) + Number(parts.find((p) => p.type === 'minute').value) / 60;
  return h >= start && h < end;
}

function upsertContact({ id, name, phone, email, company, notes }) {
  const p = e164(phone);
  if (!p) throw new Error('A phone number is required.');
  const existing = id ? get('SELECT * FROM contacts WHERE id = ?', id) : contactByPhone(p);
  if (existing) {
    update('contacts', existing.id, { name, phone: p, email, company, notes }, ['name', 'phone', 'email', 'company', 'notes']);
    return get('SELECT * FROM contacts WHERE id = ?', existing.id);
  }
  const r = run('INSERT INTO contacts (name, phone, email, company, notes) VALUES (?, ?, ?, ?, ?)', name || null, p, email || null, company || null, notes || null);
  return get('SELECT * FROM contacts WHERE id = ?', Number(r.lastInsertRowid));
}

// ---- texting ------------------------------------------------------------
async function sendText({ to, body, from, user, sentBy, mediaUrl }) {
  const toNum = e164(to);
  if (!toNum) throw new Error('Missing "to" number.');
  if (!body && !(mediaUrl && mediaUrl.length)) throw new Error('Message is empty.');
  const fromNum = pickFromNumber(from, user);
  const msg = await tw.sendSms({ from: fromNum, to: toNum, body, mediaUrl });
  const r = run(
    `INSERT INTO messages (sid, direction, our_number, other_number, body, media, status, user_id, sent_by, is_read)
     VALUES (?, 'outbound', ?, ?, ?, ?, ?, ?, ?, 1)`,
    msg.sid, fromNum, toNum, body || '', JSON.stringify(mediaUrl || []), msg.status, user ? user.id : null, sentBy || (user ? user.name : 'System'),
  );
  const row = get('SELECT * FROM messages WHERE id = ?', Number(r.lastInsertRowid));
  broadcast('message', decorateMessage(row));
  return row;
}

function decorateMessage(m) {
  const c = contactByPhone(m.other_number);
  return { ...m, media: safeJson(m.media, []), contact_name: c ? c.name : null };
}

function listThreads({ limit = 50, unreadOnly = false, ourNumber } = {}) {
  const rows = all(
    `SELECT m.other_number, m.our_number, MAX(m.created_at) AS last_at,
            SUM(CASE WHEN m.direction = 'inbound' AND m.is_read = 0 THEN 1 ELSE 0 END) AS unread,
            COUNT(*) AS total
     FROM messages m
     ${ourNumber ? 'WHERE m.our_number = ?' : ''}
     GROUP BY m.other_number, m.our_number
     ${unreadOnly ? 'HAVING unread > 0' : ''}
     ORDER BY last_at DESC LIMIT ?`,
    ...(ourNumber ? [e164(ourNumber)] : []), limit,
  );
  return rows.map((t) => {
    const last = get('SELECT body, direction, sent_by FROM messages WHERE other_number = ? AND our_number = ? ORDER BY created_at DESC, id DESC LIMIT 1', t.other_number, t.our_number);
    const c = contactByPhone(t.other_number);
    return { ...t, last_body: last?.body, last_direction: last?.direction, contact_name: c?.name || null, contact_company: c?.company || null };
  });
}

function getThread(other, our, { markRead = false, limit = 200 } = {}) {
  const o = e164(other);
  const params = [o];
  let where = 'other_number = ?';
  if (our) { where += ' AND our_number = ?'; params.push(e164(our)); }
  const rows = all(`SELECT * FROM (SELECT * FROM messages WHERE ${where} ORDER BY created_at DESC, id DESC LIMIT ?) ORDER BY created_at, id`, ...params, limit);
  if (markRead) run(`UPDATE messages SET is_read = 1 WHERE ${where} AND direction = 'inbound'`, ...params);
  return rows.map(decorateMessage);
}

// ---- AI agents ----------------------------------------------------------
function listAgents() { return all('SELECT * FROM ai_agents ORDER BY name'); }
function findAgent(idOrName) {
  if (idOrName === undefined || idOrName === null || idOrName === '') return get('SELECT * FROM ai_agents WHERE active = 1 ORDER BY id LIMIT 1');
  if (/^\d+$/.test(String(idOrName))) return get('SELECT * FROM ai_agents WHERE id = ?', Number(idOrName));
  return get('SELECT * FROM ai_agents WHERE name = ? COLLATE NOCASE', String(idOrName))
      || get('SELECT * FROM ai_agents WHERE name LIKE ? COLLATE NOCASE', `%${idOrName}%`);
}
function upsertAgent({ id, name, greeting, instructions, voice, transfer_number, active, business_name }) {
  const fields = { name, greeting, instructions, voice: voice || null, transfer_number: transfer_number ? e164(transfer_number) : transfer_number, active: active === undefined ? undefined : (active ? 1 : 0), business_name: business_name === undefined ? undefined : (business_name || null) };
  const existing = id ? get('SELECT * FROM ai_agents WHERE id = ?', id) : (name ? get('SELECT * FROM ai_agents WHERE name = ? COLLATE NOCASE', name) : null);
  if (existing) {
    update('ai_agents', existing.id, fields, ['name', 'greeting', 'instructions', 'voice', 'transfer_number', 'active', 'business_name']);
    return get('SELECT * FROM ai_agents WHERE id = ?', existing.id);
  }
  if (!name || !instructions) throw new Error('An AI agent needs a name and instructions.');
  const r = run('INSERT INTO ai_agents (name, greeting, instructions, voice, transfer_number, business_name) VALUES (?, ?, ?, ?, ?, ?)', name, greeting || null, instructions, fields.voice, fields.transfer_number || null, fields.business_name || null);
  return get('SELECT * FROM ai_agents WHERE id = ?', Number(r.lastInsertRowid));
}

// ---- calls --------------------------------------------------------------
function createCallRow(fields) {
  const r = run(
    `INSERT INTO calls (call_sid, direction, kind, from_number, to_number, our_number, other_number, user_id, ai_agent_id, ai_context, status, tracking_source, forwarded_to)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    fields.call_sid || null, fields.direction, fields.kind || 'human', fields.from_number || null, fields.to_number || null,
    fields.our_number || null, fields.other_number || null, fields.user_id || null, fields.ai_agent_id || null, fields.ai_context || null, fields.status || 'initiated',
    fields.tracking_source || null, fields.forwarded_to || null,
  );
  const row = getCall(Number(r.lastInsertRowid));
  broadcast('call', row);
  return row;
}

function updateCall(id, fields) {
  update('calls', id, fields, ['call_sid', 'kind', 'status', 'duration', 'recording_sid', 'recording_url', 'voicemail', 'transcript', 'summary', 'outcome', 'notes', 'ended_at', 'user_id', 'ai_agent_id', 'result', 'taken_leg', 'new_lead']);
  const row = getCall(id);
  broadcast('call', row);
  return row;
}

function getCall(id) {
  const c = get(`SELECT c.*, u.name AS user_name, a.name AS ai_agent_name
                 FROM calls c LEFT JOIN users u ON u.id = c.user_id LEFT JOIN ai_agents a ON a.id = c.ai_agent_id
                 WHERE c.id = ?`, id);
  if (!c) return null;
  const contact = contactByPhone(c.other_number);
  return { ...c, transcript: safeJson(c.transcript, null), result: safeJson(c.result, null), contact_name: contact?.name || null, do_not_call: Boolean(contact?.do_not_call), has_recording: Boolean(c.recording_url) };
}
function callBySid(sid) { const r = get('SELECT id FROM calls WHERE call_sid = ?', sid); return r ? getCall(r.id) : null; }

function listCalls({ limit = 50, direction, kind, number, ourNumber, source, since, userId } = {}) {
  const where = []; const p = [];
  if (direction) { where.push('c.direction = ?'); p.push(direction); }
  if (kind) { where.push('c.kind = ?'); p.push(kind); }
  if (number) { where.push('c.other_number = ?'); p.push(e164(number)); }
  if (ourNumber) { where.push('c.our_number = ?'); p.push(e164(ourNumber)); }
  if (source) { where.push('c.tracking_source LIKE ?'); p.push(`%${source}%`); }
  if (since) { where.push('c.started_at >= ?'); p.push(since); }
  if (userId) { where.push('c.user_id = ?'); p.push(userId); }
  const rows = all(`SELECT c.id FROM calls c ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY c.started_at DESC, c.id DESC LIMIT ?`, ...p, limit);
  return rows.map((r) => {
    const c = getCall(r.id);
    delete c.transcript; // keep lists light
    return c;
  });
}

// ---- live transcripts of forwarded calls -----------------------------------
// Twilio sends one finished sentence at a time, per side of the call. Order is only guaranteed
// within one side, so we sort the whole conversation by timestamp.
function transcriptFor(callId) {
  return all('SELECT role, text, at FROM call_transcript_parts WHERE call_id = ? ORDER BY at, seq, id', callId);
}
function addTranscriptPart(callId, { seq, role, text, at }) {
  const t = String(text || '').trim();
  if (!t) return null;
  run('INSERT INTO call_transcript_parts (call_id, seq, role, text, at) VALUES (?, ?, ?, ?, ?)',
    callId, Number.isFinite(Number(seq)) ? Number(seq) : null, role, t, at || new Date().toISOString());
  return updateCall(callId, { transcript: JSON.stringify(transcriptFor(callId)) });
}

async function startAiCall({ agent: agentRef, to, from, context, user }) {
  const agent = findAgent(agentRef);
  if (!agent) throw new Error('No AI agent found. Create one under AI Agents first.');
  const toNum = e164(to);
  if (!toNum) throw new Error('Missing "to" number.');
  if (isDoNotCall(toNum)) throw new Error(`${toNum} asked not to be called (do-not-call list). Only take them off the list if they ask to be called again.`);
  // The admin's own cell (e.g. Joseph testing an agent) may be called any time;
  // calling hours still apply to every other number.
  const isAdminCell = all("SELECT cell_phone FROM users WHERE role = 'admin' AND cell_phone IS NOT NULL")
    .some((u) => e164(u.cell_phone) === toNum);
  if (!isAdminCell && !withinCallHours()) {
    const fmt = (h) => { h = Number(h) % 24; return `${h % 12 || 12} ${h < 12 ? 'AM' : 'PM'}`; };
    const [a, b] = String(config.ai.callHours).split('-');
    throw new Error(`AI calls are only placed between ${fmt(a)} and ${fmt(b)} Central. Try again inside that window.`);
  }
  const fromNum = pickFromNumber(from, user);
  const row = createCallRow({
    direction: 'outbound', kind: 'ai', from_number: fromNum, to_number: toNum, our_number: fromNum, other_number: toNum,
    user_id: user?.id, ai_agent_id: agent.id, ai_context: context || null, status: 'queued',
  });
  try {
    const call = await tw.startAiCall({ from: fromNum, to: toNum, callId: row.id });
    return updateCall(row.id, { call_sid: call.sid, status: call.status });
  } catch (e) {
    updateCall(row.id, { status: 'failed', notes: e.message, ended_at: new Date().toISOString() });
    throw e;
  }
}

async function clickToCall({ user, to, from }) {
  if (!user?.cell_phone) throw new Error(`${user?.name || 'This user'} has no cell phone saved. Add it under Admin → Users.`);
  const toNum = e164(to);
  const fromNum = pickFromNumber(from, user);
  const row = createCallRow({ direction: 'outbound', kind: 'click_to_call', from_number: fromNum, to_number: toNum, our_number: fromNum, other_number: toNum, user_id: user.id, status: 'queued' });
  const call = await tw.startClickToCall({ from: fromNum, userCell: e164(user.cell_phone), to: toNum, callId: row.id });
  return updateCall(row.id, { call_sid: call.sid, status: call.status });
}

// ---- Slack --------------------------------------------------------------
async function notifySlack(text) {
  if (!config.slackWebhookUrl) return;
  try {
    await fetch(config.slackWebhookUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) });
  } catch (e) { console.warn('[slack]', e.message); }
}

function findUser(ref) {
  if (!ref) return null;
  if (typeof ref === 'object') return ref;
  if (/^\d+$/.test(String(ref))) return get('SELECT * FROM users WHERE id = ?', Number(ref));
  return get('SELECT * FROM users WHERE email = ? COLLATE NOCASE', ref) || get('SELECT * FROM users WHERE name LIKE ? COLLATE NOCASE', `%${ref}%`);
}

module.exports = {
  listNumbers, numberRow, pickFromNumber, updateNumber, transcriptFor, addTranscriptPart,
  contactByPhone, searchContacts, upsertContact, setDoNotCall, isDoNotCall, withinCallHours,
  sendText, decorateMessage, listThreads, getThread,
  listAgents, findAgent, upsertAgent,
  createCallRow, updateCall, getCall, callBySid, listCalls, startAiCall, clickToCall,
  notifySlack, findUser,
};
