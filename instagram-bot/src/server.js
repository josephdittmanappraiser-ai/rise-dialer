const path = require('path');
const crypto = require('crypto');
const express = require('express');
const config = require('./config');
const { all, get, run, getSetting, setSetting } = require('./db');
const ig = require('./instagram');
const ai = require('./ai');
const bot = require('./bot');
const pipedrive = require('./pipedrive');
const crm = require('./crm');
const smsAi = require('./sms-ai');
const jc = require('./justcall');
const airtable = require('./airtable');
const inv = require('./invoices');
const mailer = require('./mailer');
const importer = require('./importer');
const backup = require('./backup');
const aiControl = require('./ai-control');

const randomToken = (n = 24) => crypto.randomBytes(n).toString('base64url');
if (!getSetting('verify_token')) setSetting('verify_token', config.instagram.verifyToken || randomToken(18));
if (config.instagram.verifyToken) setSetting('verify_token', config.instagram.verifyToken);
// A pasted token (IG_ACCESS_TOKEN) is used until the account is connected with the button.
if (config.instagram.accessToken && !getSetting('ig_token') && !getSetting('ig_user_id')) {
  ig.saveToken(config.instagram.accessToken).then((i) => console.log(`[instagram] Using pasted token for @${i.username}`))
    .catch((e) => console.warn('[instagram] Pasted token not usable yet:', e.message));
}

crm.seedStages();
crm.setNotifier(bot.notifySlack);
aiControl.setNotifier(bot.notifySlack);
crm.setInboundHandler((dealId) => {
  if (aiControl.switches().text) return smsAi.scheduleReply(dealId, bot.notifySlack);
  // Texting AI is switched off on the AI page: a person has to answer.
  const d = crm.dealById(dealId);
  const t = get("SELECT body FROM texts WHERE deal_id = ? AND direction = 'in' ORDER BY id DESC LIMIT 1", dealId);
  bot.notifySlack(`:speech_balloon: Text from ${d.name || d.phone} (texting AI is switched off): "${String((t && t.body) || '').slice(0, 140)}" ${config.publicUrl}/#d${dealId}`);
});
if (config.justcall.webhookToken) setSetting('justcall_webhook_token', config.justcall.webhookToken);
if (!getSetting('justcall_webhook_token')) setSetting('justcall_webhook_token', randomToken(18));
if (process.env.MCP_TOKEN) setSetting('mcp_token', process.env.MCP_TOKEN);
if (!getSetting('mcp_token')) setSetting('mcp_token', randomToken(24));
// Entering "Tour scheduled" emails the guest card to the property (when email is set up and the property's email is known).
crm.setStageHook(async (dealId, stage) => {
  if (!/tour scheduled/i.test(stage.name) || inv.company().auto_guest_card !== '1' || !mailer.isConfigured()) return;
  const d = crm.dealById(dealId);
  if (d && d.property_email && !d.guest_card_sent_at) await inv.sendGuestCard(dealId);
});

// Starter keyword workflows (edit or delete them on the Keywords page).
if (!getSetting('seeded_rules_v1')) {
  const add = (r) => run(
    'INSERT INTO rules (name, keywords, on_comments, on_dms, comment_replies, dm_text, ai_context, active) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    r.name, JSON.stringify(r.keywords), 1, 1, JSON.stringify(r.comment_replies), r.dm_text, r.ai_context, 1,
  );
  add({
    name: 'Loft reel',
    keywords: ['LOFT'],
    comment_replies: ['Sent you a DM! 📩', 'Check your DMs 🙌', 'Just messaged you! 🏙️'],
    dm_text: 'Hey {first_name}! Thanks for commenting 🙌 I can send you pricing and current specials on this loft and others like it. When are you looking to move?',
    ai_context: 'They commented LOFT on a reel showing a two-story loft (for example the largest unit at Parkside Residences at Discovery Green, downtown Houston). We do not have live pricing here; a locator sends current pricing and specials.',
  });
  add({
    name: 'Pricing / info',
    keywords: ['PRICE', 'INFO', 'DEALS', 'SPECIALS'],
    comment_replies: ['Sent you a DM! 📩', 'Check your DMs 🙌'],
    dm_text: 'Hey {first_name}! Happy to help 🏙️ We find Houston renters the best specials (often 2–3 months free) plus cash back up to $500, depending on the place you pick, all free. When are you looking to move?',
    ai_context: 'They asked for pricing or info on a post. We do not have live pricing here; a locator sends current pricing and specials.',
  });
  setSetting('seeded_rules_v1', '1');
}

