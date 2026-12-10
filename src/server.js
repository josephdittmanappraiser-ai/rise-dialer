const http = require('http');
const path = require('path');
const express = require('express');
const { WebSocketServer } = require('ws');
const config = require('./config');
const { getSetting, setSetting } = require('./db');
const { randomToken } = require('./util');
const auth = require('./auth');
const tw = require('./twilio');
const { attachRelay } = require('./ai/agent');
const { attachStream } = require('./ai/cartesia-bridge');

// One-time secrets kept in the database.
if (!getSetting('relay_key')) setSetting('relay_key', randomToken(24));
if (config.mcpToken) setSetting('mcp_token', config.mcpToken);
else if (!getSetting('mcp_token')) setSetting('mcp_token', randomToken(24));
auth.ensureAdmin();
// RING_FIRST_SEED="+18302897881:+12817047210,..." sets a number's ring-first phone once per value
// (handy for setting it from Railway). The dashboard stays the place to change it afterwards.
if (process.env.RING_FIRST_SEED && getSetting('ring_first_seed_applied') !== process.env.RING_FIRST_SEED) {
  const { run } = require('./db');
  const { e164 } = require('./util');
  for (const pair of process.env.RING_FIRST_SEED.split(',')) {
    const [num, first] = pair.split(':').map((x) => e164(x.trim()));
    if (num && first) run('UPDATE phone_numbers SET ring_first = ? WHERE number = ?', first, num);
  }
  setSetting('ring_first_seed_applied', process.env.RING_FIRST_SEED);
  console.log('[setup] Applied RING_FIRST_SEED');
}
require('./seed').seedAgents();
require('./seed').ensureSchedulerAgent();

const app = express();
app.set('trust proxy', true);
app.disable('x-powered-by');

app.get('/healthz', (req, res) => res.json({ ok: true }));
// Claude's connector checks these OAuth discovery paths first. This server uses a secret link
// instead of OAuth, so answer with a clean JSON 404 (never the dashboard HTML).
app.all(/^\/\.well-known\//, (req, res) => res.status(404).json({ error: 'not_found' }));
app.all(/^\/(register|authorize|token|oauth)(\/|$)/, (req, res) => res.status(404).json({ error: 'not_found' }));
app.use('/twilio', require('./routes/twilio'));
app.use('/api', require('./routes/api'));
app.use('/mcp', require('./mcp'));

const voiceSdk = path.join(__dirname, '..', 'node_modules', '@twilio', 'voice-sdk', 'dist', 'twilio.min.js');
app.get('/vendor/twilio.min.js', (req, res) => res.sendFile(voiceSdk));
app.use(express.static(path.join(__dirname, '..', 'public'), { extensions: ['html'] }));
app.get('*splat', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'index.html')));

const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });
attachRelay(wss);
const streamWss = new WebSocketServer({ noServer: true });
attachStream(streamWss);
server.on('upgrade', (req, socket, head) => {
  if (req.url.startsWith('/ai/relay')) wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  else if (req.url.startsWith('/ai/stream')) streamWss.handleUpgrade(req, socket, head, (ws) => streamWss.emit('connection', ws, req));
  else socket.destroy();
});

server.listen(config.port, async () => {
  console.log(`Rise Dialer listening on ${config.port} — public URL ${config.publicUrl}`);
  if (!tw.isConfigured()) { console.warn('[twilio] Not configured yet — set TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN'); return; }
  try {
    await tw.ensureVoiceSetup();
    await tw.syncNumbers();
    console.log('[twilio] Ready');
  } catch (e) {
    console.error('[twilio] Setup failed:', e.message);
  }
});

module.exports = { app, server };
