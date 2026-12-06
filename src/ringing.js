// Team ringing. The caller waits in a queue hearing ringing, and every phone that should ring
// (each teammate's browser app, their cell, extra numbers) gets its OWN call. A cell's
// voicemail answering, a busy phone, or someone declining only ends that one call; the others
// keep ringing. The first person to take it (answer in the app, or press 1 on a cell) is
// connected and every other phone stops ringing.
const { all, get, run } = require('./db');
const tw = require('./twilio');
const svc = require('./services');
const { e164 } = require('./util');
const events = require('./events');

const MAX_LEGS = 10;
const ACTIVE = ['queued', 'initiated', 'ringing', 'in-progress', 'answered'];

const queueName = (callId) => `rise-call-${callId}`;
const legsFor = (callId) => all('SELECT * FROM call_legs WHERE call_id = ? ORDER BY id', callId);
const getLeg = (legId) => get('SELECT * FROM call_legs WHERE id = ?', Number(legId));

// Every phone that should ring for these targets (see ringTargets in routes/twilio.js).
// Cells are dialed first: Twilio starts about one new call per second on a standard account,
// and a cell takes several seconds to start ringing, while the browser app rings instantly.
// Browser apps are only rung for teammates who have Rise Dialer open right now.
function planLegs(targets, callerNumber) {
  const legs = [];
  const apps = [];
  const seen = new Set();
  const caller = e164(callerNumber);
  const addPhone = (num, userId, kind) => {
    const n = e164(num);
    // Never ring the phone that is calling us (it's busy — its voicemail would just pick up).
    if (!n || n === caller || seen.has(n) || legs.length >= MAX_LEGS) return;
    seen.add(n);
    legs.push({ target: n, userId, kind });
  };
  for (const u of targets.users) {
    if (legs.length >= MAX_LEGS) break;
    const hasApp = Boolean(u.email && u.password_hash);
    if (hasApp && module.exports.isOnline(u.id)) apps.push({ target: `client:${u.identity}`, userId: u.id, kind: 'app' });
    // Teammates with no login have no app, so their cell always rings.
    if ((targets.ringCells || u.ring_cell || !hasApp) && u.cell_phone) addPhone(u.cell_phone, u.id, 'cell');
  }
  for (const n of targets.extra) addPhone(n, null, 'extra');
  // The number's "ring first" phone goes to the front of the line.
  const first = e164(targets.ringFirst || '');
  const ordered = first ? [...legs.filter((l) => l.target === first), ...legs.filter((l) => l.target !== first)] : legs;
  return [...ordered, ...apps].slice(0, MAX_LEGS);
}

// Place one call per phone. Runs right after the caller is put in the queue.
async function ringTeam(row, targets, plan = planLegs(targets, row.other_number)) {
  await Promise.allSettled(plan.map(async (p) => {
    const r = run('INSERT INTO call_legs (call_id, user_id, target, kind) VALUES (?, ?, ?, ?)', row.id, p.userId || null, p.target, p.kind);
    const legId = Number(r.lastInsertRowid);
    const q = `callId=${row.id}&legId=${legId}${p.userId ? `&userId=${p.userId}` : ''}`;
    try {
      const call = await tw.placeLeg({
        from: row.our_number, // cells see the business number; the prompt says who is calling
        to: p.target,
        url: tw.url(p.kind === 'app' ? `/twilio/voice/accept?${q}` : `/twilio/voice/screen?${q}`),
        statusCallback: tw.url(`/twilio/voice/leg-done?${q}`),
      });
      run('UPDATE call_legs SET sid = ?, status = ? WHERE id = ?', call.sid, call.status || 'queued', legId);
      console.log(`[ring] call ${row.id} → ${p.target} (${p.kind}) leg ${legId} placed`);
    } catch (e) {
      console.warn('[ring] could not ring', p.target, e.message);
      run("UPDATE call_legs SET status = 'failed' WHERE id = ?", legId);
    }
  }));
  return legsFor(row.id);
}

// The first leg to take the call wins. Fails if someone else already took it,
// or the caller already moved on (to voicemail / the AI / hung up).
function takeCall(callId, legId) {
  return run('UPDATE calls SET taken_leg = ? WHERE id = ? AND taken_leg IS NULL', String(legId), Number(callId)).changes === 1;
}

// Nobody took it: block late takers and stop every phone still ringing.
async function giveUp(callId) {
  run("UPDATE calls SET taken_leg = 'none' WHERE id = ? AND taken_leg IS NULL", Number(callId));
  await stopOtherLegs(callId, null);
}

async function stopOtherLegs(callId, keepLegId) {
  const legs = legsFor(Number(callId)).filter((l) => l.id !== Number(keepLegId) && ACTIVE.includes(l.status));
  for (const l of legs) run("UPDATE call_legs SET status = 'canceled' WHERE id = ?", l.id);
  await Promise.allSettled(legs.map((l) => tw.endCall(l.sid)));
}

function setLegStatus(legId, status, duration) {
  if (!legId || !status) return;
  run('UPDATE call_legs SET status = ? WHERE id = ?', status, Number(legId));
  const l = getLeg(legId);
  if (l) {
    // How long after dialing: a cell "answered" within ~2 s was sent straight to voicemail
    // (busy, Silence Unknown Callers, Do Not Disturb), not picked up by a person.
    const secs = Math.round((Date.now() - Date.parse(String(l.created_at).replace(' ', 'T') + 'Z')) / 1000);
    console.log(`[ring] call ${l.call_id} → ${l.target} (${l.kind}) ${status} after ${secs}s${duration ? `, lasted ${duration}s` : ''}`);
  }
}

// Every phone has finished ringing without anyone taking the call.
function allLegsDone(callId) {
  const legs = legsFor(Number(callId));
  return legs.every((l) => !ACTIVE.includes(l.status)); // no phones at all counts as done
}

module.exports = {
  queueName, planLegs, ringTeam, takeCall, giveUp, stopOtherLegs, setLegStatus, allLegsDone, legsFor, getLeg, MAX_LEGS,
  ringSeconds: 30,
  startDelayMs: 0, // start dialing right away; nobody can answer before the caller is on hold
  isOnline: (userId) => events.isOnline(userId),
};
