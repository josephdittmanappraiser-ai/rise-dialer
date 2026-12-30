// Helpers for getting an outbound AI call through an automated phone menu (IVR):
// spotting recordings, turning claim numbers with letters into keypad digits, and
// saying long numbers clearly.
const KEYPAD = { ABC: 2, DEF: 3, GHI: 4, JKL: 5, MNO: 6, PQRS: 7, TUV: 8, WXYZ: 9 };
const LETTER = {};
for (const [letters, digit] of Object.entries(KEYPAD)) for (const l of letters) LETTER[l] = String(digit);
const WORDS = { A: 'Apple', B: 'Boy', C: 'Charlie', D: 'David', E: 'Edward', F: 'Frank', G: 'George', H: 'Henry', I: 'Ida', J: 'John', K: 'King', L: 'Lincoln', M: 'Mary', N: 'Nancy', O: 'Ocean', P: 'Paul', Q: 'Queen', R: 'Robert', S: 'Sam', T: 'Tom', U: 'Union', V: 'Victor', W: 'William', X: 'X-ray', Y: 'Young', Z: 'Zebra' };
const DIGITS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];

// "43-0T8K-743" -> "430885743" (letters become the key they are printed on)
const keypadDigits = (value) => String(value || '').toUpperCase().split('').map((c) => LETTER[c] || (/\d/.test(c) ? c : '')).join('');

// "43-0T8" -> "four, three, zero, T as in Tom, eight"
const sayCharacters = (value) => String(value || '').toUpperCase().split('')
  .map((c) => (/\d/.test(c) ? DIGITS[c] : WORDS[c] ? `${c} as in ${WORDS[c]}` : '')).filter(Boolean).join(', ');

// For a machine: no pauses and no "as in", or it stops listening partway through. "four three zero T eight ..."
const sayToMachine = (value) => String(value || '').toUpperCase().split('')
  .map((c) => (/\d/.test(c) ? DIGITS[c] : WORDS[c] ? c : '')).filter(Boolean).join(' ');

// Claim numbers written as "Claim number: 43-0T8K-743" / "claim # 0846718245" in the call's instructions.
function claimNumbers(context) {
  const found = [];
  const re = /\bclaim\s*(?:numbers?|nos?\.?|#)\s*(?:is|are)?\s*[:#-]?\s*([A-Z0-9][A-Z0-9-]{4,24})/gi;
  for (let m; (m = re.exec(context || ''));) {
    const v = m[1].replace(/-+$/, '');
    if (/\d{3}/.test(v) && !found.includes(v)) found.push(v);
  }
  return found.slice(0, 4);
}

// A live person usually offers help or gives a name; menus and hold messages do not.
const LIVE = /\b(how (can|may) i (help|assist)|how can we help|may i (help|have your)|what can i (do|help)|who am i speaking|thank(s| you) for holding|\w+ speaking\b|my name is|this is (?!a |an |the |not |for |your |our |being |to )\w+)/i;
const RECORDING = /\b(press|dial|enter|say) (or (press|say) )?(\d|one|two|three|four|five|six|seven|eight|nine|zero|star|pound)\b|\b(para|oprima|marque) |thank you for calling|call (may|will) be (recorded|monitored)|(recorded|monitored) (for|or) |menu|options have|using your (telephone |phone )?keypad|enter your|say or enter|in a few words|you can say|please (hold|remain|stay|continue to hold)|stay on the line|(representatives|agents|associates|specialists) are|next available|wait time|calls? will be answered|visit (us|our)|\.com\b|hours (of operation|are)|if (this is an emergency|you know (your party|the extension))|automated|virtual assistant|i (didn't|did not) (get|catch|understand)|that('s| is) not a valid/i;
const VOICEMAIL = /voice ?mail|leave (a|your|me a) (\w+ )?message|after the (tone|beep)|at the tone|mailbox/i;

// Wording only a machine uses. Once a person is on the line, only this puts us back in a menu
// (for example after they transfer the call).
const MACHINE = /\bpress (\d|one|two|three|four|five|six|seven|eight|nine|zero|star|pound)\b|next available|(representatives|agents|associates|specialists) are (currently |still )?(busy|assisting|helping|unavailable)|answered in the order|call (may|will) be (recorded|monitored)|estimated wait|continue to hold/i;
const HELLO = /^\W*(hello|hi|hey)( there)?\W*$/i;

const soundsVoicemail = (t) => VOICEMAIL.test(t || '');
const soundsLive = (t) => (HELLO.test(t || '') || LIVE.test(t || '')) && !/\bpress\b|virtual assistant|automated/i.test(t || '');
const soundsRecorded = (t) => RECORDING.test(t || '') && !soundsVoicemail(t);

// The recording wants something from us right now (a key, a number, a few words).
const ASKS = /\b(press|enter|say|dial|key in|tell me|speak)\b|why (are you|you are|you're) calling|how can i help|what (is|are) (your|you)|\?\s*$/i;
const asksForInput = (t) => ASKS.test(t || '');
const soundsMachine = (t) => MACHINE.test(t || '') && !soundsVoicemail(t);

module.exports = { keypadDigits, sayCharacters, sayToMachine, claimNumbers, soundsLive, soundsRecorded, soundsMachine, asksForInput, soundsVoicemail };
