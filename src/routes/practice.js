// A pretend insurance company phone line, for checking that the AI can get through a phone menu.
// When an AI call dials one of OUR OWN numbers it reaches this instead of ringing anyone:
// menu → claim number on the keypad → menu → hold → a "representative" who answers questions.
// If the call's instructions mention "Practice Voice Menu" it plays a harder line instead: a voice
// menu that asks what you want, rejects the keypad entry, and makes you say the claim number.
// It is a real phone call, so the key presses travel the real phone network.
const tw = require('../twilio');
const { all, get, run } = require('../db');
const { keypadDigits, claimNumbers } = require('../ai/phone-menu');

const { VoiceResponse } = tw.twilio.twiml;
const BOT = { voice: 'Polly.Matthew-Neural' };
const REP = { voice: 'Polly.Joanna-Neural' };
const step = (id, name) => tw.url(`/twilio/voice/practice?callId=${id}&step=${name}`);

// The AI call that is dialing this number right now, if any.
function practiceCallFor(from, to) {
  if (!get('SELECT id FROM phone_numbers WHERE number = ?', from)) return null;
  const row = all("SELECT * FROM calls WHERE direction = 'outbound' AND kind = 'ai' AND our_number = ? AND other_number = ? AND ended_at IS NULL ORDER BY id DESC LIMIT 1", from, to)[0];
  return row || null;
}

function log(row, line) {
  const { notes } = get('SELECT notes FROM calls WHERE id = ?', row.id);
  run('UPDATE calls SET notes = ? WHERE id = ?', `${notes ? `${notes}\n` : ''}Practice line: ${line}`, row.id);
}

const MENUS = {
  start: {
    say: 'Thank you for calling Practice Mutual Insurance. Your call may be recorded for quality and training. Para español, oprima el nueve. To report a new claim, press 1. If you are calling about an existing claim, press 2. For billing or to make a payment, press 3.',
    want: '2', next: 'claim', gather: { numDigits: 1, timeout: 7 },
  },
  claim: {
    say: 'Please enter your claim number using your telephone keypad. If your claim number has letters, press the key with that letter. When you are finished, press pound.',
    next: 'found', gather: { finishOnKey: '#', timeout: 7 },
  },
  found: {
    say: 'Thank you. I found your claim. To hear your payment history, press 1. To upload documents, press 2. To speak with a claims representative, press 0.',
    want: '0', next: 'hold', gather: { numDigits: 1, timeout: 7 },
  },
};

function playMenu(row, name, prefix = '') {
  const m = MENUS[name];
  const twiml = new VoiceResponse();
  const g = twiml.gather({ input: 'dtmf', ...m.gather, action: step(row.id, `${name}-keys`), method: 'POST', actionOnEmptyResult: true });
  g.say(BOT, prefix + m.say);
  return twiml;
}

function listen(row, line, next) {
  const twiml = new VoiceResponse();
  const g = twiml.gather({ input: 'speech', speechTimeout: 2, bargeIn: false, timeout: 12, action: step(row.id, next), method: 'POST', actionOnEmptyResult: true });
  const say = g.say(REP);
  line.split('<break/>').forEach((part, i) => { if (i) say.break({ time: '900ms' }); say.s(part.trim()); });
  return twiml;
}

// Turn what the phone company heard back into characters: "four three zero T as in Tom" -> 430T
const WORD_DIGITS = { zero: 0, oh: 0, one: 1, two: 2, to: 2, three: 3, four: 4, for: 4, five: 5, six: 6, seven: 7, eight: 8, ate: 8, nine: 9, tee: 't', tea: 't', kay: 'k' };
function heardNumber(speech) {
  return String(speech || '').toLowerCase().replace(/\bas in \w+/g, '').replace(/[^a-z0-9 ]/g, ' ').split(/\s+/)
    .map((w) => (w in WORD_DIGITS ? WORD_DIGITS[w] : /^\d+$|^[a-z]$|^(?=.*\d)[a-z0-9]+$/.test(w) ? w : '')).join('').toUpperCase();
}

function voiceMenu(row, name, line, input = 'dtmf speech') {
  const twiml = new VoiceResponse();
  const g = twiml.gather({ input, speechTimeout: 2, bargeIn: input !== 'speech', timeout: 8, finishOnKey: '#', action: step(row.id, name), method: 'POST', actionOnEmptyResult: true });
  g.say(BOT, line);
  return twiml;
}

