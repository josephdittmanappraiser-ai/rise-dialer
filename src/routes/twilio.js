// Webhooks Twilio calls when phones ring, calls end, and texts arrive.
const express = require('express');
const config = require('../config');
const { get, all, getSetting } = require('../db');
const tw = require('../twilio');
const svc = require('../services');
const { broadcast } = require('../events');
const { e164, prettyPhone, safeJson } = require('../util');
const ringing = require('../ringing');
const leads = require('../leads');
const cartesia = require('../ai/cartesia-bridge');
const { liveSession } = require('../ai/agent');
const practice = require('./practice');

const router = express.Router();
const { VoiceResponse, MessagingResponse } = tw.twilio.twiml;
router.use(express.urlencoded({ extended: false }));
router.use(tw.validateTwilio);

const TERMINAL = ['completed', 'busy', 'no-answer', 'failed', 'canceled'];
const sendTwiml = (res, twiml) => res.type('text/xml').send(twiml.toString());

// TwiML that hands the call to the AI agent: ConversationRelay (ElevenLabs voice), or a raw
// Media Stream that we bridge to Cartesia (see src/ai/cartesia-bridge.js).
function aiTwiml(twiml, agent, callRow) {
  const greetFirst = Boolean(agent.greeting) && !callRow.ai_context && callRow.direction === 'inbound';
  if (cartesia.useCartesia()) {
    const stream = twiml.connect().stream({ url: `${config.wsUrl}/ai/stream` });
    stream.parameter({ name: 'callId', value: String(callRow.id) });
    stream.parameter({ name: 'key', value: getSetting('relay_key') });
    stream.parameter({ name: 'greet', value: greetFirst ? '1' : '0' });
    // Normally the bridge redirects the call to ai-done itself; this catches a dropped stream.
    twiml.redirect({ method: 'POST' }, tw.url(`/twilio/voice/ai-done?callId=${callRow.id}`));
    return twiml;
  }
  const connect = twiml.connect({ action: tw.url(`/twilio/voice/ai-done?callId=${callRow.id}`) });
  const relay = connect.conversationRelay({
    url: `${config.wsUrl}/ai/relay`,
    ttsProvider: 'ElevenLabs',
    voice: agent.voice || config.ai.defaultVoice,
    transcriptionProvider: 'Deepgram',
    language: 'en-US',
    interruptible: 'any',
    dtmfDetection: 'true',
    ...(greetFirst ? { welcomeGreeting: agent.greeting } : {}),
  });
  relay.parameter({ name: 'callId', value: String(callRow.id) });
  relay.parameter({ name: 'key', value: getSetting('relay_key') });
  relay.parameter({ name: 'greeted', value: greetFirst ? '1' : '0' });
  return twiml;
}

function voicemailTwiml(twiml, callRow) {
  twiml.say({ voice: 'Polly.Joanna-Neural' }, `Sorry we missed your call. Please leave your name, number and a short message after the tone.`);
  twiml.record({
    maxLength: 180, playBeep: true, trim: 'trim-silence',
    action: tw.url(`/twilio/voice/voicemail?callId=${callRow.id}`),
    transcribe: true, transcribeCallback: tw.url(`/twilio/voice/voicemail-text?callId=${callRow.id}`),
  });
  twiml.hangup();
  return twiml;
}

// Who rings when a call comes in (or the AI transfers). Up to 10 phones ring at once;
// the first person to take it gets the caller.
function ringTargets(numberRow) {
  if (numberRow.ring_group_enabled) {
    const ids = safeJson(numberRow.ring_group_user_ids, []).map(Number).filter(Boolean);
    const users = ids.length
      ? all(`SELECT * FROM users WHERE active = 1 AND status = 'available' AND id IN (${ids.map(() => '?').join(',')}) ORDER BY id`, ...ids)
      : [];
    const extra = safeJson(numberRow.ring_group_extra, []).map(e164).filter(Boolean);
    return { users, ringCells: Boolean(numberRow.ring_group_cells), extra, ringFirst: numberRow.ring_first || null };
  }
  let users = [];
  if (numberRow.inbound_mode === 'user' && numberRow.assigned_user_id) {
    users = all('SELECT * FROM users WHERE id = ? AND active = 1', numberRow.assigned_user_id);
  } else {
    users = all("SELECT * FROM users WHERE active = 1 AND status = 'available' ORDER BY id LIMIT 10");
  }
  // "Ring cell phones too" works in every mode, not just ring groups.
  return { users, ringCells: Boolean(numberRow.ring_group_cells), extra: [], ringFirst: numberRow.ring_first || null };
}
const hasTargets = (t) => t.users.length > 0 || t.extra.length > 0;

