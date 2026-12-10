// End-to-end test with a fake Twilio and a fake Claude API. Run: node test/e2e.js
const http = require('http');
const assert = require('assert');
const fs = require('fs');

const DATA = '/tmp/rd-e2e-' + Date.now();
const PORT = 3222;
const FAKE_AI_PORT = 3223;
Object.assign(process.env, {
  PORT: String(PORT), DATA_DIR: DATA, PUBLIC_URL: `http://localhost:${PORT}`,
  TWILIO_ACCOUNT_SID: 'AC' + '0'.repeat(32), TWILIO_AUTH_TOKEN: 'testtoken',
  TWILIO_API_KEY_SID: 'SK' + '1'.repeat(32), TWILIO_API_KEY_SECRET: 'secret', TWILIO_TWIML_APP_SID: 'AP' + '2'.repeat(32),
  ANTHROPIC_API_KEY: 'sk-test', ANTHROPIC_BASE_URL: `http://localhost:${FAKE_AI_PORT}`,
  AI_CALL_HOURS: '0-24',
  ADMIN_EMAIL: 'joseph@test.com', ADMIN_PASSWORD: 'password123', ADMIN_NAME: 'Joseph Dittman',
});

// ---------- fake Claude (streams SSE like the real Messages API) ----------
const aiRequests = [];
let aiScript = []; // queue of responses: { text, tool } or { text, tools: [...], stop }
const summaryOverride = []; // queue of raw summary replies
function sse(res, events) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (const [ev, data] of events) res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`);
  res.end();
}
http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const j = JSON.parse(body);
    aiRequests.push(j);
    if (!j.stream) { // summary call
      res.writeHead(200, { 'Content-Type': 'application/json' });
      const text = summaryOverride.shift() || '{"summary":"Maria confirmed she got invoice 1042 and will pay Friday.","outcome":"Payment promised Friday","follow_up":"Check for payment Friday"}';
      return res.end(JSON.stringify({ id: 'm', type: 'message', role: 'assistant', model: j.model, stop_reason: 'end_turn', content: [{ type: 'text', text }], usage: { input_tokens: 1, output_tokens: 1 } }));
    }
    if (j.stream) {
      for (let i = 0; i < j.messages.length; i++) {
        const m = j.messages[i];
        const ids = m.role === 'assistant' && Array.isArray(m.content) ? m.content.filter((b) => b.type === 'tool_use').map((b) => b.id) : [];
        const next = j.messages[i + 1];
        const got = next && Array.isArray(next.content) ? next.content.filter((b) => b.type === 'tool_result').map((b) => b.tool_use_id) : [];
        if (ids.some((id) => !got.includes(id))) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: `messages.${i + 1}: tool_use ids were found without tool_result blocks immediately after` } }));
        }
      }
    }
    const step = aiScript.shift() || { text: 'Okay.' };
    const content = [];
    const events = [['message_start', { type: 'message_start', message: { id: 'msg', type: 'message', role: 'assistant', model: j.model, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } }]];
    let idx = 0;
    if (step.text) {
      events.push(['content_block_start', { type: 'content_block_start', index: idx, content_block: { type: 'text', text: '' } }]);
      for (const part of step.text.match(/.{1,8}/g)) events.push(['content_block_delta', { type: 'content_block_delta', index: idx, delta: { type: 'text_delta', text: part } }]);
      events.push(['content_block_stop', { type: 'content_block_stop', index: idx }]);
      idx++;
      content.push('text');
    }
    for (const tool of step.tools || (step.tool ? [step.tool] : [])) {
      events.push(['content_block_start', { type: 'content_block_start', index: idx, content_block: { type: 'tool_use', id: 'tu_' + Math.random().toString(36).slice(2), name: tool.name, input: {} } }]);
      events.push(['content_block_delta', { type: 'content_block_delta', index: idx, delta: { type: 'input_json_delta', partial_json: JSON.stringify(tool.input) } }]);
      events.push(['content_block_stop', { type: 'content_block_stop', index: idx }]);
      idx++;
    }
    events.push(['message_delta', { type: 'message_delta', delta: { stop_reason: step.stop || ((step.tools || step.tool) ? 'tool_use' : 'end_turn'), stop_sequence: null }, usage: { output_tokens: 5 } }]);
    events.push(['message_stop', { type: 'message_stop' }]);
    const delay = step.delay || 0;
    setTimeout(() => sse(res, events), delay);
  });
}).listen(FAKE_AI_PORT);

// ---------- stub the Twilio REST calls ----------
const tw = require('../src/twilio');
const sent = { sms: [], calls: [] };
tw.ensureVoiceSetup = async () => {};
tw.syncNumbers = async () => [];
tw.sendSms = async (p) => { sent.sms.push(p); return { sid: 'SM' + sent.sms.length, status: 'queued' }; };
tw.startAiCall = async (p) => { sent.calls.push({ type: 'ai', ...p }); return { sid: 'CAai' + p.callId, status: 'queued' }; };
tw.startClickToCall = async (p) => { sent.calls.push({ type: 'c2c', ...p }); return { sid: 'CAc2c' + p.callId, status: 'queued' }; };
sent.legs = []; sent.ended = [];
tw.placeLeg = async (p) => { sent.legs.push(p); return { sid: 'CL' + sent.legs.length, status: 'queued' }; };
tw.endCall = async (sid) => { sent.ended.push(sid); };
tw.removeQueue = async () => {};
const ringingMod = require('../src/ringing');
ringingMod.startDelayMs = 0;
const onlineUsers = new Set([1, 2]); // whose Rise Dialer is open (so their browser phone can ring)
ringingMod.isOnline = (id) => onlineUsers.has(id);
const { run } = require('../src/db');
run("INSERT INTO phone_numbers (number, friendly_name, twilio_sid, inbound_mode) VALUES ('+12545550100', 'Main line', 'PN1', 'ring_all')");
run("INSERT INTO phone_numbers (number, friendly_name, twilio_sid, inbound_mode) VALUES ('+12545550199', 'AI line', 'PN2', 'ai')");

require('../src/server');
const twilio = require('twilio');
const WebSocket = require('ws');
const base = `http://localhost:${PORT}`;

