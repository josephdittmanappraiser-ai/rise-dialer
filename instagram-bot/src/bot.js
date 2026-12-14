// What happens when a comment or DM comes in.
const config = require('./config');
const { all, get, run, getSetting } = require('./db');
const ig = require('./instagram');
const ai = require('./ai');
const pipedrive = require('./pipedrive');
const crm = require('./crm');
const aiControl = require('./ai-control');

const WINDOW_MS = 24 * 3600e3;          // Instagram's messaging window after the person's last message
const OPT_OUT = /^\s*(stop|unsubscribe|leave me alone|not interested|no thanks|remove me)\s*[.!]*\s*$/i;
const replyDelayMs = () => Number(process.env.REPLY_DELAY_MS ?? 4000); // wait for quick follow-up messages

const now = () => new Date().toISOString();
const json = (s, d) => { try { return JSON.parse(s); } catch { return d; } };
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

async function notifySlack(text) {
  if (!config.slackWebhookUrl) return;
  try {
    await fetch(config.slackWebhookUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) });
  } catch (e) { console.warn('[slack]', e.message); }
}

// ---- rules ---------------------------------------------------------------
function ruleRow(r) {
  return r && { ...r, keywords: json(r.keywords, []), media_ids: json(r.media_ids, []), comment_replies: json(r.comment_replies, []) };
}
const listRules = () => all('SELECT * FROM rules ORDER BY id').map(ruleRow);