// ---- login (one shared login from ADMIN_EMAIL / ADMIN_PASSWORD) -----------
function cookies(req) {
  return Object.fromEntries(String(req.headers.cookie || '').split(';').map((p) => p.trim().split('=')).filter((p) => p[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join('='))]));
}
function loggedIn(req) {
  const t = cookies(req).igsid;
  return Boolean(t && get('SELECT 1 FROM sessions WHERE token = ? AND expires_at > ?', t, new Date().toISOString()));
}
function requireLogin(req, res, next) {
  if (!loggedIn(req)) return res.status(401).json({ error: 'Not logged in' });
  next();
}
const same = (a, b) => { const x = Buffer.from(String(a)); const y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

const app = express();
app.set('trust proxy', true);
app.disable('x-powered-by');
app.get('/healthz', (req, res) => res.json({ ok: true }));
// Claude's connector checks OAuth discovery paths first; this server uses a secret link instead.
app.all(/^\/\.well-known\//, (req, res) => res.status(404).json({ error: 'not_found' }));
app.all(/^\/(register|authorize|token|oauth)(\/|$)/, (req, res) => res.status(404).json({ error: 'not_found' }));
app.use('/mcp', require('./mcp'));
// Public invoice page (the link emailed to the property).
app.get('/i/:token', (req, res) => {
  const i = get('SELECT * FROM invoices WHERE public_token = ?', String(req.params.token));
  if (!i || i.status === 'void') return res.status(404).send('Invoice not found');
  res.type('html').send(inv.renderHtml(i));
});

// ---- Instagram webhook -----------------------------------------------------
app.get('/webhook', (req, res) => {
  const q = req.query;
  if (q['hub.mode'] === 'subscribe' && q['hub.verify_token'] === getSetting('verify_token')) return res.status(200).send(String(q['hub.challenge']));
  res.sendStatus(403);
});
app.post('/webhook', express.raw({ type: '*/*', limit: '2mb' }), (req, res) => {
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
  if (!ig.validSignature(raw, req.get('x-hub-signature-256'))) return res.sendStatus(401);
  res.sendStatus(200); // answer fast; Meta retries slow webhooks
  let body;
  try { body = JSON.parse(raw.toString('utf8')); } catch { return; }
  setSetting('last_webhook_at', new Date().toISOString());
  bot.handleWebhook(body).catch((e) => console.error('[webhook]', e));
});

// ---- JustCall webhook (texts in/out on the apartment line) -----------------
// JustCall → Settings → Webhooks: add this URL for "SMS Received", "SMS Sent" and "SMS Status Updated".
app.post('/justcall/webhook/:token', express.json({ limit: '1mb' }), (req, res) => {
  if (!same(req.params.token, getSetting('justcall_webhook_token') || '')) return res.sendStatus(401);
  res.json({ ok: true });
  setSetting('last_justcall_webhook_at', new Date().toISOString());
  crm.handleJustCall(req.body || {}).catch((e) => console.error('[justcall]', e));
});

// ---- connect Instagram -----------------------------------------------------
app.get('/auth/instagram/start', (req, res) => {
  if (!loggedIn(req)) return res.redirect('/');
  if (!config.instagram.appId || !config.instagram.appSecret) return res.status(400).send('Set IG_APP_ID and IG_APP_SECRET in Railway first.');
  const state = randomToken(16);
  setSetting('oauth_state', state);
  res.redirect(ig.authorizeUrl(state));
});
app.get('/auth/instagram/callback', async (req, res) => {
  if (!req.query.code || req.query.state !== getSetting('oauth_state')) return res.redirect('/?connect=failed#settings');
  try {
    const info = await ig.exchangeCode(req.query.code);
    setSetting('oauth_state', '');
    res.redirect(`/?connect=ok&u=${encodeURIComponent(info.username || '')}#settings`);
  } catch (e) {
    setSetting('connect_error', e.message);
    res.redirect('/?connect=failed#settings');
  }
});

// ---- dashboard API --------------------------------------------------------
const api = express.Router();
api.use(express.json({ limit: '1mb' }));

api.post('/login', (req, res) => {
  const { email, password } = req.body || {};
  if (!config.admin.email || !config.admin.password) return res.status(500).json({ error: 'Set ADMIN_EMAIL and ADMIN_PASSWORD in Railway.' });
  if (!same(String(email || '').toLowerCase(), config.admin.email.toLowerCase()) || !same(password || '', config.admin.password)) {
    return res.status(401).json({ error: 'Wrong email or password' });
  }
  const token = randomToken(32);
  run('INSERT INTO sessions (token, expires_at) VALUES (?, ?)', token, new Date(Date.now() + 30 * 86400e3).toISOString());
  const secure = config.publicUrl.startsWith('https') ? '; Secure' : '';
  res.setHeader('Set-Cookie', `igsid=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${30 * 86400}${secure}`);
  res.json({ ok: true });
});
api.post('/logout', (req, res) => {
  const t = cookies(req).igsid;
  if (t) run('DELETE FROM sessions WHERE token = ?', t);
  res.setHeader('Set-Cookie', 'igsid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
  res.json({ ok: true });
});
api.get('/me', (req, res) => res.json({ loggedIn: loggedIn(req), business: config.businessName }));

api.use(requireLogin);

api.get('/status', (req, res) => res.json({
  business: config.businessName,
  connected: ig.isConnected(),
  username: getSetting('ig_username'),
  appConfigured: Boolean(config.instagram.appId && config.instagram.appSecret),
  webhookUrl: `${config.publicUrl}/webhook`,
  redirectUri: ig.redirectUri(),
  verifyToken: getSetting('verify_token'),
  subscribedAt: getSetting('ig_subscribed_at'),
  subscribeError: getSetting('ig_subscribe_error'),
  connectError: getSetting('connect_error'),
  tokenExpiresAt: getSetting('ig_token_expires_at'),
  lastWebhookAt: getSetting('last_webhook_at'),
  ai: ai.isConfigured(), aiModel: config.ai.model,
  pipedrive: pipedrive.isConfigured(), pipedriveMode: config.pipedrive.stageId ? 'deal' : 'lead',
  slack: Boolean(config.slackWebhookUrl),
}));

api.post('/subscribe', async (req, res) => {
  try { await ig.subscribe(); setSetting('ig_subscribed_at', new Date().toISOString()); setSetting('ig_subscribe_error', ''); res.json({ ok: true }); }
  catch (e) { setSetting('ig_subscribe_error', e.message); res.status(400).json({ error: e.message }); }
});
api.post('/token', async (req, res) => {
  try { const info = await ig.saveToken(String(req.body.token || '').trim()); res.json({ ok: true, username: info.username }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

api.get('/settings', (req, res) => res.json({
  ai_instructions: getSetting('ai_instructions') || ai.DEFAULT_INSTRUCTIONS,
  followup_hours: Number(getSetting('followup_hours', '4')),
  followup_text: getSetting('followup_text', 'Hey! Just checking in, still looking for a place? 🏙️ If you send me your move date and budget I can have a locator pull the best specials for you.'),
}));
api.put('/settings', (req, res) => {
  const b = req.body || {};
  if (b.ai_instructions !== undefined) setSetting('ai_instructions', String(b.ai_instructions).trim() === ai.DEFAULT_INSTRUCTIONS.trim() ? '' : b.ai_instructions);
  if (b.followup_hours !== undefined) setSetting('followup_hours', Math.max(0, Math.min(23, Number(b.followup_hours) || 0)));
  if (b.followup_text !== undefined) setSetting('followup_text', b.followup_text);
  res.json({ ok: true });
});

// Keyword workflows
const ruleFields = (b) => ({
  name: String(b.name || 'Untitled').slice(0, 80),
  keywords: JSON.stringify((Array.isArray(b.keywords) ? b.keywords : String(b.keywords || '').split(',')).map((k) => String(k).trim()).filter(Boolean)),
  on_comments: b.on_comments ? 1 : 0,
  on_dms: b.on_dms ? 1 : 0,
  media_ids: JSON.stringify((Array.isArray(b.media_ids) ? b.media_ids : String(b.media_ids || '').split(',')).map((k) => String(k).trim()).filter(Boolean)),
  comment_replies: JSON.stringify((Array.isArray(b.comment_replies) ? b.comment_replies : String(b.comment_replies || '').split('\n')).map((k) => String(k).trim()).filter(Boolean)),
  dm_text: String(b.dm_text || ''),
  ai_context: String(b.ai_context || ''),
  active: b.active === false || b.active === 0 ? 0 : 1,
});
api.get('/rules', (req, res) => res.json(bot.listRules()));
api.post('/rules', (req, res) => {
  const f = ruleFields(req.body || {});
  const r = run(`INSERT INTO rules (${Object.keys(f).join(', ')}) VALUES (${Object.keys(f).map(() => '?').join(', ')})`, ...Object.values(f));
  res.json(bot.ruleRow(get('SELECT * FROM rules WHERE id = ?', Number(r.lastInsertRowid))));
});
api.put('/rules/:id', (req, res) => {
  const f = ruleFields(req.body || {});
  run(`UPDATE rules SET ${Object.keys(f).map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, ...Object.values(f), Number(req.params.id));
  res.json(bot.ruleRow(get('SELECT * FROM rules WHERE id = ?', Number(req.params.id))));
});
api.delete('/rules/:id', (req, res) => { run('DELETE FROM rules WHERE id = ?', Number(req.params.id)); res.json({ ok: true }); });

// Inbox
api.get('/conversations', (req, res) => {
  res.json(all(`
    SELECT c.*, l.qualified, l.phone, l.pipedrive_ref,
      (SELECT text FROM messages m WHERE m.conversation_id = c.id ORDER BY id DESC LIMIT 1) AS last_text,
      (SELECT created_at FROM messages m WHERE m.conversation_id = c.id ORDER BY id DESC LIMIT 1) AS last_at
    FROM conversations c LEFT JOIN leads l ON l.conversation_id = c.id
    ORDER BY COALESCE(last_at, c.created_at) DESC LIMIT 300`).map((c) => ({ ...c, can_reply: bot.inWindow(c) })));
});
api.get('/conversations/:id', (req, res) => {
  const c = get('SELECT * FROM conversations WHERE id = ?', Number(req.params.id));
  if (!c) return res.status(404).json({ error: 'Not found' });
  run('UPDATE conversations SET unread = 0 WHERE id = ?', c.id);
  res.json({
    conversation: { ...c, can_reply: bot.inWindow(c) },
    messages: all('SELECT * FROM messages WHERE conversation_id = ? ORDER BY id', c.id),
    lead: get('SELECT * FROM leads WHERE conversation_id = ?', c.id) || null,
    rule: c.rule_id ? bot.ruleRow(get('SELECT * FROM rules WHERE id = ?', c.rule_id)) : null,
  });
});
api.post('/conversations/:id/reply', async (req, res) => {
  try { await bot.teamReply(Number(req.params.id), String(req.body.text || '').trim()); res.json({ ok: true }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});
api.post('/conversations/:id/mode', (req, res) => {
  const mode = ['bot', 'human', 'closed'].includes(req.body.mode) ? req.body.mode : 'bot';
  run('UPDATE conversations SET mode = ? WHERE id = ?', mode, Number(req.params.id));
  res.json({ ok: true });
});
api.put('/conversations/:id/lead', async (req, res) => {
  const c = get('SELECT * FROM conversations WHERE id = ?', Number(req.params.id));
  if (!c) return res.status(404).json({ error: 'Not found' });
  res.json(await bot.saveLead(c, req.body || {}));
});

// Leads
api.get('/leads', (req, res) => res.json(all(`
  SELECT l.*, c.username, c.ig_user_id FROM leads l JOIN conversations c ON c.id = l.conversation_id
  ORDER BY l.updated_at DESC LIMIT 500`)));
api.post('/leads/:id/pipedrive', async (req, res) => {
  if (!pipedrive.isConfigured()) return res.status(400).json({ error: 'Set PIPEDRIVE_API_TOKEN in Railway first.' });
  try { res.json({ ok: true, ref: await bot.pushToPipedrive(Number(req.params.id)) }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});
api.get('/comments', (req, res) => res.json(all('SELECT * FROM comments ORDER BY created_at DESC LIMIT 200')));

// ---- CRM -----------------------------------------------------------------
const dealOut = (d) => d && { ...d, stage: crm.stageById(d.stage_id) || null, dialer_url: d.phone ? jc.dialerUrl(d.phone) : null };
api.get('/crm/status', (req, res) => res.json({
  justcall: jc.isConfigured(), justcallNumbers: config.justcall.numbers,
  justcallWebhookUrl: `${config.publicUrl}/justcall/webhook/${getSetting('justcall_webhook_token')}`,
  lastJustcallWebhookAt: getSetting('last_justcall_webhook_at'),
  airtable: airtable.isConfigured(), smsModel: config.crm.smsModel, textHours: config.crm.textHours,
}));
api.get('/stages', (req, res) => res.json(crm.listStages()));
api.post('/stages', (req, res) => {
  const b = req.body || {};
  const pos = (get('SELECT MAX(position) AS m FROM stages') || {}).m ?? -1;
  const r = run('INSERT INTO stages (name, position, auto_text, followup_days, followup_text, max_followups, is_won) VALUES (?, ?, ?, ?, ?, ?, ?)',
    String(b.name || 'New stage'), pos + 1, b.auto_text || '', Number(b.followup_days) || 0, b.followup_text || '', Number(b.max_followups) || 0, b.is_won ? 1 : 0);
  res.json(crm.stageById(Number(r.lastInsertRowid)));
});
api.put('/stages/:id', (req, res) => {
  const b = req.body || {};
  const s = crm.stageById(Number(req.params.id));
  if (!s) return res.status(404).json({ error: 'Not found' });
  run('UPDATE stages SET name = ?, position = ?, auto_text = ?, followup_days = ?, followup_text = ?, max_followups = ?, is_won = ? WHERE id = ?',
    b.name ?? s.name, b.position ?? s.position, b.auto_text ?? s.auto_text, b.followup_days !== undefined ? Number(b.followup_days) || 0 : s.followup_days,
    b.followup_text ?? s.followup_text, b.max_followups !== undefined ? Number(b.max_followups) || 0 : s.max_followups, b.is_won !== undefined ? (b.is_won ? 1 : 0) : s.is_won, s.id);
  res.json(crm.stageById(s.id));
});
api.delete('/stages/:id', (req, res) => {
  const id = Number(req.params.id);
  if (get('SELECT 1 FROM deals WHERE stage_id = ? LIMIT 1', id)) return res.status(400).json({ error: 'Move the deals out of this stage first.' });
  run('DELETE FROM stages WHERE id = ?', id);
  res.json({ ok: true });
});

// Filters: q (name/phone/notes), stage, status, source, area, budget_max, beds, move_from, move_to, followup_due, unread
api.get('/deals', (req, res) => {
  const q = req.query;
  const where = [];
  const args = [];
  const status = q.status || 'open';
  if (status !== 'all') { where.push('d.status = ?'); args.push(status); }
  if (q.stage) { where.push('d.stage_id = ?'); args.push(Number(q.stage)); }
  if (q.source) { where.push('d.source = ?'); args.push(q.source); }
  if (q.q) {
    const like = `%${String(q.q).trim()}%`;
    const digits = String(q.q).replace(/\D/g, '');
    where.push(`(d.name LIKE ? OR d.notes LIKE ? OR d.property_name LIKE ? OR d.email LIKE ?${digits.length >= 3 ? ' OR d.phone LIKE ?' : ''})`);
    args.push(like, like, like, like); if (digits.length >= 3) args.push(`%${digits}%`);
  }
  if (q.area) { where.push('d.area LIKE ?'); args.push(`%${q.area}%`); }
  if (q.beds) { where.push('d.bedrooms LIKE ?'); args.push(`%${q.beds}%`); }
  if (q.unread === '1') where.push('d.unread > 0');
  if (q.needs_person === '1') where.push("d.ai_on = 0 AND d.status = 'open'");
  if (q.waiting === '1') where.push('d.last_inbound_at > COALESCE(d.last_outbound_at, \'\')');
  let rows = all(`SELECT d.*, (SELECT body FROM texts t WHERE t.deal_id = d.id ORDER BY t.id DESC LIMIT 1) AS last_text,
      (SELECT created_at FROM texts t WHERE t.deal_id = d.id ORDER BY t.id DESC LIMIT 1) AS last_text_at
    FROM deals d ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY COALESCE(last_text_at, d.updated_at) DESC LIMIT 1000`, ...args);
  const money = (s) => { const m = String(s || '').replace(/,/g, '').match(/\d{3,5}/g); return m ? Math.max(...m.map(Number)) : null; };
  if (q.budget_max) rows = rows.filter((d) => { const b = money(d.budget); return b !== null && b <= Number(q.budget_max); });
  if (q.budget_min) rows = rows.filter((d) => { const b = money(d.budget); return b !== null && b >= Number(q.budget_min); });
  const asDate = (s) => { const t = Date.parse(s); return Number.isNaN(t) ? null : t; };
  if (q.move_from) rows = rows.filter((d) => { const t = asDate(d.move_date); return t !== null && t >= Date.parse(q.move_from); });
  if (q.move_to) rows = rows.filter((d) => { const t = asDate(d.move_date); return t !== null && t <= Date.parse(q.move_to) + 86400e3; });
  res.json(rows.map(dealOut));
});
api.post('/deals', (req, res) => {
  try {
    const b = req.body || {};
    const { deal, created } = crm.createDeal({ source: 'Manual', ...b }, { stageId: b.stage_id ? Number(b.stage_id) : undefined, sendAutoText: b.send_auto_text !== false });
    res.json({ ...dealOut(deal), created });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
api.get('/deals/:id', async (req, res) => {
  const id = Number(req.params.id);
  const d = crm.dealById(id);
  if (!d) return res.status(404).json({ error: 'Not found' });
  if (req.query.sync === '1') { try { await crm.syncTexts(id); } catch (e) { console.warn('[sync]', e.message); } }
  run('UPDATE deals SET unread = 0 WHERE id = ?', id);
  res.json({
    deal: dealOut(crm.dealById(id)),
    texts: all('SELECT * FROM texts WHERE deal_id = ? ORDER BY created_at, id', id),
    activities: all('SELECT * FROM activities WHERE deal_id = ? ORDER BY id DESC LIMIT 100', id),
    outbox: all('SELECT * FROM outbox WHERE deal_id = ? AND sent_at IS NULL AND error IS NULL ORDER BY send_after', id),
    instagram: d.ig_conversation_id ? all('SELECT direction, sent_by, text, created_at FROM messages WHERE conversation_id = ? ORDER BY id', d.ig_conversation_id) : [],
  });
});
api.put('/deals/:id', (req, res) => {
  try { res.json(dealOut(crm.updateDeal(Number(req.params.id), req.body || {}))); }
  catch (e) { res.status(400).json({ error: e.message }); }
});
api.post('/deals/:id/stage', (req, res) => {
  try { res.json(dealOut(crm.moveStage(Number(req.params.id), Number(req.body.stage_id), { sendAutoText: req.body.send_auto_text !== false }))); }
  catch (e) { res.status(400).json({ error: e.message }); }
});
api.post('/deals/:id/status', (req, res) => {
  try { res.json(dealOut(crm.setStatus(Number(req.params.id), req.body.status, req.body.reason))); }
  catch (e) { res.status(400).json({ error: e.message }); }
});
api.post('/deals/:id/text', async (req, res) => {
  const id = Number(req.params.id);
  try {
    await crm.sendNow(id, String(req.body.text || '').trim(), 'team');
    if (req.body.pause_ai !== false) run('UPDATE deals SET ai_on = 0 WHERE id = ?', id);
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
api.post('/deals/:id/note', (req, res) => { crm.activity(Number(req.params.id), 'note', String(req.body.text || '')); res.json({ ok: true }); });
api.post('/deals/:id/call', (req, res) => { crm.activity(Number(req.params.id), 'call', 'Opened in JustCall dialer'); res.json({ ok: true }); });
api.delete('/outbox/:id', (req, res) => { run("UPDATE outbox SET error = 'cancelled' WHERE id = ? AND sent_at IS NULL", Number(req.params.id)); res.json({ ok: true }); });
api.get('/crm/settings', (req, res) => res.json({ sms_instructions: getSetting('sms_instructions') || smsAi.DEFAULT_SMS_INSTRUCTIONS }));
api.put('/crm/settings', (req, res) => {
  const t = String((req.body || {}).sms_instructions || '');
  setSetting('sms_instructions', t.trim() === smsAi.DEFAULT_SMS_INSTRUCTIONS.trim() ? '' : t);
  res.json({ ok: true });
});
api.get('/airtable/search', async (req, res) => {
  if (!airtable.isConfigured()) return res.status(400).json({ error: 'Set AIRTABLE_TOKEN, AIRTABLE_BASE_ID and AIRTABLE_TABLE in Railway.' });
  try { res.json((await airtable.search(req.query.q, 10)).map((r) => ({ id: r.id, fields: r.fields }))); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

// ---- AI control center --------------------------------------------------------
const runScan = () => aiControl.scan({ mailReady: mailer.isConfigured(), autoGuestCard: inv.company().auto_guest_card === '1' });
api.get('/ai/overview', async (req, res) => {
  try { await runScan(); } catch (e) { console.warn('[ai-scan]', e.message); }
  const flags = aiControl.openFlags();
  res.json({
    switches: aiControl.switches(),
    health: {
      claude: ai.isConfigured(), justcall: jc.isConfigured(), airtable: airtable.isConfigured(), instagram: ig.isConnected(),
      slack: Boolean(config.slackWebhookUrl), email: mailer.isConfigured(),
      last_text_webhook_at: getSetting('last_justcall_webhook_at'), last_instagram_webhook_at: getSetting('last_webhook_at'),
    },
    counts: aiControl.counts(flags),
    flags,
    resolved: aiControl.recentlyResolved(20),
    paused: {
      deals: all(`SELECT d.id, d.name, d.phone, d.updated_at, d.last_inbound_at, d.last_outbound_at, s.name AS stage FROM deals d LEFT JOIN stages s ON s.id = d.stage_id
        WHERE d.status = 'open' AND d.ai_on = 0 AND d.do_not_text = 0 ORDER BY d.updated_at DESC LIMIT 200`),
      chats: all("SELECT id, username, name, last_inbound_at, last_outbound_at FROM conversations WHERE mode = 'human' ORDER BY COALESCE(last_inbound_at, created_at) DESC LIMIT 100"),
    },
    active_leads: get("SELECT COUNT(*) AS n FROM deals WHERE status = 'open' AND ai_on = 1 AND do_not_text = 0").n,
    stats: aiControl.stats(req.query.days),
    settings: aiControl.settings(),
    last_scan_at: getSetting('ai_last_scan_at'),
  });
});
api.post('/ai/switch', (req, res) => {
  const b = req.body || {};
  try {
    const sw = aiControl.setSwitch(String(b.channel), Boolean(b.on));
    // Turning texting back on: the AI answers anyone who texted in the last day and is still waiting.
    if (b.channel === 'text' && b.on) {
      const since = new Date(Date.now() - 24 * 3600e3).toISOString();
      for (const d of all("SELECT id FROM deals WHERE status = 'open' AND ai_on = 1 AND do_not_text = 0 AND last_inbound_at > ? AND last_inbound_at > COALESCE(last_outbound_at, '')", since)) {
        smsAi.scheduleReply(d.id, bot.notifySlack);
      }
    }
    res.json(sw);
  } catch (e) { res.status(400).json({ error: e.message }); }
});
api.put('/ai/settings', (req, res) => res.json(aiControl.saveSettings(req.body || {})));
api.post('/ai/scan', async (req, res) => { try { res.json(await runScan()); } catch (e) { res.status(500).json({ error: e.message }); } });
// Turn the AI on or off for one lead (text deal or Instagram chat).
function setLeadAi({ dealId, conversationId, on }) {
  if (dealId) {
    const d = crm.dealById(dealId);
    if (!d) throw new Error('Deal not found');
    run('UPDATE deals SET ai_on = ?, updated_at = ? WHERE id = ?', on ? 1 : 0, new Date().toISOString(), dealId);
    crm.activity(dealId, 'system', on ? 'AI turned back on (AI page)' : 'AI paused (AI page)');
    // If they're still waiting on an answer, let the AI pick it up now.
    if (on && aiControl.switches().text && d.status === 'open' && d.last_inbound_at && d.last_inbound_at > (d.last_outbound_at || '')) smsAi.scheduleReply(dealId, bot.notifySlack);
  }
  if (conversationId) run('UPDATE conversations SET mode = ? WHERE id = ?', on ? 'bot' : 'human', conversationId);
}
api.post('/ai/deals/:id/ai', (req, res) => {
  try { setLeadAi({ dealId: Number(req.params.id), on: Boolean((req.body || {}).on) }); res.json({ ok: true }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});
api.post('/ai/conversations/:id/ai', (req, res) => {
  try { setLeadAi({ conversationId: Number(req.params.id), on: Boolean((req.body || {}).on) }); res.json({ ok: true }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});
// Resolve a flag. action: done | ai_on | confirm_tour | guest_card | toured
api.post('/ai/flags/:id/resolve', async (req, res) => {
  const f = get('SELECT * FROM ai_flags WHERE id = ?', Number(req.params.id));
  if (!f) return res.status(404).json({ error: 'Flag not found' });
  const action = String((req.body || {}).action || 'done');
  try {
    if (action === 'ai_on') setLeadAi({ dealId: f.deal_id, conversationId: f.conversation_id, on: true });
    if (action === 'confirm_tour' && f.deal_id) {
      crm.updateDeal(f.deal_id, { tour_confirmed_at: new Date().toISOString() });
      crm.activity(f.deal_id, 'system', 'Tour confirmed with the property');
    }
    if (action === 'guest_card' && f.deal_id) await inv.sendGuestCard(f.deal_id, { to: (req.body || {}).to });
    if (action === 'toured' && f.deal_id) {
      const s = crm.stageByName('Toured');
      if (!s) throw new Error('There is no "Toured" stage');
      crm.moveStage(f.deal_id, s.id, { by: 'team', sendAutoText: true });
    }
    const label = { done: 'team', ai_on: 'team: AI turned back on', confirm_tour: 'team: tour confirmed', guest_card: 'team: guest card sent', toured: 'team: moved to Toured', fine: 'team: looks fine' }[action] || 'team';
    res.json(aiControl.resolveFlag(f.id, label));
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// ---- invoices, guest cards, import, backups, connector ------------------------
api.get('/company', (req, res) => res.json({ ...inv.company(), email_ready: mailer.isConfigured(), mail_from: mailer.from() }));
api.put('/company', (req, res) => res.json(inv.saveCompany(req.body || {})));
api.get('/invoices', (req, res) => {
  const st = String(req.query.status || 'unpaid');
  const where = st === 'all' ? '' : st === 'unpaid' ? "WHERE i.status IN ('draft','sent','collections')" : 'WHERE i.status = ?';
  res.json(all(`SELECT i.*, d.name AS deal_name FROM invoices i LEFT JOIN deals d ON d.id = i.deal_id ${where} ORDER BY i.id DESC LIMIT 1000`, ...(where.includes('?') ? [st] : []))
    .map((i) => ({ ...i, view_url: inv.publicUrl(i) })));
});
api.post('/invoices', (req, res) => { try { const i = inv.createInvoice(req.body || {}); res.json({ ...i, view_url: inv.publicUrl(i) }); } catch (e) { res.status(400).json({ error: e.message }); } });
api.put('/invoices/:id', (req, res) => { try { res.json(inv.updateInvoice(Number(req.params.id), req.body || {})); } catch (e) { res.status(400).json({ error: e.message }); } });
api.post('/invoices/:id/send', async (req, res) => { try { res.json(await inv.sendInvoice(Number(req.params.id), { to: (req.body || {}).to })); } catch (e) { res.status(400).json({ error: e.message }); } });
api.post('/invoices/:id/mark-sent', (req, res) => { try { res.json(inv.markSent(Number(req.params.id))); } catch (e) { res.status(400).json({ error: e.message }); } });
api.post('/invoices/:id/paid', (req, res) => { try { res.json(inv.markPaid(Number(req.params.id), (req.body || {}).paid_date)); } catch (e) { res.status(400).json({ error: e.message }); } });
api.get('/deals/:id/guest-card', (req, res) => { const d = crm.dealById(Number(req.params.id)); if (!d) return res.status(404).json({ error: 'Not found' }); res.json({ ...inv.guestCard(d), to: d.property_email, email_ready: mailer.isConfigured() }); });
api.post('/deals/:id/guest-card', async (req, res) => { try { res.json(await inv.sendGuestCard(Number(req.params.id), { to: (req.body || {}).to })); } catch (e) { res.status(400).json({ error: e.message }); } });
api.post('/import/pipedrive', express.text({ type: '*/*', limit: '25mb' }), (req, res) => {
  try { res.json(importer.importCsv(typeof req.body === 'string' ? req.body : '', { dryRun: req.query.dry === '1' })); }
  catch (e) { res.status(400).json({ error: e.message }); }
});
api.get('/backups', (req, res) => res.json({ last: getSetting('last_backup_at'), files: backup.list(), mcpUrl: `${config.publicUrl}/mcp/${getSetting('mcp_token')}` }));
api.post('/backups', (req, res) => { try { backup.nightly(); res.json({ ok: true, files: backup.list() }); } catch (e) { res.status(500).json({ error: e.message }); } });
api.get('/backups/download', (req, res) => {
  const file = backup.snapshot(require('path').join(backup.dir(), 'download.db'));
  res.download(file, `rise-locating-${new Date().toISOString().slice(0, 10)}.db`);
});
api.get('/export/deals.csv', (req, res) => { res.type('text/csv').attachment('deals.csv').send(backup.dealsCsv()); });
api.get('/export/invoices.csv', (req, res) => { res.type('text/csv').attachment('invoices.csv').send(backup.invoicesCsv()); });

app.use('/api', api);
app.use(express.static(path.join(__dirname, '..', 'public'), { extensions: ['html'] }));
app.get('*splat', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'index.html')));

// Background jobs: Instagram follow-ups every 5 minutes; pipeline texts every minute; token refresh daily.
setInterval(() => bot.runFollowups().catch((e) => console.warn('[follow-up]', e.message)), 5 * 60e3).unref();
setInterval(async () => {
  try { crm.queueFollowups(); await crm.flushOutbox(); } catch (e) { console.warn('[crm]', e.message); }
}, 60e3).unref();
setInterval(() => runScan().catch((e) => console.warn('[ai-scan]', e.message)), 2 * 60e3).unref();
setInterval(() => crm.checkCollections().catch((e) => console.warn('[collections]', e.message)), 6 * 3600e3).unref();
setInterval(() => inv.runReminders(bot.notifySlack).catch((e) => console.warn('[invoices]', e.message)), 6 * 3600e3).unref();
// Nightly database backup (14 kept on the volume).
setInterval(() => {
  const last = Date.parse(getSetting('last_backup_at') || 0);
  if (Date.now() - last > 23 * 3600e3) { try { backup.nightly(); console.log('[backup] saved'); } catch (e) { console.warn('[backup]', e.message); } }
}, 30 * 60e3).unref();
const refresh = () => ig.refreshTokenIfDue().then((r) => r && console.log('[instagram] Token refreshed')).catch((e) => console.warn('[instagram] Token refresh failed:', e.message));
setInterval(refresh, 24 * 3600e3).unref();
setTimeout(refresh, 60e3).unref();

const server = app.listen(config.port, () => console.log(`Instagram bot listening on ${config.port} — ${config.publicUrl}`));
module.exports = { app, server };
