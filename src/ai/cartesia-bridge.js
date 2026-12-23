// AI calls with a Cartesia voice (e.g. "Paige") instead of ElevenLabs.
//
// Twilio's ConversationRelay only speaks with Google, Amazon or ElevenLabs voices, so for
// Cartesia we take the raw call audio ourselves with a Twilio Media Stream:
//
//   caller audio ──► Cartesia speech-to-text (ink) ──► RelaySession (Claude, tools, transcript)
//   Claude's words ──► Cartesia text-to-speech (sonic) ──► back into the call
//
// RelaySession is the same class the ElevenLabs path uses; this file just plays the part of
// ConversationRelay for it (setup / prompt / interrupt / dtmf in, text / end / sendDigits out).
const crypto = require('crypto');
const WebSocket = require('ws');
const config = require('../config');
const tw = require('../twilio');
const { RelaySession, spoken: spokenText } = require('./agent');
const { safeJson } = require('../util');

const SAMPLE_RATE = 8000; // Twilio streams 8 kHz mu-law, one byte per sample
const BYTES_PER_MS = SAMPLE_RATE / 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Cartesia voice IDs are UUIDs; ElevenLabs IDs are not. An agent with an ElevenLabs voice
// saved still gets the default Cartesia voice when Cartesia is on.
function cartesiaVoiceFor(agent) {
  return agent && agent.voice && UUID.test(agent.voice) ? agent.voice : config.cartesia.voice;
}

function generationConfig() {
  const g = {};
  if (config.cartesia.speed) g.speed = config.cartesia.speed;
  if (config.cartesia.volume) g.volume = config.cartesia.volume;
  if (config.cartesia.emotion) g.emotion = config.cartesia.emotion;
  return Object.keys(g).length ? g : null;
}

function cartesiaUrl(path, params = {}) {
  const u = new URL(path, config.cartesia.baseUrl);
  for (const [k, v] of Object.entries({ ...params, cartesia_version: config.cartesia.version, api_key: config.cartesia.apiKey })) {
    if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, String(v));
  }
  return u.toString();
}

// ---- mu-law + DTMF tones (for pressing keys in phone menus) ------------------------------
function linearToMulaw(sample) {
  const BIAS = 0x84; const CLIP = 32635;
  let sign = (sample >> 8) & 0x80;
  if (sign) sample = -sample;
  if (sample > CLIP) sample = CLIP;
  sample += BIAS;
  let exponent = 7;
  for (let mask = 0x4000; (sample & mask) === 0 && exponent > 0; mask >>= 1) exponent--;
  const mantissa = (sample >> (exponent + 3)) & 0x0f;
  return ~(sign | (exponent << 4) | mantissa) & 0xff;
}
const DTMF = {
  1: [697, 1209], 2: [697, 1336], 3: [697, 1477], 4: [770, 1209], 5: [770, 1336], 6: [770, 1477],
  7: [852, 1209], 8: [852, 1336], 9: [852, 1477], '*': [941, 1209], 0: [941, 1336], '#': [941, 1477],
};
function silence(ms) { return Buffer.alloc(ms * BYTES_PER_MS, 0xff); }
function dtmfAudio(digits) {
  const parts = [];
  for (const d of String(digits)) {
    if (d === 'w') { parts.push(silence(500)); continue; }
    const f = DTMF[d];
    if (!f) continue;
    const n = 150 * BYTES_PER_MS;
    const tone = Buffer.alloc(n);
    for (let i = 0; i < n; i++) {
      const t = i / SAMPLE_RATE;
      tone[i] = linearToMulaw(Math.round(7000 * (Math.sin(2 * Math.PI * f[0] * t) + Math.sin(2 * Math.PI * f[1] * t))));
    }
    parts.push(tone, silence(100));
  }
  return Buffer.concat(parts);
}

