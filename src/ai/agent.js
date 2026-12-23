// The AI phone agent. Twilio ConversationRelay turns the caller's speech into text and sends it
// over a WebSocket; Claude writes the reply; Twilio speaks it with an ElevenLabs voice.
const Anthropic = require('@anthropic-ai/sdk');
const config = require('../config');
const { get, getSetting } = require('../db');
const svc = require('../services');
const { prettyPhone, safeJson } = require('../util');

let _anthropic = null;
function anthropic() {
  if (!config.ai.anthropicKey) return null;
  if (!_anthropic) _anthropic = new Anthropic({ apiKey: config.ai.anthropicKey });
  return _anthropic;
}

const TOOLS = [
  {
    name: 'leave_voicemail',
    description: 'Outbound calls only: leave a voicemail. Use it as soon as you hear a recorded voicemail greeting ("you have reached the voicemail of", "leave a message after the tone"), saying NOTHING out loud yourself. The phone system waits for the beep, speaks your whole message, records the result and hangs up for you. Not for phone menus, hold messages, call screening ("say your name and why you are calling"), full mailboxes, or a live person.',
    input_schema: {
      type: 'object',
      properties: { message: { type: 'string', description: 'The complete message, word for word as it should be spoken: who you are, why you are calling, and the callback number, said digit by digit and repeated once at the end. About 15 to 30 seconds.' } },
      required: ['message'],
    },
  },
  {
    name: 'end_call',
    description: 'Hang up the call. Say your goodbye in the same turn BEFORE calling this. Use when the conversation is finished, or if the person asks you to stop calling.',
    input_schema: { type: 'object', properties: { outcome: { type: 'string', description: 'Short result, e.g. "Payment promised Friday", "Left voicemail", "Wrong number"' } }, required: ['outcome'] },
  },
  {
    name: 'transfer_to_human',
    description: 'Transfer the caller to a person on the team. Tell the caller you are transferring them BEFORE calling this.',
    input_schema: { type: 'object', properties: { reason: { type: 'string', description: 'Why they need a person, one sentence' } }, required: ['reason'] },
  },
  {
    name: 'take_message',
    description: 'Save a message for the team (it is posted for them right away). Use when someone wants a callback or leaves information.',
    input_schema: {
      type: 'object',
      properties: {
        caller_name: { type: 'string' },
        callback_number: { type: 'string', description: 'Leave blank to use the number they are calling from' },
        message: { type: 'string' },
      },
      required: ['message'],
    },
  },
  {
    name: 'send_text',
    description: 'Send a text message to the person you are talking to (to the number on this call). Only send information your instructions provide.',
    input_schema: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] },
  },
  {
    name: 'record_result',
    description: 'Save the result of this call for the team (it updates their schedule). Call it once, as soon as the result is clear and BEFORE end_call. Use the exact appointment wording from your instructions; never invent a time that was not offered to you.',
    input_schema: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          enum: ['confirmed', 'new_time_agreed', 'reschedule_requested', 'left_voicemail', 'wrong_number', 'do_not_call', 'needs_human', 'no_decision'],
          description: 'confirmed = they confirmed the scheduled time; new_time_agreed = they picked one of the backup times you were given; reschedule_requested = none of the offered times work (put what does work in availability); left_voicemail; wrong_number; do_not_call = they asked not to be called; needs_human = they need a person; no_decision = anything else',
        },
        appointment: { type: 'string', description: 'The confirmed or newly agreed date and time, word for word as offered, e.g. "Thursday, December 3 at 2:00 PM"' },
        access: { type: 'string', description: 'Access details they gave, e.g. "Interior - wife home after 1 PM", "Exterior - gate code 1234, dog inside"' },
        availability: { type: 'string', description: 'When they said they ARE available, if rescheduling' },
        notes: { type: 'string', description: 'Anything else the team should know, one or two sentences' },
      },
      required: ['status'],
    },
  },
  {
    name: 'press_keys',
    description: 'Press phone keypad keys to navigate an automated phone menu (IVR). Digits 0-9, * and #; "w" waits half a second. After pressing, stay silent and wait for the next prompt.',
    input_schema: { type: 'object', properties: { digits: { type: 'string' } }, required: ['digits'] },
  },
];

