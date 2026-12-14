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

  slackWebhookUrl: env.SLACK_WEBHOOK_URL || '',

  admin: {
    email: env.ADMIN_EMAIL || '',
    password: env.ADMIN_PASSWORD || '',
  },
};
