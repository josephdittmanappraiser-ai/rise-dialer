// New-lead alerts and auto-reply texts.
//
// A "new lead" is a phone we have never heard from before: no earlier call or text on any of our
// numbers, not a saved contact, not a teammate's cell, and not one of our own numbers.
//
// Per number (Admin → Phone numbers → Edit, or the set_lead_alerts Claude tool):
// - Lead alerts: the first time a new lead calls or texts, text an alert to the chosen phones
//   (blank = every admin with a cell saved) and post it to Slack if Slack is set up.
// - Auto-reply: send a new lead this number's auto-reply text once: right after their first text,
//   or when their first call ends without a person picking up (missed, voicemail or AI answered).
const { get, all } = require('./db');
const tw = require('./twilio');
const svc = require('./services');
const { e164, prettyPhone, safeJson } = require('./util');

const OPT_OUT = /^\s*(stop|stopall|unsubscribe|cancel|end|quit|optout|opt out|revoke)\s*[.!]?\s*$/i;

function isTeamPhone(phone) {
  return all('SELECT cell_phone FROM users WHERE active = 1 AND cell_phone IS NOT NULL').some((u) => e164(u.cell_phone) === phone);
}

// Has this phone ever called or texted us (or been saved) before this call / text?
function isNewLead(phone, { exceptCallId = 0, exceptMessageId = 0 } = {}) {
  const p = e164(phone);
  if (!/^\+\d{10,15}$/.test(p)) return false; // blocked / anonymous callers
  if (get('SELECT 1 FROM phone_numbers WHERE number = ?', p)) return false;
  if (isTeamPhone(p)) return false;
  if (svc.contactByPhone(p)) return false;
  if (get('SELECT 1 FROM calls WHERE other_number = ? AND id != ? LIMIT 1', p, exceptCallId)) return false;
  if (get('SELECT 1 FROM messages WHERE other_number = ? AND id != ? LIMIT 1', p, exceptMessageId)) return false;
  return true;
}

// Who gets the alert text: the number's list, or every active admin with a cell saved.
function alertPhones(num) {
  const list = safeJson(num.lead_alert_to, []).map(e164).filter(Boolean);
  if (list.length) return [...new Set(list)];
  return [...new Set(all("SELECT cell_phone FROM users WHERE active = 1 AND role = 'admin' AND cell_phone IS NOT NULL")
    .map((u) => e164(u.cell_phone)).filter(Boolean))];
}

const lineLabel = (num) => num.friendly_name ? `${num.friendly_name} ${prettyPhone(num.number)}` : prettyPhone(num.number);
const clip = (s, n) => (s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s);

async function sendAlert(num, phone, { channel, body }) {
  const what = channel === 'call' ? 'is calling' : 'texted';
  const said = body ? `: "${clip(String(body).trim(), 140)}"` : '';
  const text = `New lead ${prettyPhone(phone)} ${what} ${lineLabel(num)}${said}`;
  svc.notifySlack(`:rotating_light: *${text}*`);
  for (const to of alertPhones(num)) {
    if (to === phone) continue;
    // Sent straight through Twilio (not logged in the shared inbox) so alerts don't clutter it.
    try { await tw.sendSms({ from: num.number, to, body: `Rise Dialer: ${text}` }); }
    catch (e) { console.warn('[leads] alert text failed:', e.message); }
  }
}

async function sendAutoReply(num, phone) {
  const body = String(num.auto_reply_text || '').trim();
  if (!body) return;
  if (svc.isDoNotCall(phone)) return;
  // Only once per lead per number, even if they call several times in a row.
  if (get("SELECT 1 FROM messages WHERE direction = 'outbound' AND our_number = ? AND other_number = ? LIMIT 1", num.number, phone)) return;
  try { await svc.sendText({ from: num.number, to: phone, body, sentBy: 'Auto-reply' }); }
  catch (e) { console.warn('[leads] auto-reply failed:', e.message); }
}

// Called from the call and text webhooks. Never throws, so it can't break a call.
async function handleInbound({ ourNumber, phone, channel, callId, messageId, body }) {
  try {
    const num = svc.numberRow(ourNumber);
    if (!num || (!num.lead_alerts && !num.auto_reply)) return { newLead: false };
    const p = e164(phone);
    if (!isNewLead(p, { exceptCallId: callId || 0, exceptMessageId: messageId || 0 })) return { newLead: false };
    if (channel === 'text' && OPT_OUT.test(String(body || ''))) return { newLead: true };
    if (channel === 'call' && callId) svc.updateCall(callId, { new_lead: 1 }); // auto-reply waits for the call to end
    const jobs = [];
    if (num.lead_alerts) jobs.push(sendAlert(num, p, { channel, body }));
    if (num.auto_reply && channel === 'text') jobs.push(sendAutoReply(num, p));
    await Promise.all(jobs);
    return { newLead: true };
  } catch (e) {
    console.warn('[leads]', e.message);
    return { newLead: false };
  }
}

// Did a person on our side talk to the caller? (Not voicemail, not only the AI.)
function personAnswered(row) {
  if (row.kind === 'ai' || row.voicemail) return false;
  if (row.kind === 'forward') return ['completed', 'in-progress'].includes(row.status) || Boolean(row.taken_leg && row.taken_leg !== 'none');
  return Boolean(row.taken_leg && row.taken_leg !== 'none');
}

// A new lead's first call just ended: if nobody picked up, text them the auto-reply.
async function handleCallEnded(row) {
  try {
    if (!row || row.direction !== 'inbound' || !row.new_lead || personAnswered(row)) return false;
    const num = svc.numberRow(row.our_number);
    if (!num || !num.auto_reply) return false;
    await sendAutoReply(num, e164(row.other_number));
    return true;
  } catch (e) {
    console.warn('[leads]', e.message);
    return false;
  }
}

module.exports = { isNewLead, alertPhones, handleInbound, handleCallEnded, personAnswered };
