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
