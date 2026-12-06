// Forwarded (tracking-number) calls: once the call ends, save the final transcript,
// have Claude write a summary, and post it to Slack.
const svc = require('./services');
const { summarizeCall } = require('./ai/agent');
const { prettyPhone } = require('./util');

const finishing = new Set();

async function finishForwardedCall(callId) {
  if (finishing.has(callId)) return null;
  finishing.add(callId);
  try {
    const row = svc.getCall(callId);
    // Only calls that a person actually took. Missed calls go to voicemail, and calls the
    // AI backup answered keep the AI's own transcript.
    if (!row || row.kind !== 'forward' || row.voicemail || ['missed', 'voicemail'].includes(row.status)) return null;
    const transcript = svc.transcriptFor(callId);
    if (!transcript.length) return null;
    svc.updateCall(callId, { transcript: JSON.stringify(transcript) });

    const s = await summarizeCall(transcript, row);
    if (!s) return null;
    const summary = [s.summary, s.follow_up ? `Follow-up: ${s.follow_up}` : ''].filter(Boolean).join('\n');
    const done = svc.updateCall(callId, { summary, outcome: row.outcome || s.outcome || null });
    const who = done.contact_name || prettyPhone(done.other_number);
    const via = done.tracking_source ? `${done.tracking_source} (${prettyPhone(done.our_number)})` : prettyPhone(done.our_number);
    svc.notifySlack(`:telephone_receiver: *Call from ${who}* via ${via} → ${prettyPhone(done.forwarded_to)} — ${done.outcome || ''}\n${summary}`);
    return done;
  } finally {
    setTimeout(() => finishing.delete(callId), 60e3);
  }
}

// Twilio says "stopped" when the call ends; give the last sentence a moment to land first.
function scheduleFinish(callId) {
  setTimeout(() => finishForwardedCall(callId).catch((e) => console.warn('[tracking]', e.message)), module.exports.finishDelayMs);
}

module.exports = { finishForwardedCall, scheduleFinish, finishDelayMs: 3000 };