// Team calls: the caller waits on hold hearing ringing while every phone gets its own call
// (see src/ringing.js). A voicemail answering one cell only drops that cell — the rest keep
// ringing. Nobody takes it within ~30 seconds → AI backup or voicemail.
function ringTeamTwiml(twiml, row, stage) {
  twiml.enqueue({
    waitUrl: tw.url(`/twilio/voice/wait?callId=${row.id}`), waitUrlMethod: 'POST',
    action: tw.url(`/twilio/voice/queue-done?callId=${row.id}&stage=${stage}`), method: 'POST',
  }, ringing.queueName(row.id));
  return twiml;
}
function startRinging(row, targets, plan) {
  setTimeout(() => ringing.ringTeam(row, targets, plan).catch((e) => console.warn('[ring]', e.message)), ringing.startDelayMs);
}

// Connect a teammate who took the call to the caller waiting in the queue.
function bridgeToCaller(twiml, row) {
  twiml.dial({
    ...(config.recordCalls ? { record: 'record-from-answer-dual', recordingStatusCallback: tw.url(`/twilio/voice/recording?callId=${row.id}`) } : {}),
  }).queue(ringing.queueName(row.id));
  return twiml;
}

// Nobody took the call: AI backup (if on) or voicemail. Stops the live transcript first.
function noAnswerTwiml(twiml, row, stage) {
  const num = svc.numberRow(row.our_number);
  const agent = num && num.ai_agent_id ? get('SELECT * FROM ai_agents WHERE id = ? AND active = 1', num.ai_agent_id) : null;
  if (stage === 'forward' || stage === 'inbound') twiml.stop().transcription({ name: transcriptionName(row.id) });
  if ((stage === 'inbound' || stage === 'forward') && agent && num.ai_on_no_answer) {
    svc.updateCall(row.id, { kind: 'ai', ai_agent_id: agent.id });
    return aiTwiml(twiml, agent, svc.getCall(row.id));
  }
  svc.updateCall(row.id, { status: 'missed' });
  return voicemailTwiml(twiml, row);
}

// ---- Forwarding / tracking numbers -------------------------------------
// The call goes straight to an outside phone (e.g. a cell). We record it and transcribe both
// sides live, so it shows up in the call log with a transcript and summary like any other call.
const transcriptionName = (callId) => `rise-call-${callId}`;

// Live transcript of both sides of a call a person handles (in the app or on a cell).
// ours = which audio track is our team member: 'outbound' when someone called us,
// 'inbound' when we placed the call (browser phone or "Ring my cell").
function startTranscription(twiml, callId, ours = 'outbound') {
  twiml.start().transcription({
    name: transcriptionName(callId),
    statusCallbackUrl: tw.url(`/twilio/voice/transcription?callId=${callId}&ours=${ours}`),
    track: 'both_tracks',
    transcriptionEngine: 'deepgram',
    speechModel: 'nova-3',
    partialResults: 'false',
    inboundTrackLabel: ours === 'inbound' ? 'team' : 'caller',
    outboundTrackLabel: ours === 'inbound' ? 'other' : 'answered',
  });
  return twiml;
}

// With an AI backup, the person must press 1 — otherwise their cell's voicemail would
// "answer" first and the AI would never get the call.
const forwardScreened = (num) => Boolean(num && (num.forward_screen || (num.ai_on_no_answer && num.ai_agent_id)));

function forwardTwiml(twiml, num, row, caller, forwardTo) {
  if (num.forward_disclosure) twiml.say({ voice: 'Polly.Joanna-Neural' }, 'This call may be recorded.');
  startTranscription(twiml, row.id);
  const dial = twiml.dial({
    timeout: 30,
    answerOnBridge: true,
    callerId: caller, // the person answering sees who is really calling
    action: tw.url(`/twilio/voice/dial-done?callId=${row.id}&stage=forward`),
    ...(config.recordCalls ? { record: 'record-from-answer-dual', recordingStatusCallback: tw.url('/twilio/voice/recording') } : {}),
  });
  const screen = forwardScreened(num);
  const announce = num.forward_whisper || screen;
  dial.number(announce
    ? { url: tw.url(`/twilio/voice/whisper?callId=${row.id}&screen=${screen ? 1 : 0}`), method: 'POST' }
    : {}, forwardTo);
  return twiml;
}