function matchRule(text, { channel, mediaId }) {
  const t = String(text || '');
  for (const r of listRules()) {
    if (!r.active) continue;
    if (channel === 'comment' && !r.on_comments) continue;
    if (channel === 'dm' && !r.on_dms) continue;
    if (channel === 'comment' && r.media_ids.length && !r.media_ids.includes(String(mediaId))) continue;
    const hit = r.keywords.some((k) => k && new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRe(String(k).trim())}($|[^\\p{L}\\p{N}])`, 'iu').test(t));
    if (hit) return r;
  }
  return null;
}

function fill(template, convo) {
  const first = String(convo.name || '').split(' ')[0];
  return String(template || '')
    .replace(/\{username\}/g, convo.username ? `@${convo.username}` : '')
    .replace(/\{first_name\}/g, first || '')
    .replace(/\s+([!,.?])/g, '$1').replace(/ {2,}/g, ' ').trim();
}

// ---- conversations -------------------------------------------------------
async function conversationFor(igUserId, { username } = {}) {
  let c = get('SELECT * FROM conversations WHERE ig_user_id = ?', igUserId);
  if (!c) {
    run('INSERT INTO conversations (ig_user_id, username) VALUES (?, ?)', igUserId, username || null);
    c = get('SELECT * FROM conversations WHERE ig_user_id = ?', igUserId);
    if (!c.username || !c.name) {
      const p = await ig.getProfile(igUserId);
      if (p.username || p.name) run('UPDATE conversations SET username = COALESCE(username, ?), name = COALESCE(name, ?) WHERE id = ?', p.username || null, p.name || null, c.id);
      c = get('SELECT * FROM conversations WHERE id = ?', c.id);
    }
  } else if (username && !c.username) {
    run('UPDATE conversations SET username = ? WHERE id = ?', username, c.id);
    c = get('SELECT * FROM conversations WHERE id = ?', c.id);
  }
  return c;
}

const inWindow = (c) => Boolean(c.last_inbound_at && Date.now() - Date.parse(c.last_inbound_at) < WINDOW_MS);

function logMessage(convoId, { mid, direction, sentBy, text }) {
  try {
    run('INSERT INTO messages (conversation_id, mid, direction, sent_by, text, created_at) VALUES (?, ?, ?, ?, ?, ?)', convoId, mid || null, direction, sentBy, text, now());
    return true;
  } catch (e) {
    if (/UNIQUE/.test(e.message)) return false; // already have it (webhook retry / echo)
    throw e;
  }
}

async function send(convo, text, sentBy) {
  if (!text || !String(text).trim()) return false;
  if (!inWindow(convo)) { console.warn(`[send] outside 24h window for ${convo.ig_user_id}; not sent`); return false; }
  const parts = ig.chunks(text);
  const ids = await ig.sendText(convo.ig_user_id, text);
  parts.forEach((p, i) => logMessage(convo.id, { mid: ids[i] || null, direction: 'out', sentBy, text: p }));
  run('UPDATE conversations SET last_outbound_at = ? WHERE id = ?', now(), convo.id);
  return true;
}

// ---- leads ---------------------------------------------------------------
const LEAD_FIELDS = ['name', 'phone', 'email', 'move_date', 'budget', 'bedrooms', 'area', 'notes'];
const leadFor = (convoId) => get('SELECT * FROM leads WHERE conversation_id = ?', convoId);

async function saveLead(convo, fields) {
  const clean = Object.fromEntries(Object.entries(fields || {}).filter(([k, v]) => LEAD_FIELDS.includes(k) && v));
  if (!Object.keys(clean).length) return leadFor(convo.id);
  let lead = leadFor(convo.id);
  if (!lead) { run('INSERT INTO leads (conversation_id) VALUES (?)', convo.id); lead = leadFor(convo.id); }
  if (clean.notes && lead.notes && !lead.notes.includes(clean.notes)) clean.notes = `${lead.notes}; ${clean.notes}`;
  const keys = Object.keys(clean);
  run(`UPDATE leads SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`, ...keys.map((k) => clean[k]), now(), lead.id);
  if (clean.name && !convo.name) run('UPDATE conversations SET name = ? WHERE id = ?', clean.name, convo.id);
  lead = leadFor(convo.id);
  if (!lead.qualified && lead.phone) {
    run('UPDATE leads SET qualified = 1 WHERE id = ?', lead.id);
    lead = leadFor(convo.id);
    await onQualified(convo, lead);
  }
  return lead;
}

async function onQualified(convo, lead) {
  const who = convo.username ? `@${convo.username}` : convo.ig_user_id;
  const bits = [lead.name, lead.phone, lead.move_date && `moving ${lead.move_date}`, lead.budget && `budget ${lead.budget}`, lead.bedrooms && `${lead.bedrooms} bed`, lead.area].filter(Boolean);
  let pdNote = '';
  // Everything after Instagram happens by text: the lead goes straight into the pipeline,
  // and the first stage's intro text goes out through JustCall.
  try {
    const { deal, created } = crm.createDeal({
      name: lead.name || convo.name, phone: lead.phone, email: lead.email, move_date: lead.move_date, budget: lead.budget,
      bedrooms: lead.bedrooms, area: lead.area, notes: [lead.notes, convo.username ? `Instagram @${convo.username}` : ''].filter(Boolean).join('; '),
      source: 'Instagram',
    });
    run('UPDATE deals SET ig_conversation_id = COALESCE(ig_conversation_id, ?) WHERE id = ?', convo.id, deal.id);
    pdNote += created ? ` — added to the pipeline (deal #${deal.id})` : ` — matched existing deal #${deal.id}`;
  } catch (e) { pdNote += ` — pipeline failed: ${e.message}`; }
  if (pipedrive.isConfigured()) {
    try {
      const ref = await pipedrive.pushLead(lead, convo);
      run('UPDATE leads SET pipedrive_ref = ?, pipedrive_error = NULL WHERE id = ?', ref, lead.id);
      pdNote += ` — added to Pipedrive (${ref.replace(':', ' ')})`;
    } catch (e) {
      run('UPDATE leads SET pipedrive_error = ? WHERE id = ?', e.message, lead.id);
      pdNote += ` — Pipedrive failed: ${e.message}`;
    }
  }
  await notifySlack(`:house: *New Instagram lead* ${who}: ${bits.join(' · ')}${pdNote}\n${config.publicUrl}/#c${convo.id}`);
}

async function pushToPipedrive(leadId) {
  const lead = get('SELECT * FROM leads WHERE id = ?', leadId);
  if (!lead) throw new Error('Lead not found');
  const convo = get('SELECT * FROM conversations WHERE id = ?', lead.conversation_id);
  const ref = await pipedrive.pushLead(lead, convo);
  run('UPDATE leads SET pipedrive_ref = ?, pipedrive_error = NULL WHERE id = ?', ref, lead.id);
  return ref;
}

// ---- AI replies (debounced per conversation) -----------------------------
const timers = new Map();
const running = new Map();

function scheduleReply(convoId) {
  clearTimeout(timers.get(convoId));
  timers.set(convoId, setTimeout(() => {
    timers.delete(convoId);
    const prev = running.get(convoId) || Promise.resolve();
    const job = prev.then(() => aiReply(convoId)).catch((e) => console.error('[ai]', e.message));
    running.set(convoId, job);
  }, replyDelayMs()));
}

async function aiReply(convoId) {
  let convo = get('SELECT * FROM conversations WHERE id = ?', convoId);
  if (!convo || convo.mode !== 'bot' || !ai.isConfigured()) return;
  if (!aiControl.switches().instagram) return; // master switch off: the waiting flag picks it up
  const history = all('SELECT direction, text FROM messages WHERE conversation_id = ? ORDER BY id DESC LIMIT 40', convoId).reverse();
  if (!history.length || history[history.length - 1].direction !== 'in') return; // already answered
  const rule = convo.rule_id ? ruleRow(get('SELECT * FROM rules WHERE id = ?', convo.rule_id)) : null;
  const out = await ai.generate({ history, ruleContext: rule && rule.ai_context, lead: leadFor(convoId), username: convo.username });
  await saveLead(convo, out.lead);
  convo = get('SELECT * FROM conversations WHERE id = ?', convoId);
  if (convo.mode !== 'bot' || !aiControl.switches().instagram) return; // a teammate jumped in while Claude was thinking
  if (out.text && await send(convo, out.text, 'bot')) {
    const sent = get("SELECT id FROM messages WHERE conversation_id = ? AND sent_by = 'bot' ORDER BY id DESC LIMIT 1", convoId);
    const context = history.filter((m) => m.direction === 'in').map((m) => m.text).join('\n');
    try {
      await aiControl.reviewReply({ channel: 'instagram', conversationId: convoId, messageId: sent && sent.id, text: out.text, context, who: convo.username ? `@${convo.username}` : convo.name });
    } catch (e) { console.warn('[ai-review]', e.message); }
  }
  if (out.handoff) {
    run("UPDATE conversations SET mode = 'human' WHERE id = ?", convoId);
    aiControl.flagHandoff({ channel: 'instagram', conversationId: convoId, reason: out.handoff });
    const who = convo.username ? `@${convo.username}` : convo.ig_user_id;
    await notifySlack(`:raising_hand: *Instagram DM needs a person* ${who}: ${out.handoff}\n${config.publicUrl}/#c${convoId}`);
  }
}

// ---- webhook events ------------------------------------------------------
async function handleMessage(ev, ownId) {
  const msg = ev.message;
  if (!msg || msg.is_deleted) return;
  const fromUs = msg.is_echo || (ev.sender && ev.sender.id === ownId);
  const otherId = fromUs ? ev.recipient && ev.recipient.id : ev.sender && ev.sender.id;
  if (!otherId) return;
  const text = msg.text || (msg.attachments && msg.attachments.length ? `[${msg.attachments.map((a) => a.type || 'attachment').join(', ')}]` : '');

  if (fromUs) {
    // Our own sends come back as echoes; anything else was typed by a teammate in the Instagram app.
    if (msg.mid && get('SELECT 1 FROM messages WHERE mid = ?', msg.mid)) return;
    await new Promise((r) => setTimeout(r, Number(process.env.ECHO_WAIT_MS ?? 1500)));
    if (msg.mid && get('SELECT 1 FROM messages WHERE mid = ?', msg.mid)) return;
    const convo = await conversationFor(otherId);
    if (logMessage(convo.id, { mid: msg.mid, direction: 'out', sentBy: 'team (Instagram app)', text })) {
      run("UPDATE conversations SET last_outbound_at = ?, mode = CASE WHEN mode = 'bot' THEN 'human' ELSE mode END WHERE id = ?", now(), convo.id);
    }
    return;
  }

  const convo0 = await conversationFor(otherId);
  if (!logMessage(convo0.id, { mid: msg.mid, direction: 'in', sentBy: 'user', text })) return; // duplicate delivery
  run('UPDATE conversations SET last_inbound_at = ?, followup_sent = 0, unread = unread + 1 WHERE id = ?', now(), convo0.id);
  let convo = get('SELECT * FROM conversations WHERE id = ?', convo0.id);

  if (OPT_OUT.test(text)) {
    if (convo.mode === 'bot') {
      run("UPDATE conversations SET mode = 'closed' WHERE id = ?", convo.id);
      await send(convo, 'No problem, we won’t message you again. Reach out anytime if you need help finding a place! 🙌', 'bot');
    }
    return;
  }
  if (convo.mode === 'closed') {
    // They came back on their own, so it's fine to help again.
    run("UPDATE conversations SET mode = 'bot' WHERE id = ?", convo.id);
    convo = get('SELECT * FROM conversations WHERE id = ?', convo.id);
  }
  if (convo.mode !== 'bot') return; // a person is handling this one

  const rule = matchRule(text, { channel: 'dm' });
  if (rule && rule.id !== convo.rule_id && rule.dm_text) {
    run('UPDATE conversations SET rule_id = ? WHERE id = ?', rule.id, convo.id);
    convo = get('SELECT * FROM conversations WHERE id = ?', convo.id);
    await send(convo, fill(rule.dm_text, convo), 'keyword');
    return; // the keyword DM asks a question; Claude takes it from their answer
  }
  if (rule && rule.id !== convo.rule_id) run('UPDATE conversations SET rule_id = ? WHERE id = ?', rule.id, convo.id);
  scheduleReply(convo.id);
}

async function handleComment(value, ownId) {
  const from = value.from || {};
  if (!value.id || !from.id || from.id === ownId) return;
  const commentId = String(value.id);
  try {
    run('INSERT INTO comments (comment_id, ig_user_id, username, media_id, text, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      commentId, from.id, from.username || null, value.media && value.media.id, value.text || '', now());
  } catch (e) { if (/UNIQUE/.test(e.message)) return; throw e; }

  const rule = matchRule(value.text, { channel: 'comment', mediaId: value.media && value.media.id });
  if (!rule) { run("UPDATE comments SET result = 'no keyword' WHERE comment_id = ?", commentId); return; }
  run('UPDATE comments SET rule_id = ? WHERE comment_id = ?', rule.id, commentId);

  const results = [];
  let convo = await conversationFor(from.id, { username: from.username });
  if (rule.comment_replies.length) {
    const pick = rule.comment_replies[Math.floor(Math.random() * rule.comment_replies.length)];
    try { await ig.replyToComment(commentId, fill(pick, convo)); results.push('public reply'); }
    catch (e) { results.push(`public reply failed: ${e.message}`); }
  }
  // Don't DM the same person the same keyword message twice in a day (people comment twice).
  const recent = get(
    "SELECT 1 FROM messages WHERE conversation_id = ? AND sent_by = 'keyword' AND created_at > ? LIMIT 1",
    convo.id, new Date(Date.now() - WINDOW_MS).toISOString(),
  );
  if (rule.dm_text && convo.mode !== 'closed' && !(recent && convo.rule_id === rule.id)) {
    try {
      const text = fill(rule.dm_text, convo);
      const ids = await ig.privateReply(commentId, text);
      logMessage(convo.id, { mid: ids[0] || null, direction: 'out', sentBy: 'keyword', text });
      run('UPDATE conversations SET rule_id = ?, last_outbound_at = ? WHERE id = ?', rule.id, now(), convo.id);
      results.push('DM sent');
    } catch (e) { results.push(`DM failed: ${e.message}`); }
  } else if (rule.dm_text) results.push('DM skipped (already sent)');
  run('UPDATE comments SET result = ? WHERE comment_id = ?', results.join('; ') || 'matched', commentId);
}

async function handleWebhook(body) {
  if (!body || !Array.isArray(body.entry)) return;
  for (const entry of body.entry) {
    const ownId = ig.accountId() || String(entry.id || '');
    for (const ev of entry.messaging || []) {
      try { await handleMessage(ev, ownId); } catch (e) { console.error('[webhook] message', e.message); }
    }
    for (const ch of entry.changes || []) {
      if (ch.field !== 'comments' && ch.field !== 'live_comments') continue;
      try { await handleComment(ch.value || {}, ownId); } catch (e) { console.error('[webhook] comment', e.message); }
    }
  }
}

// ---- team replies & follow-ups --------------------------------------------
async function teamReply(convoId, text) {
  const convo = get('SELECT * FROM conversations WHERE id = ?', convoId);
  if (!convo) throw new Error('Conversation not found');
  if (!inWindow(convo)) throw new Error('Instagram only allows replies within 24 hours of their last message.');
  // Log before sending so the echo isn't mistaken for a reply typed in the Instagram app.
  const ids = await ig.sendText(convo.ig_user_id, text);
  ig.chunks(text).forEach((p, i) => logMessage(convo.id, { mid: ids[i] || null, direction: 'out', sentBy: 'team', text: p }));
  run("UPDATE conversations SET last_outbound_at = ?, mode = 'human', unread = 0 WHERE id = ?", now(), convo.id);
}

// One nudge if they go quiet after our reply, while the 24-hour window is still open.
async function runFollowups() {
  const hours = Number(getSetting('followup_hours', '4'));
  const text = getSetting('followup_text', 'Hey! Just checking in, still looking for a place? 🏙️ If you send me your move date and budget I can have a locator pull the best specials for you.');
  if (!hours || !text || !ig.isConnected()) return 0;
  const before = new Date(Date.now() - hours * 3600e3).toISOString();
  const after = new Date(Date.now() - WINDOW_MS + 30 * 60e3).toISOString();
  const due = all(
    `SELECT c.* FROM conversations c LEFT JOIN leads l ON l.conversation_id = c.id
     WHERE c.mode = 'bot' AND c.followup_sent = 0 AND c.last_inbound_at < ? AND c.last_inbound_at > ?
       AND c.last_outbound_at > c.last_inbound_at AND COALESCE(l.qualified, 0) = 0`, before, after);
  let n = 0;
  for (const c of due) {
    try { if (await send(c, fill(text, c), 'follow-up')) n++; } catch (e) { console.warn('[follow-up]', e.message); }
    run('UPDATE conversations SET followup_sent = 1 WHERE id = ?', c.id);
  }
  return n;
}

module.exports = {
  handleWebhook, matchRule, listRules, ruleRow, teamReply, runFollowups, saveLead, pushToPipedrive, notifySlack, fill, inWindow,
};
