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
        const httpStatus = typeof out.status === 'number' ? out.status : 200;
        res.writeHead(httpStatus, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(typeof out.status === 'number' ? out.body : out));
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
  let jcId = 1000;
  const jcSrv = await mock((m, url, body) => {
    if (m === 'POST' && url.pathname.endsWith('/texts/new')) {
      return { status: 'success', data: { id: ++jcId, contact_number: body.contact_number, justcall_number: body.justcall_number, direction: 'Outgoing', sms_info: { body: body.body }, delivery_status: 'sent' } };
    }
    if (m === 'GET' && url.pathname.endsWith('/texts')) {
      return { status: 'success', data: [
        { id: 555, contact_number: url.searchParams.get('contact_number'), justcall_number: '+18325550000', direction: 'Incoming', sms_info: { body: 'old text from before' }, sms_date: '2026-12-01', sms_time: '15:00:00' },
        { id: 556, contact_number: url.searchParams.get('contact_number'), justcall_number: '+19995550000', direction: 'Incoming', sms_info: { body: 'other line' }, sms_date: '2026-12-01', sms_time: '15:01:00' },
      ] };
    }
    return { status: 404, body: { status: 'error', message: 'nope' } };
  });
  jcSrv.name = 'jc';
  const atSrv = await mock(() => ({ records: [
    { id: 'rec1', fields: { Name: 'Parkside Residences', Area: 'Downtown', Special: '2 months free', 'Price 1BR': 1450, Link: 'https://example.com/parkside' } },
    { id: 'rec2', fields: { Name: 'The Montrose Lofts', Area: 'Montrose', Special: '6 weeks free', 'Price 1BR': 1300 } },
  ] }));
  atSrv.name = 'at';

  const base = (s) => `http://127.0.0.1:${s.address().port}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'igbot-'));
  Object.assign(process.env, {
    PORT: '0', DATA_DIR: dataDir, PUBLIC_URL: 'https://bot.example.com',
    IG_APP_ID: '123', IG_APP_SECRET: 'appsecret', IG_VERIFY_TOKEN: 'verify-me',
    IG_API_BASE: `${base(igSrv)}/v24.0`, IG_TOKEN_BASE: base(igSrv), IG_OAUTH_BASE: base(igSrv),
    ANTHROPIC_API_KEY: 'test', PIPEDRIVE_API_TOKEN: 'pdtoken', PIPEDRIVE_API_BASE: base(pdSrv),
    SLACK_WEBHOOK_URL: `${base(slackSrv)}/hook`, ADMIN_EMAIL: 'joseph@example.com', ADMIN_PASSWORD: 'pw-123',
    REPLY_DELAY_MS: '50', ECHO_WAIT_MS: '50',
    JUSTCALL_API_KEY: 'k', JUSTCALL_API_SECRET: 's', JUSTCALL_NUMBER: '(832) 555-0000', JUSTCALL_API_BASE: base(jcSrv), JUSTCALL_WEBHOOK_TOKEN: 'jc-token',
    AIRTABLE_TOKEN: 'pat', AIRTABLE_BASE_ID: 'appXXXXXXXXXXXXXX', AIRTABLE_TABLE: 'Properties', AIRTABLE_API_BASE: base(atSrv),
    TEXT_HOURS: '0-24', SMS_REPLY_DELAY_MS: '50',
    SMTP_HOST: 'smtp.test', SMTP_USER: 'u', SMTP_PASS: 'p', MAIL_FROM: 'Rise Apartments <info@riseapartments.com>',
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

  const smsAi = require('../src/sms-ai');
  const smsCalls = [];
  smsAi.generate = async (dealId) => {
    const crmM = require('../src/crm');
    smsCalls.push(dealId);
    const last = require('../src/db').get('SELECT body FROM texts WHERE deal_id = ? ORDER BY id DESC LIMIT 1', dealId).body;
    if (/montrose/i.test(last)) {
      crmM.updateDeal(dealId, { area: 'Montrose', budget: '$1,400' });
      crmM.moveStage(dealId, crmM.stageByName('List sent').id, { by: 'AI', sendAutoText: false });
      return { text: '1. The Montrose Lofts, 6 weeks free', actions: [{ type: 'stage', stage: 'List sent' }] };
    }
    if (/tour/i.test(last)) return { text: 'Got it, the team will confirm.', actions: [{ type: 'handoff', reason: 'Tour Saturday 2pm at Montrose Lofts' }] };
    return { text: 'Hey! What area are you looking in?', actions: [] };
  };

  const mails = [];
  require('../src/mailer')._setSender(async (m) => { mails.push(m); return { messageId: 'x' }; });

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


  // ===================== CRM pipeline =====================
  const crm = require('../src/crm');
  const db = require('../src/db');
  const jcCalls = (p) => calls.filter((c) => c.host === 'jc' && c.path.endsWith(p));
  const jhook = async (payload, token = 'jc-token', pause = 250) => {
    const r = await fetch(`${url}/justcall/webhook/${token}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    await wait(pause);
    return r.status;
  };
  const sms = (type, id, contact, body, direction, line = '+18325550000') => ({ type, data: { id, contact_number: contact, justcall_number: line, direction, sms_info: { body }, agent_name: direction === 'Outgoing' ? 'Lindsay' : '' } });

  // Maria gave her number on Instagram → she's a deal in "New lead" with the intro text queued
  let deals = await get('/deals');
  const mariaDeal = deals.find((d) => d.phone === '+17135550100');
  assert.ok(mariaDeal, 'Instagram lead became a deal');
  assert.equal(mariaDeal.source, 'Instagram');
  assert.equal(mariaDeal.stage.name, 'New lead');
  assert.equal(mariaDeal.move_date, 'January');
  assert.match(mariaDeal.dialer_url, /^https:\/\/app\.justcall\.io\/dialer\?numbers=%2B17135550100$/);
  assert.ok(calls.find((c) => c.host === 'slack' && /added to the pipeline/.test(c.body.text)));
  let detail = await get(`/deals/${mariaDeal.id}`);
  assert.equal(detail.outbox.length, 1);
  assert.match(detail.outbox[0].body, /^Hey Maria! This is Rise Apartments/);
  assert.equal(detail.instagram.length > 0, true);
  assert.equal(await crm.flushOutbox(), 1);
  const sent1 = jcCalls('/texts/new')[0];
  assert.equal(sent1.auth, 'k:s');
  assert.equal(sent1.body.justcall_number, '+18325550000');
  assert.equal(sent1.body.contact_number, '+17135550100');
  console.log('✓ Instagram lead → pipeline deal → intro text through JustCall');

  // Webhook security
  assert.equal(await jhook(sms('sms.received', 1, '7135550100', 'hi', 'Incoming'), 'wrong'), 401);

  // Echo of our own text is ignored; her reply gets an AI answer and moves the deal
  await jhook(sms('sms.sent', 1001, '7135550100', sent1.body.body, 'Outgoing'));
  assert.equal((await get(`/deals/${mariaDeal.id}`)).texts.length, 1);
  await jhook(sms('sms.received', 2001, '7135550100', 'Montrose, 1 bed, around 1400', 'Incoming'));
  await wait(250);
  assert.equal(smsCalls.length, 1);
  detail = await get(`/deals/${mariaDeal.id}`);
  assert.equal(detail.deal.stage.name, 'List sent');
  assert.equal(detail.deal.area, 'Montrose');
  assert.equal(detail.texts.at(-1).sent_by, 'AI');
  assert.match(detail.texts.at(-1).body, /Montrose Lofts/);
  // Same webhook delivered twice → one reply
  await jhook(sms('sms.received', 2001, '7135550100', 'Montrose, 1 bed, around 1400', 'Incoming'));
  await wait(200);
  assert.equal(smsCalls.length, 1);
  console.log('✓ inbound text → AI reply + stage move; echoes and duplicates ignored');

  // Tour request → hand-off: AI stops and Slack is told
  await jhook(sms('sms.received', 2002, '7135550100', 'can I tour saturday at 2', 'Incoming'));
  await wait(250);
  detail = await get(`/deals/${mariaDeal.id}`);
  assert.equal(detail.deal.ai_on, 0);
  assert.ok(calls.find((c) => c.host === 'slack' && /needs a person/.test(c.body.text) && /Saturday 2pm/.test(c.body.text)));
  await jhook(sms('sms.received', 2003, '7135550100', 'thanks!', 'Incoming'));
  await wait(200);
  assert.equal(smsCalls.length, 2, 'no AI reply once handed off');
  console.log('✓ hand-off pauses the AI and alerts Slack');

  // A teammate texting from the JustCall app is logged and pauses the AI
  const r2 = await post(`/deals/${mariaDeal.id}`, { ai_on: true }, 'PUT');
  assert.equal(r2.status, 200);
  await jhook(sms('sms.sent', 9999, '7135550100', 'Hi Maria, this is Lindsay', 'Outgoing'));
  detail = await get(`/deals/${mariaDeal.id}`);
  assert.equal(detail.deal.ai_on, 0);
  assert.ok(detail.texts.some((t) => t.sent_by === 'Lindsay (JustCall)'));
  // Texts on another JustCall line are ignored
  await jhook(sms('sms.received', 3001, '7135550100', 'insurance question', 'Incoming', '+19995550000'));
  assert.ok(!(await get(`/deals/${mariaDeal.id}`)).texts.some((t) => t.body === 'insurance question'));
  console.log('✓ JustCall app texts pause the AI; other lines are ignored');

  // Dashboard text sends through JustCall
  let r3 = await post(`/deals/${mariaDeal.id}/text`, { text: 'Sending the Parkside info now' });
  assert.equal(r3.status, 200);
  assert.equal(jcCalls('/texts/new').at(-1).body.body, 'Sending the Parkside info now');

  // Unknown texter becomes a deal (no intro text, AI answers)
  await jhook(sms('sms.received', 4001, '2815550123', 'do you help find apartments?', 'Incoming'));
  await wait(250);
  deals = await get('/deals?source=Text');
  assert.equal(deals.length, 1);
  assert.equal(deals[0].phone, '+12815550123');
  const textDeal = deals[0];
  detail = await get(`/deals/${textDeal.id}`);
  assert.equal(detail.outbox.length, 0);
  assert.equal(detail.texts.at(-1).sent_by, 'AI');
  // STOP opts out
  await jhook(sms('sms.received', 4002, '2815550123', 'STOP', 'Incoming'));
  assert.equal((await get(`/deals/${textDeal.id}`)).deal.do_not_text, 1);
  r3 = await post(`/deals/${textDeal.id}/text`, { text: 'hello?' });
  assert.equal(r3.status, 400);
  console.log('✓ new texters become deals; STOP blocks texting');

  // Manual deal + stage move fires that stage's text; filters work
  let r4 = await post('/deals', { name: 'Jordan Pike', phone: '346-555-0199', budget: '$1,100', area: 'Heights', bedrooms: '1', move_date: new Date(Date.now() + 10 * 86400e3).toISOString().slice(0, 10) });
  const jordan = await r4.json();
  assert.equal(jordan.created, true);
  assert.equal((await get(`/deals/${jordan.id}`)).outbox.length, 1);
  const tourStage = crm.stageByName('Tour scheduled');
  await post(`/deals/${jordan.id}`, { property_name: 'Parkside Residences', tour_at: 'Sat 2 PM' }, 'PUT');
  await post(`/deals/${jordan.id}/stage`, { stage_id: tourStage.id });
  detail = await get(`/deals/${jordan.id}`);
  assert.equal(detail.deal.stage.name, 'Tour scheduled');
  assert.ok(detail.outbox.some((o) => o.body === 'You’re all set for Parkside Residences on Sat 2 PM! I’m sending the property your info so they know you’re with Rise. Let me know if anything changes.'));
  assert.equal((await get('/deals?q=pike')).length, 1);
  assert.equal((await get('/deals?q=346555')).length, 1);
  assert.equal((await get('/deals?budget_max=1200')).map((d) => d.id).join(), String(jordan.id));
  assert.equal((await get(`/deals?stage=${tourStage.id}`)).length, 1);
  const soon = new Date().toISOString().slice(0, 10);
  const later = new Date(Date.now() + 30 * 86400e3).toISOString().slice(0, 10);
  assert.equal((await get(`/deals?move_from=${soon}&move_to=${later}`)).length, 1);
  assert.equal((await get('/deals?needs_person=1')).some((d) => d.id === mariaDeal.id), true);
  // Same phone again → same deal, not a duplicate
  r4 = await post('/deals', { name: 'J Pike', phone: '+13465550199' });
  assert.equal((await r4.json()).created, false);
  console.log('✓ manual deals, stage texts and filters');

  // Follow-ups: quiet for 2 days in "List sent" → one nudge, then wait for the next interval
  await crm.flushOutbox();
  db.run('UPDATE deals SET ai_on = 1, stage_entered_at = ?, last_outbound_at = ?, last_inbound_at = ? WHERE id = ?',
    new Date(Date.now() - 3 * 86400e3).toISOString(), new Date(Date.now() - 2.5 * 86400e3).toISOString(), new Date(Date.now() - 3 * 86400e3).toISOString(), mariaDeal.id);
  assert.equal(crm.queueFollowups(), 1);
  assert.equal(crm.queueFollowups(), 0, 'not twice while one is waiting');
  await crm.flushOutbox();
  assert.match(jcCalls('/texts/new').at(-1).body.body, /Did any of those catch your eye/);
  assert.equal(crm.queueFollowups(), 0, 'next one waits another interval');
  console.log('✓ stage follow-ups');

  // Business hours for automated texts
  const cfg = require('../src/config');
  cfg.crm.textHours = '9-20';
  const t3am = new Date('2026-12-15T09:00:00Z'); // 3 AM Central
  const next = crm.nextSendTime(t3am);
  assert.equal(Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', hour: 'numeric', hourCycle: 'h23' }).format(next)), 9);
  assert.equal(crm.nextSendTime(new Date('2026-12-15T18:00:00Z')).toISOString(), '2026-12-15T18:00:00.000Z'); // noon Central
  cfg.crm.textHours = '0-24';
  console.log('✓ automated texts wait for business hours');

  // Unpaid invoice after 6 months → Collections + Slack
  await post(`/deals/${jordan.id}`, { unit_number: '1204', rent: '1450', commission_rate: '50', invoice_number: 'R-1001', invoice_amount: '725', invoice_sent_at: new Date(Date.now() - 200 * 86400e3).toISOString().slice(0, 10) }, 'PUT');
  assert.equal(await crm.checkCollections(), 1);
  assert.equal(await crm.checkCollections(), 0);
  detail = await get(`/deals/${jordan.id}`);
  assert.equal(detail.deal.stage.name, 'Collections');
  assert.equal(detail.deal.rent, 1450);
  assert.ok(calls.find((c) => c.host === 'slack' && /Send to collections/.test(c.body.text) && /R-1001/.test(c.body.text)));
  console.log('✓ 6-month unpaid invoices go to Collections');

  // Won / lost, sync from JustCall, stage editing, Airtable lookup
  r4 = await post(`/deals/${textDeal.id}/status`, { status: 'lost', reason: 'Not moving' });
  assert.equal((await r4.json()).status, 'lost');
  const synced = await get(`/deals/${mariaDeal.id}?sync=1`);
  assert.ok(synced.texts.some((t) => t.body === 'old text from before'));
  assert.ok(!synced.texts.some((t) => t.body === 'other line'));
  r4 = await post('/stages', { name: 'Guest card sent', auto_text: '', followup_days: 0 });
  const gs = await r4.json();
  r4 = await post(`/stages/${gs.id}`, { name: 'Guest card sent', position: 3.5 }, 'PUT');
  assert.equal((await r4.json()).position, 3.5);
  const found = await get('/airtable/search?q=montrose');
  assert.equal(found[0].fields.Name, 'The Montrose Lofts');
  const airtable = require('../src/airtable');
  assert.match(airtable.describe((await airtable.search('parkside downtown'))[0]), /Special: 2 months free/);
  console.log('✓ won/lost, JustCall history sync, stage editing, Airtable lookup');


  // ===================== invoices, guest cards, import, backups, connector =====================
  const invoices = require('../src/invoices');
  // Guest card: emailed automatically when a deal with a property email moves to "Tour scheduled"
  r4 = await post('/deals', { name: 'Kim Lee', phone: '713-555-0177', move_date: 'Feb 1', budget: '$1,600', bedrooms: '2' });
  const kim = await r4.json();
  await post(`/deals/${kim.id}`, { property_name: 'Parkside Residences', property_email: 'leasing@parkside.test', tour_at: 'Fri 11 AM' }, 'PUT');
  await post(`/deals/${kim.id}/stage`, { stage_id: crm.stageByName('Tour scheduled').id });
  await wait(100);
  const gc = mails.find((m) => m.to === 'leasing@parkside.test');
  assert.ok(gc, 'guest card emailed');
  assert.match(gc.subject, /^Guest card: Kim Lee – referred by Rise Apartments HTX$/);
  assert.match(gc.text, /Phone: \+17135550177/);
  assert.ok((await get(`/deals/${kim.id}`)).deal.guest_card_sent_at);
  // Not sent twice
  await post(`/deals/${kim.id}/stage`, { stage_id: crm.stageByName('Toured').id });
  await post(`/deals/${kim.id}/stage`, { stage_id: crm.stageByName('Tour scheduled').id });
  await wait(100);
  assert.equal(mails.filter((m) => m.to === 'leasing@parkside.test').length, 1);
  console.log('✓ guest card emailed once when the tour is scheduled');

  // Invoice from the deal: rent × commission %
  r4 = await post('/invoices', { deal_id: kim.id });
  assert.equal(r4.status, 400, 'needs rent and commission');
  await post(`/deals/${kim.id}`, { unit_number: '2207', rent: 1800, commission_rate: 75, move_in_date: '2027-02-01' }, 'PUT');
  r4 = await post('/invoices', { deal_id: kim.id });
  const invc = await r4.json();
  assert.equal(invc.number, 'RA-1001');
  assert.equal(invc.amount, 1350);
  assert.equal(invc.tenant_name, 'Kim Lee');
  assert.equal(invc.property_email, 'leasing@parkside.test');
  let page = await (await fetch(invc.view_url.replace('https://bot.example.com', url))).text();
  assert.match(page, /RA-1001/); assert.match(page, /\$1,350\.00/); assert.match(page, /2207/); assert.match(page, /February 1, 2027/); assert.match(page, /75%/); assert.match(page, /Kim Lee/);
  r4 = await post(`/invoices/${invc.id}/send`, {});
  assert.equal(r4.status, 200);
  const im = mails.at(-1);
  assert.equal(im.to, 'leasing@parkside.test');
  assert.match(im.subject, /^Invoice RA-1001 – Kim Lee, Unit 2207/);
  detail = await get(`/deals/${kim.id}`);
  assert.equal(detail.deal.stage.name, 'Moved in – invoice sent');
  assert.equal(detail.deal.invoice_number, 'RA-1001');
  assert.equal(detail.deal.invoice_amount, 1350);
  assert.equal((await post('/invoices', { deal_id: kim.id }).then((x) => x.json())).number, 'RA-1002');
  console.log('✓ invoice created from deal, emailed with a public view link, deal moved along');

  // Reminder after 14 days, collections after 6 months
  db.run('UPDATE invoices SET sent_at = ? WHERE id = ?', new Date(Date.now() - 15 * 86400e3).toISOString(), invc.id);
  let rr = await invoices.runReminders(bot.notifySlack);
  assert.equal(rr.reminders, 1);
  assert.match(mails.at(-1).subject, /^Reminder: invoice RA-1001/);
  rr = await invoices.runReminders(bot.notifySlack);
  assert.equal(rr.reminders, 0, 'next reminder waits 14 days');
  db.run('UPDATE invoices SET sent_at = ? WHERE id = ?', new Date(Date.now() - 190 * 86400e3).toISOString(), invc.id);
  rr = await invoices.runReminders(bot.notifySlack);
  assert.equal(rr.collections, 1);
  assert.equal((await get('/invoices?status=collections'))[0].number, 'RA-1001');
  assert.equal((await get(`/deals/${kim.id}`)).deal.stage.name, 'Collections');
  assert.ok(calls.find((c) => c.host === 'slack' && /invoice RA-1001/.test(c.body.text)));
  r4 = await post(`/invoices/${invc.id}/paid`, { paid_date: '2027-03-01' });
  assert.equal((await r4.json()).status, 'paid');
  detail = await get(`/deals/${kim.id}`);
  assert.equal(detail.deal.status, 'won');
  assert.equal(detail.deal.paid_at, '2027-03-01');
  console.log('✓ invoice reminders, 6-month collections, mark paid → deal won');

  // Pipedrive CSV import
  const csv = [
    'Deal - Title,Deal - Stage,Deal - Status,Deal - Value,Person - Name,Person - Phone,Person - Email,Deal - Owner,Move Date,Budget,Bedrooms,Area,Deal - Lost reason,Deal - Label',
    '"Sam Ortiz deal",List sent,Open,0,Sam Ortiz,"(832) 555-0101, 8325550102",sam@x.com,Lindsay,2027-01-10,"$1,200",1,Midtown,,Hot',
    'Jo deal,Hot Leads,Open,,Jo Park,7135550100,,John,,,,,,',
    'Old deal,Applied,Lost,,Al Fox,2815550188,,,,,,,No response,',
    ',,,,,,,,,,,,,',
  ].join('\n');
  let imp = await fetch(`${url}/api/import/pipedrive?dry=1`, { method: 'POST', headers: { cookie, 'Content-Type': 'text/csv' }, body: csv }).then((x) => x.json());
  assert.equal(imp.rows, 3);
  assert.equal(imp.mapping.phone, 'Person - Phone');
  assert.equal(imp.mapping.name, 'Person - Name');
  assert.deepEqual(imp.newStages, ['Hot Leads']);
  assert.equal(imp.sample[0].budget, '$1,200');
  imp = await fetch(`${url}/api/import/pipedrive`, { method: 'POST', headers: { cookie, 'Content-Type': 'text/csv' }, body: csv }).then((x) => x.json());
  assert.equal(imp.created, 2); assert.equal(imp.updated, 1, 'Jo matched Maria’s open deal by phone');
  const sam = (await get('/deals?q=ortiz'))[0];
  assert.equal(sam.phone, '+18325550101'); assert.equal(sam.stage.name, 'List sent'); assert.equal(sam.area, 'Midtown');
  assert.match(sam.notes, /Other phones: 8325550102/); assert.match(sam.notes, /Deal - Label: Hot/);
  assert.equal((await get(`/deals/${sam.id}`)).outbox.length, 0, 'imports never text');
  const al = (await get('/deals?status=lost&q=fox'))[0];
  assert.equal(al.lost_reason, 'No response');
  assert.ok(crm.stageByName('Hot Leads'));
  console.log('✓ Pipedrive CSV import (preview, column matching, merge by phone, no texts)');

  // Backups and exports
  const fsx = require('fs');
  r4 = await post('/backups', {});
  const bk = await r4.json();
  assert.equal(bk.files.length, 1);
  const dl = await fetch(`${url}/api/backups/download`, { headers: { cookie } });
  assert.equal(dl.status, 200);
  const buf = Buffer.from(await dl.arrayBuffer());
  assert.equal(buf.slice(0, 15).toString(), 'SQLite format 3');
  const tmpdb = require('path').join(dataDir, 'check.db'); fsx.writeFileSync(tmpdb, buf);
  const { DatabaseSync } = require('node:sqlite');
  assert.ok(new DatabaseSync(tmpdb).prepare('SELECT COUNT(*) AS n FROM deals').get().n >= 6);
  const dcsv = await (await fetch(`${url}/api/export/deals.csv`, { headers: { cookie } })).text();
  assert.match(dcsv.split('\n')[0], /^id,name,phone/); assert.match(dcsv, /Kim Lee/);
  console.log('✓ backups and CSV exports');

  // Claude connector (MCP)
  const mcpUrl = (await get('/backups')).mcpUrl.replace('https://bot.example.com', url);
  const rpc = async (method, params, id = 1) => {
    const res = await fetch(mcpUrl, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) });
    return res.json();
  };
  const bad = await fetch(`${url}/mcp/wrong`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(bad.status, 401);
  const initR = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  assert.equal(initR.result.serverInfo.name, 'rise-locating');
  const toolsR = await rpc('tools/list', {}, 2);
  const names = toolsR.result.tools.map((t) => t.name);
  for (const n of ['pipeline_summary', 'search_deals', 'get_deal', 'create_deal', 'move_deal', 'send_text', 'create_invoice', 'send_invoice', 'mark_invoice_paid', 'send_guest_card', 'lookup_properties', 'save_keyword']) assert.ok(names.includes(n), n);
  const callT = async (name, args) => JSON.parse((await rpc('tools/call', { name, arguments: args }, 3)).result.content[0].text);
  const sum = await callT('pipeline_summary', {});
  assert.ok(sum.stages.find((x) => x.stage === 'List sent').open_deals >= 1);
  const g = await callT('get_deal', { deal: 'Sam Ortiz' });
  assert.equal(g.deal.phone, '+18325550101');
  const mv = await callT('move_deal', { deal: '(832) 555-0101', stage: 'Toured', send_stage_text: false });
  assert.equal(mv.stage, 'Toured');
  const before = jcCalls('/texts/new').length;
  await callT('send_text', { deal: String(sam.id), body: 'Hi Sam!' });
  assert.equal(jcCalls('/texts/new').length, before + 1);
  const ci = await callT('create_invoice', { deal: 'Sam Ortiz', property_name: 'Midtown Arts', rent: 1200, commission_rate: 50 });
  assert.equal(ci.amount, 600); assert.match(ci.view_url, /\/i\//);
  const props = await callT('lookup_properties', { query: 'montrose' });
  assert.equal(props[0].Name, 'The Montrose Lofts');
  const errR = await rpc('tools/call', { name: 'move_deal', arguments: { deal: 'nobody here', stage: 'Toured' } }, 4);
  assert.equal(errR.result.isError, true);
  console.log('✓ Claude connector: tools for pipeline, texting, invoices, properties');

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


  // ===================== AI control page =====================
  const aiControl = require('../src/ai-control');
  const dbm = require('../src/db');
  const rules = (text, o) => aiControl.checkReply(text, o).map((p) => p.rule);
  assert.deepEqual(rules('Plus cash back up to $500, depending on the place you pick.'), []);
  assert.deepEqual(rules('Often 2–3 months free plus cash back up to $500, depending on the place you pick 🙌'), []);
  assert.ok(rules('You get $500 cash back!').includes('cash_fixed'));
  assert.ok(rules('And $300 cash back when you move').includes('cash_amount'));
  assert.ok(rules('Cash back up to $500 too!').includes('cash_wording'));
  const lk = ['Name: Parkside Residences\nPrice 1BR: 1450\nSpecial: 2 months free'];
  assert.deepEqual(rules('Parkside Residences is $1,450 with 2 months free', { lookups: lk }), []);
  assert.ok(rules('Parkside Residences is $1,550', { lookups: lk }).includes('price_not_listed'));
  assert.ok(rules('Parkside is $1,450', {}).includes('price_unchecked'));
  assert.ok(rules('Parkside has 6 weeks free', { lookups: lk }).includes('special_not_listed'));
  assert.deepEqual(rules('Anything under your $1,400 budget?', { context: 'budget is about 1400' }), []);
  assert.ok(rules('I’m a real person, not a bot!').includes('human_claim'));
  assert.ok(rules('That unit is $1,450', { channel: 'instagram' }).includes('ig_price'));
  assert.ok(rules('**Parkside** is great').includes('formatting'));
  assert.ok(rules('Your tour is confirmed for Saturday!').includes('tour_confirmed'));
  assert.ok(rules('One. Two. Three. Four. Five. Six.').includes('too_long'));
  assert.equal(new Date(aiControl.parseTourAt('Mon Dec 1 2025, 2 PM')).toISOString(), '2025-12-01T20:00:00.000Z');
  assert.equal(aiControl.parseTourAt('whenever works'), null);
  console.log('✓ AI mistake checks (offer wording, prices and specials vs the property list, claims, length)');

  // Earlier flows already raised flags: the unchecked "6 weeks free" and Maria's hand-off.
  let ov = await get('/ai/overview?days=7');
  assert.ok(ov.flags.some((f) => f.kind === 'mistake' && f.rule === 'special_unchecked' && f.deal_id === mariaDeal.id));
  assert.ok(dbm.get("SELECT 1 FROM ai_flags WHERE kind = 'needs_person' AND deal_id = ?", mariaDeal.id));
  assert.ok(dbm.get("SELECT 1 FROM ai_flags WHERE kind = 'needs_person' AND channel = 'instagram'"), 'Instagram hand-off flagged');

  // Master switch off: no AI reply, Slack told, the lead gets flagged once it waits too long.
  r = await post('/ai/switch', { channel: 'text', on: false });
  assert.equal((await r.json()).text, false);
  const smsBefore = smsCalls.length;
  await jhook(sms('sms.received', 9101, '2815550199', 'hi do you have 2 beds in the heights', 'Incoming'));
  await wait(250);
  assert.equal(smsCalls.length, smsBefore, 'no AI reply while switched off');
  assert.ok(calls.find((c) => c.host === 'slack' && /texting AI is switched off/.test(c.body.text)));
  const kDeal = crm.openDealByPhone('+12815550199');
  dbm.run('UPDATE deals SET last_inbound_at = ? WHERE id = ?', new Date(Date.now() - 2 * 3600e3).toISOString(), kDeal.id);
  ov = await get('/ai/overview?days=7');
  const wf = ov.flags.find((f) => f.kind === 'waiting' && f.deal_id === kDeal.id);
  assert.ok(wf, 'waiting flag');
  assert.match(wf.detail, /switched off/);
  assert.ok(calls.find((c) => c.host === 'slack' && /Waiting on us/.test(c.body.text)));
  ov = await get('/ai/overview?days=7');
  assert.equal(ov.flags.filter((f) => f.kind === 'waiting' && f.deal_id === kDeal.id).length, 1, 'one flag per wait');
  await post('/ai/switch', { channel: 'text', on: true });
  await wait(300);
  assert.equal(smsCalls.length, smsBefore + 1, 'switching back on answers the waiting lead');
  ov = await get('/ai/overview?days=7');
  assert.ok(!ov.flags.some((f) => f.kind === 'waiting' && f.deal_id === kDeal.id), 'waiting flag clears once answered');
  console.log('✓ master switch: off holds AI replies and flags waiting leads; on answers them');

  // Instagram switch
  await post('/ai/switch', { channel: 'instagram', on: false });
  const igBefore = aiCalls.length;
  await hook(dm('9555', 'm-ai-1', 'hello is this available'), { pause: 300 });
  assert.equal(aiCalls.length, igBefore, 'no Instagram AI reply while switched off');
  await post('/ai/switch', { channel: 'instagram', on: true });
  console.log('✓ Instagram master switch');

  // Per-lead AI on/off
  await post(`/ai/deals/${kDeal.id}/ai`, { on: false });
  assert.equal(crm.dealById(kDeal.id).ai_on, 0);
  ov = await get('/ai/overview');
  assert.ok(ov.paused.deals.some((d) => d.id === kDeal.id));
  await post(`/ai/deals/${kDeal.id}/ai`, { on: true });
  assert.equal(crm.dealById(kDeal.id).ai_on, 1);
  console.log('✓ AI on/off per lead');

  // Tours: confirm with the property, guest card, tour time passed
  crm.updateDeal(kDeal.id, { property_name: 'Parkside Residences', tour_at: 'Mon Dec 1 2025, 2 PM' });
  crm.moveStage(kDeal.id, crm.stageByName('Tour scheduled').id, { by: 'AI', sendAutoText: false });
  ov = await get('/ai/overview');
  const tf = ov.flags.find((f) => f.kind === 'tour' && f.deal_id === kDeal.id);
  const gf = ov.flags.find((f) => f.kind === 'guest_card' && f.deal_id === kDeal.id);
  assert.ok(tf && gf && ov.flags.find((f) => f.kind === 'tour_passed' && f.deal_id === kDeal.id));
  assert.match(gf.detail, /No property email/);
  r = await post(`/ai/flags/${tf.id}/resolve`, { action: 'confirm_tour' });
  assert.equal(r.status, 200);
  assert.ok(crm.dealById(kDeal.id).tour_confirmed_at);
  r = await post(`/ai/flags/${gf.id}/resolve`, { action: 'guest_card', to: 'leasing@parkside.example' });
  assert.equal(r.status, 200);
  assert.ok(mails.find((m) => m.to === 'leasing@parkside.example'));
  ov = await get('/ai/overview');
  assert.ok(!ov.flags.some((f) => (f.kind === 'tour' || f.kind === 'guest_card') && f.deal_id === kDeal.id));
  crm.updateDeal(kDeal.id, { tour_at: 'Sat Dec 19 2099, 11 AM' });
  assert.equal(crm.dealById(kDeal.id).tour_confirmed_at, null, 'a new tour time needs confirming again');
  ov = await get('/ai/overview');
  assert.ok(ov.flags.some((f) => f.kind === 'tour' && f.deal_id === kDeal.id));
  assert.ok(!ov.flags.some((f) => f.kind === 'tour_passed' && f.deal_id === kDeal.id), 'tour-passed clears for a future time');
  console.log('✓ tour and guest card flags');

  // Hand-off is flagged and clears when the team replies
  await jhook(sms('sms.received', 9102, '2815550199', 'can we tour friday instead', 'Incoming'));
  await wait(300);
  const hf = dbm.get("SELECT * FROM ai_flags WHERE kind = 'needs_person' AND deal_id = ? AND resolved_at IS NULL", kDeal.id);
  assert.ok(hf, 'hand-off flag');
  await wait(5);
  await post(`/deals/${kDeal.id}/text`, { text: 'Hey! Lindsay here, Friday works.' });
  await post('/ai/scan');
  assert.match(dbm.get('SELECT resolved_by FROM ai_flags WHERE id = ?', hf.id).resolved_by, /team replied/);
  console.log('✓ hand-offs are flagged and clear when the team replies');

  // AI replies are checked against the property list it looked at
  const origGen = smsAi.generate;
  smsAi.generate = async () => ({ text: 'Parkside Residences is $1,999 with 2 months free, and you get $500 cash back!', actions: [], lookups: lk });
  await post(`/ai/deals/${kDeal.id}/ai`, { on: true });
  await jhook(sms('sms.received', 9103, '2815550199', 'how much is parkside', 'Incoming'));
  await wait(300);
  smsAi.generate = origGen;
  const mrules = dbm.all("SELECT rule FROM ai_flags WHERE kind = 'mistake' AND deal_id = ?", kDeal.id).map((x) => x.rule);
  assert.ok(mrules.includes('price_not_listed') && mrules.includes('cash_fixed'));
  assert.ok(!mrules.includes('special_not_listed'), '2 months free is in the list');
  assert.ok(calls.find((c) => c.host === 'slack' && /AI mistake/.test(c.body.text) && /\$1,999/.test(c.body.text)));
  const mfl = dbm.get("SELECT id FROM ai_flags WHERE kind = 'mistake' AND rule = 'price_not_listed' AND deal_id = ?", kDeal.id);
  r = await post(`/ai/flags/${mfl.id}/resolve`, { action: 'fine' });
  assert.match((await r.json()).resolved_by, /looks fine/);
  console.log('✓ AI messages are checked against the rules and the property list');

  // Stats and cost
  aiControl.recordUsage('text', 'claude-haiku-5-5', { input_tokens: 1000000, output_tokens: 1000000 });
  ov = await get('/ai/overview?days=7');
  assert.ok(ov.stats.text.replies >= 3);
  assert.ok(ov.stats.text.median_reply_seconds !== null);
  assert.equal(ov.stats.cost.total, 0.6);
  assert.equal(ov.stats.series.length, 7);
  assert.ok(ov.stats.funnel[0].count >= 1);
  assert.ok(ov.stats.mistakes.total >= 3);
  await post('/ai/settings', { waiting_minutes: 30, prices: { 'claude-haiku-5-5': { input: 1, output: 1 } } }, 'PUT');
  ov = await get('/ai/overview?days=1');
  assert.equal(ov.stats.cost.total, 2);
  assert.equal(ov.settings.waiting_minutes, 30);
  const af = await rpc('tools/call', { name: 'ai_flags', arguments: { days: 7 } }, 70);
  const afj = JSON.parse(af.result.content[0].text);
  assert.ok(afj.counts && Array.isArray(afj.flags) && afj.switches.text === true);
  const sw = await rpc('tools/call', { name: 'set_ai_switch', arguments: { channel: 'instagram', on: false } }, 71);
  assert.equal(JSON.parse(sw.result.content[0].text).instagram, false);
  await post('/ai/switch', { channel: 'instagram', on: true });
  console.log('✓ AI stats, cost and Claude connector tools');

  console.log('\nAll tests passed');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