function handleVoice(row, name, body) {
  const said = String(body.SpeechResult || '');
  const keys = String(body.Digits || '');
  const tries = ((get('SELECT notes FROM calls WHERE id = ?', row.id).notes || '').match(/WRONG/g) || []).length;
  if (tries >= 4) { const t = new VoiceResponse(); t.say(BOT, 'We are unable to process your request. Goodbye.'); t.hangup(); return t; }
  if (name === 'voice-start') return voiceMenu(row, 'voice-why', 'Thank you for calling Practice Mutual Insurance. Calls may be recorded. In a few words, please tell me why you are calling today.', 'speech');
  if (name === 'voice-why') {
    const good = /claim|status|representative|agent/i.test(said) && said.split(/\s+/).length <= 10;
    log(row, `reason it gave: "${said || 'nothing'}" ${good ? '(correct)' : '(WRONG, wanted a few words about a claim)'}`);
    if (!good) return voiceMenu(row, 'voice-why', "I'm sorry, I didn't get that. In a few words, tell me why you are calling. For example, you can say, claim status.", 'speech');
    return voiceMenu(row, 'voice-claim', 'Okay, claim status. Please say or enter your claim number.');
  }
  // voice-claim: the keypad never works here, on purpose. Only the spoken number does.
  const want = claimNumbers(row.ai_context).map((c) => c.replace(/-/g, '').toUpperCase());
  const good = want.includes(heardNumber(said));
  log(row, keys ? `keypad claim entry "${keys}" ${claimNumbers(row.ai_context).map(keypadDigits).includes(keys) ? '(right keys; refused on purpose)' : '(WRONG)'}` : `spoken claim number heard as "${said || 'nothing'}" ${good ? '(correct)' : '(WRONG)'}`);
  if (keys === '0' || /representative|agent|person/i.test(said)) { log(row, 'gave up on the claim number and asked for a person'); return handle(row, 'hold', {}); }
  if (!good) return voiceMenu(row, 'voice-claim', 'I was not able to locate that claim number. Please say your claim number.');
  return handle(row, 'hold', {});
}

function handle(row, name, body) {
  if (name === 'start' && /practice voice menu/i.test(row.ai_context || '')) return handleVoice(row, 'voice-start', body);
  if (name.startsWith('voice-')) return handleVoice(row, name, body);
  const menu = name.endsWith('-keys') && MENUS[name.slice(0, -5)];
  if (menu) {
    const key = name.slice(0, -5);
    const pressed = String(body.Digits || '');
    const wants = menu.want ? [menu.want] : claimNumbers(row.ai_context).map(keypadDigits);
    const good = wants.includes(pressed);
    log(row, `${key} menu got "${pressed || 'nothing'}" ${good ? '(correct)' : `(WRONG, wanted ${wants.join(' or ') || 'a claim number in the instructions'})`}`);
    if (good) return handle(row, menu.next, {});
    const { notes } = get('SELECT notes FROM calls WHERE id = ?', row.id);
    if ((notes.match(/WRONG/g) || []).length >= 4) {
      const twiml = new VoiceResponse();
      twiml.say(BOT, 'We are unable to process your request. Goodbye.'); twiml.hangup();
      return twiml;
    }
    return playMenu(row, key, key === 'claim' ? "I'm sorry, I was not able to find that claim number. " : "I'm sorry, that is not a valid option. ");
  }
  if (MENUS[name]) return playMenu(row, name);
  switch (name) {
    case 'hold': {
      const twiml = new VoiceResponse();
      twiml.say(BOT, 'All of our representatives are assisting other customers. Please stay on the line and your call will be answered by the next available representative.');
      twiml.pause({ length: 12 });
      twiml.say(BOT, 'Did you know you can check your claim online? Please continue to hold.');
      twiml.pause({ length: 8 });
      twiml.redirect({ method: 'POST' }, step(row.id, 'rep'));
      return twiml;
    }
    case 'rep': return listen(row, 'Claims, this is Maria. How can I help you?', 'rep-claim');
    case 'rep-claim': log(row, `the representative heard: ${body.SpeechResult || 'nothing'}`);
      return listen(row, 'Sure. Can you read me that claim number, please?', 'rep-who');
    case 'rep-who': log(row, `claim number spoken as: ${body.SpeechResult || 'nothing'}`);
      return listen(row, 'Thank you, I have it up. And who am I speaking with, and what is your relation to the claim?', 'rep-answer');
    case 'rep-answer': log(row, `who it said it was: ${body.SpeechResult || 'nothing'}`);
      return listen(row, 'Okay. Yes, we did receive the appraisal demand. Let me see. <break/> It looks like an appraiser was assigned yesterday. His name is John Sample, and his phone number is 5 5 5, 0 1 0, 0 1 9 9. Anything else?', 'rep-more');
    case 'rep-more': log(row, `then said: ${body.SpeechResult || 'nothing'}`);
      return listen(row, "I don't have anything beyond that in the file. Is there anything else I can help you with?", 'bye');
    default: {
      log(row, 'reached the end (PASSED)');
      const twiml = new VoiceResponse();
      twiml.say(REP, 'Thank you for calling. Goodbye.'); twiml.hangup();
      return twiml;
    }
  }
}

module.exports = { practiceCallFor, handle, heardNumber };
