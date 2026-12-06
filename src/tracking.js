// Calls a person handled (team calls in the app or on a cell, forwarded calls, browser and
// "Ring my cell" calls): once the call ends, save the final transcript, have Claude write
// a summary, and post it to Slack.
const svc = require('./services');
const { summarizeCall } = require('./ai/agent');
const { prettyPhone } = require('./util');

const finishing = new Set();

async function finishTranscribedCall(callId) {
  if (finishing.has(callId)) return null;
  finishing.add(callId);
  try {
    const row = svc.getCall(callId);
    // Only calls that a person actually took. Missed calls go to voicemail, and calls the
    // AI backup answered keep the AI's own transcript.
    const NOT_TAKEN = ['missed', 'voicemail', 'no-answer', 'busy', 'failed', 'canceled'];
    if (!row || !['forward', 'human', 'click_to_call'].includes(row.kind) || row.voicemail || NOT_TAKEN.includes(row.status)) return null;
    const transcript = svc.transcriptFor(callId);
    if (!transcript.length) return null;
    svc.updateCall(callId, { transcript: JSON.stringify(transcript) });

    const s = await summarizeCall(transcript, row);
    if (!s) return null;
    const summary = [s.summary, s.follow_up ? `Follow-up: ${s.follow_up}` : ''].filter(Boolean).join('\n');
    const done = svc.updateCall(callId, { summary, outcome: row.outcome || s.outcome || null });
    const who = done.contact_name || prettyPhone(done.other_number);
    const via = done.tracking_source ? `${done.tracking_source} (${prettyPhone(done.our_number)})` : prettyPhone(done.our_number);
    const by = done.user_name || (done.forwarded_to ? prettyPhone(done.forwarded_to) : 'the team');
    const head = done.direction === 'inbound' ? `Call from ${who}* via ${via} → ${by}` : `${by} called ${who}* from ${prettyPhone(done.our_number)}`;
    svc.notifySlack(`:telephone_receiver: *${head} — ${done.outcome || ''}\n${summary}`);
    return done;
  } finally {
    setTimeout(() => finishing.delete(callId), 60e3);
  }
}

// Twilio says "stopped" when the call ends; give the last sentence a moment to land first.
function scheduleFinish(callId) {
  setTimeout(() => finishTranscribedCall(callId).catch((e) => console.warn('[tracking]', e.message)), module.exports.finishDelayMs);
}

module.exports = { finishTranscribedCall, scheduleFinish, finishDelayMs: 3000 };
