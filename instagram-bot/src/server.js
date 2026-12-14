const path = require('path');
const crypto = require('crypto');
const express = require('express');
const config = require('./config');
const { all, get, run, getSetting, setSetting } = require('./db');
const ig = require('./instagram');
const ai = require('./ai');
const bot = require('./bot');
const pipedrive = require('./pipedrive');

const randomToken = (n = 24) => crypto.randomBytes(n).toString('base64url');
if (!getSetting('verify_token')) setSetting('verify_token', config.instagram.verifyToken || randomToken(18));
if (config.instagram.verifyToken) setSetting('verify_token', config.instagram.verifyToken);
// A pasted token (IG_ACCESS_TOKEN) is used until the account is connected with the button.
if (config.instagram.accessToken && !getSetting('ig_token') && !getSetting('ig_user_id')) {
  ig.saveToken(config.instagram.accessToken).then((i) => console.log(`[instagram] Using pasted token for @${i.username}`))
    .catch((e) => console.warn('[instagram] Pasted token not usable yet:', e.message));
}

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

app.use('/api', api);
app.use(express.static(path.join(__dirname, '..', 'public'), { extensions: ['html'] }));
app.get('*splat', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'index.html')));

// Background jobs: follow-up nudges every 5 minutes, token refresh daily.
setInterval(() => bot.runFollowups().catch((e) => console.warn('[follow-up]', e.message)), 5 * 60e3).unref();
const refresh = () => ig.refreshTokenIfDue().then((r) => r && console.log('[instagram] Token refreshed')).catch((e) => console.warn('[instagram] Token refresh failed:', e.message));
setInterval(refresh, 24 * 3600e3).unref();
setTimeout(refresh, 60e3).unref();

const server = app.listen(config.port, () => console.log(`Instagram bot listening on ${config.port} — ${config.publicUrl}`));
module.exports = { app, server };