// Played only to the person answering a forwarded call, before they're connected.
router.post('/voice/whisper', (req, res) => {
  const twiml = new VoiceResponse();
  const row = svc.getCall(Number(req.query.callId));
  const who = row ? (row.contact_name || prettyPhone(row.other_number)).replace(/[()]/g, '') : 'a caller';
  const what = row && row.tracking_source ? `${row.tracking_source} call` : 'Forwarded call';
  if (req.query.screen === '1') {
    const gather = twiml.gather({
      numDigits: 1, timeout: 8,
      action: tw.url(`/twilio/voice/screen-result?callId=${req.query.callId || ''}`), method: 'POST',
    });
    gather.say({ voice: 'Polly.Joanna-Neural' }, `${what} from ${who}. Press 1 to take it.`);
    twiml.hangup(); // no key → their voicemail can't grab it; the caller goes to our voicemail instead
  } else {
    twiml.say({ voice: 'Polly.Joanna-Neural' }, `${what} from ${who}.`);
  }
  sendTwiml(res, twiml);
});

// Live transcription: Twilio posts each finished sentence, then "stopped" when the call ends.
router.post('/voice/transcription', (req, res) => {
  const callId = Number(req.query.callId);
  const b = req.body;
  const row = callId ? svc.getCall(callId) : svc.callBySid(b.CallSid);
  if (row) {
    if (b.TranscriptionEvent === 'transcription-content' && String(b.Final) === 'true') {
      const data = safeJson(b.TranscriptionData, {}) || {};
      const outboundTrack = /outbound|answered|other/i.test(String(b.Track || ''));
      const ourTrackIsOutbound = req.query.ours !== 'inbound';
      const role = outboundTrack === ourTrackIsOutbound ? 'team' : 'caller';
      svc.addTranscriptPart(row.id, { seq: b.SequenceId, role, text: data.transcript, at: b.Timestamp });
    } else if (b.TranscriptionEvent === 'transcription-stopped') {
      require('../tracking').scheduleFinish(row.id);
    } else if (b.TranscriptionEvent === 'transcription-error') {
      console.warn('[tracking] transcription error', b.TranscriptionErrorCode, b.TranscriptionError);
    }
  }
  res.sendStatus(204);
});

// ---- Browser phone: outbound calls -----------------------------------
router.post('/voice/client', (req, res) => {
  const twiml = new VoiceResponse();
  const identity = String(req.body.From || '').replace(/^client:/, '');
  const user = get('SELECT * FROM users WHERE identity = ? AND active = 1', identity);
  if (!user) { twiml.say('This phone is not linked to an active user.'); return sendTwiml(res, twiml); }

  const to = String(req.body.To || '').trim();
  const internal = get('SELECT * FROM users WHERE identity = ?', to.replace(/^client:/, ''));
  if (internal) {
    twiml.dial({ answerOnBridge: true }).client(internal.identity);
    return sendTwiml(res, twiml);
  }

  const toNum = e164(to);
  let fromNum;
  try { fromNum = svc.pickFromNumber(req.body.CallerId, user); } catch (e) { twiml.say(e.message); return sendTwiml(res, twiml); }
  const row = svc.createCallRow({
    call_sid: req.body.CallSid, direction: 'outbound', kind: 'human', from_number: fromNum, to_number: toNum,
    our_number: fromNum, other_number: toNum, user_id: user.id, status: 'ringing',
  });
  startTranscription(twiml, row.id, 'inbound');
  const dial = twiml.dial({
    callerId: fromNum, answerOnBridge: true, timeout: 45,
    action: tw.url(`/twilio/voice/dial-done?callId=${row.id}&stage=outbound`),
    ...(config.recordCalls ? { record: 'record-from-answer-dual', recordingStatusCallback: tw.url('/twilio/voice/recording') } : {}),
  });
  dial.number(toNum);
  sendTwiml(res, twiml);
});

