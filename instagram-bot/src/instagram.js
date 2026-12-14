// Instagram API with Instagram Login (graph.instagram.com) — the official Meta route, same as ManyChat.
// Nothing here logs in as a person or scrapes, so the account isn't at risk of being flagged.
const crypto = require('crypto');
const config = require('./config');
const { getSetting, setSetting } = require('./db');

const SCOPES = [
  'instagram_business_basic',
  'instagram_business_manage_messages',
  'instagram_business_manage_comments',
];
const MAX_TEXT = 1000; // Instagram DM text limit (characters)

const token = () => getSetting('ig_token') || config.instagram.accessToken;
const accountId = () => getSetting('ig_user_id') || '';
const isConnected = () => Boolean(token() && accountId());

class IgError extends Error {
  constructor(message, status, body) { super(message); this.status = status; this.body = body; }
}

async function call(method, url, { params = {}, json, form, auth = true } = {}) {
  const u = new URL(url);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) u.searchParams.set(k, v);
  const headers = {};
  if (auth) headers.Authorization = `Bearer ${token()}`;
  let body;
  if (json) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
  if (form) { headers['Content-Type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams(form).toString(); }
  const res = await fetch(u, { method, headers, body });
  const text = await res.text();
  let data;
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  if (!res.ok || data.error) {
    const msg = (data.error && (data.error.message || data.error.error_user_msg)) || data.error_message || `HTTP ${res.status}`;
    throw new IgError(msg, res.status, data);
  }
  return data;
}

const api = (path) => `${config.instagram.apiBase}/${String(path).replace(/^\//, '')}`;

// Long messages are split so nothing is cut off.
function chunks(text) {
  const out = [];
  let s = String(text || '').trim();
  while (s.length > MAX_TEXT) {
    let cut = s.lastIndexOf('\n', MAX_TEXT);
    if (cut < MAX_TEXT * 0.5) cut = s.lastIndexOf(' ', MAX_TEXT);
    if (cut <= 0) cut = MAX_TEXT;
    out.push(s.slice(0, cut).trim());
    s = s.slice(cut).trim();
  }
  if (s) out.push(s);
  return out;
}

// Send a DM to someone who has messaged us (inside the 24-hour window). Returns the message ids.
async function sendText(recipientId, text) {
  const ids = [];
  for (const part of chunks(text)) {
    const r = await call('POST', api(`${accountId()}/messages`), { json: { recipient: { id: recipientId }, message: { text: part } } });
    if (r.message_id) ids.push(r.message_id);
  }
  return ids;
}

// "Private reply": the one DM Instagram allows in answer to a comment (within 7 days of the comment).
async function privateReply(commentId, text) {
  const [first] = chunks(text);
  const r = await call('POST', api(`${accountId()}/messages`), { json: { recipient: { comment_id: commentId }, message: { text: first } } });
  return r.message_id ? [r.message_id] : [];
}

// Public reply under the comment.
async function replyToComment(commentId, text) {
  return call('POST', api(`${commentId}/replies`), { json: { message: String(text).slice(0, 2200) } });
}

async function getProfile(igsid) {
  try { return await call('GET', api(igsid), { params: { fields: 'name,username' } }); }
  catch { return {}; }
}

async function me() {
  return call('GET', api('me'), { params: { fields: 'user_id,username,name,account_type' } });
}

// Turn on webhooks for this account (needed once after connecting).
async function subscribe() {
  return call('POST', api(`${accountId()}/subscribed_apps`), { params: { subscribed_fields: 'comments,messages,messaging_postbacks' } });
}

// ---- connecting the account (Instagram Business Login) -------------------
const redirectUri = () => `${config.publicUrl}/auth/instagram/callback`;

function authorizeUrl(state) {
  const u = new URL(config.instagram.authorizeUrl);
  u.searchParams.set('client_id', config.instagram.appId);
  u.searchParams.set('redirect_uri', redirectUri());
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('scope', SCOPES.join(','));
  u.searchParams.set('state', state);
  u.searchParams.set('enable_fb_login', '0');
  return u.toString();
}

async function saveToken(accessToken, expiresIn) {
  setSetting('ig_token', accessToken);
  setSetting('ig_token_saved_at', new Date().toISOString());
  if (expiresIn) setSetting('ig_token_expires_at', new Date(Date.now() + Number(expiresIn) * 1000).toISOString());
  const info = await me();
  setSetting('ig_user_id', info.user_id || info.id);
  setSetting('ig_username', info.username || '');
  try { await subscribe(); setSetting('ig_subscribed_at', new Date().toISOString()); setSetting('ig_subscribe_error', ''); }
  catch (e) { setSetting('ig_subscribe_error', e.message); }
  return info;
}

async function exchangeCode(code) {
  const short = await call('POST', `${config.instagram.oauthBase}/oauth/access_token`, {
    auth: false,
    form: {
      client_id: config.instagram.appId,
      client_secret: config.instagram.appSecret,
      grant_type: 'authorization_code',
      redirect_uri: redirectUri(),
      code: String(code).replace(/#_$/, ''),
    },
  });
  const s = Array.isArray(short.data) ? short.data[0] : short;
  // Swap the 1-hour token for a 60-day one (refreshed automatically after that).
  const long = await call('GET', `${config.instagram.tokenBase}/access_token`, {
    auth: false,
    params: { grant_type: 'ig_exchange_token', client_secret: config.instagram.appSecret, access_token: s.access_token },
  });
  return saveToken(long.access_token, long.expires_in);
}

// Long-lived tokens last 60 days; refreshing resets the clock. Called daily.
async function refreshTokenIfDue() {
  const t = token();
  if (!t) return false;
  const saved = Date.parse(getSetting('ig_token_saved_at') || 0);
  if (saved && Date.now() - saved < 20 * 86400e3) return false;
  const r = await call('GET', `${config.instagram.tokenBase}/refresh_access_token`, {
    auth: false, params: { grant_type: 'ig_refresh_token', access_token: t },
  });
  setSetting('ig_token', r.access_token);
  setSetting('ig_token_saved_at', new Date().toISOString());
  if (r.expires_in) setSetting('ig_token_expires_at', new Date(Date.now() + r.expires_in * 1000).toISOString());
  return true;
}

// Webhook requests are signed with the app secret.
function validSignature(rawBody, header) {
  if (!config.instagram.validateSignature) return true;
  if (!config.instagram.appSecret || !header) return false;
  const expected = 'sha256=' + crypto.createHmac('sha256', config.instagram.appSecret).update(rawBody || '').digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(String(header));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

module.exports = {
  SCOPES, chunks, token, accountId, isConnected, sendText, privateReply, replyToComment, getProfile, me,
  subscribe, authorizeUrl, redirectUri, exchangeCode, saveToken, refreshTokenIfDue, validSignature, IgError,
};
