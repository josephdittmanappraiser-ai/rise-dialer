// Test for AI calls on a Cartesia voice: fake Twilio Media Stream + fake Cartesia + fake Claude.
// Run: node test/cartesia.js
const http = require('http');
const assert = require('assert');
const fs = require('fs');
const { WebSocketServer } = require('ws');

const DATA = '/tmp/rd-cartesia-' + Date.now();
const PORT = 3242;
const FAKE_AI_PORT = 3243;
const FAKE_CARTESIA_PORT = 3244;
Object.assign(process.env, {
  PORT: String(PORT), DATA_DIR: DATA, PUBLIC_URL: `http://localhost:${PORT}`,
  TWILIO_ACCOUNT_SID: 'AC' + '0'.repeat(32), TWILIO_AUTH_TOKEN: 'testtoken',
  TWILIO_API_KEY_SID: 'SK' + '1'.repeat(32), TWILIO_API_KEY_SECRET: 'secret', TWILIO_TWIML_APP_SID: 'AP' + '2'.repeat(32),
  ANTHROPIC_API_KEY: 'sk-test', ANTHROPIC_BASE_URL: `http://localhost:${FAKE_AI_PORT}`,
  AI_CALL_HOURS: '0-24',
  ADMIN_EMAIL: 'joseph@test.com', ADMIN_PASSWORD: 'password123', ADMIN_NAME: 'Joseph Dittman',
  AI_VOICE_PROVIDER: 'cartesia', CARTESIA_API_KEY: 'sk_car_test', CARTESIA_BASE_URL: `ws://localhost:${FAKE_CARTESIA_PORT}`, CARTESIA_SPEED: '1.1', CARTESIA_EMOTION: 'happy',
  AI_VOICEMAIL_QUIET_MS: '900', AI_AFTER_TONE_MS: '700', AI_HELLO_WAIT_MS: '700', AI_COMPANY_HELLO_WAIT_MS: '1500', AI_MENU_QUIET_MS: '500', AI_PERSON_QUIET_MS: '400',
});

// ---------- fake Claude ----------
const aiRequests = [];
let aiScript = [];
http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const j = JSON.parse(body);
    aiRequests.push(j);
    if (!j.stream) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ id: 'm', type: 'message', role: 'assistant', model: j.model, stop_reason: 'end_turn', content: [{ type: 'text', text: '{"summary":"Ana wants a two bed in Midtown.","outcome":"Lead taken","follow_up":"Text Ana options"}' }], usage: { input_tokens: 1, output_tokens: 1 } }));
    }
    const step = aiScript.shift() || { text: 'Okay.' };
    const events = [['message_start', { type: 'message_start', message: { id: 'msg', type: 'message', role: 'assistant', model: j.model, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } }]];
    let idx = 0;
    if (step.text) {
      events.push(['content_block_start', { type: 'content_block_start', index: idx, content_block: { type: 'text', text: '' } }]);
      for (const part of step.text.match(/.{1,8}/g)) events.push(['content_block_delta', { type: 'content_block_delta', index: idx, delta: { type: 'text_delta', text: part } }]);
      events.push(['content_block_stop', { type: 'content_block_stop', index: idx }]);
      idx++;
    }
    for (const tool of step.tool ? [step.tool] : []) {
      events.push(['content_block_start', { type: 'content_block_start', index: idx, content_block: { type: 'tool_use', id: 'tu_' + Math.random().toString(36).slice(2), name: tool.name, input: {} } }]);
      events.push(['content_block_delta', { type: 'content_block_delta', index: idx, delta: { type: 'input_json_delta', partial_json: JSON.stringify(tool.input) } }]);
      events.push(['content_block_stop', { type: 'content_block_stop', index: idx }]);
      idx++;
    }
    events.push(['message_delta', { type: 'message_delta', delta: { stop_reason: step.tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } }]);
    events.push(['message_stop', { type: 'message_stop' }]);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const [ev, data] of events) res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`);
    res.end();
  });
}).listen(FAKE_AI_PORT);

// ---------- fake Cartesia ----------
const cart = { sttUrls: [], ttsUrls: [], sttBytes: 0, sttSockets: [], ttsReqs: [], cancels: [] };
const cartWss = new WebSocketServer({ port: FAKE_CARTESIA_PORT });
cartWss.on('connection', (ws, req) => {
  if (req.url.startsWith('/stt/turns/websocket')) {
    cart.sttUrls.push(req.url);
    cart.sttSockets.push(ws);
    ws.on('message', (d, isBinary) => { if (isBinary) cart.sttBytes += d.length; });
  } else if (req.url.startsWith('/tts/websocket')) {
    cart.ttsUrls.push(req.url);
    ws.on('message', (d) => {
      const m = JSON.parse(d.toString());
      if (m.cancel) { cart.cancels.push(m.context_id); return; }
      cart.ttsReqs.push(m);
      if (m.transcript) ws.send(JSON.stringify({ type: 'chunk', context_id: m.context_id, data: Buffer.alloc(m.transcript.length * 40, 0x7f).toString('base64'), done: false, step_time: 1 }));
      if (m.continue === false) setTimeout(() => ws.send(JSON.stringify({ type: 'done', context_id: m.context_id, done: true })), 20);
    });
  } else ws.close();
});
const ctxText = (id) => cart.ttsReqs.filter((r) => r.context_id === id).map((r) => r.transcript || '').join('');
const ctxSaying = (word) => { const ids = [...new Set(cart.ttsReqs.map((r) => r.context_id))]; return ids.find((id) => ctxText(id).includes(word)); };
const sttSay = (ev) => cart.sttSockets[cart.sttSockets.length - 1].send(JSON.stringify(ev));

// ---------- stub Twilio REST ----------
const tw = require('../src/twilio');
const redirects = [];
tw.ensureVoiceSetup = async () => {};
tw.syncNumbers = async () => [];
tw.sendSms = async () => ({ sid: 'SM1', status: 'queued' });
tw.client = () => ({ calls: (sid) => ({ update: async (p) => { redirects.push({ sid, ...p }); return {}; } }) });
const { run } = require('../src/db');
run("INSERT INTO phone_numbers (number, friendly_name, twilio_sid, inbound_mode) VALUES ('+12545550199', 'AI line', 'PN2', 'ai')");

require('../src/server');
const twilio = require('twilio');
const WebSocket = require('ws');
const base = `http://localhost:${PORT}`;
async function hook(path, params) {
  const url = base + path;
  const sig = twilio.getExpectedTwilioSignature('testtoken', url, params);
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': sig }, body: new URLSearchParams(params).toString() });
  return { status: r.status, text: await r.text() };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 3000) => { const t = Date.now(); while (!fn()) { if (Date.now() - t > ms) throw new Error('timed out waiting'); await sleep(20); } };