// A WebSocket to Cartesia that queues messages until it is open and reconnects if it drops.
class CartesiaSocket {
  constructor(name, url, onMessage) {
    this.name = name; this.url = url; this.onMessage = onMessage;
    this.queue = []; this.ws = null; this.closed = false;
  }
  open() {
    if (this.closed) return;
    const ws = new WebSocket(this.url);
    this.ws = ws;
    ws.on('open', () => { for (const m of this.queue.splice(0)) ws.send(m); });
    ws.on('message', (data, isBinary) => { if (!isBinary) this.onMessage(safeJson(data.toString(), null)); });
    ws.on('error', (e) => console.warn(`[cartesia ${this.name}]`, e.message));
    ws.on('close', (code) => {
      if (this.ws === ws) this.ws = null;
      if (!this.closed && code !== 1000) console.warn(`[cartesia ${this.name}] closed (${code})`);
    });
  }
  send(data) {
    if (this.closed) return;
    const payload = typeof data === 'string' || Buffer.isBuffer(data) ? data : JSON.stringify(data);
    if (!this.ws) this.open();
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(payload);
    else if (this.ws.readyState === WebSocket.CONNECTING) this.queue.push(payload);
    else { this.ws = null; this.open(); this.queue.push(payload); }
  }
  close(goodbye) {
    if (this.closed) return;
    this.closed = true;
    const ws = this.ws;
    if (!ws) return;
    try {
      if (goodbye && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(goodbye));
      setTimeout(() => { try { ws.close(1000); } catch {} }, goodbye ? 300 : 0);
    } catch {}
  }
}

// One bridge per live call.
class CartesiaBridge {
  constructor(twilioWs) {
    this.tws = twilioWs;
    this.streamSid = null;
    this.callSid = null;
    this.callId = null;
    this.closed = false;
    this.ctx = null;           // what Paige is saying right now: { id, text, inputDone, synthDone, sent, played }
    this.marks = new Map();    // mark name -> { ctxId, bytes }
    this.markSeq = 0;
    this.ending = null;        // handoff data once the AI ends the call
    // RelaySession talks to us as if we were ConversationRelay.
    const self = this;
    this.session = new RelaySession({
      get readyState() { return self.closed ? 3 : 1; },
      send: (s) => self.fromSession(safeJson(s, {})),
      close: () => self.finish({ reason: 'hangup' }),
    });
    this.session.hearsSpeech = true; // we pass on speech as it happens, not only finished sentences
  }

  // ---- Twilio Media Stream events ----
  onTwilio(raw) {
    const msg = safeJson(raw.toString(), null);
    if (!msg) return;
    switch (msg.event) {
      case 'start': return this.onStart(msg.start || {}, msg.streamSid);
      case 'media':
        if (this.stt && msg.media && msg.media.payload && (!msg.media.track || msg.media.track === 'inbound')) {
          this.stt.send(Buffer.from(msg.media.payload, 'base64'));
        }
        return;
      case 'mark': return this.onMark(msg.mark && msg.mark.name);
      case 'dtmf': return this.toSession({ type: 'dtmf', digit: msg.dtmf && msg.dtmf.digit });
      case 'stop': return this.shutdown();
      default: return;
    }
  }

  onStart(start, streamSid) {
    this.streamSid = streamSid || start.streamSid;
    this.callSid = start.callSid;
    const params = start.customParameters || {};
    this.callId = Number(params.callId) || null;

    this.stt = new CartesiaSocket('stt', cartesiaUrl('/stt/turns/websocket', {
      model: config.cartesia.sttModel, encoding: 'pcm_mulaw', sample_rate: SAMPLE_RATE,
    }), (ev) => this.onStt(ev));
    this.tts = new CartesiaSocket('tts', cartesiaUrl('/tts/websocket'), (ev) => this.onTts(ev));
    this.stt.open();
    this.tts.open();

    const greet = params.greet === '1';
    this.toSession({ type: 'setup', callSid: this.callSid, customParameters: { ...params, greeted: greet ? '1' : '0' } });
    const agent = this.session.agent;
    if (agent) this.voice = cartesiaVoiceFor(agent);
    if (greet && agent && agent.greeting && !this.closed) this.speak(agent.greeting, true);
  }

  toSession(obj) { return this.session.onMessage(JSON.stringify(obj)).catch((e) => console.error('[cartesia bridge]', e)); }