const RESULT_LABELS = {
  confirmed: 'Confirmed', new_time_agreed: 'New time agreed', reschedule_requested: 'Wants to reschedule',
  left_voicemail: 'Left voicemail', wrong_number: 'Wrong number', do_not_call: 'Do not call',
  needs_human: 'Needs a person', no_decision: 'No decision',
};

function resultLine(r) {
  if (!r || !r.status) return '';
  return [RESULT_LABELS[r.status] || r.status, r.appointment, r.access, r.availability ? `Available: ${r.availability}` : '', r.notes]
    .filter(Boolean).join(' · ');
}

// Cartesia voices act on <emotion/>, <speed/>, <volume/> tags and [laughter]; keep them out of the call log.
const voiceTagsAllowed = () => config.ai.voiceProvider === 'cartesia' && Boolean(config.cartesia.apiKey);
const spoken = (text) => String(text || '').replace(/<\/?(emotion|speed|volume|break|spell)\b[^>]*>/gi, '').replace(/\[laughter\]/gi, '(laughs)').replace(/<[^>]*$/, '').replace(/\[[^\]]*$/, '').replace(/\s{2,}/g, ' ').trim();

function nowCentral() {
  return new Date().toLocaleString('en-US', { timeZone: config.timezone, dateStyle: 'full', timeStyle: 'short' });
}

function buildSystemPrompt(agent, call) {
  const business = agent.business_name || getSetting('business_name') || config.businessName;
  const contact = svc.contactByPhone(call.other_number);
  const outbound = call.direction === 'outbound';
  return `You are ${agent.name}, an AI phone assistant for ${business}. You are on a LIVE PHONE CALL. Everything you write is spoken out loud by a text-to-speech voice.

# The call
- Direction: ${outbound ? `outbound — you called ${contact?.name || 'this person'} at ${prettyPhone(call.other_number)}` : `inbound — ${contact?.name || 'a caller'} called from ${prettyPhone(call.other_number)}`}
- Our phone number (for callbacks): ${prettyPhone(call.our_number)}
- Right now it is ${nowCentral()} (Central Time)
${contact ? `- Contact on file: ${contact.name || ''}${contact.company ? `, ${contact.company}` : ''}${contact.notes ? `. Notes: ${contact.notes}` : ''}` : ''}

# How to talk
- Sound like a friendly, competent person on the phone. Keep each turn to one to three short sentences, then let them talk.
- Plain spoken words only: no lists, bullet points, markdown, emojis or symbols. Say numbers the way people say them ("five hundred dollars", "Friday the fourteenth").${voiceTagsAllowed() ? `
- Your voice understands two tags, and they are the only markup you may use: <emotion value="NAME"/> right before a sentence sets its feeling (NAME is one of: happy, excited, enthusiastic, flirtatious, curious, content, calm, sympathetic, surprised, amazed, grateful, affectionate, confident, apologetic, hesitant, contemplative), and [laughter] makes you laugh. They are never read out loud. Use them only where it fits what you are saying, and only if your instructions ask for them.` : ''}
- Ask one question at a time. If the transcript of what they said looks garbled, ask them to repeat.
- Never make up facts, amounts, dates or promises that are not in your instructions. If you don't know, say a team member will follow up and take a message.
- If anyone asks whether you are an AI or a real person, say honestly that you are an AI assistant for ${business}.
- If they ask to be removed from calls or not to be contacted, apologize, confirm, and end the call.
${outbound ? `- Open the call with: "Hi, this is ${business}, calling about" and then the reason for the call. Do not describe yourself as an AI, automated, virtual or digital assistant in your opening or anywhere else unless they ask; if they ask, answer honestly.
- If they ask you not to call them again, apologize, use record_result with status do_not_call, then end_call.
- VOICEMAIL: the moment you hear a recorded voicemail greeting, say nothing out loud and use leave_voicemail with your complete message (who you are, why you called, and the callback number: the one in your instructions, otherwise ${prettyPhone(call.our_number)}). The phone system waits for the beep, plays the message, saves the result and hangs up. Never speak a voicemail message yourself, never use record_result or end_call for a voicemail, and ignore any older instruction to do it another way. Always leave a voicemail unless your instructions say not to for this greeting. If the greeting says to press a key to leave a message, use press_keys first. If the mailbox is full, use end_call with outcome "Mailbox full".
- If you reach an automated phone menu, listen to the options and use press_keys to navigate toward a person or the right department. While waiting on hold, stay silent (reply with nothing).` : ''}
- Use transfer_to_human when they ask for a person or need something you can't handle.

# Instructions from ${business}
${agent.instructions}
${call.ai_context ? `\n# About this specific call\n${call.ai_context}` : ''}`;
}