let passed = 0;
const ok = (name) => { passed++; console.log('  ✓', name); };

// A fake Twilio Media Stream. echoMarks = pretend the audio finished playing.
function twilioStream(callSid, params, { echoMarks = true } = {}) {
  const ws = new WebSocket(`ws://localhost:${PORT}/ai/stream`);
  const s = { ws, media: [], keys: [], marks: [], clears: 0, closed: false, echoMarks };
  ws.on('message', (d) => {
    const m = JSON.parse(d.toString());
    if (m.event === 'media') s.media.push(Buffer.from(m.media.payload, 'base64'));
    if (m.event === 'dtmf') s.keys.push(m.dtmf.digits);
    if (m.event === 'mark') { s.marks.push(m.mark.name); if (s.echoMarks) setTimeout(() => ws.send(JSON.stringify({ event: 'mark', streamSid: 'MZ1', mark: m.mark })), 5); }
    if (m.event === 'clear') s.clears++;
  });
  ws.on('close', () => { s.closed = true; });
  s.ready = new Promise((r) => ws.on('open', () => {
    ws.send(JSON.stringify({ event: 'connected', protocol: 'Call', version: '1.0.0' }));
    ws.send(JSON.stringify({ event: 'start', streamSid: 'MZ1', start: { streamSid: 'MZ1', callSid, tracks: ['inbound'], customParameters: params, mediaFormat: { encoding: 'audio/x-mulaw', sampleRate: 8000, channels: 1 } } }));
    r();
  }));
  s.audio = (bytes) => ws.send(JSON.stringify({ event: 'media', streamSid: 'MZ1', media: { track: 'inbound', payload: Buffer.alloc(bytes, 0xff).toString('base64') } }));
  return s;
}