// ---- Someone calls one of our numbers ---------------------------------
router.post('/voice/incoming', (req, res) => {
  const twiml = new VoiceResponse();
  const ourNum = e164(req.body.To);
  const caller = e164(req.body.From);
  // Our own AI calling one of our own numbers: the practice phone menu (nobody's phone rings).
  const practiceRow = practice.practiceCallFor(caller, ourNum);
  if (practiceRow) return sendTwiml(res, practice.handle(practiceRow, 'start', {}));
  const num = svc.numberRow(ourNum) || { inbound_mode: 'ring_all', number: ourNum };
  let agent = num.ai_agent_id ? get('SELECT * FROM ai_agents WHERE id = ? AND active = 1', num.ai_agent_id) : null;
  if (!agent && num.inbound_mode === 'ai') agent = svc.findAgent(); // AI line with no agent picked: use the first active one

  // Forwarding to a teammate uses their current cell and logs the call under their name.
  const fwdUser = num.inbound_mode === 'forward' && num.forward_user_id
    ? get('SELECT * FROM users WHERE id = ? AND active = 1', num.forward_user_id) : null;
  const forwardTo = (fwdUser && e164(fwdUser.cell_phone)) || num.forward_to;
  const forwarding = num.inbound_mode === 'forward' && Boolean(forwardTo);
  const row = svc.createCallRow({
    call_sid: req.body.CallSid, direction: 'inbound', kind: forwarding ? 'forward' : num.inbound_mode === 'ai' && agent ? 'ai' : 'human',
    from_number: caller, to_number: ourNum, our_number: ourNum, other_number: caller,
    ai_agent_id: agent?.id, status: 'ringing', user_id: forwarding && fwdUser ? fwdUser.id : null,
    tracking_source: num.tracking_source || null, forwarded_to: forwarding ? forwardTo : null,
  });
  // First call from a new lead: alert the team now; the auto-reply (if on) goes out when the call ends unanswered.
  leads.handleInbound({ ourNumber: ourNum, phone: caller, channel: 'call', callId: row.id });

  if (forwarding) return sendTwiml(res, forwardTwiml(twiml, num, row, caller, forwardTo));
  if (num.inbound_mode === 'ai' && agent) return sendTwiml(res, aiTwiml(twiml, agent, row));

  const targets = ringTargets(num);
  const plan = ringing.planLegs(targets, caller);
  if (!plan.length) {
    // No phone can ring (apps closed, no cells saved): don't make the caller wait.
    if (agent && num.ai_on_no_answer) { svc.updateCall(row.id, { kind: 'ai' }); return sendTwiml(res, aiTwiml(twiml, agent, svc.getCall(row.id))); }
    return sendTwiml(res, voicemailTwiml(twiml, row));
  }
  startRinging(row, targets, plan); // start dialing phones before answering the caller
  startTranscription(twiml, row.id);
  sendTwiml(res, ringTeamTwiml(twiml, row, 'inbound'));
});

// Which teammate picked up an inbound call.
router.post('/voice/leg-status', (req, res) => {
  const parent = req.body.ParentCallSid && svc.callBySid(req.body.ParentCallSid);
  const identity = String(req.body.To || '').replace(/^client:/, '');
  if (parent && req.body.CallStatus === 'in-progress') {
    const u = get('SELECT id FROM users WHERE identity = ?', identity);
    if (u) svc.updateCall(parent.id, { user_id: u.id, status: 'in-progress' });
  }
  res.sendStatus(204);
});

// A cell phone in the ring group picked up: make sure a person (not voicemail) is there.
router.post('/voice/screen', (req, res) => {
  const twiml = new VoiceResponse();
  const row = svc.getCall(Number(req.query.callId));
  const who = row ? (row.contact_name || prettyPhone(row.other_number)).replace(/[()]/g, '') : 'a caller';
  const gather = twiml.gather({
    numDigits: 1, timeout: 8,
    action: tw.url(`/twilio/voice/screen-result?callId=${req.query.callId || ''}${req.query.userId ? `&userId=${req.query.userId}` : ''}${req.query.legId ? `&legId=${req.query.legId}` : ''}`), method: 'POST',
  });
  const what = row && row.tracking_source ? `${row.tracking_source} call` : 'Business call';
  gather.say({ voice: 'Polly.Joanna-Neural' }, `${what} from ${who}. Press 1 to take it.`);
  twiml.hangup(); // no key pressed (voicemail or ignored) → drop this leg; the others keep ringing
  sendTwiml(res, twiml);
});

