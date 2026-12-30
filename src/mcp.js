// Claude connector (MCP). Add  https://YOUR-APP/mcp/<token>  as a custom connector in Claude
// and Claude can text, start AI calls, click-to-call, and read call logs, summaries and threads.
const express = require('express');
const { z } = require('zod');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const crypto = require('crypto');
const { getSetting, get, all } = require('./db');
const svc = require('./services');
const { prettyPhone } = require('./util');

const ok = (data) => ({ content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) }] });
const fail = (e) => ({ isError: true, content: [{ type: 'text', text: `Error: ${e.message || e}` }] });
const safe = (fn) => async (args) => { try { return ok(await fn(args || {})); } catch (e) { return fail(e); } };

function actingUser(ref) {
  const u = ref ? svc.findUser(ref) : get("SELECT * FROM users WHERE role = 'admin' AND active = 1 ORDER BY id LIMIT 1");
  if (ref && !u) throw new Error(`No user matches "${ref}".`);
  return u;
}

function buildServer() {
  const server = new McpServer({ name: 'rise-dialer', version: '1.0.0' }, {
    instructions: 'Business phone system for calls and texts. Phone numbers can be given in any US format. ' +
      'Use list_text_threads / get_text_thread to read texts, send_text to reply, list_calls / get_call for call logs, AI summaries and transcripts, ' +
      'start_ai_call to have an AI agent phone someone with specific instructions, click_to_call to ring a teammate\'s cell and connect them, ' +
      'set_ai_backup so an AI agent answers when nobody picks up, and set_call_forwarding to make a number a tracking line that forwards to a cell while recording and transcribing every call, and set_lead_alerts to get a text when a new lead calls or texts and to auto-reply to new leads.',
  });

  server.registerTool('send_text', {
    title: 'Send a text message',
    description: 'Send an SMS from one of the business numbers. Defaults to the sending user\'s number.',
    inputSchema: {
      to: z.string().describe('Recipient phone number'),
      body: z.string().describe('Message text'),
      from: z.string().optional().describe('Which business number to send from (optional)'),
      as_user: z.string().optional().describe('Name or email of the teammate to send as (optional)'),
    },
  }, safe(async ({ to, body, from, as_user }) => {
    const user = actingUser(as_user);
    const m = await svc.sendText({ to, body, from, user, sentBy: `Claude (for ${user?.name || 'team'})` });
    return { sent: true, id: m.id, from: m.our_number, to: m.other_number, status: m.status };
  }));

  server.registerTool('list_text_threads', {
    title: 'List text conversations',
    description: 'Most recent text conversations with last message and unread count.',
    inputSchema: {
      unread_only: z.boolean().optional(),
      limit: z.number().int().min(1).max(200).optional(),
    },
    annotations: { readOnlyHint: true },
  }, safe(({ unread_only, limit }) => svc.listThreads({ unreadOnly: !!unread_only, limit: limit || 30 })));

  server.registerTool('get_text_thread', {
    title: 'Read a text conversation',
    description: 'All texts with one phone number (newest last).',
    inputSchema: {
      phone: z.string(),
      mark_read: z.boolean().optional().describe('Mark inbound messages as read (default false)'),
      limit: z.number().int().min(1).max(500).optional(),
    },
    annotations: { readOnlyHint: true },
  }, safe(({ phone, mark_read, limit }) => svc.getThread(phone, undefined, { markRead: !!mark_read, limit: limit || 100 })
    .map((m) => ({ at: m.created_at, direction: m.direction, from: m.direction === 'inbound' ? m.other_number : m.our_number, body: m.body, media: m.media, sent_by: m.sent_by, status: m.status }))));

  server.registerTool('list_calls', {
    title: 'List calls',
    description: 'Call log with status, duration, AI summary and outcome. Filter by direction, kind (human | ai | click_to_call | forward), the other person\'s phone, which of our numbers was called (our_number), tracking source (e.g. "Google Ads"), or since (ISO date). ' +
      'kind "forward" = calls to a tracking number that were forwarded to an outside phone, recorded and transcribed; use get_call for the full transcript.',
    inputSchema: {
      direction: z.enum(['inbound', 'outbound']).optional(),
      kind: z.enum(['human', 'ai', 'click_to_call', 'forward']).optional(),
      phone: z.string().optional().describe('The other person\'s number'),
      our_number: z.string().optional().describe('Which of our numbers the call was on'),
      source: z.string().optional().describe('Tracking source label (partial match)'),
      user: z.string().optional().describe('Only calls handled by this teammate (name or email)'),
      since: z.string().optional().describe('ISO date/time, e.g. 2026-11-01'),
      limit: z.number().int().min(1).max(200).optional(),
    },
    annotations: { readOnlyHint: true },
  }, safe(({ direction, kind, phone, our_number, source, user, since, limit }) => svc.listCalls({ direction, kind, number: phone, ourNumber: our_number, source, since, limit: limit || 30, userId: user ? (svc.findUser(user) || { id: -1 }).id : undefined })
    .map((c) => ({ id: c.id, at: c.started_at, direction: c.direction, kind: c.kind, other: c.other_number, contact: c.contact_name, our_number: c.our_number, tracking_source: c.tracking_source, forwarded_to: c.forwarded_to, user: c.user_name, ai_agent: c.ai_agent_name, status: c.status, duration_sec: c.duration, voicemail: !!c.voicemail, has_recording: c.has_recording, outcome: c.outcome, result: c.result, summary: c.summary, notes: c.notes }))));

  server.registerTool('get_call', {
    title: 'Get call details',
    description: 'Full details of one call including the AI transcript, summary, notes and whether a recording exists.',
    inputSchema: { id: z.number().int() },
    annotations: { readOnlyHint: true },
  }, safe(({ id }) => {
    const c = svc.getCall(id);
    if (!c) throw new Error('Call not found');
    return c;
  }));

  server.registerTool('start_ai_call', {
    title: 'Have the AI agent call someone',
    description: 'Places an outbound phone call handled by an AI voice agent. Put everything the agent needs in "context": who they are calling, why, facts it may share (amounts, dates, claim numbers), and what a successful call looks like. ' +
      'For inspection confirmations use agent "Inspection scheduler" and give: insured name, property address, scheduled date and time, interior or exterior only, who will attend, insurance company, referral source, and any backup times it may offer. ' +
      'The call summary and a structured "result" (confirmed / new_time_agreed / reschedule_requested / left_voicemail / wrong_number / do_not_call / needs_human / got_answer) appear in list_calls/get_call when it ends. ' +
      'Refused for numbers on the do-not-call list and outside allowed calling hours (an admin cell phone is exempt from the hours limit).',
    inputSchema: {
      to: z.string().describe('Number to call'),
      context: z.string().describe('Instructions and facts for this specific call'),
      agent: z.string().optional().describe('AI agent name or id (defaults to the first active agent)'),
      from: z.string().optional().describe('Business number to call from'),
    },
  }, safe(async ({ to, context, agent, from }) => {
    const c = await svc.startAiCall({ agent, to, from, context, user: actingUser() });
    return { started: true, call_id: c.id, to: c.other_number, from: c.our_number, agent: c.ai_agent_name, status: c.status, note: 'Use get_call with this call_id later for the transcript and summary.' };
  }));

  server.registerTool('click_to_call', {
    title: 'Connect a teammate to a call',
    description: 'Rings a teammate\'s cell phone; when they answer, it dials the other person from the business number (so the business number shows as caller ID).',
    inputSchema: {
      to: z.string().describe('Number to connect them to'),
      user: z.string().optional().describe('Teammate name or email (defaults to the admin)'),
      from: z.string().optional(),
    },
  }, safe(async ({ to, user, from }) => {
    const u = actingUser(user);
    const c = await svc.clickToCall({ user: u, to, from });
    return { started: true, call_id: c.id, ringing: `${u.name}'s cell ${prettyPhone(u.cell_phone)}`, then_dialing: c.other_number };
  }));

  server.registerTool('list_ai_agents', {
    title: 'List AI agents',
    description: 'The AI voice agents and their instructions.',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  }, safe(() => svc.listAgents()));

  server.registerTool('save_ai_agent', {
    title: 'Create or update an AI agent',
    description: 'Create a new AI voice agent, or update one by id or exact name. Instructions are its standing job description (who it represents, what it may say, how to handle common situations).',
    inputSchema: {
      id: z.number().int().optional(),
      name: z.string().optional(),
      instructions: z.string().optional(),
      greeting: z.string().optional().describe('First line spoken on inbound calls'),
      voice: z.string().optional().describe('Voice ID (optional): an ElevenLabs voice ID, or a Cartesia voice ID when Cartesia voices are on'),
      transfer_number: z.string().optional().describe('Where to send calls that need a person; blank rings the team in the app'),
      business_name: z.string().optional().describe('Who the agent says it is calling for (blank = the main business name)'),
      active: z.boolean().optional(),
    },
  }, safe((args) => svc.upsertAgent(args)));

  server.registerTool('set_do_not_call', {
    title: 'Add or remove a number from the do-not-call list',
    description: 'AI calls to numbers on this list are refused. Only remove someone if they asked to be called again.',
    inputSchema: { phone: z.string(), do_not_call: z.boolean() },
  }, safe(({ phone, do_not_call }) => {
    const c = svc.setDoNotCall(phone, do_not_call);
    return { phone: c.phone, name: c.name, do_not_call: Boolean(c.do_not_call) };
  }));

  server.registerTool('search_contacts', {
    title: 'Search contacts',
    inputSchema: { query: z.string() },
    annotations: { readOnlyHint: true },
  }, safe(({ query }) => svc.searchContacts(query)));

  server.registerTool('save_contact', {
    title: 'Create or update a contact',
    description: 'Matched by phone number.',
    inputSchema: {
      phone: z.string(), name: z.string().optional(), company: z.string().optional(), email: z.string().optional(), notes: z.string().optional(),
    },
  }, safe((args) => svc.upsertContact(args)));

  server.registerTool('list_team_and_numbers', {
    title: 'List team members and phone numbers',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  }, safe(() => ({
    users: all('SELECT id, name, email, role, status, cell_phone, password_hash FROM users WHERE active = 1 ORDER BY name')
      .map(({ password_hash, ...u }) => ({ ...u, has_login: Boolean(u.email && password_hash) })),
    numbers: svc.listNumbers().map((n) => ({ number: n.number, name: n.friendly_name, inbound_mode: n.inbound_mode, assigned_to: n.assigned_user_name, ai_agent: n.ai_agent_name, ring_group: n.ring_group_enabled ? { user_ids: JSON.parse(n.ring_group_user_ids || '[]'), ring_cells: !!n.ring_group_cells, extra_numbers: JSON.parse(n.ring_group_extra || '[]') } : null,
      ai_backup: n.ai_on_no_answer && n.ai_agent_name ? n.ai_agent_name : null,
      ring_cells: n.inbound_mode === 'ai' || n.inbound_mode === 'forward' ? null : !!n.ring_group_cells,
      ring_first: n.ring_first || null,
      lead_alerts: !!n.lead_alerts, auto_reply: n.auto_reply ? (n.auto_reply_text || '') : null,
      forwarding: n.inbound_mode === 'forward' ? { forward_to: n.forward_to, teammate: n.forward_user_name || null, tracking_source: n.tracking_source, whisper: !!n.forward_whisper, press_1_to_accept: !!n.forward_screen, recording_notice: !!n.forward_disclosure } : null })),
  })));

  server.registerTool('set_ai_backup', {
    title: 'Have the AI agent answer when nobody picks up',
    description: 'Turn on or off the AI backup for one of our numbers: if nobody answers within about 30 seconds, an AI agent answers instead of voicemail ' +
      '(takes a message, transfers, texts the caller). On forwarding numbers the person answering must press 1 while the backup is on, so their cell\'s voicemail can\'t take the call first.',
    inputSchema: {
      number: z.string().describe('Which of our numbers'),
      enabled: z.boolean().optional().describe('Default true'),
      agent: z.string().optional().describe('AI agent name or id (defaults to the agent already set on the number, else "Receptionist", else the first active agent)'),
    },
  }, safe(({ number, enabled, agent }) => {
    const n = svc.numberRow(number);
    if (!n) throw new Error(`${number} is not one of your phone numbers.`);
    const on = enabled !== false;
    let agentId = n.ai_agent_id;
    if (agent) { const a = svc.findAgent(agent); if (!a) throw new Error(`No AI agent matches "${agent}".`); agentId = a.id; }
    if (on && !agentId) agentId = (svc.findAgent('Receptionist') || svc.findAgent())?.id;
    if (on && !agentId) throw new Error('Create an AI agent first.');
    const u = svc.updateNumber(n.id, { ai_agent_id: agentId, ai_on_no_answer: on });
    return { number: u.number, ai_backup: u.ai_on_no_answer ? u.ai_agent_name : null };
  }));

  server.registerTool('set_ring_cells', {
    title: 'Ring teammates\' cell phones on a number',
    description: 'Turn on or off "Ring cell phones too" for one of our numbers: when it rings the team, everyone with a cell saved also gets a call on their cell (press 1 to take it). Calls are recorded and transcribed either way.',
    inputSchema: {
      number: z.string(), enabled: z.boolean().optional().describe('Default true'),
      ring_first: z.string().optional().describe('Phone (e.g. a teammate\'s cell) to dial first so it rings soonest; empty string clears it'),
    },
  }, safe(({ number, enabled, ring_first }) => {
    const n = svc.numberRow(number);
    if (!n) throw new Error(`${number} is not one of your phone numbers.`);
    const u = svc.updateNumber(n.id, { ring_group_cells: enabled !== false, ring_first });
    return { number: u.number, ring_cells: !!u.ring_group_cells, ring_first: u.ring_first || null };
  }));

  server.registerTool('set_lead_alerts', {
    title: 'New-lead alerts and auto-reply text for a number',
    description: 'For one of our numbers: the first time a new lead (a phone that has never called or texted us, and is not a saved contact or teammate) calls or texts it, ' +
      'text an alert to the chosen phones (blank = every admin with a cell saved; also posted to Slack if set up), and/or send the lead an auto-reply text once. ' +
      'Lead alerts are on by default; the auto-reply is off until a message is written.',
    inputSchema: {
      number: z.string().describe('Which of our numbers'),
      alerts: z.boolean().optional().describe('Turn new-lead alert texts on or off'),
      alert_to: z.array(z.string()).optional().describe('Phones to text the alert to; empty list = admins\' cells'),
      auto_reply: z.boolean().optional().describe('Turn the auto-reply text to new leads on or off'),
      auto_reply_text: z.string().optional().describe('The auto-reply message (under 480 characters). Required the first time auto_reply is turned on'),
    },
  }, safe(({ number, alerts, alert_to, auto_reply, auto_reply_text }) => {
    const n = svc.numberRow(number);
    if (!n) throw new Error(`${number} is not one of your phone numbers.`);
    const u = svc.updateNumber(n.id, { lead_alerts: alerts, lead_alert_to: alert_to, auto_reply, auto_reply_text });
    return {
      number: u.number, lead_alerts: !!u.lead_alerts, alert_to: require('./leads').alertPhones(u),
      auto_reply: !!u.auto_reply, auto_reply_text: u.auto_reply_text || null,
    };
  }));

  server.registerTool('set_call_forwarding', {
    title: 'Make a number a forwarding / tracking number',
    description: 'Point one of our phone numbers at an outside phone (like a cell). Every call to it rings that phone, and the app records it, transcribes both sides, summarizes it and logs it under the tracking source. ' +
      'Set enabled=false to switch the number back to ringing the team in the app. This does not buy numbers; buy them in the dashboard (Admin → Buy a number).',
    inputSchema: {
      number: z.string().describe('Which of our numbers to change'),
      enabled: z.boolean().optional().describe('Default true. false = stop forwarding and ring the team instead'),
      forward_to: z.string().optional().describe('Phone that should ring (required when turning forwarding on, unless already set or a teammate is given)'),
      teammate: z.string().optional().describe('Forward to this teammate\'s cell instead (name or email); calls are then logged under them'),
      tracking_source: z.string().optional().describe('Label for calls on this number, e.g. "Google Ads", "Website", "Yard sign"'),
      whisper: z.boolean().optional().describe('Tell the person answering where the call came from (default on)'),
      press_1_to_accept: z.boolean().optional().describe('They must press 1, so their voicemail cannot answer; missed calls go to our voicemail (default off)'),
      recording_notice: z.boolean().optional().describe('Caller hears "This call may be recorded" (default on)'),
    },
  }, safe(({ number, enabled, forward_to, teammate, tracking_source, whisper, press_1_to_accept, recording_notice }) => {
    const n = svc.numberRow(number);
    if (!n) throw new Error(`${number} is not one of your phone numbers.`);
    const on = enabled !== false;
    let forward_user_id;
    if (teammate) { const u = svc.findUser(teammate); if (!u) throw new Error(`No teammate matches "${teammate}".`); forward_user_id = u.id; }
    else if (forward_to) forward_user_id = null;
    const updated = svc.updateNumber(n.id, {
      inbound_mode: on ? 'forward' : 'ring_all', forward_to, forward_user_id, tracking_source,
      forward_whisper: whisper, forward_screen: press_1_to_accept, forward_disclosure: recording_notice,
    });
    return { number: updated.number, inbound_mode: updated.inbound_mode, forward_to: updated.forward_to, teammate: updated.forward_user_name || null, tracking_source: updated.tracking_source, whisper: !!updated.forward_whisper, press_1_to_accept: !!updated.forward_screen, recording_notice: !!updated.forward_disclosure };
  }));

  return server;
}

function tokenOk(given) {
  const real = getSetting('mcp_token') || '';
  const a = Buffer.from(String(given || ''));
  const b = Buffer.from(real);
  return real.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
}

const router = express.Router();
router.use(express.json({ limit: '2mb' }));

async function handle(req, res) {
  const bearer = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!tokenOk(req.params.token || bearer)) return res.status(401).json({ error: 'Bad connector token' });
  if (req.method !== 'POST') {
    return res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null });
  }
  const server = buildServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => { transport.close(); server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
}

router.all('/:token', (req, res) => handle(req, res).catch((e) => {
  console.error('[mcp]', e);
  if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
}));
router.all('/', (req, res) => handle(req, res).catch(() => res.status(500).end()));

module.exports = router;
