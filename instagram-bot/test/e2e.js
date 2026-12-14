// End-to-end test against fake Instagram, Pipedrive and Slack servers, with Claude stubbed.
const assert = require('assert/strict');
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const calls = [];
let nextMid = 1;
function mock(handler) {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const url = new URL(req.url, 'http://x');
        let parsed = body;
        try { parsed = JSON.parse(body); } catch { parsed = Object.fromEntries(new URLSearchParams(body)); }
        const out = handler(req.method, url, parsed, req);
        calls.push({ host: s.name, method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body: parsed, auth: req.headers.authorization });
        res.writeHead(out.status || 200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(out.body ?? out));
      });
    });
    s.listen(0, () => resolve(s));
  });
}

(async () => {
  const igSrv = await mock((m, url, body) => {
    if (url.pathname.endsWith('/me')) return { user_id: '17841400000000001', username: 'riseapartmentshtx', name: 'Rise Apartments HTX' };
    if (url.pathname.endsWith('/messages')) return { recipient_id: 'x', message_id: `mid.out.${nextMid++}` };
    if (url.pathname.endsWith('/replies')) return { id: 'reply1' };
    if (url.pathname.endsWith('/subscribed_apps')) return { success: true };
    if (url.pathname.endsWith('/oauth/access_token')) return { access_token: 'short-token', user_id: '17841400000000001' };
    if (url.pathname.endsWith('/access_token')) return { access_token: 'long-token', token_type: 'bearer', expires_in: 5184000 };
    if (url.pathname.endsWith('/refresh_access_token')) return { access_token: 'refreshed-token', expires_in: 5184000 };
    if (/\/\d+$/.test(url.pathname)) return { username: 'renter_' + url.pathname.split('/').pop().slice(-3), name: 'Maria Lopez' };
    return { status: 404, body: { error: { message: 'unknown' } } };
  });
  igSrv.name = 'ig';
  const pdSrv = await mock((m, url) => {
    if (url.pathname.endsWith('/persons')) return { success: true, data: { id: 501 } };
    if (url.pathname.endsWith('/leads')) return { success: true, data: { id: 'lead-uuid-1' } };
    if (url.pathname.endsWith('/notes')) return { success: true, data: { id: 9 } };
    return { status: 404, body: { success: false, error: 'nope' } };
  });
  pdSrv.name = 'pd';
  const slackSrv = await mock(() => ({ ok: true }));
  slackSrv.name = 'slack';

  const base = (s) => `http://127.0.0.1:${s.address().port}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'igbot-'));
  Object.assign(process.env, {
    PORT: '0', DATA_DIR: dataDir, PUBLIC_URL: 'https://bot.example.com',
    IG_APP_ID: '123', IG_APP_SECRET: 'appsecret', IG_VERIFY_TOKEN: 'verify-me',
    IG_API_BASE: `${base(igSrv)}/v24.0`, IG_TOKEN_BASE: base(igSrv), IG_OAUTH_BASE: base(igSrv),
    ANTHROPIC_API_KEY: 'test', PIPEDRIVE_API_TOKEN: 'pdtoken', PIPEDRIVE_API_BASE: base(pdSrv),
    SLACK_WEBHOOK_URL: `${base(slackSrv)}/hook`, ADMIN_EMAIL: 'joseph@example.com', ADMIN_PASSWORD: 'pw-123',
    REPLY_DELAY_MS: '50', ECHO_WAIT_MS: '50',
  });

  // Stub Claude: answer based on the last message.
  const ai = require('../src/ai');
  const aiCalls = [];
  ai.generate = async ({ history, ruleContext, lead }) => {
    aiCalls.push({ history, ruleContext, lead });
    const last = history[history.length - 1].text;
    if (/713/.test(last)) return { text: 'Perfect, a locator will text you shortly! 🙌', lead: { phone: '713-555-0100', name: 'Maria' }, handoff: null };
    if (/human/i.test(last)) return { text: 'Got it, someone from the team will reply soon.', lead: {}, handoff: 'Asked for a person' };
    return { text: 'Nice! What’s your budget?', lead: { move_date: 'January' }, handoff: null };
  };

  const { server } = require('../src/server');
  await new Promise((r) => (server.listening ? r() : server.on('listening', r)));
  const url = `http://127.0.0.1:${server.address().port}`;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const sign = (raw) => 'sha256=' + crypto.createHmac('sha256', 'appsecret').update(raw).digest('hex');
  const hook = async (payload, { signed = true, pause = 250 } = {}) => {
    const raw = JSON.stringify(payload);
    const r = await fetch(`${url}/webhook`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(signed ? { 'X-Hub-Signature-256': sign(raw) } : {}) }, body: raw });
    await wait(pause);
    return r.status;
  };
  const OWN = '17841400000000001';
  const dm = (from, mid, text) => ({ object: 'instagram', entry: [{ id: OWN, time: Date.now(), messaging: [{ sender: { id: from }, recipient: { id: OWN }, timestamp: Date.now(), message: { mid, text } }] }] });
  const echo = (to, mid, text) => ({ object: 'instagram', entry: [{ id: OWN, time: Date.now(), messaging: [{ sender: { id: OWN }, recipient: { id: to }, timestamp: Date.now(), message: { mid, text, is_echo: true } }] }] });
  const comment = (from, username, id, text, media = 'media1') => ({ object: 'instagram', entry: [{ id: OWN, time: Date.now(), changes: [{ field: 'comments', value: { from: { id: from, username }, media: { id: media, media_product_type: 'REELS' }, id, text } }] }] });
  const igCalls = (p) => calls.filter((c) => c.host === 'ig' && c.path.endsWith(p));

  // Login + API
  let r = await fetch(`${url}/api/status`);
  assert.equal(r.status, 401);
  r = await fetch(`${url}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'Joseph@example.com', password: 'nope' }) });
  assert.equal(r.status, 401);
  r = await fetch(`${url}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'Joseph@example.com', password: 'pw-123' }) });
  assert.equal(r.status, 200);
  const cookie = r.headers.get('set-cookie').split(';')[0];
  const get = (p) => fetch(`${url}/api${p}`, { headers: { cookie } }).then((x) => x.json());
  const post = (p, body, method = 'POST') => fetch(`${url}/api${p}`, { method, headers: { cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });

  // Webhook verification
  r = await fetch(`${url}/webhook?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=abc123`);
  assert.equal(await r.text(), 'abc123');
  r = await fetch(`${url}/webhook?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=abc123`);
  assert.equal(r.status, 403);
  console.log('✓ login and webhook verification');

  // Connect Instagram with the OAuth flow
  r = await fetch(`${url}/auth/instagram/start`, { headers: { cookie }, redirect: 'manual' });
  const loc = new URL(r.headers.get('location'));
  assert.equal(loc.searchParams.get('redirect_uri'), 'https://bot.example.com/auth/instagram/callback');
  assert.match(loc.searchParams.get('scope'), /instagram_business_manage_messages/);
  r = await fetch(`${url}/auth/instagram/callback?code=CODE123%23_&state=${loc.searchParams.get('state')}`, { redirect: 'manual' });
  assert.match(r.headers.get('location'), /connect=ok/);
  assert.equal(calls.find((c) => c.path.endsWith('/oauth/access_token')).body.code, 'CODE123');
  assert.equal(igCalls('/subscribed_apps').length, 1);
  let status = await get('/status');
  assert.equal(status.connected, true);
  assert.equal(status.username, 'riseapartmentshtx');
  console.log('✓ Instagram connect (OAuth, long-lived token, webhook subscribe)');

  // Unsigned webhooks are refused
  assert.equal(await hook(dm('900', 'm0', 'hi'), { signed: false }), 401);

  // Comment with keyword → public reply + private-reply DM
  assert.equal(await hook(comment('9001', 'maria_htx', 'c1', 'loft please!!')), 200);
  assert.equal(igCalls('/c1/replies').length, 1);
  const pr = igCalls('/messages').find((c) => c.body.recipient.comment_id === 'c1');
  assert.ok(pr, 'private reply sent');
  assert.match(pr.body.message.text, /^Hey Maria! Thanks for commenting/);
  assert.equal(pr.auth, 'Bearer long-token');
  // Same comment delivered twice → handled once
  await hook(comment('9001', 'maria_htx', 'c1', 'loft please!!'));
  assert.equal(igCalls('/c1/replies').length, 1);
  // Comment without keyword → nothing sent
  await hook(comment('9002', 'someone', 'c2', 'nice view'));
  assert.equal(igCalls('/c2/replies').length, 0);
  // Our own comment is ignored
  await hook(comment(OWN, 'riseapartmentshtx', 'c3', 'LOFT available now'));
  assert.equal(igCalls('/c3/replies').length, 0);
  console.log('✓ comment keyword → public reply + DM (deduped, ignores non-matches and own comments)');

  // They answer the DM → Claude replies with the post context
  await hook(dm('9001', 'mid.in.1', 'next month'));
  await wait(200);
  assert.equal(aiCalls.length, 1);
  assert.match(aiCalls[0].ruleContext, /two-story loft/);
  assert.equal(aiCalls[0].history[0].direction, 'out'); // the keyword DM is in the history
  let sent = igCalls('/messages').filter((c) => c.body.recipient.id === '9001');
  assert.equal(sent.length, 1);
  assert.match(sent[0].body.message.text, /budget/);
  // Echo of our own message is ignored and doesn't pause the AI
  await hook(echo('9001', 'mid.out.2', 'Nice! What’s your budget?'));
  let convos = await get('/conversations');
  let maria = convos.find((c) => c.ig_user_id === '9001');
  assert.equal(maria.mode, 'bot');
  // Duplicate delivery of the same inbound message → no second reply
  await hook(dm('9001', 'mid.in.1', 'next month'));
  await wait(200);
  assert.equal(aiCalls.length, 1);
  console.log('✓ AI reply with post context; echoes and duplicate deliveries ignored');

  // Quick double message is answered once
  await hook(dm('9001', 'mid.in.2', 'around 1400'), { pause: 5 });
  await hook(dm('9001', 'mid.in.3', 'my cell is 713-555-0100'));
  await wait(300);
  assert.equal(aiCalls.length, 2, 'two quick messages → one AI reply');
  const lead = (await get('/leads'))[0];
  assert.equal(lead.phone, '713-555-0100');
  assert.equal(lead.move_date, 'January');
  assert.equal(lead.qualified, 1);
  assert.equal(lead.pipedrive_ref, 'lead:lead-uuid-1');
  const person = calls.find((c) => c.host === 'pd' && c.path.endsWith('/persons'));
  assert.equal(person.query.api_token, 'pdtoken');
  assert.equal(person.body.phone[0].value, '713-555-0100');
  assert.ok(calls.find((c) => c.host === 'pd' && c.path.endsWith('/notes') && /January/.test(c.body.content)));
  assert.ok(calls.find((c) => c.host === 'slack' && /New Instagram lead/.test(c.body.text)));
  console.log('✓ lead details saved, qualified lead pushed to Pipedrive + Slack');

  // A teammate types in the Instagram app → AI pauses for that chat
  await hook(echo('9001', 'mid.app.1', 'Hey Maria, this is Lindsay!'));
  maria = (await get('/conversations')).find((c) => c.ig_user_id === '9001');
  assert.equal(maria.mode, 'human');
  await hook(dm('9001', 'mid.in.4', 'thanks Lindsay'));
  await wait(200);
  assert.equal(aiCalls.length, 2, 'no AI reply while a person has the chat');
  console.log('✓ teammate reply from the Instagram app pauses the AI');

  // Team reply from the dashboard, then hand back to AI
  r = await post(`/conversations/${maria.id}/reply`, { text: 'Sending options now!' });
  assert.equal(r.status, 200);
  assert.ok(igCalls('/messages').some((c) => c.body.message && c.body.message.text === 'Sending options now!'));
  r = await post(`/conversations/${maria.id}/mode`, { mode: 'bot' });
  assert.equal(r.status, 200);
  const thread = await get(`/conversations/${maria.id}`);
  assert.ok(thread.messages.some((m) => m.sent_by === 'team (Instagram app)'));
  assert.ok(thread.messages.some((m) => m.sent_by === 'team'));
  console.log('✓ dashboard team reply and AI on/off');

  // DM keyword from a new person → keyword DM, then AI
  await hook(dm('9100', 'mid.k.1', 'PRICE?'));
  sent = igCalls('/messages').filter((c) => c.body.recipient.id === '9100');
  assert.equal(sent.length, 1);
  assert.match(sent[0].body.message.text, /cash back up to \$500, depending on the place you pick/);
  assert.equal(aiCalls.length, 2);
  console.log('✓ DM keyword workflow');

  // Hand-off to a person
  await hook(dm('9200', 'mid.h.1', 'can I talk to a human'));
  await wait(200);
  const h = (await get('/conversations')).find((c) => c.ig_user_id === '9200');
  assert.equal(h.mode, 'human');
  assert.ok(calls.find((c) => c.host === 'slack' && /needs a person/.test(c.body.text)));
  console.log('✓ hand-off to team alerts Slack');

  // Opt-out
  await hook(dm('9300', 'mid.s.1', 'stop'));
  const s = (await get('/conversations')).find((c) => c.ig_user_id === '9300');
  assert.equal(s.mode, 'closed');
  console.log('✓ opt-out closes the chat');

  // Follow-up: someone who went quiet 5 hours ago gets one nudge; outside the window gets none
  const { run } = require('../src/db');
  const bot = require('../src/bot');
  await hook(dm('9400', 'mid.f.1', 'hey'));
  await wait(200);
  const fiveH = new Date(Date.now() - 5 * 3600e3).toISOString();
  const fourH = new Date(Date.now() - 4.5 * 3600e3).toISOString();
  run('UPDATE conversations SET last_inbound_at = ?, last_outbound_at = ? WHERE ig_user_id = ?', fiveH, fourH, '9400');
  run('UPDATE conversations SET last_inbound_at = ?, last_outbound_at = ? WHERE ig_user_id = ?', new Date(Date.now() - 30 * 3600e3).toISOString(), fourH, '9100');
  assert.equal(await bot.runFollowups(), 1);
  assert.equal(await bot.runFollowups(), 0, 'only one follow-up');
  console.log('✓ one follow-up inside the 24-hour window');

  // Outside the 24h window the dashboard can't send
  r = await post(`/conversations/${(await get('/conversations')).find((c) => c.ig_user_id === '9100').id}/reply`, { text: 'hello?' });
  assert.equal(r.status, 400);
  console.log('✓ 24-hour window enforced');

  // Keyword CRUD
  r = await post('/rules', { name: 'Townhome', keywords: 'TOWNHOME, TH', comment_replies: 'DM’d you!\nCheck DMs', dm_text: 'Hi {first_name}!', on_comments: true, on_dms: false });
  const rule = await r.json();
  assert.deepEqual(rule.keywords, ['TOWNHOME', 'TH']);
  assert.deepEqual(rule.comment_replies, ['DM’d you!', 'Check DMs']);
  assert.equal(bot.matchRule('love this th!', { channel: 'comment' }).id, rule.id);
  assert.equal(bot.matchRule('the view', { channel: 'comment' }), null, 'whole words only');
  assert.equal(bot.matchRule('TH', { channel: 'dm' }), null, 'DMs off for this rule');
  console.log('✓ keyword editing and whole-word matching');

  // Token refresh after 20+ days
  const { setSetting } = require('../src/db');
  setSetting('ig_token_saved_at', new Date(Date.now() - 25 * 86400e3).toISOString());
  assert.equal(await require('../src/instagram').refreshTokenIfDue(), true);
  assert.equal(require('../src/instagram').token(), 'refreshed-token');
  console.log('✓ token refresh');

  // Long replies are split under Instagram's 1,000-character limit
  const parts = require('../src/instagram').chunks('word '.repeat(500));
  assert.ok(parts.length === 3 && parts.every((p) => p.length <= 1000));
  console.log('✓ long message splitting');

  console.log('\nAll tests passed');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