router.post('/voice/screen-result', (req, res) => {
  const twiml = new VoiceResponse();
  const row = svc.getCall(Number(req.query.callId));
  if (req.body.Digits === '1' && row && req.query.legId) {
    // Team call: the first to press 1 gets the caller; everyone else stops ringing.
    console.log(`[ring] call ${row.id} leg ${req.query.legId} pressed 1`);
    if (!ringing.takeCall(row.id, req.query.legId)) {
      twiml.say({ voice: 'Polly.Joanna-Neural' }, 'Someone else already took this call.');
      twiml.hangup();
      return sendTwiml(res, twiml);
    }
    svc.updateCall(row.id, { ...(req.query.userId ? { user_id: Number(req.query.userId) } : {}), status: 'in-progress' });
    ringing.stopOtherLegs(row.id, req.query.legId).catch(() => {});
    return sendTwiml(res, bridgeToCaller(twiml, row));
  }
  if (req.body.Digits === '1') {
    // Forwarded call: connect this person to the caller.
    if (row) svc.updateCall(row.id, { ...(req.query.userId ? { user_id: Number(req.query.userId) } : {}), status: 'in-progress', taken_leg: 'forward' });
    return sendTwiml(res, twiml); // empty response = connect
  }
  twiml.hangup();
  sendTwiml(res, twiml);
});

// A teammate answered in the browser app (no press-1 needed; apps have no voicemail).
router.post('/voice/accept', (req, res) => {
  const twiml = new VoiceResponse();
  const row = svc.getCall(Number(req.query.callId));
  if (!row || !ringing.takeCall(row.id, req.query.legId)) {
    twiml.say({ voice: 'Polly.Joanna-Neural' }, 'This call was already answered.');
    twiml.hangup();
    return sendTwiml(res, twiml);
  }
  svc.updateCall(row.id, { ...(req.query.userId ? { user_id: Number(req.query.userId) } : {}), status: 'in-progress' });
  ringing.stopOtherLegs(row.id, req.query.legId).catch(() => {});
  sendTwiml(res, bridgeToCaller(twiml, row));
});

// Each phone's call reports when it rings out, is declined, or ends.
router.post('/voice/leg-done', (req, res) => {
  const legId = req.query.legId;
  const leg = legId && ringing.getLeg(legId);
  if (leg && leg.status !== 'canceled') ringing.setLegStatus(legId, req.body.CallStatus, req.body.CallDuration);
  res.sendStatus(204);
});

// While the caller waits: play ringing, and move on after ~30 s (or once every phone is done).
router.post('/voice/wait', (req, res) => {
  const twiml = new VoiceResponse();
  const row = svc.getCall(Number(req.query.callId));
  const waited = Number(req.body.QueueTime || 0);
  const taken = row && row.taken_leg && row.taken_leg !== 'none';
  const nobodyLeft = row && !taken && waited >= 4 && ringing.allLegsDone(row.id);
  if (!row || (!taken && (waited >= ringing.ringSeconds || nobodyLeft))) twiml.leave();
  else twiml.play(tw.url('/ringback.wav'));
  sendTwiml(res, twiml);
});

// The caller left the queue: connected and finished, gave up waiting, or hung up.
router.post('/voice/queue-done', (req, res) => {
  const twiml = new VoiceResponse();
  const row = svc.getCall(Number(req.query.callId));
  const result = req.body.QueueResult;
  tw.removeQueue(req.body.QueueSid).catch(() => {});
  if (!row) { twiml.hangup(); return sendTwiml(res, twiml); }
  if (result === 'bridged') {
    svc.updateCall(row.id, { status: 'completed' });
    twiml.hangup();
    return sendTwiml(res, twiml);
  }
  ringing.giveUp(row.id).catch(() => {});
  if (result === 'hangup') {
    svc.updateCall(row.id, { status: 'missed', ended_at: new Date().toISOString() });
    twiml.hangup();
    return sendTwiml(res, twiml);
  }
  sendTwiml(res, noAnswerTwiml(twiml, row, req.query.stage));
});