let cookie = '';
async function api(path, body, method) {
  const r = await fetch(base + '/api' + path, { method: method || (body ? 'POST' : 'GET'), headers: { 'Content-Type': 'application/json', cookie }, body: body ? JSON.stringify(body) : undefined });
  const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
  const t = await r.text();
  try { return { status: r.status, data: JSON.parse(t) }; } catch { return { status: r.status, data: t }; }
}
async function hook(path, params, { badSig = false } = {}) {
  const url = base + path;
  const sig = badSig ? 'nope' : twilio.getExpectedTwilioSignature('testtoken', url, params);
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': sig }, body: new URLSearchParams(params).toString() });
  return { status: r.status, text: await r.text() };
}
async function mcp(token, method, params, id = 1) {
  const r = await fetch(`${base}/mcp/${token}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) });
  const t = await r.text();
  return { status: r.status, data: t ? JSON.parse(t) : null };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
const ok = (name) => { passed++; console.log('  ✓', name); };

(async () => {
  await sleep(500);
  console.log('Auth');
  assert.equal((await api('/me')).status, 401); ok('blocked when logged out');
  assert.equal((await api('/login', { email: 'joseph@test.com', password: 'wrong' })).status, 401); ok('wrong password rejected');
  const login = await api('/login', { email: 'JOSEPH@test.com', password: 'password123' });
  assert.equal(login.status, 200); ok('admin login (case-insensitive email)');
  const me = await api('/me');
  assert.equal(me.data.numbers.length, 2); assert.equal(me.data.user.role, 'admin'); ok('/me returns numbers');
  const tok = await api('/token');
  assert.ok(tok.data.token.split('.').length === 3); ok('browser phone access token issued');
  const jwt = JSON.parse(Buffer.from(tok.data.token.split('.')[1], 'base64url').toString());
  assert.equal(jwt.grants.identity, me.data.user.identity); assert.ok(jwt.grants.voice.incoming.allow); ok('token has voice grant + identity');

  console.log('Team');
  const u = await api('/admin/users', { name: 'Stephanie', email: 'steph@test.com', password: 'temppass123', cell_phone: '254-555-0111', default_number_id: 1 });
  assert.equal(u.status, 200); assert.equal(u.data.cell_phone, '+12545550111'); ok('admin adds teammate with E.164 cell');
  await api('/me', { cell_phone: '832-503-5866' }); ok('set own cell');

  console.log('Webhook security');
  assert.equal((await hook('/twilio/sms/incoming', { From: '+15125550000', To: '+12545550100', Body: 'x', MessageSid: 'SMbad' }, { badSig: true })).status, 403); ok('bad Twilio signature rejected');

  console.log('Texting');
  const inbound = await hook('/twilio/sms/incoming', { From: '+15125551234', To: '+12545550100', Body: 'Hi, did you get my photos?', MessageSid: 'SMin1', NumMedia: '1', MediaUrl0: 'https://api.twilio.com/2010-04-01/Accounts/AC/Messages/MM/Media/ME1' });
  assert.equal(inbound.status, 200); assert.ok(inbound.text.includes('<Response')); ok('inbound text accepted');
  await hook('/twilio/sms/incoming', { From: '+15125551234', To: '+12545550100', Body: 'dup', MessageSid: 'SMin1' }); // duplicate retry
  await sleep(30);
  const leadAlerts = sent.sms.filter((m) => m.to === '+18325035866');
  assert.equal(leadAlerts.length, 1); assert.equal(leadAlerts[0].from, '+12545550100');
  assert.ok(leadAlerts[0].body.includes('New lead (512) 555-1234 texted Main line') && leadAlerts[0].body.includes('did you get my photos')); ok('first text from a new lead texts an alert to the admin cell (once)');
  let threads = (await api('/threads')).data;
  assert.equal(threads.length, 1); assert.equal(threads[0].unread, 1); assert.equal(threads[0].total, 1); ok('thread listed with unread count, duplicates ignored');
  await api('/contacts', { name: 'Maria Lopez', phone: '(512) 555-1234', company: 'Homeowner', notes: 'Invoice 1042 outstanding' });
  threads = (await api('/threads')).data;
  assert.equal(threads[0].contact_name, 'Maria Lopez'); ok('contact name shown on thread');
  const sentMsg = await api('/messages', { to: '5125551234', body: 'Yes, got them — thanks!' });
  assert.equal(sentMsg.status, 200); assert.equal(sent.sms.at(-1).from, '+12545550100'); assert.equal(sent.sms.at(-1).to, '+15125551234'); ok('reply sends from default line');
  const thread = (await api('/threads/%2B15125551234')).data;
  assert.equal(thread.length, 2); assert.equal(thread[0].media.length, 1); ok('thread has both messages + MMS media');
  assert.equal((await api('/threads?unread=1')).data.length, 0); ok('opening thread marks read');
  await hook('/twilio/sms/status', { MessageSid: sentMsg.data.sid, MessageStatus: 'delivered' });
  assert.equal((await api('/threads/%2B15125551234')).data[1].status, 'delivered'); ok('delivery status updates');

  console.log('Browser phone calls');
  let tw1 = await hook('/twilio/voice/client', { From: `client:${me.data.user.identity}`, To: '+15125551234', CallSid: 'CAout1', CallerId: '+12545550199' });
  assert.ok(tw1.text.includes('callerId="+12545550199"') && tw1.text.includes('<Number>+15125551234</Number>')); ok('outbound call dials with chosen caller ID');
  tw1 = await hook('/twilio/voice/client', { From: `client:${me.data.user.identity}`, To: '+15125551234', CallSid: 'CAout2', CallerId: '+19995550000' });
  assert.ok(tw1.text.includes('not one of your phone numbers')); ok('spoofed caller ID refused');
  await hook('/twilio/voice/status', { CallSid: 'CAout1', CallStatus: 'completed', CallDuration: '95' });
  let calls = (await api('/calls')).data;
  const c1 = calls.find((c) => c.call_sid === 'CAout1');
  assert.equal(c1.status, 'completed'); assert.equal(c1.duration, 95); assert.equal(c1.contact_name, 'Maria Lopez'); ok('call logged with status, duration, contact');

  console.log('Inbound calls (each phone gets its own call)');
  // Helper: a call comes in; returns the TwiML and the separate calls placed to each phone.
  const ringIn = async (params) => {
    const before = sent.legs.length;
    const r = await hook('/twilio/voice/incoming', params);
    await sleep(80);
    const row = (await api('/calls')).data.find((c) => c.call_sid === params.CallSid);
    return { text: r.text, legs: sent.legs.slice(before), row };
  };
  const legQ = (leg) => Object.fromEntries(new URL(leg.url).searchParams); // callId, legId, userId
  const inc = await ringIn({ From: '+15125559999', To: '+12545550100', CallSid: 'CAin1' });
  assert.ok(inc.text.includes('<Enqueue') && inc.text.includes('/twilio/voice/wait') && !inc.text.includes('<Dial')); ok('caller is put on hold (hearing ringing), not into one big dial');
  assert.deepEqual(inc.legs.map((l) => l.to).sort(), ['client:joseph_dittman', 'client:stephanie']); ok('ring_all rings every available teammate, each as its own call');
  assert.ok(inc.legs.every((l) => l.from === '+12545550100' && l.url.includes('/twilio/voice/accept'))); ok('app calls come from the business line and connect on answer');
  let w = await hook(`/twilio/voice/wait?callId=${inc.row.id}`, { QueueTime: '0' });
  assert.ok(w.text.includes('<Play>') && w.text.includes('/ringback.wav')); ok('caller hears ringing while waiting');
  w = await hook(`/twilio/voice/wait?callId=${inc.row.id}`, { QueueTime: '30' });
  assert.ok(w.text.includes('<Leave')); ok('after 30 seconds with no answer the caller moves on');
  const missed = await hook(`/twilio/voice/queue-done?callId=${inc.row.id}&stage=inbound`, { QueueResult: 'leave', QueueSid: 'QU1' });
  assert.ok(missed.text.includes('<Record') && missed.text.includes('<Stop><Transcription')); ok('nobody answers → voicemail');
  await sleep(30);
  assert.ok(sent.ended.includes('CL1') && sent.ended.includes('CL2')); ok('phones still ringing are stopped');
  const lateAccept = await hook(`/twilio/voice/accept?callId=${inc.row.id}&legId=${legQ(inc.legs[0]).legId}`, {});
  assert.ok(lateAccept.text.includes('already answered') && lateAccept.text.includes('<Hangup')); ok("answering after it went to voicemail doesn't grab the caller");
  await hook(`/twilio/voice/voicemail?callId=${inc.row.id}`, { RecordingUrl: 'https://api.twilio.com/rec/RE1', RecordingSid: 'RE1', RecordingDuration: '12' });
  await hook(`/twilio/voice/voicemail-text?callId=${inc.row.id}`, { TranscriptionText: 'Call me back about my roof' });
  await hook('/twilio/voice/status', { CallSid: 'CAin1', CallStatus: 'completed', CallDuration: '30' });
  const vm = (await api('/calls/' + inc.row.id)).data;
  assert.equal(vm.voicemail, 1); assert.equal(vm.status, 'voicemail'); assert.ok(vm.summary.includes('roof')); ok('voicemail saved with transcription (status kept)');

  // Answered in the browser app
  const appIn = await ringIn({ From: '+15125559998', To: '+12545550100', CallSid: 'CAin1b' });
  const steph = appIn.legs.find((l) => l.to === 'client:stephanie');
  const acc = await hook(`/twilio/voice/accept?callId=${appIn.row.id}&legId=${legQ(steph).legId}&userId=${legQ(steph).userId}`, {});
  assert.ok(acc.text.includes(`<Queue>rise-call-${appIn.row.id}</Queue>`) && acc.text.includes('record="record-from-answer-dual"')); ok('answering in the app connects to the waiting caller, recorded');
  await sleep(30);
  const josephLeg = appIn.legs.find((l) => l.to === 'client:joseph_dittman');
  assert.ok(sent.ended.length >= 3); assert.equal((await api('/calls/' + appIn.row.id)).data.user_name, 'Stephanie'); ok('everyone else stops ringing; call logged under who answered');
  const second = await hook(`/twilio/voice/accept?callId=${appIn.row.id}&legId=${legQ(josephLeg).legId}`, {});
  assert.ok(second.text.includes('already answered')); ok('a second person answering is told someone already has it');
  await hook(`/twilio/voice/recording?callId=${appIn.row.id}`, { CallSid: 'CLother', RecordingStatus: 'completed', RecordingSid: 'REapp', RecordingUrl: 'https://api.twilio.com/rec/REapp' });
  const qDone = await hook(`/twilio/voice/queue-done?callId=${appIn.row.id}&stage=inbound`, { QueueResult: 'bridged', QueueSid: 'QU2' });
  assert.ok(qDone.text.includes('<Hangup')); const appRow = (await api('/calls/' + appIn.row.id)).data;
  assert.equal(appRow.status, 'completed'); assert.ok(appRow.has_recording); ok('after the call: completed + recording saved to the right call');

  // AI backup when nobody answers
  await api('/admin/numbers/1', { ai_agent_id: 1, ai_on_no_answer: true });
  const in2 = await ringIn({ From: '+15125558888', To: '+12545550100', CallSid: 'CAin2' });
  const aiBackup = await hook(`/twilio/voice/queue-done?callId=${in2.row.id}&stage=inbound`, { QueueResult: 'leave' });
  assert.ok(aiBackup.text.includes('<ConversationRelay') && aiBackup.text.includes('ElevenLabs')); ok('nobody answers → AI agent picks up (ConversationRelay + ElevenLabs)');
  assert.equal((await api('/calls/' + in2.row.id)).data.kind, 'ai'); ok('logged as an AI call');

  // Caller hangs up while it's ringing
  const hung = await ringIn({ From: '+15125558887', To: '+12545550100', CallSid: 'CAin2b' });
  await hook(`/twilio/voice/queue-done?callId=${hung.row.id}&stage=inbound`, { QueueResult: 'hangup' });
  assert.equal((await api('/calls/' + hung.row.id)).data.status, 'missed'); ok('caller hangs up while ringing → missed, phones stop');

  // Away teammate is skipped
  await api('/me', { status: 'away' });
  const inc3 = await ringIn({ From: '+15125557777', To: '+12545550100', CallSid: 'CAin3' });
  assert.deepEqual(inc3.legs.map((l) => l.to), ['client:stephanie']); ok('"Away" teammate is skipped');
  await api('/me', { status: 'available' });

  console.log('Ring groups + cells');
  await api('/admin/numbers/1', { ai_on_no_answer: false });
  const bad = await api('/admin/numbers/1', { ring_group_enabled: true, ring_group_user_ids: [], ring_group_extra: '' });
  assert.equal(bad.status, 400); ok('ring group with nobody in it is refused');
  const badNum = await api('/admin/numbers/1', { ring_group_enabled: true, ring_group_user_ids: [2], ring_group_extra: 'call me' });
  assert.equal(badNum.status, 400); ok('invalid extra number refused');
  const rg = await api('/admin/numbers/1', { ring_group_enabled: true, ring_group_user_ids: [2, 1], ring_group_cells: true, ring_group_extra: '(254) 555-0177\n254-555-0177' });
  assert.equal(rg.status, 200, JSON.stringify(rg.data)); assert.equal(JSON.parse(rg.data.ring_group_extra).length, 2);
  let grp = await ringIn({ From: '+15125556666', To: '+12545550100', CallSid: 'CArg1' });
  const tos = grp.legs.map((l) => l.to);
  assert.ok(tos.includes('client:stephanie') && tos.includes('client:joseph_dittman')); ok('picked teammates ring in the app');
  assert.ok(tos.includes('+12545550111') && tos.includes('+18325035866')); ok('their cells ring at the same time');
  assert.equal(tos.filter((t) => t === '+12545550177').length, 1); ok('extra number rings once (duplicates removed)');
  assert.ok(grp.legs.filter((l) => !l.to.startsWith('client:')).every((l) => l.url.includes('/twilio/voice/screen'))); ok('cells get press-1 screening');
  const stephCell = grp.legs.find((l) => l.to === '+12545550111');
  const josephCell = grp.legs.find((l) => l.to === '+18325035866');
  const scr = await hook(`/twilio/voice/screen?callId=${grp.row.id}&userId=2&legId=${legQ(stephCell).legId}`, {});
  assert.ok(scr.text.includes('<Gather') && scr.text.includes('Press 1') && scr.text.includes('<Hangup') && scr.text.includes(`legId=${legQ(stephCell).legId}`)); ok('screen asks to press 1, drops only that phone if nobody does');

  // THE BUG FROM THE LIVE TEST: one cell's voicemail picks up instantly (busy phone).
  // That phone is dropped — the caller must keep waiting and everyone else keeps ringing.
  await hook(`/twilio/voice/leg-done?callId=${grp.row.id}&legId=${legQ(josephCell).legId}`, { CallStatus: 'in-progress' });
  await hook(`/twilio/voice/screen?callId=${grp.row.id}&userId=1&legId=${legQ(josephCell).legId}`, {}); // voicemail hears the prompt
  await hook(`/twilio/voice/leg-done?callId=${grp.row.id}&legId=${legQ(josephCell).legId}`, { CallStatus: 'completed' }); // never presses 1
  w = await hook(`/twilio/voice/wait?callId=${grp.row.id}`, { QueueTime: '8' });
  assert.ok(w.text.includes('<Play>') && !w.text.includes('<Leave')); ok("a cell's voicemail picking up does NOT end the call — still ringing everyone else");
  assert.ok(!sent.ended.includes(stephCell && 'CL' + (sent.legs.indexOf(stephCell) + 1))); ok("the other phones weren't stopped");
  const take = await hook(`/twilio/voice/screen-result?callId=${grp.row.id}&userId=2&legId=${legQ(stephCell).legId}`, { Digits: '1' });
  assert.ok(take.text.includes(`<Queue>rise-call-${grp.row.id}</Queue>`)); assert.equal((await api('/calls/' + grp.row.id)).data.user_name, 'Stephanie'); ok('pressing 1 on a cell connects + logs who took it');
  const skip = await hook(`/twilio/voice/screen-result?callId=${grp.row.id}&legId=${legQ(josephCell).legId}`, { Digits: '9' });
  assert.ok(skip.text.includes('<Hangup')); ok('any other key declines that phone');

  // Every phone ends without anyone taking it → move on right away (don't wait the full 30 s)
  const allNo = await ringIn({ From: '+15125556670', To: '+12545550100', CallSid: 'CArg1b' });
  for (const l of allNo.legs) await hook(`/twilio/voice/leg-done?callId=${allNo.row.id}&legId=${legQ(l).legId}`, { CallStatus: 'no-answer' });
  w = await hook(`/twilio/voice/wait?callId=${allNo.row.id}`, { QueueTime: '6' });
  assert.ok(w.text.includes('<Leave')); ok('if every phone declines or rings out, the caller goes on to voicemail/AI right away');

  // Calling in from a teammate's own cell: don't ring that (busy) cell
  const self = await ringIn({ From: '+18325035866', To: '+12545550100', CallSid: 'CArg1c' });
  assert.ok(!self.legs.some((l) => l.to === '+18325035866') && self.legs.some((l) => l.to === '+12545550111')); ok("the caller's own cell is never rung");

  run("UPDATE users SET status = 'away' WHERE id = 2");
  grp = await ringIn({ From: '+15125556667', To: '+12545550100', CallSid: 'CArg2' });
  assert.ok(!grp.legs.some((l) => l.to === 'client:stephanie' || l.to === '+12545550111') && grp.legs.some((l) => l.to === '+12545550177')); ok('Away teammate skipped, extra number still rings');
  run("UPDATE users SET status = 'available' WHERE id = 2");
  await api('/admin/numbers/1', { ring_group_enabled: false, ring_group_cells: false });
  grp = await ringIn({ From: '+15125556668', To: '+12545550100', CallSid: 'CArg3' });
  assert.deepEqual(grp.legs.map((l) => l.to).sort(), ['client:joseph_dittman', 'client:stephanie']); ok('toggle off → back to normal ringing');

  console.log('Faster cell ringing');
  await api('/admin/numbers/1', { ring_group_cells: true });
  let fast = await ringIn({ From: '+15125556680', To: '+12545550100', CallSid: 'CAfast1' });
  const firstApp = fast.legs.findIndex((l) => l.to.startsWith('client:'));
  assert.ok(firstApp > 0 && fast.legs.slice(0, firstApp).every((l) => !l.to.startsWith('client:')) && fast.legs.slice(firstApp).every((l) => l.to.startsWith('client:'))); ok('cells are dialed before browser apps (they take longer to ring)');
  assert.equal((await api('/admin/numbers/1', { ring_first: 'not a phone' })).status, 400); ok('bad ring-first number refused');
  await api('/admin/numbers/1', { ring_first: '254-555-0111' });
  fast = await ringIn({ From: '+15125556683', To: '+12545550100', CallSid: 'CAfast1b' });
  assert.equal(fast.legs[0].to, '+12545550111'); ok('"ring this phone first" puts that cell at the front of the line');
  await api('/admin/numbers/1', { ring_first: '' });
  onlineUsers.delete(2);
  fast = await ringIn({ From: '+15125556681', To: '+12545550100', CallSid: 'CAfast2' });
  assert.ok(!fast.legs.some((l) => l.to === 'client:stephanie') && fast.legs.some((l) => l.to === '+12545550111')); ok("a teammate's app isn't rung when Rise Dialer isn't open — their cell still rings");
  onlineUsers.delete(1);
  await api('/admin/numbers/1', { ring_group_cells: false });
  run("UPDATE users SET active = 0 WHERE id > 2"); // keep only the two app users for this check
  fast = await ringIn({ From: '+15125556682', To: '+12545550100', CallSid: 'CAfast3' });
  assert.equal(fast.legs.length, 0); assert.ok(fast.text.includes('<Record') && !fast.text.includes('<Enqueue')); ok('no phone can ring → straight to voicemail (no 30-second wait)');
  run("UPDATE users SET active = 1 WHERE id > 2");
  onlineUsers.add(1); onlineUsers.add(2);

  console.log('AI agent — inbound AI line');
  const aiIn = await hook('/twilio/voice/incoming', { From: '+15125551234', To: '+12545550199', CallSid: 'CAai-in' });
  assert.ok(aiIn.text.includes('welcomeGreeting="Thanks for calling Rise Public Adjusting')); ok('AI line answers with greeting');
  const keyMatch = aiIn.text.match(/name="key" value="([^"]+)"/);
  const callIdMatch = aiIn.text.match(/name="callId" value="(\d+)"/);

  // Bad key is rejected
  await new Promise((resolve) => {
    const ws = new WebSocket(`ws://localhost:${PORT}/ai/relay`);
    ws.on('open', () => ws.send(JSON.stringify({ type: 'setup', callSid: 'x', customParameters: { key: 'wrong', callId: callIdMatch[1] } })));
    ws.on('close', () => { ok('relay rejects bad key'); resolve(); });
  });

  // Real conversation: caller asks, agent takes a message, then ends call
  aiScript = [
    { text: 'Sure, I can take a message for Joseph. What is it about?', tool: null },
    { text: 'Got it, I will pass that along.', tool: { name: 'take_message', input: { caller_name: 'Maria Lopez', message: 'Wants to know when the appraisal award will be signed.' } } },
    { text: '' , tool: { name: 'end_call', input: { outcome: 'Message taken' } } },
  ];
  const frames = [];
  await new Promise((resolve) => {
    const ws = new WebSocket(`ws://localhost:${PORT}/ai/relay`);
    ws.on('message', (d) => frames.push(JSON.parse(d.toString())));
    ws.on('open', async () => {
      ws.send(JSON.stringify({ type: 'setup', callSid: 'CAai-in', from: '+15125551234', to: '+12545550199', customParameters: { key: keyMatch[1], callId: callIdMatch[1], greeted: '1' } }));
      await sleep(100);
      ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'Hi, can I leave a message for Joseph?', last: true }));
      await sleep(400);
      ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'Tell him Maria called about when the award gets signed. Thanks, bye.', last: true }));
    });
    const iv = setInterval(() => { if (frames.find((f) => f.type === 'end')) { clearInterval(iv); ws.close(); setTimeout(resolve, 300); } }, 100);
  });
  const spoken = frames.filter((f) => f.type === 'text').map((f) => f.token).join('');
  assert.ok(spoken.includes('take a message for Joseph')); ok('Claude reply streamed to Twilio as text tokens');
  assert.ok(frames.some((f) => f.type === 'text' && f.last === true)); ok('turns finished with last=true');
  const end = frames.find((f) => f.type === 'end');
  assert.equal(JSON.parse(end.handoffData).reason, 'hangup'); ok('end_call tool hangs up via ConversationRelay end');
  const sys = aiRequests.find((r) => r.stream).system;
  assert.ok(sys.includes('LIVE PHONE CALL') && sys.includes('Maria Lopez') && sys.includes('Invoice 1042')); ok('system prompt includes contact name + notes');
  const firstReq = aiRequests.find((r) => r.stream);
  assert.equal(firstReq.messages[1].content, 'Thanks for calling Rise Public Adjusting, this is the virtual assistant. How can I help you today?'); ok('greeting is in conversation history');
  const third = aiRequests.filter((r) => r.stream)[2];
  assert.ok(third.messages.some((m) => Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_result'))); ok('tool results sent back to Claude');
  await sleep(300);
  const aiCallRow = (await api('/calls/' + callIdMatch[1])).data;
  assert.ok(aiCallRow.notes.includes('award')); ok('take_message saved to call notes');
  assert.ok(aiCallRow.transcript.length >= 3); ok('transcript saved');
  assert.ok(aiCallRow.summary.includes('Friday')); assert.equal(aiCallRow.outcome, 'Message taken'); ok('AI summary + outcome saved after call');
  const doneTwiml = await hook(`/twilio/voice/ai-done?callId=${callIdMatch[1]}`, { SessionStatus: 'ended', HandoffData: end.handoffData });
  assert.ok(doneTwiml.text.includes('<Hangup')); ok('action URL hangs up');

  console.log('AI agent — reply cut off mid tool calls (live bug)');
  const cut = await hook('/twilio/voice/incoming', { From: '+12105550123', To: '+12545550199', CallSid: 'CAai-cut' });
  const cutKey = cut.text.match(/name="key" value="([^"]+)"/)[1];
  const cutId = cut.text.match(/name="callId" value="(\d+)"/)[1];
  aiScript = [
    // The reply hits the length limit while making two tool calls (what happened on the live call).
    { text: 'Got it Jordan, let me note that.', tools: [
      { name: 'take_message', input: { caller_name: 'Jordan', message: 'Wants tree uplighting in front yard, back-yard lights need repair, San Antonio. Call back in 10 minutes.' } },
      { name: 'take_message', input: { caller_name: 'Jordan', message: 'dup' } },
    ], stop: 'max_tokens' },
    { text: 'Someone will call you back in about ten minutes. Anything else?' },
    { text: 'Thanks, bye!', tool: { name: 'end_call', input: { outcome: 'Message taken' } } },
  ];
  summaryOverride.push('{"summary": "Jordan called about \\"uplighting\\" trees in San Antonio.", "outcome": "Callback requested", "follow_up": "Call Jordan back within 10 minut');
  const fc = [];
  await new Promise((resolve) => {
    const ws = new WebSocket(`ws://localhost:${PORT}/ai/relay`);
    ws.on('message', (d) => fc.push(JSON.parse(d.toString())));
    ws.on('open', async () => {
      ws.send(JSON.stringify({ type: 'setup', callSid: 'CAai-cut', customParameters: { key: cutKey, callId: cutId, greeted: '1' } }));
      await sleep(100);
      ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'This is Jordan, I want uplighting on my trees and some back-yard lights fixed.', last: true }));
      await sleep(400);
      ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'No that is it, thanks.', last: true }));
    });
    const iv = setInterval(() => { if (fc.find((f) => f.type === 'end')) { clearInterval(iv); ws.close(); setTimeout(resolve, 400); } }, 100);
  });
  const cutText = fc.filter((f) => f.type === 'text').map((f) => f.token).join('');
  assert.ok(!cutText.includes('having trouble')); ok('a cut-off reply with tool calls no longer kills the call');
  const cutRow = (await api('/calls/' + cutId)).data;
  assert.ok(cutRow.notes && cutRow.notes.includes('uplighting')); ok("the caller's message is still saved");
  assert.equal(cutRow.outcome, 'Message taken'); ok('call ends normally');
  assert.ok(cutRow.summary.startsWith('Jordan called about "uplighting"') && !cutRow.summary.includes('{')); ok('a cut-off summary is saved as readable text, not raw code');

  console.log('AI agent — outbound with interruption + transfer');
  const start = await api('/ai-calls', { agentId: 2, to: '512-555-1234', context: 'Calling Maria about invoice #1042 for $1,850, sent Oct 20.' });
  assert.equal(start.status, 200); assert.equal(sent.calls.at(-1).to, '+15125551234'); ok('AI call placed via Twilio');
  const outTw = await hook(`/twilio/voice/ai-outbound?callId=${start.data.id}`, { CallSid: start.data.call_sid });
  assert.ok(outTw.text.includes('<ConversationRelay') && !outTw.text.includes('welcomeGreeting')); ok('outbound AI: Claude opens (no canned greeting)');
  const key2 = outTw.text.match(/name="key" value="([^"]+)"/)[1];
  aiRequests.length = 0;
  aiScript = [
    { text: 'Hi, this is the virtual assistant calling from Rise Public Adjusting. Is this Maria?', delay: 0 },
    { text: 'Great. I am calling about invoice ten forty two for one thousand eight hundred fifty dollars and wanted to see', delay: 0 },
    { text: 'Of course, let me connect you with someone now.', tool: { name: 'transfer_to_human', input: { reason: 'Wants to talk to a person' } } },
  ];
  const f2 = [];
  await new Promise((resolve) => {
    const ws = new WebSocket(`ws://localhost:${PORT}/ai/relay`);
    ws.on('message', (d) => f2.push(JSON.parse(d.toString())));
    ws.on('open', async () => {
      ws.send(JSON.stringify({ type: 'setup', callSid: start.data.call_sid, customParameters: { key: key2, callId: String(start.data.id), greeted: '0' } }));
      await sleep(300);
      ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'Yes this is Maria.', last: true }));
      await sleep(300);
      ws.send(JSON.stringify({ type: 'interrupt', utteranceUntilInterrupt: 'Great. I am calling about invoice ten forty two', durationUntilInterruptMs: 2000 }));
      ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'Can I just talk to a real person?', last: true }));
    });
    const iv = setInterval(() => { if (f2.find((f) => f.type === 'end')) { clearInterval(iv); ws.close(); setTimeout(resolve, 300); } }, 100);
  });
  const streamed = aiRequests.filter((r) => r.stream);
  assert.ok(streamed[0].messages[0].content.includes('Begin now with')); ok('Claude speaks first on outbound');
  assert.ok(streamed[0].system.includes('invoice #1042')); ok('per-call context in prompt');
  const last = streamed.at(-1).messages;
  const interrupted = last.find((m) => m.role === 'assistant' && typeof m.content === 'string' && m.content.endsWith('—'));
  assert.ok(interrupted && interrupted.content.startsWith('Great. I am calling about invoice ten forty two')); ok('interruption trims history to what caller actually heard');
  const roles = last.map((m) => m.role).join(',');
  assert.ok(!/user,user|assistant,assistant/.test(roles)); ok('message roles alternate correctly');
  const end2 = f2.find((f) => f.type === 'end');
  assert.equal(JSON.parse(end2.handoffData).reason, 'transfer'); ok('transfer_to_human hands off');
  const legsBeforeXfer = sent.legs.length;
  const xfer = await hook(`/twilio/voice/ai-done?callId=${start.data.id}`, { SessionStatus: 'ended', HandoffData: end2.handoffData });
  await sleep(80);
  assert.ok(xfer.text.includes('<Enqueue') && sent.legs.slice(legsBeforeXfer).some((l) => l.to.startsWith('client:'))); ok('transfer rings the team (each phone separately)');
  const xferNo = await hook(`/twilio/voice/queue-done?callId=${start.data.id}&stage=transfer`, { QueueResult: 'leave' });
  assert.ok(xferNo.text.includes('<Record') && !xferNo.text.includes('ConversationRelay')); ok('nobody takes the transfer → voicemail (not back to the AI)');

  console.log('AI agent — inspection scheduling calls');
  const agentsNow = (await api('/agents')).data;
  const sched = agentsNow.find((a) => a.name === 'Inspection scheduler');
  assert.ok(sched && sched.business_name.includes('Texas Insurance Appraisals')); ok('Inspection scheduler agent seeded with its own business name');
  const ctx = 'Insured: Karen Holmes. Address: 7023 Donato Pl, Round Rock. Scheduled: Friday, December 4 at 5:00 PM with Joseph Dittman. Interior inspection. Backup times: Monday, December 7 at 10:00 AM.';
  const sc = await api('/ai-calls', { agentId: sched.id, to: '512-555-7100', context: ctx });
  assert.equal(sc.status, 200, JSON.stringify(sc.data)); ok('scheduler call placed');
  const scTw = await hook(`/twilio/voice/ai-outbound?callId=${sc.data.id}`, { CallSid: sc.data.call_sid });
  const key3 = scTw.text.match(/name="key" value="([^"]+)"/)[1];
  aiRequests.length = 0;
  aiScript = [
    { text: 'Hi, this is the automated assistant calling from Texas Insurance Appraisals about the inspection at 7023 Donato Place. Is this Karen?' },
    { text: 'Friday won\'t work, but Monday the seventh at ten works. Let me save that.', tool: { name: 'record_result', input: { status: 'new_time_agreed', appointment: 'Monday, December 7 at 10:00 AM', access: 'Interior - Karen will be home' } } },
    { text: 'You are all set. Our office will text a confirmation. Goodbye!', tool: { name: 'end_call', input: { outcome: 'Rescheduled' } } },
  ];
  const f3 = [];
  await new Promise((resolve) => {
    const ws = new WebSocket(`ws://localhost:${PORT}/ai/relay`);
    ws.on('message', (d) => f3.push(JSON.parse(d.toString())));
    ws.on('open', async () => {
      ws.send(JSON.stringify({ type: 'setup', callSid: sc.data.call_sid, customParameters: { key: key3, callId: String(sc.data.id), greeted: '0' } }));
      await sleep(300);
      ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'Yes. Friday does not work, can we do Monday?', last: true }));
    });
    const iv = setInterval(() => { if (f3.find((f) => f.type === 'end')) { clearInterval(iv); ws.close(); setTimeout(resolve, 400); } }, 100);
  });
  const schedSys = aiRequests.find((r) => r.stream).system;
  assert.ok(schedSys.includes('assistant for Texas Insurance Appraisals, the office of Joseph Dittman')); ok('agent speaks for its own business name');
  assert.ok(schedSys.includes('Open the call with') && schedSys.includes('Do not describe yourself as an AI') && schedSys.includes('answer honestly')); ok('outbound prompt names the business without announcing an automated assistant');
  assert.ok(aiRequests.find((r) => r.stream).tools.some((t) => t.name === 'record_result')); ok('record_result tool offered to Claude');
  const scRow = (await api('/calls/' + sc.data.id)).data;
  assert.equal(scRow.result.status, 'new_time_agreed'); assert.equal(scRow.result.appointment, 'Monday, December 7 at 10:00 AM'); ok('structured result saved on the call');
  assert.equal(scRow.outcome, 'Rescheduled'); ok('end_call outcome still wins as the label');

  // Do-not-call: the person asks to stop, and later calls are refused
  const dnc = await api('/ai-calls', { agentId: sched.id, to: '512-555-7200', context: ctx });
  const dncTw = await hook(`/twilio/voice/ai-outbound?callId=${dnc.data.id}`, { CallSid: dnc.data.call_sid });
  const key4 = dncTw.text.match(/name="key" value="([^"]+)"/)[1];
  aiScript = [
    { text: 'Hi, this is the automated assistant calling from Texas Insurance Appraisals.' },
    { text: 'I am sorry about that, I will take you off our list.', tool: { name: 'record_result', input: { status: 'do_not_call' } } },
    { text: 'Goodbye.', tool: { name: 'end_call', input: { outcome: 'Do not call' } } },
  ];
  const f4 = [];
  await new Promise((resolve) => {
    const ws = new WebSocket(`ws://localhost:${PORT}/ai/relay`);
    ws.on('message', (d) => f4.push(JSON.parse(d.toString())));
    ws.on('open', async () => {
      ws.send(JSON.stringify({ type: 'setup', callSid: dnc.data.call_sid, customParameters: { key: key4, callId: String(dnc.data.id), greeted: '0' } }));
      await sleep(300);
      ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'Stop calling me.', last: true }));
    });
    const iv = setInterval(() => { if (f4.find((f) => f.type === 'end')) { clearInterval(iv); ws.close(); setTimeout(resolve, 400); } }, 100);
  });
  const blocked = await api('/ai-calls', { agentId: sched.id, to: '(512) 555-7200', context: ctx });
  assert.notEqual(blocked.status, 200); assert.ok(JSON.stringify(blocked.data).includes('do-not-call')); ok('do-not-call request blocks future AI calls');
  assert.equal((await api('/calls/' + dnc.data.id)).data.do_not_call, true); ok('call shows the number is on the do-not-call list');

  // Calling hours
  const cfg = require('../src/config');
  cfg.ai.callHours = '0-0';
  const late = await api('/ai-calls', { agentId: sched.id, to: '512-555-7300', context: ctx });
  assert.notEqual(late.status, 200); assert.ok(JSON.stringify(late.data).includes('only placed between')); ok('AI calls refused outside calling hours');
  const mine = await api('/ai-calls', { agentId: sched.id, to: '832-503-5866', context: ctx });
  assert.equal(mine.status, 200); ok('my own cell can still get AI calls outside calling hours');
  cfg.ai.callHours = '0-24';

  console.log('Click-to-call');
  const c2c = await api('/click-to-call', { to: '5125551234' });
  assert.equal(c2c.status, 200); assert.equal(sent.calls.at(-1).userCell, '+18325035866'); ok('rings my cell first');
  const bridge = await hook(`/twilio/voice/bridge?callId=${c2c.data.id}`, {});
  assert.ok(bridge.text.includes('<Number>+15125551234</Number>') && bridge.text.includes('callerId="+12545550100"')); ok('then bridges to the other person from the business line');

  console.log('Forwarding / tracking numbers');
  run("INSERT INTO phone_numbers (number, friendly_name, twilio_sid, inbound_mode) VALUES ('+12545550150', 'Google Ads line', 'PN3', 'ring_all')");
  const tracking = require('../src/tracking');
  tracking.finishDelayMs = 50;
  let fw = await api('/admin/numbers/3', { inbound_mode: 'forward' });
  assert.equal(fw.status, 400); assert.ok(fw.data.error.includes('forward to')); ok('forward mode needs a number to forward to');
  fw = await api('/admin/numbers/3', { inbound_mode: 'forward', forward_to: '(254) 555-0100' });
  assert.equal(fw.status, 400); assert.ok(fw.data.error.includes('loop')); ok('forwarding to one of our own numbers is refused');
  fw = await api('/admin/numbers/3', { inbound_mode: 'forward', forward_to: 'my cell' });
  assert.equal(fw.status, 400); assert.ok(fw.data.error.includes("isn't a valid phone number")); ok('invalid forward number refused');
  fw = await api('/admin/numbers/3', { inbound_mode: 'forward', forward_to: '254-555-0123', tracking_source: 'Google Ads', forward_whisper: true, forward_screen: false, forward_disclosure: true });
  assert.equal(fw.status, 200, JSON.stringify(fw.data)); assert.equal(fw.data.forward_to, '+12545550123'); assert.equal(fw.data.tracking_source, 'Google Ads'); ok('number set to forward with a tracking source');

  const fin = await hook('/twilio/voice/incoming', { From: '+13615550142', To: '+12545550150', CallSid: 'CAfwd1' });
  assert.ok(fin.text.includes('This call may be recorded')); ok('caller hears the recording notice');
  assert.ok(/<Start><Transcription [^>]*track="both_tracks"[^>]*\/twilio\/voice\/transcription\?callId=\d+/.test(fin.text) || /<Start><Transcription [^>]*\/twilio\/voice\/transcription\?callId=\d+[^>]*track="both_tracks"/.test(fin.text)); ok('live transcription of both sides starts');
  assert.ok(fin.text.indexOf('may be recorded') < fin.text.indexOf('<Start>')); ok('recording notice is not in the transcript (transcription starts after it)');
  assert.ok(fin.text.includes('callerId="+13615550142"') && fin.text.includes('+12545550123</Number>')); ok('rings the forward-to phone showing the real caller ID');
  assert.ok(fin.text.includes('record="record-from-answer-dual"')); ok('forwarded call is recorded');
  assert.ok(!fin.text.includes('<Client')); ok('team browser phones do not ring');
  assert.ok(/\/twilio\/voice\/whisper\?callId=\d+&amp;screen=0/.test(fin.text)); ok('whisper plays to the person answering');
  const fRow = (await api('/calls?source=Google')).data.find((c) => c.call_sid === 'CAfwd1');
  assert.ok(fRow); assert.equal(fRow.kind, 'forward'); assert.equal(fRow.tracking_source, 'Google Ads'); assert.equal(fRow.forwarded_to, '+12545550123'); ok('call logged as forwarded, with source + forward-to');
  assert.equal((await api('/calls?our=2545550150')).data.length, 1); ok('calls can be filtered by our number');

  const wh = await hook(`/twilio/voice/whisper?callId=${fRow.id}&screen=0`, {});
  assert.ok(wh.text.includes('Google Ads call from 361 555-0142') && !wh.text.includes('<Gather') && !wh.text.includes('Hangup')); ok('whisper says the source + caller, then connects');
  const whs = await hook(`/twilio/voice/whisper?callId=${fRow.id}&screen=1`, {});
  assert.ok(whs.text.includes('<Gather') && whs.text.includes('Press 1') && whs.text.includes('<Hangup')); ok('press-1 option screens out voicemail');

  const tx = (seq, track, text, ts, final = 'true') => hook(`/twilio/voice/transcription?callId=${fRow.id}`, {
    CallSid: 'CAfwd1', TranscriptionSid: 'GT1', TranscriptionEvent: 'transcription-content', SequenceId: String(seq), Track: track, Final: final,
    TranscriptionData: JSON.stringify({ transcript: text, confidence: 0.98 }), Timestamp: ts,
  });
  await hook(`/twilio/voice/transcription?callId=${fRow.id}`, { CallSid: 'CAfwd1', TranscriptionEvent: 'transcription-started', SequenceId: '1', Timestamp: '2026-12-05T18:00:00.000Z' });
  await tx(3, 'inbound_track', 'Hi, I saw your ad. My roof got hit by hail last week.', '2026-12-05T18:00:05.000Z');
  await tx(2, 'outbound_track', 'Rise Public Adjusting, this is Joseph.', '2026-12-05T18:00:02.000Z');
  await tx(4, 'outbound_track', 'Sorry to hear that, what', '2026-12-05T18:00:07.000Z', 'false');
  await tx(5, 'outbound_track', 'Sorry to hear that. What is the address?', '2026-12-05T18:00:08.000Z');
  let live = (await api('/calls/' + fRow.id)).data;
  assert.equal(live.transcript.length, 3); ok('final sentences saved, partial results ignored');
  assert.equal(live.transcript[0].role, 'team'); assert.ok(live.transcript[0].text.startsWith('Rise Public')); assert.equal(live.transcript[1].role, 'caller'); ok('transcript in spoken order with who said what');
  await hook(`/twilio/voice/dial-done?callId=${fRow.id}&stage=forward`, { DialCallStatus: 'completed', DialCallDuration: '184' });
  await hook('/twilio/voice/recording', { CallSid: 'CAfwd1', RecordingStatus: 'completed', RecordingSid: 'REfwd1', RecordingUrl: 'https://api.twilio.com/rec/REfwd1' });
  aiRequests.length = 0;
  await hook(`/twilio/voice/transcription?callId=${fRow.id}`, { CallSid: 'CAfwd1', TranscriptionEvent: 'transcription-stopped', SequenceId: '6', Timestamp: '2026-12-05T18:03:10.000Z' });
  await sleep(400);
  live = (await api('/calls/' + fRow.id)).data;
  assert.equal(live.status, 'completed'); assert.equal(live.duration, 184); assert.ok(live.has_recording); ok('answered call saved with length + recording');
  assert.ok(live.summary && live.summary.length > 10); ok('Claude summary saved when the call ends');
  const sumReq = aiRequests.find((r) => !r.stream);
  assert.ok(sumReq.messages[0].content.includes('"Google Ads" tracking line') && sumReq.messages[0].content.includes('Our team member: Rise Public Adjusting')); ok('summary knows the source and who said what');

  // Missed: nobody answers the forwarded phone → our voicemail, live transcript stopped
  await hook('/twilio/voice/incoming', { From: '+13615550143', To: '+12545550150', CallSid: 'CAfwd2' });
  const fRow2 = (await api('/calls')).data.find((c) => c.call_sid === 'CAfwd2');
  const fMiss = await hook(`/twilio/voice/dial-done?callId=${fRow2.id}&stage=forward`, { DialCallStatus: 'no-answer' });
  assert.ok(fMiss.text.includes(`<Stop><Transcription name="rise-call-${fRow2.id}"/></Stop>`) && fMiss.text.includes('<Record')); ok('missed forwarded call → transcript stops, caller gets voicemail');
  aiRequests.length = 0;
  await hook(`/twilio/voice/transcription?callId=${fRow2.id}`, { CallSid: 'CAfwd2', TranscriptionEvent: 'transcription-stopped', SequenceId: '2' });
  await sleep(200);
  assert.equal((await api('/calls/' + fRow2.id)).data.status, 'missed'); assert.ok(!aiRequests.some((r) => !r.stream)); ok('missed call stays "missed" with no made-up summary');

  // Options: press-1 on, recording notice off
  await api('/admin/numbers/3', { forward_screen: true, forward_disclosure: false });
  const fin3 = await hook('/twilio/voice/incoming', { From: '+13615550144', To: '+12545550150', CallSid: 'CAfwd3' });
  assert.ok(!fin3.text.includes('may be recorded') && /whisper\?callId=\d+&amp;screen=1/.test(fin3.text)); ok('options respected (no notice, press 1 required)');
  await api('/admin/numbers/3', { forward_whisper: false, forward_screen: false });
  const fin4 = await hook('/twilio/voice/incoming', { From: '+13615550145', To: '+12545550150', CallSid: 'CAfwd4' });
  assert.ok(!fin4.text.includes('whisper') && fin4.text.includes('<Number>+12545550123</Number>')); ok('no whisper → straight through');

  console.log('Tracked-only teammates (no email, no login)');
  let tu = await api('/admin/users', { name: 'Mike Field', cell_phone: '254-555-0133' });
  assert.equal(tu.status, 200, JSON.stringify(tu.data)); assert.equal(tu.data.email, null); assert.equal(tu.data.can_login, false); ok('teammate added with just a name + cell (no email)');
  const mikeId = tu.data.id;
  assert.equal((await api('/admin/users', { name: 'X', password: 'temppass123' })).status, 400); ok('password without email refused');
  assert.equal((await api('/admin/users', { name: 'X', email: 'x@test.com' })).status, 400); ok('email without password refused');
  assert.equal((await api('/admin/users', { name: 'X', role: 'admin' })).status, 400); ok('an admin must have a login');
  assert.equal((await api('/admin/users', { name: 'Y', email: 'steph@test.com', password: 'temppass123' })).status, 400); ok('duplicate email refused');
  const mikeRow = (await api('/admin/users')).data.find((x) => x.id === mikeId);
  assert.ok(!('password_hash' in mikeRow)); ok('team list never exposes passwords');
  const rAll = await ringIn({ From: '+15125554321', To: '+12545550100', CallSid: 'CAtrk1' });
  assert.ok(rAll.legs.some((l) => l.to === 'client:stephanie') && !rAll.legs.some((l) => l.to === 'client:mike_field')); ok("tracked-only teammate's browser phone never rings");
  assert.ok(rAll.legs.some((l) => l.to === '+12545550133' && l.url.includes('userId=' + mikeId))); ok('their cell always rings instead (and calls they take are logged under them)');
  assert.equal((await api('/admin/users', { id: 1, email: '' })).status, 400); ok("admin can't remove their own login");
  let up = await api('/admin/users', { id: 2, email: '' });
  assert.equal(up.status, 200); assert.equal(up.data.can_login, false); ok('removing an email takes the login away');
  assert.equal((await api('/admin/users', { id: 2, email: 'steph@test.com' })).status, 400); ok('giving a login back needs a password');
  up = await api('/admin/users', { id: 2, email: 'steph@test.com', password: 'temppass123' });
  assert.equal(up.data.can_login, true); ok('login restored with email + password');

  console.log('Forwarding to a teammate');
  assert.equal((await api('/admin/numbers/3', { inbound_mode: 'forward', forward_user_id: 1 })).status, 200); // Joseph has a cell
  run("UPDATE users SET cell_phone = NULL WHERE id = 1");
  assert.equal((await api('/admin/numbers/3', { forward_user_id: 1 })).status, 400); ok('teammate without a cell refused');
  run("UPDATE users SET cell_phone = '+18325035866' WHERE id = 1");
  fw = await api('/admin/numbers/3', { inbound_mode: 'forward', forward_user_id: mikeId, tracking_source: 'Mike - field line' });
  assert.equal(fw.status, 200, JSON.stringify(fw.data)); assert.equal(fw.data.forward_user_name, 'Mike Field'); assert.equal(fw.data.forward_to, '+12545550133'); ok('tracking number forwards to a teammate');
  run("UPDATE users SET cell_phone = '+12545550134' WHERE id = ?", mikeId);
  const toMike = await hook('/twilio/voice/incoming', { From: '+13615550150', To: '+12545550150', CallSid: 'CAmike1' });
  assert.ok(toMike.text.includes('+12545550134</Number>')); ok("uses the teammate's current cell");
  const mikeCall = (await api('/calls')).data.find((c) => c.call_sid === 'CAmike1');
  assert.equal(mikeCall.user_name, 'Mike Field'); assert.equal(mikeCall.tracking_source, 'Mike - field line'); ok('call is logged under that teammate');

  console.log('AI answers when nobody picks up');
  fw = await api('/admin/numbers/3', { ai_agent_id: null, ai_on_no_answer: true, forward_screen: false, forward_whisper: false });
  assert.equal(fw.status, 200); assert.equal(fw.data.ai_agent_name, 'Receptionist'); ok('turning on the AI backup with no agent picks the Receptionist');
  const fAi = await hook('/twilio/voice/incoming', { From: '+13615550151', To: '+12545550150', CallSid: 'CAfai1' });
  assert.ok(/whisper\?callId=\d+&amp;screen=1/.test(fAi.text)); ok('forwarding + AI backup → press 1 required, so cell voicemail cannot take it');
  const fAiRow = (await api('/calls')).data.find((c) => c.call_sid === 'CAfai1');
  // Their cell's voicemail picks up, hears "press 1", is dropped: Twilio reports the dial "completed".
  const fAiDone = await hook(`/twilio/voice/dial-done?callId=${fAiRow.id}&stage=forward`, { DialCallStatus: 'completed', DialCallDuration: '9' });
  assert.ok(fAiDone.text.includes('<Stop><Transcription') && fAiDone.text.includes('<ConversationRelay')); ok("voicemail grabbed it but nobody pressed 1 → AI agent answers (not a dead hang-up)");
  assert.equal((await api('/calls/' + fAiRow.id)).data.kind, 'ai'); ok('call is logged as an AI call');
  await api('/admin/numbers/3', { ai_on_no_answer: false, forward_whisper: true });

  console.log('Team calls ring cell phones + get transcripts');
  await api('/admin/numbers/1', { ring_group_enabled: false, ring_group_cells: true, ai_on_no_answer: false });
  const cellIn = await ringIn({ From: '+15125553000', To: '+12545550100', CallSid: 'CAcell1' });
  const cellTos = cellIn.legs.map((l) => l.to);
  assert.ok(cellTos.includes('client:joseph_dittman') && cellTos.includes('+18325035866') && cellTos.includes('+12545550111')); ok('"Ring cell phones too" rings the app AND every cell');
  const jCell = cellIn.legs.find((l) => l.to === '+18325035866');
  assert.ok(jCell.url.includes('/twilio/voice/screen') && jCell.url.includes('userId=1')); ok("cells press 1, so a cell's voicemail can't grab the call");
  assert.ok(/<Start><Transcription[^>]*callId=\d+&amp;ours=outbound/.test(cellIn.text) && cellIn.text.indexOf('<Start>') < cellIn.text.indexOf('<Enqueue')); ok('team calls are transcribed live');
  const cellRow = cellIn.row;
  await hook(`/twilio/voice/screen-result?callId=${cellRow.id}&userId=1&legId=${legQ(jCell).legId}`, { Digits: '1' });
  const ctx2 = (seq, track, text, ts) => hook(`/twilio/voice/transcription?callId=${cellRow.id}&ours=outbound`, { CallSid: 'CAcell1', TranscriptionEvent: 'transcription-content', SequenceId: String(seq), Track: track, Final: 'true', TranscriptionData: JSON.stringify({ transcript: text }), Timestamp: ts });
  await ctx2(2, 'outbound_track', 'This is Joseph.', '2026-12-05T19:00:01.000Z');
  await ctx2(3, 'inbound_track', 'Hey Joseph, it is Luis about the Garland file.', '2026-12-05T19:00:03.000Z');
  await hook(`/twilio/voice/queue-done?callId=${cellRow.id}&stage=inbound`, { QueueResult: 'bridged' });
  aiRequests.length = 0;
  await hook(`/twilio/voice/transcription?callId=${cellRow.id}&ours=outbound`, { CallSid: 'CAcell1', TranscriptionEvent: 'transcription-stopped' });
  await sleep(300);
  const cellDone = (await api('/calls/' + cellRow.id)).data;
  assert.equal(cellDone.user_name, 'Joseph Dittman'); assert.equal(cellDone.transcript[0].role, 'team'); assert.equal(cellDone.transcript[1].role, 'caller'); ok('answered on a cell → logged under them with transcript');
  assert.ok(cellDone.summary); ok('team call gets a Claude summary too');
  const cell2 = (await ringIn({ From: '+15125553001', To: '+12545550100', CallSid: 'CAcell2' })).row;
  const cellMiss = await hook(`/twilio/voice/queue-done?callId=${cell2.id}&stage=inbound`, { QueueResult: 'leave' });
  assert.ok(cellMiss.text.includes(`<Stop><Transcription name="rise-call-${cell2.id}"/>`) && cellMiss.text.includes('<Record')); ok('nobody answers → transcript stops, voicemail');
  await api('/admin/numbers/1', { ring_group_cells: false });
  const appOnly = await ringIn({ From: '+15125553002', To: '+12545550100', CallSid: 'CAcell3' });
  assert.ok(!appOnly.legs.some((l) => ['+18325035866', '+12545550111'].includes(l.to)) && appOnly.legs.some((l) => l.to === 'client:joseph_dittman')); ok('switch it off → app only (no-login teammates still ring on their cell)');
  await api('/admin/numbers/1', { ring_group_cells: true });

  const outT = await hook('/twilio/voice/client', { From: `client:${me.data.user.identity}`, To: '+15125551234', CallSid: 'CAoutT', CallerId: '+12545550100' });
  assert.ok(/<Start><Transcription[^>]*ours=inbound/.test(outT.text)); ok('outbound browser calls are transcribed');
  const outRow = (await api('/calls')).data.find((c) => c.call_sid === 'CAoutT');
  await hook(`/twilio/voice/transcription?callId=${outRow.id}&ours=inbound`, { CallSid: 'CAoutT', TranscriptionEvent: 'transcription-content', SequenceId: '2', Track: 'inbound_track', Final: 'true', TranscriptionData: JSON.stringify({ transcript: 'Hi Maria, this is Joseph.' }), Timestamp: '2026-12-05T19:10:00.000Z' });
  assert.equal((await api('/calls/' + outRow.id)).data.transcript[0].role, 'team'); ok('on outbound calls our side is labeled correctly');
  const c2cT = await api('/click-to-call', { to: '5125551234' });
  const bridgeT = await hook(`/twilio/voice/bridge?callId=${c2cT.data.id}`, {});
  assert.ok(/<Start><Transcription[^>]*ours=inbound/.test(bridgeT.text) && bridgeT.text.indexOf('Connecting you') < bridgeT.text.indexOf('<Start>')); ok('"Ring my cell" calls are transcribed (not the connecting message)');

  console.log('Claude connector (MCP)');
  const settings = (await api('/admin/settings')).data;
  const token = settings.mcp_url.split('/mcp/')[1];
  assert.equal((await mcp('wrong', 'tools/list', {})).status, 401); ok('bad connector token rejected');
  const init = await mcp(token, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  assert.equal(init.data.result.serverInfo.name, 'rise-dialer'); ok('MCP initialize');
  const tools = (await mcp(token, 'tools/list', {})).data.result.tools.map((t) => t.name);
  for (const t of ['send_text', 'list_text_threads', 'get_text_thread', 'list_calls', 'get_call', 'start_ai_call', 'click_to_call', 'save_ai_agent']) assert.ok(tools.includes(t), t);
  ok(`MCP lists ${tools.length} tools`);
  const callTool = async (name, args) => { const r = await mcp(token, 'tools/call', { name, arguments: args }); return r.data.result; };
  let r = await callTool('send_text', { to: '(512) 555-1234', body: 'From Claude: your award is signed.' });
  assert.ok(!r.isError, JSON.stringify(r)); assert.equal(sent.sms.at(-1).body, 'From Claude: your award is signed.'); ok('Claude sends a text');
  r = await callTool('list_text_threads', {});
  assert.ok(JSON.parse(r.content[0].text)[0].contact_name === 'Maria Lopez'); ok('Claude reads threads');
  r = await callTool('list_calls', { kind: 'ai' });
  const aiCalls = JSON.parse(r.content[0].text);
  assert.ok(aiCalls.some((c) => c.summary && c.summary.includes('Friday'))); ok('Claude reads AI call summaries');
  r = await callTool('start_ai_call', { to: '5125551234', context: 'Ask whether she has the signed award.', agent: 'follow' });
  assert.ok(!r.isError, JSON.stringify(r)); assert.ok(JSON.parse(r.content[0].text).call_id); ok('Claude starts an AI call (agent matched by partial name)');
  r = await callTool('click_to_call', { to: '5125551234', user: 'Stephanie' });
  assert.ok(!r.isError); assert.equal(sent.calls.at(-1).userCell, '+12545550111'); ok('Claude connects a teammate via click-to-call');
  r = await callTool('list_calls', { kind: 'ai' });
  assert.ok(JSON.parse(r.content[0].text).some((c) => c.result && c.result.status === 'new_time_agreed')); ok('Claude reads structured call results');
  r = await callTool('start_ai_call', { to: '5125557200', context: 'x', agent: 'scheduler' });
  assert.ok(r.isError && r.content[0].text.includes('do-not-call')); ok('Claude cannot call a do-not-call number');
  r = await callTool('set_do_not_call', { phone: '5125557200', do_not_call: false });
  assert.equal(JSON.parse(r.content[0].text).do_not_call, false); ok('Claude can take a number off the do-not-call list');
  r = await callTool('send_text', { to: '5125551234', body: 'x', from: '+19998887777' });
  assert.ok(r.isError); ok('tool errors come back cleanly');
  r = await callTool('list_calls', { kind: 'forward', source: 'google' });
  const fwdCalls = JSON.parse(r.content[0].text);
  assert.ok(fwdCalls.length >= 1 && fwdCalls.every((c) => c.tracking_source === 'Google Ads' && c.forwarded_to === '+12545550123')); ok('Claude lists tracked calls by source');
  r = await callTool('set_call_forwarding', { number: '(254) 555-0100', forward_to: '254-555-0124', tracking_source: 'Website' });
  assert.ok(!r.isError, JSON.stringify(r)); assert.equal(JSON.parse(r.content[0].text).inbound_mode, 'forward'); ok('Claude turns a number into a tracking line');
  r = await callTool('set_call_forwarding', { number: '(254) 555-0100', enabled: false });
  assert.equal(JSON.parse(r.content[0].text).inbound_mode, 'ring_all'); ok('Claude switches it back to ringing the team');
  r = await callTool('set_call_forwarding', { number: '(254) 555-0150', teammate: 'Mike' });
  assert.equal(JSON.parse(r.content[0].text).teammate, 'Mike Field'); ok('Claude forwards a tracking number to a teammate');
  r = await callTool('list_calls', { user: 'Mike Field' });
  assert.ok(JSON.parse(r.content[0].text).some((c) => c.other === '+13615550150')); ok("Claude lists one teammate's calls");
  r = await callTool('set_ai_backup', { number: '(254) 555-0100', agent: 'Receptionist' });
  assert.equal(JSON.parse(r.content[0].text).ai_backup, 'Receptionist'); ok('Claude turns on "AI answers if nobody picks up"');
  r = await callTool('set_ring_cells', { number: '(254) 555-0100', enabled: false });
  assert.equal(JSON.parse(r.content[0].text).ring_cells, false); ok('Claude switches cell ringing on/off');
  await callTool('set_ring_cells', { number: '(254) 555-0100' });
  r = await callTool('list_team_and_numbers', {});
  const team = JSON.parse(r.content[0].text);
  assert.equal(team.users.find((x) => x.name === 'Mike Field').has_login, false); assert.ok(!JSON.stringify(team).includes('scrypt')); ok('team list shows who has a login, no password hashes');

  console.log('New-lead alerts and auto-reply');
  const smsTo = (to) => sent.sms.filter((m) => m.to === to);
  const alertsFor = (phone) => sent.sms.filter((m) => m.to === '+18325035866' && m.body.includes(phone));
  r = await callTool('set_lead_alerts', { number: '(254) 555-0100', auto_reply: true });
  assert.ok(r.isError && r.content[0].text.includes('Write the auto-reply')); ok('auto-reply needs a message before it can be turned on');
  r = await callTool('set_lead_alerts', { number: '(254) 555-0100', auto_reply: true, auto_reply_text: 'Thanks for reaching out to High Risers! Text us your move date and budget.' });
  assert.ok(!r.isError, JSON.stringify(r));
  const la = JSON.parse(r.content[0].text);
  assert.equal(la.lead_alerts, true); assert.deepEqual(la.alert_to, ['+18325035866']); assert.equal(la.auto_reply, true); ok('lead alerts are on by default and go to the admin cell; auto-reply turned on');
  await ringIn({ From: '+17135550801', To: '+12545550100', CallSid: 'CAlead1' });
  await sleep(50);
  assert.equal(alertsFor('(713) 555-0801').length, 1); assert.ok(alertsFor('(713) 555-0801')[0].body.includes('is calling Main line')); ok('a new lead calling texts an alert');
  assert.equal(smsTo('+17135550801').length, 0); ok('no auto-reply while the call is still ringing');
  await hook('/twilio/voice/status', { CallSid: 'CAlead1', CallStatus: 'completed', CallDuration: '20' });
  await sleep(50);
  assert.equal(smsTo('+17135550801').length, 1); assert.ok(smsTo('+17135550801')[0].body.startsWith('Thanks for reaching out')); ok('the new caller gets the auto-reply when nobody picked up');
  const autoMsg = (await api('/threads/%2B17135550801')).data;
  assert.equal(autoMsg.at(-1).sent_by, 'Auto-reply'); ok('auto-reply shows in the shared inbox');
  await hook('/twilio/sms/incoming', { From: '+17135550801', To: '+12545550100', Body: 'Looking for a 2 bed in Uptown', MessageSid: 'SMlead1' });
  await ringIn({ From: '+17135550801', To: '+12545550100', CallSid: 'CAlead2' });
  await sleep(50);
  assert.equal(alertsFor('(713) 555-0801').length, 1); assert.equal(smsTo('+17135550801').length, 1); ok('repeat calls and texts from the same lead do not alert or auto-reply again');
  const answered = await ringIn({ From: '+17135550805', To: '+12545550100', CallSid: 'CAlead5' });
  await hook(`/twilio/voice/accept?callId=${answered.row.id}&legId=${legQ(answered.legs[0]).legId}`, {});
  await hook('/twilio/voice/status', { CallSid: 'CAlead5', CallStatus: 'completed', CallDuration: '120' });
  await sleep(50);
  assert.equal(alertsFor('(713) 555-0805').length, 1); assert.equal(smsTo('+17135550805').length, 0); ok('a new caller someone answered gets the alert but no auto-reply');
  await hook('/twilio/sms/incoming', { From: '+17135550806', To: '+12545550100', Body: 'Do you have openings?', MessageSid: 'SMlead6' });
  await sleep(50);
  assert.equal(smsTo('+17135550806').length, 1); ok('a new lead who texts gets the auto-reply right away');
  await hook('/twilio/sms/incoming', { From: '+17135550802', To: '+12545550100', Body: 'STOP', MessageSid: 'SMlead2' });
  await sleep(50);
  assert.equal(smsTo('+17135550802').length, 0); ok('no auto-reply to someone whose first text is STOP');
  await hook('/twilio/sms/incoming', { From: '+12545550111', To: '+12545550100', Body: 'running late', MessageSid: 'SMteam1' });
  await sleep(50);
  assert.equal(smsTo('+12545550111').length, 0); assert.equal(alertsFor('(254) 555-0111').length, 0); ok("a teammate's cell is never treated as a lead");
  r = await callTool('set_lead_alerts', { number: '(254) 555-0100', alerts: false, auto_reply: false });
  await hook('/twilio/sms/incoming', { From: '+17135550803', To: '+12545550100', Body: 'Hi', MessageSid: 'SMlead3' });
  await sleep(50);
  assert.equal(alertsFor('(713) 555-0803').length, 0); assert.equal(smsTo('+17135550803').length, 0); ok('both can be switched off per number');
  r = await callTool('set_lead_alerts', { number: '(254) 555-0100', alerts: true, alert_to: ['254-555-0124'] });
  await hook('/twilio/sms/incoming', { From: '+17135550804', To: '+12545550100', Body: 'Hi', MessageSid: 'SMlead4' });
  await sleep(50);
  assert.equal(smsTo('+12545550124').length, 1); assert.equal(alertsFor('(713) 555-0804').length, 0); ok('alerts can go to other phones instead');
  r = await callTool('set_lead_alerts', { number: '(254) 555-0100', alert_to: ['(254) 555-0199'] });
  assert.ok(r.isError); ok("alerts can't be sent to one of our own numbers (no loops)");

  console.log('Dashboard');
  const html = await (await fetch(base + '/')).text();
  assert.ok(html.includes('Rise Dialer')); ok('dashboard served');
  assert.equal((await fetch(base + '/vendor/twilio.min.js')).status, 200); ok('Twilio Voice SDK served');

  console.log(`\nAll ${passed} checks passed.`);
  fs.rmSync(DATA, { recursive: true, force: true });
  process.exit(0);
})().catch((e) => { console.error('\nFAILED:', e); process.exit(1); });