  // ---- speech-to-text ----
  onStt(ev) {
    if (!ev || this.closed) return;
    if (ev.type === 'error') { console.warn('[cartesia stt]', ev.message || (ev.error && ev.error.message) || ev); return; }
    const text = (ev.transcript || '').trim();
    if ((ev.type === 'turn.update' || ev.type === 'turn.end') && text) this.session.onSpeech();
    // The caller started talking over Paige: stop her (like ConversationRelay's interruptible="any").
    if ((ev.type === 'turn.update' || ev.type === 'turn.end') && text && this.isSpeaking() && this.session.vm !== 'speaking') this.bargeIn();
    if (ev.type === 'turn.end' && text) this.toSession({ type: 'prompt', voicePrompt: text, last: true });
  }

  // ---- what RelaySession wants to do ----
  fromSession(msg) {
    if (!msg || this.closed) return;
    if (msg.type === 'text') return this.speak(msg.token || '', msg.last !== false);
    if (msg.type === 'sendDigits') return this.playAudio(dtmfAudio(msg.digits));
    if (msg.type === 'stopSpeaking') return this.bargeIn();
    if (msg.type === 'end') return this.finish(safeJson(msg.handoffData || '{}', {}), msg.maxWaitMs);
  }

  speak(token, last) {
    if (!this.ctx) {
      if (!token) return; // nothing to say
      this.ctx = { id: crypto.randomUUID(), text: '', inputDone: false, synthDone: false, sent: 0, played: 0 };
    }
    const ctx = this.ctx;
    if (ctx.inputDone) {
      // A new reply after the last one finished streaming in: start a fresh voice context.
      if (!token) return;
      this.ctx = null;
      return this.speak(token, last);
    }
    const base = {
      model_id: config.cartesia.ttsModel,
      voice: { mode: 'id', id: this.voice || config.cartesia.voice },
      output_format: { container: 'raw', encoding: 'pcm_mulaw', sample_rate: SAMPLE_RATE },
      language: 'en',
      context_id: ctx.id,
      ...(generationConfig() ? { generation_config: generationConfig() } : {}),
    };
    if (token) {
      ctx.text += token;
      ctx.pending = (ctx.pending || '') + token;
      // Don't send a half-written <emotion .../> or [laughter] tag; wait for the rest of it.
      const open = Math.max(ctx.pending.lastIndexOf('<'), ctx.pending.lastIndexOf('['));
      const closed = open >= 0 && ctx.pending.indexOf(ctx.pending[open] === '<' ? '>' : ']', open) !== -1;
      const cut = open >= 0 && !closed && !last ? open : ctx.pending.length;
      const ready = ctx.pending.slice(0, cut);
      ctx.pending = ctx.pending.slice(cut);
      if (ready) this.tts.send({ ...base, transcript: ready, continue: true });
    }
    if (last) {
      ctx.inputDone = true;
      if (ctx.pending) { this.tts.send({ ...base, transcript: ctx.pending, continue: true }); ctx.pending = ''; }
      this.tts.send({ ...base, transcript: '', continue: false });
    }
  }

  onTts(ev) {
    if (!ev || this.closed) return;
    const ctx = this.ctx;
    if (ev.type === 'error') {
      console.warn('[cartesia tts]', ev.message || ev.title || ev.error || ev);
      if (ctx && (!ev.context_id || ev.context_id === ctx.id)) { ctx.synthDone = true; this.checkDrained(); }
      return;
    }
    if (!ctx || ev.context_id !== ctx.id) return; // audio for a reply that was cut off
    if (ev.type === 'chunk' && ev.data) {
      const audio = Buffer.from(ev.data, 'base64');
      ctx.sent += audio.length;
      this.playAudio(audio, ctx.id);
    } else if (ev.type === 'done') {
      ctx.synthDone = true;
      this.checkDrained();
    }
  }