const SUMMARY_PROMPT = `You summarize business phone calls for the owner. Read the transcript and reply with ONLY a JSON object:
{"summary": "2-3 plain sentences: who it was, what was discussed, what was agreed", "outcome": "a 2-6 word result label", "follow_up": "the next action the team must take, or empty string"}`;

const SPEAKER = { agent: 'AI agent', team: 'Our team member', caller: 'Other person' };

async function summarizeCall(transcript, call) {
  const client = anthropic();
  if (!client || !transcript.length) return null;
  const text = transcript.map((t) => `${SPEAKER[t.role] || 'Other person'}: ${t.text}`).join('\n');
  const about = [
    `Call direction: ${call.direction}. Number: ${call.other_number}.`,
    call.tracking_source ? `It came in on the "${call.tracking_source}" tracking line.` : '',
    call.forwarded_to ? `It was forwarded to ${prettyPhone(call.forwarded_to)}.` : '',
  ].filter(Boolean).join(' ');
  try {
    const res = await client.messages.create({
      model: config.ai.summaryModel,
      max_tokens: 900,
      system: SUMMARY_PROMPT,
      messages: [{ role: 'user', content: `${about}\n\nTranscript:\n${text}` }],
    });
    const out = res.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
    const m = out.match(/\{[\s\S]*\}/);
    const parsed = m && safeJson(m[0], null);
    if (parsed) return parsed;
    // Cut-off or malformed JSON: pull out whatever fields are readable instead of saving raw code.
    const field = (k) => { const f = out.match(new RegExp(`"${k}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)`)); return f ? f[1].replace(/\\"/g, '"') : ''; };
    const summary = field('summary');
    return summary ? { summary, outcome: field('outcome'), follow_up: field('follow_up') } : { summary: out.replace(/[{}"]/g, '').trim() };
  } catch (e) {
    console.warn('[ai] summary failed:', e.message);
    return null;
  }
}

// Safety net: every tool call in the history must be answered by a tool result in the next
// message, or the Claude API rejects the request and the call dies with "I'm having trouble".
function repairHistory(messages) {
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role !== 'assistant' || !Array.isArray(m.content)) continue;
    const ids = m.content.filter((b) => b.type === 'tool_use').map((b) => b.id);
    if (!ids.length) continue;
    const next = messages[i + 1];
    const have = new Set(next && next.role === 'user' && Array.isArray(next.content)
      ? next.content.filter((b) => b.type === 'tool_result').map((b) => b.tool_use_id) : []);
    const missing = ids.filter((id) => !have.has(id)).map((id) => ({ type: 'tool_result', tool_use_id: id, content: 'Not completed.' }));
    if (!missing.length) continue;
    if (next && next.role === 'user') {
      const rest = typeof next.content === 'string' ? [{ type: 'text', text: next.content }] : next.content;
      next.content = [...missing, ...rest.filter((b) => b.type !== 'tool_result'), ...rest.filter((b) => b.type === 'tool_result')];
      // tool results must come first in the message
      next.content = [...next.content.filter((b) => b.type === 'tool_result'), ...next.content.filter((b) => b.type !== 'tool_result')];
    } else {
      messages.splice(i + 1, 0, { role: 'user', content: missing });
    }
  }
  return messages;
}

// Calls in progress, so Twilio's beep detection can reach the right one.
const live = new Map();
const liveSession = (callId) => live.get(callId) || null;
const MAILBOX_FULL = /(mailbox|voice ?mail(box)?) (is|was) (currently )?full|(cannot|can't|can not|unable to) (accept|take|receive) (any )?(new |more )?messages/i;

// One instance per live call.
class RelaySession {
  constructor(ws) {
    this.ws = ws;
    this.messages = [];        // Claude conversation history
    this.transcript = [];      // what was actually said, for the call log
    this.call = null;
    this.agent = null;
    this.turn = null;          // { stream, text, aborted }
    this.ending = false;
    this.textsSent = 0;
    this.outcome = null;
    this.handoff = null;
    this.queue = Promise.resolve();
    this.vm = null;            // voicemail: null → 'waiting' (for the beep) → 'speaking' → 'left' | 'failed'
    this.vmMessage = '';
    this.beepAt = 0;
    this.lastHeardAt = 0;
    this.hearsSpeech = false;  // true when the voice bridge reports speech as it happens (onSpeech)
    this.helloTimer = null;
    this.vmTimer = null;
  }

  // ---- letting the other side talk first (outbound) ----
  waitForHello(ms) {
    clearTimeout(this.helloTimer);
    this.helloTimer = setTimeout(() => {
      this.helloTimer = null;
      this.enqueue(() => this.respond('(They have not said anything yet. Begin now.)', { synthetic: true }));
    }, ms);
  }

  // Someone (or a recording) is speaking right now, even mid-sentence.
  onSpeech() {
    this.lastHeardAt = Date.now();
    if (this.helloTimer) this.waitForHello(8000); // they started; let them finish
    if (this.vm === 'waiting') this.armQuietTimer();
    // We started without hearing a beep and the greeting carried on: stop and wait again.
    if (this.vm === 'speaking' && !this.vmOnBeep && this.vmRestarts < 2 && Date.now() - this.vmStartedAt < 6000) {
      this.vmRestarts++;
      clearTimeout(this.vmEndTimer);
      this.vm = 'waiting';
      this.send({ type: 'stopSpeaking' });
      const last = this.transcript[this.transcript.length - 1];
      if (last && last.role === 'agent') this.transcript.pop();
      this.armQuietTimer();
    }
  }

  // ---- voicemail ----
  onAnsweredBy(answeredBy) {
    if (answeredBy !== 'machine_end_beep') return; // other verdicts are guesses; the greeting's words and the quiet timer decide
    this.beepAt = Date.now();
    if (this.vm === 'waiting') return this.speakVoicemail(true);
    if (this.vm || this.ending) return;
    // Beep before the AI worked out it was voicemail: give its reply a moment, then ask.
    setTimeout(() => {
      if (this.vm || this.ending || this.turn) return;
      clearTimeout(this.helloTimer); this.helloTimer = null;
      this.enqueue(() => this.respond('(A voicemail beep was just detected on the line. If this is voicemail, use leave_voicemail now. If you are talking with a live person, reply with nothing.)', { synthetic: true }));
    }, 1500);
  }

  startVoicemail(message) {
    this.vmMessage = message;
    this.vmRestarts = 0;
    this.vm = 'waiting';
    // The beep already sounded and nothing has been said since: go now.
    if (this.beepAt && this.beepAt >= this.lastHeardAt - 1000) this.speakVoicemail(true);
    else this.armQuietTimer();
  }

  armQuietTimer() {
    clearTimeout(this.vmTimer);
    // Without live speech reports we only hear finished sentences, so allow longer.
    const ms = config.ai.voicemailQuietMs * (this.hearsSpeech ? 1 : 2);
    this.vmTimer = setTimeout(() => this.speakVoicemail(false), ms);
  }

  speakVoicemail(onBeep) {
    if (this.vm !== 'waiting' || this.ending) return;
    clearTimeout(this.vmTimer);
    this.vm = 'speaking';
    this.vmOnBeep = onBeep;
    this.vmStartedAt = Date.now();
    this.transcript.push({ role: 'agent', text: spoken(this.vmMessage), at: new Date().toISOString() });
    this.send({ type: 'text', token: this.vmMessage, last: true, interruptible: false });
    const end = () => this.finishVoicemail();
    if (onBeep) end(); else this.vmEndTimer = setTimeout(end, 6000);
  }

  // Hang up once the whole message has played. The Cartesia bridge reports when that is;
  // ConversationRelay does not, so there we wait for as long as the message takes to say.
  finishVoicemail() {
    if (this.ending) return;
    this.ending = true;
    this.handoff = { reason: 'hangup', outcome: 'Left voicemail' };
    const end = () => this.send({ type: 'end', handoffData: JSON.stringify(this.handoff), maxWaitMs: 90000 });
    if (this.hearsSpeech) return end();
    const wait = Math.max(0, 2500 + this.vmMessage.length * 90 - (Date.now() - this.vmStartedAt));
    setTimeout(() => { this.onPlayed(); end(); }, wait);
  }

  // Everything we said has finished playing into the call.
  onPlayed() {
    if (this.vm !== 'speaking' || !this.ending || !this.call) return;
    this.vm = 'left';
    this.outcome = 'Left voicemail';
    svc.updateCall(this.call.id, { outcome: this.outcome, result: JSON.stringify({
      status: 'left_voicemail', notes: `Full message played ${this.vmOnBeep ? 'after the beep' : 'after the greeting went quiet (no beep detected)'}.`, recorded_at: new Date().toISOString(),
    }) });
  }

  send(obj) { if (this.ws.readyState === 1) this.ws.send(JSON.stringify(obj)); }
  say(token, last = false) { this.send({ type: 'text', token, last }); }

  async onMessage(raw) {
    const msg = safeJson(raw.toString(), null);
    if (!msg) return;
    switch (msg.type) {
      case 'setup': return this.onSetup(msg);
      case 'prompt': if (msg.last !== false) return this.onPrompt(msg.voicePrompt); return;
      case 'dtmf': return this.onPrompt(`(they pressed ${msg.digit} on their keypad)`);
      case 'interrupt': return this.onInterrupt(msg.utteranceUntilInterrupt);
      case 'error': console.warn('[relay] Twilio error:', msg.description); return;
      default: return;
    }
  }

  onSetup(msg) {
    const params = msg.customParameters || {};
    const relayKey = getSetting('relay_key');
    if (!relayKey || params.key !== relayKey) {
      console.warn('[relay] Rejected session with bad key');
      this.ws.close();
      return;
    }
    const callId = Number(params.callId);
    this.call = svc.getCall(callId) || svc.callBySid(msg.callSid);
    if (!this.call) { console.warn('[relay] Unknown call', callId); this.ws.close(); return; }
    this.agent = get('SELECT * FROM ai_agents WHERE id = ?', this.call.ai_agent_id) || svc.findAgent();
    if (!this.call.call_sid && msg.callSid) svc.updateCall(this.call.id, { call_sid: msg.callSid });
    svc.updateCall(this.call.id, { status: 'in-progress' });
    this.system = buildSystemPrompt(this.agent, this.call);
    this.tools = this.call.direction === 'outbound' ? TOOLS : TOOLS.filter((t) => t.name !== 'leave_voicemail');
    live.set(this.call.id, this);

    if (!anthropic()) {
      this.say('Sorry, our assistant is not available right now. Please call back later. Goodbye.', true);
      this.scheduleEnd({ reason: 'hangup' }, 60);
      return;
    }

    if (params.greeted === '1' && this.agent.greeting) {
      // Twilio already spoke the welcome greeting.
      this.messages.push({ role: 'user', content: '(The call connected.)' });
      this.messages.push({ role: 'assistant', content: this.agent.greeting });
      this.transcript.push({ role: 'agent', text: spoken(this.agent.greeting), at: new Date().toISOString() });
    } else {
      if (this.call.direction === 'outbound' && this.hearsSpeech) {
        // Let them say hello (or let a recorded greeting play out) before we talk.
        this.pushUser('(The call just connected. Wait to hear who or what answered. If a person answered, open with "Hi, this is ' + (this.agent.business_name || config.businessName) + ', calling about" and the reason for the call. Do not say you are an AI or automated assistant. If it is a voicemail greeting, say nothing and use leave_voicemail. If it is a phone menu, handle that instead.)');
        this.waitForHello(config.ai.helloWaitMs);
        return;
      }
      // Claude opens the call itself (used for outbound calls so it can greet the person by name).
      this.enqueue(() => this.respond(
        this.call.direction === 'outbound'
          ? '(The call just connected — the other side picked up. Begin now with "Hi, this is ' + (this.agent.business_name || config.businessName) + ', calling about" and the reason for the call. Do not say you are an AI or automated assistant. If it is voicemail, use leave_voicemail; if it is a phone menu, handle that instead.)'
          : '(The call just connected. Greet the caller.)',
        { synthetic: true },
      ));
    }
  }

  enqueue(fn) { this.queue = this.queue.then(fn).catch((e) => console.error('[relay]', e)); return this.queue; }

  onPrompt(text) {
    if (!text || this.ending) return;
    clearTimeout(this.helloTimer); this.helloTimer = null;
    this.lastHeardAt = Date.now();
    if (this.vm) {
      // The greeting is still going: keep it in the log, keep quiet.
      this.transcript.push({ role: 'caller', text, at: new Date().toISOString() });
      if (this.vm === 'waiting' && MAILBOX_FULL.test(text)) {
        clearTimeout(this.vmTimer);
        this.vm = 'failed';
        this.outcome = 'Mailbox full, no message left';
        this.scheduleEnd({ reason: 'hangup', outcome: this.outcome }, 0);
      } else if (this.vm === 'waiting') this.armQuietTimer();
      return;
    }
    if (this.turn) this.abortTurn(this.turn.text); // they started talking before we finished
    this.enqueue(() => this.respond(text));
  }

  onInterrupt(heard) {
    if (this.vm) return;
    if (this.turn) this.abortTurn(heard);
    else {
      // The reply already finished streaming; trim history to what they actually heard.
      const last = this.messages[this.messages.length - 1];
      const textOnly = last && last.role === 'assistant' && (typeof last.content === 'string' || (Array.isArray(last.content) && last.content.every((b) => b.type === 'text')));
      if (textOnly && heard) last.content = heard + ' —';
      const t = this.transcript[this.transcript.length - 1];
      if (t && t.role === 'agent' && heard) t.text = spoken(heard) + ' —';
    }
  }

  abortTurn(heard) {
    const turn = this.turn;
    if (!turn || turn.aborted) return;
    turn.aborted = true;
    turn.heard = heard;
    try { turn.stream && turn.stream.abort(); } catch {}
  }

  pushUser(text) {
    const last = this.messages[this.messages.length - 1];
    if (last && last.role === 'user' && typeof last.content === 'string') last.content += `\n${text}`;
    else this.messages.push({ role: 'user', content: text });
  }

  async respond(userText, { synthetic = false } = {}) {
    if (this.ending || this.vm) return;
    this.pushUser(userText);
    if (!synthetic) this.transcript.push({ role: 'caller', text: userText, at: new Date().toISOString() });

    let spokenChars = 0;
    for (let hop = 0; hop < 6; hop++) {
      const turn = { text: '', aborted: false, stream: null };
      this.turn = turn;
      let final;
      try {
        turn.stream = anthropic().messages.stream({
          model: config.ai.voiceModel,
          max_tokens: 1024,
          system: this.system,
          tools: this.tools || TOOLS,
          messages: repairHistory(this.messages),
        });
        turn.stream.on('text', (delta) => {
          if (turn.aborted) return;
          turn.text += delta;
          this.say(delta, false);
        });
        final = await turn.stream.finalMessage();
      } catch (e) {
        if (!turn.aborted) {
          console.error('[relay] Claude error:', e.message);
          this.say(" Sorry, I'm having trouble on my end. Someone from our team will follow up with you.", true);
          this.transcript.push({ role: 'agent', text: spoken(turn.text), at: new Date().toISOString() });
          this.outcome = this.outcome || 'AI error';
          this.scheduleEnd({ reason: 'hangup' }, 120);
          this.turn = null;
          return;
        }
      }
      this.turn = null;

      if (turn.aborted) {
        const heard = (turn.heard || turn.text || '').trim();
        if (heard) {
          this.messages.push({ role: 'assistant', content: heard + ' —' });
          this.transcript.push({ role: 'agent', text: spoken(heard) + ' —', at: new Date().toISOString() });
        }
        return;
      }

      spokenChars += turn.text.length;
      if (spoken(turn.text)) this.transcript.push({ role: 'agent', text: spoken(turn.text), at: new Date().toISOString() });
      this.messages.push({ role: 'assistant', content: final.content.length ? final.content : [{ type: 'text', text: '…' }] });

      const toolUses = final.content.filter((b) => b.type === 'tool_use');
      // Run tool calls even if the reply hit its length limit — every tool call must get a result,
      // or Claude rejects the rest of the call.
      if (!toolUses.length) {
        this.say('', true);
        return;
      }

      const results = [];
      let stop = false;
      for (const tu of toolUses) {
        const out = await this.runTool(tu.name, tu.input || {}, spokenChars);
        results.push({ type: 'tool_result', tool_use_id: tu.id, content: out.result });
        if (out.stop) stop = true;
      }
      this.messages.push({ role: 'user', content: results });
      if (stop) { this.say('', true); return; }
    }
    this.say('', true);
  }

  async runTool(name, input, spokenChars) {
    const call = this.call;
    try {
      switch (name) {
        case 'leave_voicemail': {
          const message = String(input.message || '').trim();
          if (call.direction !== 'outbound') return { result: 'Only for outbound calls.' };
          if (!message) return { result: 'Give the complete message to speak.' };
          this.startVoicemail(message);
          return { result: 'Waiting for the beep, then playing the message.', stop: true };
        }
        case 'end_call':
          // A voicemail only counts if it was really spoken after the beep.
          if (call.direction === 'outbound' && !this.vmNudged && /\bleft (a |the )?(voice ?mail|message)/i.test(input.outcome || '')) {
            this.vmNudged = true;
            return { result: 'Not hung up: no voicemail has been left yet. Say nothing out loud and use leave_voicemail with the complete message. If you are not leaving one, call end_call with a different outcome.' };
          }
          // Claude sometimes hangs up straight after the person says "yep" without a word.
          // Make it say goodbye first (once; a second end_call in the same turn goes through).
          if (!spokenChars && !this.goodbyeNudged && this.transcript.some((t) => t.role === 'caller')) {
            this.goodbyeNudged = true;
            return { result: 'Not hung up yet: you have not said anything out loud this turn, so the caller would hear silence and a click. Say your wrap-up and goodbye out loud now (everything your instructions say to say before hanging up), then call end_call again.' };
          }
          this.outcome = input.outcome || 'Completed';
          this.scheduleEnd({ reason: 'hangup', outcome: this.outcome }, spokenChars);
          return { result: 'Ending the call.', stop: true };
        case 'transfer_to_human':
          this.outcome = 'Transferred to team';
          this.scheduleEnd({ reason: 'transfer', note: input.reason }, spokenChars);
          return { result: 'Transferring now.', stop: true };
        case 'take_message': {
          const cb = input.callback_number || call.other_number;
          const note = `Message from ${input.caller_name || 'caller'} (${prettyPhone(cb)}): ${input.message}`;
          const existing = svc.getCall(call.id).notes;
          svc.updateCall(call.id, { notes: existing ? `${existing}\n${note}` : note });
          svc.notifySlack(`:telephone_receiver: *AI took a message* on ${prettyPhone(call.our_number)}\n${note}`);
          return { result: 'Message saved and sent to the team.' };
        }
        case 'send_text': {
          if (this.textsSent >= 3) return { result: 'Text limit reached for this call; do not send more.' };
          await svc.sendText({ to: call.other_number, from: call.our_number, body: input.message, sentBy: `AI agent (${this.agent.name})` });
          this.textsSent++;
          return { result: 'Text sent.' };
        }
        case 'record_result': {
          if (input.status === 'left_voicemail') return { result: 'Not saved: use leave_voicemail with the complete message. It saves this result itself once the message has played.' };
          const result = { ...input, recorded_at: new Date().toISOString() };
          svc.updateCall(call.id, { result: JSON.stringify(result) });
          this.outcome = this.outcome || RESULT_LABELS[input.status] || input.status;
          if (input.status === 'do_not_call') svc.setDoNotCall(call.other_number, true);
          return { result: 'Result saved.' };
        }
        case 'press_keys': {
          const digits = String(input.digits || '').replace(/[^0-9w#*]/g, '');
          if (!digits) return { result: 'No valid digits.' };
          this.send({ type: 'sendDigits', digits });
          this.transcript.push({ role: 'agent', text: `[pressed ${digits}]`, at: new Date().toISOString() });
          return { result: `Pressed ${digits}. Now stay silent and wait for what the menu says next.`, stop: true };
        }
        default:
          return { result: `Unknown tool ${name}` };
      }
    } catch (e) {
      return { result: `Tool failed: ${e.message}` };
    }
  }

  // Let the voice finish the goodbye before hanging up.
  scheduleEnd(handoff, spokenChars) {
    if (this.ending) return;
    this.ending = true;
    this.handoff = handoff;
    const wait = Math.min(12000, 1200 + spokenChars * 65);
    setTimeout(() => this.send({ type: 'end', handoffData: JSON.stringify(handoff) }), wait);
  }

  async onClose() {
    if (!this.call) return;
    const callId = this.call.id;
    if (live.get(callId) === this) live.delete(callId);
    for (const t of [this.helloTimer, this.vmTimer, this.vmEndTimer]) clearTimeout(t);
    if (this.vm === 'waiting') this.outcome = 'Voicemail, no message left';
    if (this.vm === 'speaking') this.outcome = 'Voicemail cut off before the end';
    const transcript = this.transcript;
    const fields = { transcript: JSON.stringify(transcript) };
    if (this.outcome) fields.outcome = this.outcome;
    svc.updateCall(callId, fields);

    const s = await summarizeCall(transcript, this.call);
    if (s) {
      const summary = [s.summary, s.follow_up ? `Follow-up: ${s.follow_up}` : ''].filter(Boolean).join('\n');
      const row = svc.updateCall(callId, { summary, outcome: this.outcome || s.outcome || null });
      const who = row.contact_name || prettyPhone(row.other_number);
      const res = resultLine(row.result);
      svc.notifySlack(`:robot_face: *AI call ${row.direction === 'outbound' ? 'to' : 'from'} ${who}* — ${row.outcome || ''}${res ? `\n*Result:* ${res}` : ''}\n${summary}`);
    }
  }
}

function attachRelay(wss) {
  wss.on('connection', (ws) => {
    const session = new RelaySession(ws);
    ws.on('message', (data) => session.onMessage(data).catch((e) => console.error('[relay]', e)));
    ws.on('close', () => session.onClose().catch((e) => console.error('[relay] close', e)));
    ws.on('error', (e) => console.warn('[relay] ws error', e.message));
  });
}

module.exports = { liveSession, spoken, attachRelay, RelaySession, buildSystemPrompt, summarizeCall, resultLine, repairHistory, TOOLS, RESULT_LABELS };