(async () => {
  await sleep(500);

  console.log('Cartesia voice — inbound AI line');
  const inc = await hook('/twilio/voice/incoming', { From: '+17135550142', To: '+12545550199', CallSid: 'CAcart1' });
  assert.ok(inc.text.includes('<Stream url="ws://localhost:3242/ai/stream"') && !inc.text.includes('ConversationRelay')); ok('AI line streams audio to Rise Dialer instead of ConversationRelay');
  const key = inc.text.match(/name="key" value="([^"]+)"/)[1];
  const callId = inc.text.match(/name="callId" value="(\d+)"/)[1];
  assert.ok(inc.text.includes('name="greet" value="1"')); ok('inbound call asks the bridge to speak the greeting');

  aiScript = [
    { text: 'Oh nice, Midtown is a great pick! How many bedrooms are you thinking?' },
    { text: 'Two bed, perfect. And what kind of budget are we working with?' },
    { text: 'Gotcha, I saved all that.', tool: { name: 'take_message', input: { caller_name: 'Ana', message: '2 bed in Midtown, $1,800, moving Jan 15' } } },
    { text: 'A locator will text you options shortly. Bye!', tool: { name: 'end_call', input: { outcome: 'Lead taken' } } },
  ];
  const s = twilioStream('CAcart1', { key, callId, greet: '1' });
  await s.ready;
  await until(() => cart.ttsReqs.length >= 2);
  const greet = cart.ttsReqs[0];
  assert.ok(greet.transcript.startsWith('Thanks for calling')); ok('greeting sent to Cartesia text-to-speech');
  assert.equal(greet.voice.id, '86faee7e-bf54-4293-bd90-076138544609'); assert.equal(greet.voice.mode, 'id'); ok('uses the Paige voice by default');
  assert.deepEqual(greet.output_format, { container: 'raw', encoding: 'pcm_mulaw', sample_rate: 8000 }); ok('asks Cartesia for phone audio (8 kHz mu-law)');
  await until(() => s.media.length >= 1);
  ok('greeting audio played into the call');
  const sttUrl = new URL(cart.sttUrls[0], 'ws://x');
  assert.equal(sttUrl.searchParams.get('encoding'), 'pcm_mulaw'); assert.equal(sttUrl.searchParams.get('sample_rate'), '8000');
  assert.equal(sttUrl.searchParams.get('model'), 'ink-2'); assert.equal(sttUrl.searchParams.get('api_key'), 'sk_car_test'); ok('speech-to-text opened with phone audio settings + API key');
  assert.ok(new URL(cart.ttsUrls[0], 'ws://x').searchParams.get('cartesia_version')); ok('Cartesia API version sent');

  s.audio(1600); s.audio(1600);
  await until(() => cart.sttBytes >= 3200);
  ok("caller's audio forwarded to speech-to-text");

  await sleep(100);
  sttSay({ type: 'turn.start' });
  sttSay({ type: 'turn.end', transcript: "Hi, I'm Ana, looking for a place in Midtown." });
  await until(() => ctxSaying('Midtown'));
  const firstAi = aiRequests.find((r) => r.stream);
  assert.ok(firstAi.messages.some((m) => typeof m.content === 'string' && m.content.includes('Ana'))); ok('finished caller turn goes to Claude');
  assert.equal(firstAi.messages[1].content.startsWith('Thanks for calling'), true); ok('greeting is in the conversation history');
  const replyCtx = ctxSaying('Midtown');
  assert.notEqual(replyCtx, greet.context_id); ok('each reply gets its own voice context');
  await until(() => cart.ttsReqs.some((r) => r.context_id === replyCtx && r.continue === false));
  ok('reply finished with continue=false');

  console.log('Cartesia voice — caller talks over Paige');
  await sleep(150);
  s.echoMarks = false; // audio still "playing"
  sttSay({ type: 'turn.end', transcript: 'Two bedrooms.' });
  await until(() => ctxSaying('budget'));
  const bargedCtx = ctxSaying('budget');
  await sleep(100);
  sttSay({ type: 'turn.start' });
  sttSay({ type: 'turn.update', transcript: 'Oh and' });
  await until(() => s.clears >= 1);
  ok("Paige stops talking (Twilio 'clear') when the caller cuts in");
  await until(() => cart.cancels.includes(bargedCtx));
  ok('the cut-off reply is cancelled at Cartesia');
  s.echoMarks = true;

  sttSay({ type: 'turn.end', transcript: 'Oh and my budget is eighteen hundred, moving January fifteenth.' });
  await until(() => aiRequests.filter((r) => r.stream).length >= 4);
  const afterCut = aiRequests.filter((r) => r.stream)[2];
  const cutMsg = afterCut.messages.find((m) => m.role === 'assistant' && typeof m.content === 'string' && m.content.endsWith(' —'));
  assert.ok(cutMsg !== undefined); ok('Claude is told its reply was cut off');

  console.log('Cartesia voice — end of call');
  await until(() => redirects.length >= 1, 6000);
  const r = redirects[0];
  assert.equal(r.sid, 'CAcart1'); assert.ok(r.url.includes(`/twilio/voice/ai-done?callId=${callId}`)); ok('call redirected to ai-done after the goodbye played');
  const handoff = JSON.parse(new URL(r.url).searchParams.get('handoff'));
  assert.equal(handoff.reason, 'hangup'); ok('hangup handoff passed along');
  await until(() => s.closed);
  ok('media stream closed');
  const done = await hook(`/twilio/voice/ai-done?callId=${callId}&handoff=${encodeURIComponent(JSON.stringify(handoff))}`, { CallSid: 'CAcart1' });
  assert.ok(done.text.includes('<Hangup')); ok('ai-done hangs up');
  await until(() => cart.sttSockets.every((w) => w.readyState >= 2), 3000);
  ok('Cartesia connections closed');
  await sleep(300);
  const { get } = require('../src/db');
  const row = get('SELECT * FROM calls WHERE id = ?', Number(callId));
  assert.ok(row.notes.includes('Midtown')); ok('take_message saved the lead');
  const transcript = JSON.parse(row.transcript);
  assert.ok(transcript.some((t) => t.role === 'caller' && t.text.includes('Ana'))); assert.ok(transcript.some((t) => t.role === 'agent' && t.text.includes('locator'))); ok('transcript saved');
  assert.ok((row.summary || '').includes('Midtown')); ok('summary saved');

  console.log('Cartesia voice — transfer and keypad');
  aiScript = [
    { text: 'Let me press one for claims.', tool: { name: 'press_keys', input: { digits: '1' } } },
    { text: 'Sure, connecting you now.', tool: { name: 'transfer_to_human', input: { reason: 'Wants a person' } } },
  ];
  const inc2 = await hook('/twilio/voice/incoming', { From: '+17135550143', To: '+12545550199', CallSid: 'CAcart2' });
  const callId2 = inc2.text.match(/name="callId" value="(\d+)"/)[1];
  const s2 = twilioStream('CAcart2', { key, callId: callId2, greet: '0' });
  await s2.ready;
  await sleep(150);
  sttSay({ type: 'turn.end', transcript: 'Press one for claims.' });
  await until(() => s2.keys.includes('1'));
  ok('press_keys sends a real key press to Twilio');
  sttSay({ type: 'turn.end', transcript: 'Can I talk to a real person?' });
  await until(() => redirects.length >= 2, 6000);
  assert.equal(JSON.parse(new URL(redirects[1].url).searchParams.get('handoff')).reason, 'transfer'); ok('transfer handoff passed along');
  const t = await hook(`/twilio/voice/ai-done?callId=${callId2}&handoff=${encodeURIComponent(new URL(redirects[1].url).searchParams.get('handoff'))}`, { CallSid: 'CAcart2' });
  assert.ok(!t.text.includes('<Hangup/>') || t.text.includes('<Record')); ok('ai-done sends the call to the team (or voicemail) on transfer');

  console.log('Cartesia voice — security');
  const s3 = twilioStream('CAcart3', { key: 'wrong', callId: callId2, greet: '0' });
  await s3.ready;
  await until(() => redirects.length >= 3);
  assert.equal(redirects[2].sid, 'CAcart3'); assert.equal(JSON.parse(new URL(redirects[2].url).searchParams.get('handoff')).reason, 'hangup'); ok('bad key: call is hung up');

  console.log('Cartesia voice — emotion tags and laughter');
  assert.deepEqual(greet.generation_config, { speed: 1.1, emotion: 'happy' }); ok('overall speed/emotion settings sent with every request');
  const sysCart = aiRequests.find((r) => r.stream).system;
  assert.ok(sysCart.includes('<emotion value="NAME"/>') && sysCart.includes('[laughter]')); ok('Claude is told about the voice tags');
  aiScript = [{ text: '<emotion value="excited"/>Oh hey, Ana! [laughter] Okay, I already like you.', tool: { name: 'end_call', input: { outcome: 'Done' } } }];
  const inc4 = await hook('/twilio/voice/incoming', { From: '+17135550144', To: '+12545550199', CallSid: 'CAcart4' });
  const callId4 = inc4.text.match(/name="callId" value="(\d+)"/)[1];
  const before = cart.ttsReqs.length;
  const s4 = twilioStream('CAcart4', { key, callId: callId4, greet: '0' });
  await s4.ready;
  await sleep(150);
  sttSay({ type: 'turn.end', transcript: "I'm Ana." });
  await until(() => redirects.length >= 4, 6000);
  const sent4 = cart.ttsReqs.slice(before).filter((r) => r.transcript && r.transcript.includes('Ana') || (r.transcript || '').includes('<') || (r.transcript || '').includes('['));
  const pieces = cart.ttsReqs.slice(before).map((r) => r.transcript || '');
  assert.ok(pieces.every((t) => (t.split('<').length === t.split('>').length) && (t.split('[').length === t.split(']').length))); ok('a tag is never split across two messages to Cartesia');
  assert.ok(pieces.join('').includes('<emotion value="excited"/>Oh hey, Ana! [laughter]')); ok('tags reach Cartesia intact');
  await until(() => s4.closed);
  await sleep(300);
  const row4 = get('SELECT * FROM calls WHERE id = ?', Number(callId4));
  const t4 = JSON.parse(row4.transcript).find((t) => t.role === 'agent');
  assert.equal(t4.text, 'Oh hey, Ana! (laughs) Okay, I already like you.'); ok('call log shows the words without tags');
  assert.ok(sent4.length >= 1);

  console.log('Cartesia voice — never hangs up in silence');
  aiScript = [
    { text: 'Hey, this is Paige, how is it going?' },                              // opens the call (no greeting on this line)
    { text: '', tool: { name: 'end_call', input: { outcome: 'Done' } } },            // tries to hang up without a word
    { text: 'Alright Ana, a locator will text you soon, bye!', tool: { name: 'end_call', input: { outcome: 'Done' } } },
  ];
  const inc5 = await hook('/twilio/voice/incoming', { From: '+17135550145', To: '+12545550199', CallSid: 'CAcart5' });
  const callId5 = inc5.text.match(/name="callId" value="(\d+)"/)[1];
  const before5 = cart.ttsReqs.length;
  const rBefore = redirects.length;
  const s5 = twilioStream('CAcart5', { key, callId: callId5, greet: '0' });
  await s5.ready;
  await until(() => cart.ttsReqs.slice(before5).some((r) => r.continue === false));
  await sleep(150);
  sttSay({ type: 'turn.end', transcript: 'Yep, that is right.' });
  await until(() => redirects.length > rBefore, 6000);
  const said5 = cart.ttsReqs.slice(before5).map((r) => r.transcript || '').join('');
  assert.ok(said5.includes('bye')); ok('a silent end_call is bounced back until she says goodbye');
  const nudge = aiRequests.filter((r) => r.stream).pop().messages.flatMap((m) => Array.isArray(m.content) ? m.content : []).find((b) => b.type === 'tool_result' && String(b.content).startsWith('Not hung up yet'));
  assert.ok(nudge); ok('Claude is told why the hang-up was refused');

  console.log('Outbound calls — voicemail');
  const svc = require('../src/services');
  const VM = "Hi, this is Joseph Dittman's office about claim one two three. Please call eight three two, five zero three, five eight six six.";
  const vmTool = { text: '', tool: { name: 'leave_voicemail', input: { message: VM } } };
  let n = 0;
  async function outbound(script, opts, context = 'Ask about the supplement.') {
    aiScript = script;
    const sid = 'CAout' + (++n);
    const row = svc.createCallRow({ direction: 'outbound', kind: 'ai', from_number: '+12545550199', to_number: '+1713555016' + n, our_number: '+12545550199', other_number: '+1713555016' + n, ai_agent_id: 1, ai_context: context, status: 'queued', call_sid: sid });
    const from = cart.ttsReqs.length; const aiFrom = aiRequests.length;
    const st = twilioStream(sid, { key, callId: String(row.id), greet: '0' }, opts);
    await st.ready;
    await sleep(120);
    return { s: st, id: row.id, sid, said: () => cart.ttsReqs.slice(from).map((r) => r.transcript || '').join(''), ai: () => aiRequests.slice(aiFrom).filter((r) => r.stream), hungUp: () => redirects.some((r) => r.sid === sid), row: () => svc.getCall(row.id), amd: (v) => hook(`/twilio/voice/amd?callId=${row.id}`, { CallSid: sid, AnsweredBy: v }) };
  }

  let c = await outbound([vmTool]);
  for (let i = 0; i < 6; i++) { sttSay({ type: 'turn.update', transcript: 'You have reached the voicemail of' }); await sleep(250); }
  assert.equal(c.said(), ''); assert.equal(c.ai().length, 0); ok('stays silent through a long greeting');
  sttSay({ type: 'turn.end', transcript: 'You have reached the voicemail of Silvia. Leave a message after the tone.' });
  await until(() => c.ai().length === 1);
  await sleep(300);
  assert.equal(c.said(), ''); ok('knows it is voicemail but waits for the beep');
  assert.equal((await c.amd('machine_end_beep')).status, 204);
  await until(() => c.said().includes(VM)); ok('leaves the whole message right after the beep');
  await until(c.hungUp, 4000); await until(() => c.s.closed); await sleep(200);
  assert.equal(c.row().result.status, 'left_voicemail'); assert.ok(c.row().result.notes.includes('after the beep')); assert.equal(c.row().outcome, 'Left voicemail'); ok('records "left voicemail" once it has played');
  assert.ok(c.row().transcript.some((t) => t.role === 'agent' && t.text === VM)); ok('the message is in the transcript');

  c = await outbound([vmTool], { echoMarks: false });
  sttSay({ type: 'turn.end', transcript: 'Voicemail of Dennis. Leave a message.' });
  await until(() => c.ai().length === 1);
  await c.amd('machine_end_beep');
  await until(() => c.said().includes(VM));
  sttSay({ type: 'turn.update', transcript: 'noise' });
  await sleep(1200);
  assert.equal(c.hungUp(), false); assert.equal(c.s.clears, 0); ok('does not hang up or get cut off while the message is still playing');
  assert.equal(c.row().result, null); c.s.ws.close(); await sleep(300);
  assert.equal(c.row().outcome, 'Voicemail cut off before the end'); assert.equal(c.row().result, null); ok('a cut-off message is not recorded as left');

  c = await outbound([vmTool]);
  sttSay({ type: 'turn.end', transcript: 'Thank you for your membership.' });
  await until(() => c.ai().length === 1);
  await sleep(500); assert.equal(c.said(), '');
  sttSay({ type: 'turn.end', transcript: 'Please leave a message after the tone.' });
  await sleep(600); assert.equal(c.said(), ''); ok('more greeting restarts the wait');
  await until(() => c.said().includes(VM)); ok('no beep detected: leaves the message once the line goes quiet');
  await sleep(100);
  sttSay({ type: 'turn.update', transcript: 'At the tone' });
  await sleep(100);
  await c.amd('machine_end_beep');
  await until(() => c.said().split(VM).length === 3); ok('started too soon: stops, then says it all again after the beep');
  await until(c.hungUp, 4000); await sleep(200);
  assert.equal(c.row().transcript.filter((t) => t.role === 'agent').length, 1); ok('one message in the log');

  c = await outbound([
    { text: '', tool: { name: 'record_result', input: { status: 'left_voicemail' } } },
    { text: '', tool: { name: 'end_call', input: { outcome: 'Left voicemail' } } }, vmTool]);
  sttSay({ type: 'turn.end', transcript: 'You have reached the voicemail of Mark.' });
  await until(() => c.ai().length === 3);
  assert.equal(c.hungUp(), false); assert.equal(c.row().result, null); ok('cannot claim a voicemail it did not leave');
  await c.amd('machine_end_beep'); await until(c.hungUp, 4000); ok('leaves it properly instead');

  c = await outbound([vmTool]);
  sttSay({ type: 'turn.end', transcript: 'Voicemail of Pat.' });
  await until(() => c.ai().length === 1);
  sttSay({ type: 'turn.end', transcript: 'The mailbox is full and cannot accept any messages at this time.' });
  await until(c.hungUp, 4000); await until(() => c.s.closed); await sleep(200);
  assert.equal(c.said(), ''); assert.equal(c.row().outcome, 'Mailbox full, no message left'); ok('full mailbox: hangs up and says so');

  console.log('Outbound calls — people and menus');
  c = await outbound([{ text: 'Hi, this is Rise Public Adjusting, calling about the supplement.' }, { text: '' }]);
  sttSay({ type: 'turn.end', transcript: 'Hello?' });
  await until(() => c.said().includes('supplement')); ok('answers a person who says hello');
  await c.amd('machine_end_silence'); await sleep(200);
  assert.equal(c.ai().length, 1); ok('a wrong "machine" guess does not interrupt a real conversation');
  c.s.ws.close(); await sleep(200);
  c = await outbound([{ text: 'Hi, this is Rise Public Adjusting.' }]);
  await until(() => c.said().includes('Rise Public'), 2500); ok('speaks first if nobody says anything');
  c.s.ws.close(); await sleep(200);

  console.log('Outbound calls — insurance phone menus');
  const CTX = 'Carrier: State Farm. Claim number: 43-0T8K-743. Ask for the status of the appraisal demand.';
  const menus = require('../src/ai/phone-menu');
  assert.equal(menus.keypadDigits('43-0T8K-743'), '430885743'); assert.equal(menus.keypadDigits('PQRSTUVWXYZ'), '77778889999'); ok('letters become the right phone keys');
  assert.deepEqual(menus.claimNumbers('Claim # 0846718245, then claim number is 01-010-314882.'), ['0846718245', '01-010-314882']); ok('finds claim numbers in the instructions');
  assert.equal(menus.sayToMachine('43-0T8K-743'), 'four three zero T eight K seven four three'); ok('a quick way to say the claim number to a machine');
  const lastUser = (r) => { const m = r.messages[r.messages.length - 1].content; return typeof m === 'string' ? m : m.map((b) => b.text || '').join(''); };
  const press = (name, input) => ({ text: '', tool: { name, input } });

  c = await outbound([press('press_keys', { digits: '2' }), press('enter_number', { value: '43-0T8K-743', pound: true }), press('stay_quiet', {}), { text: 'Hi, this is Rise Public Adjusting, calling about a claim.' }], undefined, CTX);
  await sleep(1000); assert.equal(c.said(), ''); ok('does not talk while a phone system is starting up');
  sttSay({ type: 'turn.end', transcript: 'Thank you for calling Practice Mutual.' }); await sleep(250);
  sttSay({ type: 'turn.end', transcript: 'To report a new claim, press 1.' }); await sleep(250);
  sttSay({ type: 'turn.update', transcript: 'For an existing' }); await sleep(400);
  assert.equal(c.ai().length, 0);
  sttSay({ type: 'turn.end', transcript: 'For an existing claim, press 2.' });
  await until(() => c.ai().length === 1);
  assert.ok(/press 1.*press 2/.test(lastUser(c.ai()[0]))); ok('hears every option before choosing');
  assert.ok(JSON.stringify(c.ai()[0].system).includes('four, three, zero, T as in Tom, eight, K as in King')); ok('knows how to say the claim number');
  await sleep(300);
  sttSay({ type: 'turn.end', transcript: 'Please enter your claim number, then press pound.' });
  await until(() => c.ai().length === 2); await sleep(200);
  assert.ok(c.ai().length === 2 && c.said() === ''); ok('enters the claim number without talking');
  sttSay({ type: 'turn.end', transcript: 'All representatives are busy. Please hold.' });
  await until(() => c.ai().length === 3); await sleep(300); assert.equal(c.said(), ''); ok('stays quiet on hold');
  sttSay({ type: 'turn.end', transcript: 'Claims, this is Maria. How can I help you?' });
  await until(() => c.said().includes('calling about a claim')); ok('introduces itself when a person picks up');
  await sleep(300); const heardBefore = c.ai().length;
  sttSay({ type: 'turn.end', transcript: 'Okay, can you enter your name on the menu of options we have for that.' });
  await sleep(600); assert.equal(c.ai().length, heardBefore + 1); assert.ok(!lastUser(c.ai()[heardBefore]).includes('(Recording)')); ok('a person is answered right away, not treated as a recording');
  sttSay({ type: 'turn.end', transcript: 'All of our agents are busy. Your call will be answered in the order received.' });
  await sleep(200); assert.equal(c.ai().length, heardBefore + 1); await until(() => c.ai().length === heardBefore + 2); assert.ok(lastUser(c.ai()[heardBefore + 1]).includes('(Recording)')); ok('goes back to hold mode if they transfer the call');
  const n0 = c.ai().length;
  sttSay({ type: 'turn.end', transcript: 'Yes, we did receive the demand.' }); await sleep(250);
  sttSay({ type: 'turn.update', transcript: 'It looks like' }); await sleep(250);
  assert.equal(c.ai().length, n0);
  sttSay({ type: 'turn.end', transcript: 'It looks like John Sample was assigned.' });
  await until(() => c.ai().length === n0 + 1); await sleep(300);
  assert.ok(/receive the demand\. It looks like John/.test(lastUser(c.ai()[n0])) && c.ai().length === n0 + 1); ok('lets a rep pause and finish before it talks');
  c.s.ws.close(); await sleep(300);
  const log = c.row().transcript.map((t) => t.text).join(' | ');
  assert.deepEqual(c.s.keys, ['2', '430885743#']); ok('sends the right keys, claim number included');
  assert.ok(log.includes('[pressed 2]') && log.includes('430885743#') && log.includes('press 1')); ok('menu and key presses are in the call log');

  c = await outbound([press('press_keys', { digits: '43-0T8K' }), press('stay_quiet', {})], undefined, CTX);
  sttSay({ type: 'turn.end', transcript: 'Please enter your claim number.' });
  await until(() => c.ai().length >= 2); c.s.ws.close(); await sleep(300);
  assert.ok(!c.row().transcript.some((t) => /^\[pressed/.test(t.text))); ok('never presses half a claim number');

  c = await outbound([press('stay_quiet', {}), press('press_keys', { digits: '0' }), press('stay_quiet', {})], undefined, CTX);
  sttSay({ type: 'turn.end', transcript: 'For a representative, press 0.' });
  await until(() => c.s.keys.includes('0')); assert.equal(c.ai().length, 2); ok('stays silent at a question: checks again and answers');
  sttSay({ type: 'turn.end', transcript: 'Your call may be recorded.' });
  await until(() => c.ai().length === 3); await sleep(300); assert.equal(c.ai().length, 3); ok('plain announcements are left alone');
  c.s.ws.close(); await sleep(300);

  c = await outbound([vmTool], undefined, CTX);
  sttSay({ type: 'turn.end', transcript: 'Thank you for calling State Farm.' });
  sttSay({ type: 'turn.end', transcript: 'You have reached the voicemail of Mark. Leave a message.' });
  await until(() => c.ai().length === 1); await c.amd('machine_end_beep'); await until(() => c.said().includes(VM)); ok('still leaves a voicemail after a company greeting');
  await until(c.hungUp, 4000); await sleep(200);

  c = await outbound([press('stay_quiet', {}), vmTool, vmTool, vmTool, vmTool], undefined, CTX);
  sttSay({ type: 'turn.end', transcript: 'You have reached Brian Jones. Please leave a message with your name and claim number.' });
  sttSay({ type: 'turn.end', transcript: 'Thank you for calling State Farm.' });
  sttSay({ type: 'turn.end', transcript: 'You may start your message after the tone.' });
  await until(() => c.said().includes(VM), 5000); ok('State Farm style mailbox: leaves the message even if the AI first stays quiet');
  await until(c.hungUp, 9000); await sleep(200);

  c = await outbound([vmTool], undefined, CTX);
  sttSay({ type: 'turn.end', transcript: 'This is Brian Jones. Please leave a message.' }); await until(() => c.ai().length >= 1); await sleep(100);
  sttSay({ type: 'turn.end', transcript: 'You may start your message after the tone.' });
  await sleep(150); assert.equal(c.said(), ''); await until(() => c.said().includes(VM), 640); ok('starts soon after "after the tone", before the mailbox gives up');
  await until(c.hungUp, 9000); await sleep(200);

  c = await outbound([vmTool], undefined, CTX);
  sttSay({ type: 'turn.end', transcript: 'Voicemail of Brian. Leave a message.' }); await until(() => c.ai().length === 1); await sleep(100);
  sttSay({ type: 'turn.end', transcript: 'Message complete. Thank you for calling. Goodbye.' });
  await until(c.hungUp, 4000); await sleep(200); assert.equal(c.said(), ''); assert.equal(c.row().result, null); ok('a mailbox that hung up is not reported as a message left');

  c = await outbound([{ text: 'Hi, this is Rise Public Adjusting, calling about a claim.' }], { echoMarks: false }, CTX);
  sttSay({ type: 'turn.end', transcript: 'My name is Tom. How can I help you?' });
  await until(() => c.said().includes('calling about a claim')); await sleep(100);
  sttSay({ type: 'turn.update', transcript: 'Hello?' }); sttSay({ type: 'turn.end', transcript: 'Hello?' }); await sleep(300);
  assert.equal(c.s.clears, 0); assert.equal(c.ai().length, 1); ok('"hello?" while we are talking does not make it start over');
  sttSay({ type: 'turn.update', transcript: 'Sorry, that is not my claim' }); await sleep(100); assert.equal(c.s.clears, 1); ok('a real interruption still stops it');
  c.s.ws.close(); await sleep(200);

  console.log('Practice phone line');
  const dbx = require('../src/db');
  dbx.run("INSERT OR IGNORE INTO phone_numbers (number) VALUES ('+12545550199')"); dbx.run("INSERT OR IGNORE INTO phone_numbers (number) VALUES ('+12545550188')");
  const incoming = (from) => hook('/twilio/voice/incoming', { CallSid: 'CAprac' + from, From: from, To: '+12545550188' });
  const text = async (r) => (typeof r.text === 'function' ? r.text() : r.text || r.body || r.data);
  assert.ok(!(await text(await incoming('+12545550199'))).includes('Practice Mutual')); ok('off unless an AI call of ours is dialing it');
  const pr = svc.createCallRow({ direction: 'outbound', kind: 'ai', from_number: '+12545550199', to_number: '+12545550188', our_number: '+12545550199', other_number: '+12545550188', ai_agent_id: 1, ai_context: CTX, status: 'queued', call_sid: 'CAprac1' });
  assert.ok((await text(await incoming('+17135550000'))).includes('Practice Mutual') === false); ok('outside callers never hear it');
  assert.ok((await text(await incoming('+12545550199'))).includes('Practice Mutual')); ok('answers our own AI call with the practice menu');
  const st = async (step, body) => text(await hook(`/twilio/voice/practice?callId=${pr.id}&step=${step}`, body));
  assert.ok((await st('start-keys', { Digits: '1' })).includes('not a valid option'));
  assert.ok((await st('start-keys', { Digits: '2' })).includes('enter your claim number'));
  assert.ok((await st('claim-keys', { Digits: '4308' })).includes('not able to find'));
  assert.ok((await st('claim-keys', { Digits: '430885743' })).includes('I found your claim'));
  assert.ok((await st('found-keys', { Digits: '0' })).includes('stay on the line'));
  const { heardNumber } = require('../src/routes/practice');
  assert.equal(heardNumber('430 T as in Tom 8 K as in king 743.'), '430T8K743'); assert.equal(heardNumber('Four three zero, T as in Tom, eight, K as in King, seven four three'), '430T8K743');
  assert.ok((await st('voice-why', { SpeechResult: 'Claim status.' })).includes('say or enter'));
  assert.ok((await st('voice-claim', { Digits: '430885743' })).includes('not able to locate'));
  assert.ok((await st('voice-claim', { SpeechResult: '430 T as in Tom 8 K as in king 743.' })).includes('stay on the line')); ok('voice menu: refuses the keypad, takes the spoken claim number');
  assert.ok(svc.getCall(pr.id).notes.includes('"430885743" (correct)')); ok('checks each key press and writes down what it got');

  console.log('Cartesia voice — transcript stays clean when cut off');
  const { spoken } = require('../src/ai/agent');
  assert.equal(spoken('<emotion value="happy"/>Oh nice, <emotion'), 'Oh nice,'); ok('half-written tags are dropped from the call log');
  assert.equal(spoken('Two dogs? [laugh'), 'Two dogs?'); ok('half-written laughs are dropped too');

  console.log('Cartesia voice — helpers');
  const { cartesiaVoiceFor } = require('../src/ai/cartesia-bridge');
  assert.equal(cartesiaVoiceFor({ voice: 'UgBBYS2sOqTuMpoF3BR0' }), '86faee7e-bf54-4293-bd90-076138544609'); ok('ElevenLabs voice IDs fall back to Paige');
  assert.equal(cartesiaVoiceFor({ voice: 'a0e99841-438c-4a64-b679-ae501e7d6091' }), 'a0e99841-438c-4a64-b679-ae501e7d6091'); ok('an agent can pick its own Cartesia voice');

  console.log(`\nAll ${passed} checks passed.`);
  fs.rmSync(DATA, { recursive: true, force: true });
  process.exit(0);
})().catch((e) => { console.error('\nFAILED:', e); process.exit(1); });