  playAudio(audio, ctxId = null) {
    if (!audio.length || !this.streamSid || this.tws.readyState !== WebSocket.OPEN) return;
    this.tws.send(JSON.stringify({ event: 'media', streamSid: this.streamSid, media: { payload: audio.toString('base64') } }));
    const name = `m${++this.markSeq}`;
    this.marks.set(name, { ctxId, bytes: audio.length });
    this.tws.send(JSON.stringify({ event: 'mark', streamSid: this.streamSid, mark: { name } }));
  }

  onMark(name) {
    const m = this.marks.get(name);
    if (!m) return;
    this.marks.delete(name);
    if (this.ctx && m.ctxId === this.ctx.id) this.ctx.played += m.bytes;
    this.checkDrained();
  }

  isSpeaking() {
    const ctx = this.ctx;
    return Boolean(ctx && (!ctx.inputDone || !ctx.synthDone || ctx.played < ctx.sent));
  }

  checkDrained() {
    const ctx = this.ctx;
    if (ctx && ctx.inputDone && ctx.synthDone && ctx.played >= ctx.sent) this.ctx = null;
    if (!this.isSpeaking() && this.marks.size === 0 && this._onDrained) { const f = this._onDrained; this._onDrained = null; f(); }
  }

  // Stop talking right away and tell the session how much the caller actually heard.
  bargeIn() {
    const ctx = this.ctx;
    if (!ctx || this.ending) return;
    this.ctx = null;
    this.marks.clear();
    if (this.tws.readyState === WebSocket.OPEN) this.tws.send(JSON.stringify({ event: 'clear', streamSid: this.streamSid }));
    this.tts.send({ cancel: true, context_id: ctx.id });
    const heardShare = ctx.sent ? Math.min(1, ctx.played / ctx.sent) : 0;
    const words = spokenText(ctx.text); // measure what was heard on the words only, not the voice tags
    const heard = words.slice(0, Math.round(words.length * heardShare)).replace(/\s+\S*$/, '').trim();
    // '…' = they heard none of it (an empty string would leave the full reply in Claude's history).
    this.toSession({ type: 'interrupt', utteranceUntilInterrupt: heard || '…' });
  }

  // The AI hung up or wants a person: let the goodbye finish playing, then send the call on.
  finish(handoff, maxWaitMs = 15000) {
    if (this.ending || this.closed) return;
    this.ending = handoff || { reason: 'hangup' };
    let done = false;
    const go = () => {
      if (done) return;
      done = true;
      const q = `callId=${this.callId || ''}&handoff=${encodeURIComponent(JSON.stringify(this.ending))}`;
      const redirect = this.callSid && tw.isConfigured()
        ? tw.client().calls(this.callSid).update({ url: tw.url(`/twilio/voice/ai-done?${q}`), method: 'POST' })
        : Promise.resolve();
      redirect.catch((e) => console.warn('[cartesia bridge] redirect failed:', e.message))
        .finally(() => { try { this.tws.close(); } catch {} });
    };
    // A short pause after the last word, so the end of a voicemail isn't clipped.
    this._onDrained = () => {
      if (this.session.vm !== 'speaking') return go();
      if (!this.closed) this.session.onPlayed();
      setTimeout(go, 400);
    };
    setTimeout(go, maxWaitMs); // never keep someone waiting on a stuck goodbye
    this.checkDrained();
  }

  shutdown() {
    if (this.closed) return;
    this.closed = true;
    if (this.stt) this.stt.close({ type: 'close' });
    if (this.tts) this.tts.close();
    this.session.onClose().catch((e) => console.error('[cartesia bridge] close', e));
  }
}

function attachStream(wss) {
  wss.on('connection', (ws) => {
    const bridge = new CartesiaBridge(ws);
    ws.on('message', (data) => { try { bridge.onTwilio(data); } catch (e) { console.error('[cartesia bridge]', e); } });
    ws.on('close', () => bridge.shutdown());
    ws.on('error', (e) => console.warn('[cartesia bridge] ws error', e.message));
  });
}

const useCartesia = () => config.ai.voiceProvider === 'cartesia' && Boolean(config.cartesia.apiKey);

module.exports = { attachStream, CartesiaBridge, useCartesia, cartesiaVoiceFor, dtmfAudio, linearToMulaw };