// After a <Dial> finishes (answered, or nobody picked up).
router.post('/voice/dial-done', (req, res) => {
  const twiml = new VoiceResponse();
  const row = svc.getCall(Number(req.query.callId));
  const status = req.body.DialCallStatus;
  const stage = req.query.stage;
  if (!row) { twiml.hangup(); return sendTwiml(res, twiml); }

  // A forwarded call where the person had to press 1 but never did (e.g. their voicemail
  // picked up and was dropped) was not really answered.
  const unscreened = stage === 'forward' && forwardScreened(svc.numberRow(row.our_number)) && !row.taken_leg;
  if ((status === 'completed' || status === 'answered') && !unscreened) {
    svc.updateCall(row.id, { status: 'completed', duration: Number(req.body.DialCallDuration || 0) });
    twiml.hangup();
    return sendTwiml(res, twiml);
  }

  if (stage === 'inbound' || stage === 'transfer' || stage === 'forward') {
    return sendTwiml(res, noAnswerTwiml(twiml, row, stage));
  }

  svc.updateCall(row.id, { status: status || 'failed', ended_at: new Date().toISOString() });
  twiml.hangup();
  sendTwiml(res, twiml);
});

router.post('/voice/voicemail', (req, res) => {
  const row = svc.getCall(Number(req.query.callId));
  if (row && req.body.RecordingUrl && Number(req.body.RecordingDuration || 0) > 0) {
    svc.updateCall(row.id, { voicemail: 1, status: 'voicemail', recording_sid: req.body.RecordingSid, recording_url: req.body.RecordingUrl });
    svc.notifySlack(`:mailbox_with_mail: *New voicemail* from ${row.contact_name || prettyPhone(row.other_number)} on ${prettyPhone(row.our_number)}`);
  }
  const twiml = new VoiceResponse();
  twiml.hangup();
  sendTwiml(res, twiml);
});

router.post('/voice/voicemail-text', (req, res) => {
  const row = svc.getCall(Number(req.query.callId));
  if (row && req.body.TranscriptionText) {
    svc.updateCall(row.id, { summary: `Voicemail: ${req.body.TranscriptionText}` });
    svc.notifySlack(`:mailbox_with_mail: Voicemail from ${row.contact_name || prettyPhone(row.other_number)}: "${req.body.TranscriptionText}"`);
  }
  res.sendStatus(204);
});

router.post('/voice/practice', (req, res) => {
  const row = svc.getCall(Number(req.query.callId));
  if (!row) { const t = new VoiceResponse(); t.hangup(); return sendTwiml(res, t); }
  sendTwiml(res, practice.handle(row, String(req.query.step || 'start'), req.body));
});

// ---- AI calls -----------------------------------------------------------
router.post('/voice/ai-outbound', (req, res) => {
  const twiml = new VoiceResponse();
  const row = svc.getCall(Number(req.query.callId));
  const agent = row && get('SELECT * FROM ai_agents WHERE id = ?', row.ai_agent_id);
  if (!row || !agent) { twiml.hangup(); return sendTwiml(res, twiml); }
  sendTwiml(res, aiTwiml(twiml, agent, row));
});

// Twilio's answering machine detection: tell the live AI session when the voicemail beep sounds.
router.post('/voice/amd', (req, res) => {
  const session = liveSession(Number(req.query.callId));
  console.log(`[ai] call ${req.query.callId} answered by: ${req.body.AnsweredBy}`);
  if (session) session.onAnsweredBy(req.body.AnsweredBy);
  res.sendStatus(204);
});

// The AI session ended — hang up, or transfer to a person.
router.post('/voice/ai-done', (req, res) => {
  const twiml = new VoiceResponse();
  const row = svc.getCall(Number(req.query.callId));
  let handoff = {};
  try { handoff = JSON.parse(req.body.HandoffData || req.query.handoff || '{}'); } catch {}
  if (req.body.SessionStatus === 'failed') console.warn('[ai] session failed', req.body.ErrorCode, req.body.ErrorMessage);

  if (row && handoff.reason === 'transfer') {
    const agent = get('SELECT * FROM ai_agents WHERE id = ?', row.ai_agent_id);
    if (agent && agent.transfer_number) {
      twiml.dial({
        callerId: row.direction === 'inbound' ? row.other_number : row.our_number, answerOnBridge: true, timeout: 25,
        action: tw.url(`/twilio/voice/dial-done?callId=${row.id}&stage=transfer`),
      }).number(agent.transfer_number);
    } else {
      const num = svc.numberRow(row.our_number) || { inbound_mode: 'ring_all' };
      const targets = ringTargets(num);
      const plan = ringing.planLegs(targets, row.other_number);
      if (plan.length) { ringTeamTwiml(twiml, row, 'transfer'); startRinging(row, targets, plan); }
      else voicemailTwiml(twiml, row);
    }
    return sendTwiml(res, twiml);
  }
  twiml.hangup();
  sendTwiml(res, twiml);
});

