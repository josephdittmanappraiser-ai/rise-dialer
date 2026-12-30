// Central configuration — everything comes from environment variables (set them in Railway).
const env = process.env;

function bool(v, dflt) {
  if (v === undefined || v === '') return dflt;
  return ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase());
}

const publicUrl = (env.PUBLIC_URL || (env.RAILWAY_PUBLIC_DOMAIN ? `https://${env.RAILWAY_PUBLIC_DOMAIN}` : `http://localhost:${env.PORT || 3000}`)).replace(/\/$/, '');

module.exports = {
  port: Number(env.PORT || 3000),
  publicUrl,
  wsUrl: publicUrl.replace(/^http/, 'ws'),
  dataDir: env.DATA_DIR || (env.RAILWAY_VOLUME_MOUNT_PATH || './data'),

  twilio: {
    accountSid: env.TWILIO_ACCOUNT_SID || '',
    authToken: env.TWILIO_AUTH_TOKEN || '',
    // Optional — created automatically on first start if blank.
    apiKeySid: env.TWILIO_API_KEY_SID || '',
    apiKeySecret: env.TWILIO_API_KEY_SECRET || '',
    twimlAppSid: env.TWILIO_TWIML_APP_SID || '',
    validateWebhooks: bool(env.TWILIO_VALIDATE_WEBHOOKS, true),
  },

  ai: {
    anthropicKey: env.ANTHROPIC_API_KEY || '',
    voiceModel: env.AI_VOICE_MODEL || 'claude-haiku-5-5',
    summaryModel: env.AI_SUMMARY_MODEL || 'claude-haiku-5-5',
    defaultVoice: env.AI_DEFAULT_VOICE || 'UgBBYS2sOqTuMpoF3BR0', // ElevenLabs voice ID (Twilio default)
    // 'cartesia' = AI calls hear and speak through Cartesia (needs CARTESIA_API_KEY); anything else = ElevenLabs via Twilio.
    voiceProvider: (env.AI_VOICE_PROVIDER || 'elevenlabs').toLowerCase(),
    // Outbound AI calls are only placed inside this window (24-hour clock, in TZ_DISPLAY time).
    // TCPA calling hours are 8 AM–9 PM in the called person's local time.
    callHours: env.AI_CALL_HOURS || '8-21',
    // Voicemail: Twilio listens for the beep on outbound AI calls (small per-call fee).
    detectBeep: bool(env.AI_DETECT_BEEP, true),
    // No beep heard? Leave the message once the greeting has been quiet this long.
    afterToneMs: Number(env.AI_AFTER_TONE_MS || 2200),
    voicemailQuietMs: Number(env.AI_VOICEMAIL_QUIET_MS || 5000),
    // Outbound calls let the other side speak first, for up to this long.
    helloWaitMs: Number(env.AI_HELLO_WAIT_MS || 2500),
    // Longer when the call is about a claim: insurance phone systems are slow to start talking.
    companyHelloWaitMs: Number(env.AI_COMPANY_HELLO_WAIT_MS || 6000),
    // Phone menus: act once the recording has been quiet this long.
    menuQuietMs: Number(env.AI_MENU_QUIET_MS || 1400),
    // Claim calls: a person has finished talking once they have been quiet this long.
    personQuietMs: Number(env.AI_PERSON_QUIET_MS || 1100),
    // Hang up an outbound AI call after this long, so it can't sit on hold all day.
    maxCallMinutes: Number(env.AI_MAX_CALL_MINUTES || 45),
  },

  cartesia: {
    apiKey: env.CARTESIA_API_KEY || '',
    voice: env.CARTESIA_VOICE_ID || '86faee7e-bf54-4293-bd90-076138544609', // Paige - Frontline Navigator
    ttsModel: env.CARTESIA_TTS_MODEL || 'sonic-3.5',
    sttModel: env.CARTESIA_STT_MODEL || 'ink-2',
    version: env.CARTESIA_VERSION || '2026-08-14',
    baseUrl: env.CARTESIA_BASE_URL || 'wss://api.cartesia.ai',
    // Optional overall delivery for every Cartesia call (sonic-3 models): speed 0.6–1.5, volume 0.5–2,
    // emotion e.g. "happy". Sentences can still set their own with <emotion value="..."/> tags.
    speed: env.CARTESIA_SPEED ? Number(env.CARTESIA_SPEED) : null,
    volume: env.CARTESIA_VOLUME ? Number(env.CARTESIA_VOLUME) : null,
    emotion: env.CARTESIA_EMOTION || '',
  },

  businessName: env.BUSINESS_NAME || 'Rise Public Adjusting',
  recordCalls: bool(env.RECORD_CALLS, true),
  slackWebhookUrl: env.SLACK_WEBHOOK_URL || '',
  timezone: env.TZ_DISPLAY || 'America/Chicago',

  admin: {
    email: env.ADMIN_EMAIL || '',
    password: env.ADMIN_PASSWORD || '',
    name: env.ADMIN_NAME || 'Admin',
  },

  sessionSecret: env.SESSION_SECRET || '',
  mcpToken: env.MCP_TOKEN || '',
};
