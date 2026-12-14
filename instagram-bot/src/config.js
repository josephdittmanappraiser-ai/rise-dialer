// All configuration comes from environment variables (set them in Railway).
const env = process.env;

const num = (v, d) => (v === undefined || v === '' || Number.isNaN(Number(v)) ? d : Number(v));
const publicUrl = (env.PUBLIC_URL || (env.RAILWAY_PUBLIC_DOMAIN ? `https://${env.RAILWAY_PUBLIC_DOMAIN}` : `http://localhost:${env.PORT || 3100}`)).replace(/\/$/, '');
const graphVersion = env.GRAPH_VERSION || 'v24.0';

module.exports = {
  port: num(env.PORT, 3100),
  publicUrl,
  dataDir: env.DATA_DIR || env.RAILWAY_VOLUME_MOUNT_PATH || './data',
  businessName: env.BUSINESS_NAME || 'Rise Apartments HTX',
  timezone: env.TZ_DISPLAY || 'America/Chicago',

  instagram: {
    // From Meta for Developers → your app → Instagram → API setup with Instagram login.
    appId: env.IG_APP_ID || '',
    appSecret: env.IG_APP_SECRET || '',          // also signs webhooks (X-Hub-Signature-256)
    verifyToken: env.IG_VERIFY_TOKEN || '',      // blank = generated and shown on the Settings page
    accessToken: env.IG_ACCESS_TOKEN || '',      // optional: paste a token instead of "Connect Instagram"
    graphVersion,
    apiBase: (env.IG_API_BASE || `https://graph.instagram.com/${graphVersion}`).replace(/\/$/, ''),
    tokenBase: (env.IG_TOKEN_BASE || 'https://graph.instagram.com').replace(/\/$/, ''),
    oauthBase: (env.IG_OAUTH_BASE || 'https://api.instagram.com').replace(/\/$/, ''),
    authorizeUrl: env.IG_AUTHORIZE_URL || 'https://www.instagram.com/oauth/authorize',
    validateSignature: !['0', 'false', 'no', 'off'].includes(String(env.IG_VALIDATE_SIGNATURE || '').toLowerCase()),
  },

  ai: {
    anthropicKey: env.ANTHROPIC_API_KEY || '',
    model: env.AI_MODEL || 'claude-sonnet-5-5',
  },

  pipedrive: {
    apiToken: env.PIPEDRIVE_API_TOKEN || '',
    apiBase: (env.PIPEDRIVE_API_BASE || 'https://api.pipedrive.com/v1').replace(/\/$/, ''),
    pipelineId: env.PIPEDRIVE_PIPELINE_ID || '',
    stageId: env.PIPEDRIVE_STAGE_ID || '',   // set = create a Deal in this stage; blank = a Lead in the Leads Inbox
    ownerId: env.PIPEDRIVE_OWNER_ID || '',
  },

  // Texting + calling for the CRM goes through JustCall.
  justcall: {
    apiKey: env.JUSTCALL_API_KEY || '',
    apiSecret: env.JUSTCALL_API_SECRET || '',
    apiBase: (env.JUSTCALL_API_BASE || 'https://api.justcall.io/v2.1').replace(/\/$/, ''),
    // The apartment line(s). Automated texts go out from the first; texts on any of them are logged.
    numbers: String(env.JUSTCALL_NUMBERS || env.JUSTCALL_NUMBER || '').split(',').map((s) => s.trim()).filter(Boolean),
    webhookToken: env.JUSTCALL_WEBHOOK_TOKEN || '',
  },

  // Property / deal list the AI looks things up in.
  airtable: {
    token: env.AIRTABLE_TOKEN || '',
    baseId: env.AIRTABLE_BASE_ID || '',
    table: env.AIRTABLE_TABLE || '',
    view: env.AIRTABLE_VIEW || '',
    apiBase: (env.AIRTABLE_API_BASE || 'https://api.airtable.com/v0').replace(/\/$/, ''),
  },

  crm: {
    smsModel: env.AI_SMS_MODEL || 'claude-haiku-5-5',
    textHours: env.TEXT_HOURS || '9-20',         // automated texts only go out between these hours (Central)
    autoCreateFromText: !['0', 'false', 'no', 'off'].includes(String(env.AUTO_CREATE_FROM_TEXT || '').toLowerCase()),
    aiReplyDelayMs: num(env.SMS_REPLY_DELAY_MS, 20000), // wait for people who send several short texts
  },

  slackWebhookUrl: env.SLACK_WEBHOOK_URL || '',

  admin: {
    email: env.ADMIN_EMAIL || '',
    password: env.ADMIN_PASSWORD || '',
  },
};