// Click-to-call: the teammate answered their cell; now dial the other person.
router.post('/voice/bridge', (req, res) => {
  const twiml = new VoiceResponse();
  const row = svc.getCall(Number(req.query.callId));
  if (!row) { twiml.hangup(); return sendTwiml(res, twiml); }
  twiml.say({ voice: 'Polly.Joanna-Neural' }, `Connecting you to ${row.contact_name || 'your call'}.`);
  startTranscription(twiml, row.id, 'inbound'); // this call leg is the teammate's cell
  twiml.dial({
    callerId: row.our_number, answerOnBridge: true, timeout: 45,
    action: tw.url(`/twilio/voice/dial-done?callId=${row.id}&stage=outbound`),
    ...(config.recordCalls ? { record: 'record-from-answer-dual', recordingStatusCallback: tw.url('/twilio/voice/recording') } : {}),
  }).number(row.other_number);
  sendTwiml(res, twiml);
});

// ---- Call status + recordings -----------------------------------------
router.post('/voice/status', (req, res) => {
  const row = svc.callBySid(req.body.CallSid);
  if (row) {
    const status = req.body.CallStatus;
    const fields = {};
    const keep = ['missed', 'voicemail'].includes(row.status);
    if (!keep) fields.status = status;
    if (status === 'no-answer' && row.kind === 'ai') fields.outcome = row.outcome || 'No answer';
    if (status === 'busy' && row.kind === 'ai') fields.outcome = row.outcome || 'Busy';
    if (TERMINAL.includes(status)) {
      fields.ended_at = new Date().toISOString();
      if (req.body.CallDuration) fields.duration = Math.max(Number(req.body.CallDuration), row.duration || 0);
    }
    svc.updateCall(row.id, fields);
    // A new lead's first call ended without a person picking up: send the number's auto-reply.
    if (TERMINAL.includes(status) && row.new_lead) leads.handleCallEnded(svc.getCall(row.id));
  }
  res.sendStatus(204);
});

router.post('/voice/recording', (req, res) => {
  // Team calls are recorded on the teammate's leg, so the app passes which call it belongs to.
  const row = req.query.callId ? svc.getCall(Number(req.query.callId)) : svc.callBySid(req.body.CallSid);
  if (row && req.body.RecordingStatus === 'completed' && !row.voicemail) {
    svc.updateCall(row.id, { recording_sid: req.body.RecordingSid, recording_url: req.body.RecordingUrl });
  }
  res.sendStatus(204);
});

// ---- Texting --------------------------------------------------------
router.post('/sms/incoming', (req, res) => {
  const b = req.body;
  const media = [];
  for (let i = 0; i < Number(b.NumMedia || 0); i++) if (b[`MediaUrl${i}`]) media.push(b[`MediaUrl${i}`]);
  const { run } = require('../db');
  const r = run(
    `INSERT OR IGNORE INTO messages (sid, direction, our_number, other_number, body, media, status, is_read)
     VALUES (?, 'inbound', ?, ?, ?, ?, 'received', 0)`,
    b.MessageSid, e164(b.To), e164(b.From), b.Body || '', JSON.stringify(media),
  );
  if (r.changes) {
    const row = get('SELECT * FROM messages WHERE id = ?', Number(r.lastInsertRowid));
    broadcast('message', svc.decorateMessage(row));
    // First text from a new lead: alert the team and send the number's auto-reply (if turned on).
    leads.handleInbound({ ourNumber: row.our_number, phone: row.other_number, channel: 'text', messageId: row.id, body: row.body });
  }
  sendTwiml(res, new MessagingResponse());
});

router.post('/sms/status', (req, res) => {
  const { run } = require('../db');
  run('UPDATE messages SET status = ? WHERE sid = ?', req.body.MessageStatus || req.body.SmsStatus, req.body.MessageSid);
  const row = get('SELECT * FROM messages WHERE sid = ?', req.body.MessageSid);
  if (row) broadcast('message_status', { id: row.id, sid: row.sid, status: row.status, error: req.body.ErrorCode || null });
  res.sendStatus(204);
});

module.exports = router;
