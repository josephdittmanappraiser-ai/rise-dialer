// Claude connector (MCP): add  https://YOUR-APP/mcp/<token>  as a custom connector in Claude.
// Lets Claude work the pipeline, text leads, run invoices and guest cards, and manage the Instagram bot.
const express = require('express');
const crypto = require('crypto');
const { z } = require('zod');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { all, get, run, getSetting } = require('./db');
const crm = require('./crm');
const inv = require('./invoices');
const airtable = require('./airtable');
const bot = require('./bot');
const jc = require('./justcall');
const aiControl = require('./ai-control');

const ok = (data) => ({ content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) }] });
const fail = (e) => ({ isError: true, content: [{ type: 'text', text: `Error: ${e.message || e}` }] });
const safe = (fn) => async (args) => { try { return ok(await fn(args || {})); } catch (e) { return fail(e); } };

function findDeal(ref) {
  if (ref === undefined || ref === null || ref === '') throw new Error('Give a deal id, phone or name.');
  const s = String(ref).trim();
  if (/^\d{1,7}$/.test(s)) { const d = crm.dealById(Number(s)); if (d) return d; }
  const p = jc.e164(s);
  if (p.length >= 11) { const d = crm.anyDealByPhone(p); if (d) return d; }
  const byName = all("SELECT * FROM deals WHERE name LIKE ? ORDER BY (status = 'open') DESC, updated_at DESC LIMIT 2", `%${s}%`);
  if (byName.length === 1) return byName[0];
  if (byName.length > 1) throw new Error(`More than one deal matches "${s}". Use the deal id or phone.`);
  throw new Error(`No deal matches "${s}".`);
}
const brief = (d) => {
  const s = crm.stageById(d.stage_id);
  return { id: d.id, name: d.name, phone: d.phone, stage: s && s.name, status: d.status, source: d.source, move_date: d.move_date, budget: d.budget, bedrooms: d.bedrooms, area: d.area, property: d.property_name, tour_at: d.tour_at, ai_on: !!d.ai_on, unread: d.unread, last_inbound_at: d.last_inbound_at, last_outbound_at: d.last_outbound_at };
};
const stageFor = (name) => { const s = crm.stageByName(name); if (!s) throw new Error(`No stage named "${name}". Stages: ${crm.listStages().map((x) => x.name).join(', ')}`); return s; };

const DEAL_INPUT = {
  name: z.string().optional(), phone: z.string().optional(), email: z.string().optional(), source: z.string().optional(), owner: z.string().optional(),
  move_date: z.string().optional(), budget: z.string().optional(), bedrooms: z.string().optional(), area: z.string().optional(), notes: z.string().optional(),
  property_name: z.string().optional(), property_email: z.string().optional(), tour_at: z.string().optional(),
  unit_number: z.string().optional(), rent: z.number().optional(), commission_rate: z.number().optional().describe('Percent, e.g. 50'), move_in_date: z.string().optional(),
  ai_on: z.boolean().optional().describe('Whether the AI answers their texts'), do_not_text: z.boolean().optional(),
};

function buildServer() {
  const server = new McpServer({ name: 'rise-locating', version: '1.0.0' }, {
    instructions: 'Rise Apartments HTX locating business: a Pipedrive-style pipeline of renter deals, texting through the JustCall apartment line, ' +
      'commission invoices billed to properties, guest cards, the Airtable property list, and the Instagram comment/DM bot. ' +
      'Find deals with search_deals or pipeline_summary, read one with get_deal (texts, activity, invoices), text with send_text, move with move_deal. ' +
      'Moving a deal into a stage sends that stage\'s automatic text unless send_stage_text is false.',
  });

  server.registerTool('pipeline_summary', {
    title: 'Pipeline summary',
    description: 'Open deals per stage, plus who is waiting on a reply, who needs a person, unread texts, and open invoice totals.',
    inputSchema: {}, annotations: { readOnlyHint: true },
  }, safe(() => ({
    stages: crm.listStages().map((s) => ({ stage: s.name, open_deals: get("SELECT COUNT(*) AS n FROM deals WHERE stage_id = ? AND status = 'open'", s.id).n })),
    waiting_on_us: all("SELECT * FROM deals WHERE status = 'open' AND last_inbound_at > COALESCE(last_outbound_at, '') ORDER BY last_inbound_at").map(brief),
    needs_person: all("SELECT * FROM deals WHERE status = 'open' AND ai_on = 0 ORDER BY updated_at DESC LIMIT 50").map(brief),
    invoices: all("SELECT status, COUNT(*) AS count, ROUND(SUM(amount), 2) AS total FROM invoices GROUP BY status"),
  })));

  server.registerTool('search_deals', {
    title: 'Search deals',
    description: 'Find deals by text (name, phone, property, notes) and filters.',
    inputSchema: {
      query: z.string().optional(), stage: z.string().optional().describe('Stage name'), status: z.enum(['open', 'won', 'lost', 'all']).optional(),
      source: z.string().optional(), area: z.string().optional(), waiting_on_us: z.boolean().optional(), needs_person: z.boolean().optional(),
      limit: z.number().int().min(1).max(500).optional(),
    },
    annotations: { readOnlyHint: true },
  }, safe(({ query, stage, status = 'open', source, area, waiting_on_us, needs_person, limit = 50 }) => {
    const where = []; const args = [];
    if (status !== 'all') { where.push('status = ?'); args.push(status); }
    if (stage) { where.push('stage_id = ?'); args.push(stageFor(stage).id); }
    if (source) { where.push('source = ?'); args.push(source); }
    if (area) { where.push('area LIKE ?'); args.push(`%${area}%`); }
    if (waiting_on_us) where.push("last_inbound_at > COALESCE(last_outbound_at, '')");
    if (needs_person) where.push('ai_on = 0');
    if (query) {
      const digits = query.replace(/\D/g, '');
      where.push(`(name LIKE ? OR notes LIKE ? OR property_name LIKE ? OR email LIKE ?${digits.length >= 3 ? ' OR phone LIKE ?' : ''})`);
      const like = `%${query}%`; args.push(like, like, like, like); if (digits.length >= 3) args.push(`%${digits}%`);
    }
    return all(`SELECT * FROM deals ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY updated_at DESC LIMIT ?`, ...args, limit).map(brief);
  }));

  server.registerTool('get_deal', {
    title: 'Get a deal',
    description: 'Everything about one deal: details, texts (newest last), scheduled texts, activity, invoices and their Instagram DMs. deal = id, phone or name.',
    inputSchema: { deal: z.string(), sync_texts: z.boolean().optional().describe('Pull the latest texts from JustCall first') },
    annotations: { readOnlyHint: true },
  }, safe(async ({ deal, sync_texts }) => {
    let d = findDeal(deal);
    if (sync_texts) { await crm.syncTexts(d.id); d = crm.dealById(d.id); }
    return {
      deal: { ...d, stage: (crm.stageById(d.stage_id) || {}).name, dialer_url: d.phone ? jc.dialerUrl(d.phone) : null },
      texts: all('SELECT created_at, direction, sent_by, body, status FROM texts WHERE deal_id = ? ORDER BY created_at, id', d.id),
      scheduled_texts: all('SELECT id, send_after, sent_by, body FROM outbox WHERE deal_id = ? AND sent_at IS NULL AND error IS NULL', d.id),
      activity: all('SELECT created_at, kind, text FROM activities WHERE deal_id = ? ORDER BY id DESC LIMIT 40', d.id),
      invoices: all('SELECT id, number, amount, status, sent_at, paid_at FROM invoices WHERE deal_id = ?', d.id),
      instagram: d.ig_conversation_id ? all('SELECT created_at, direction, sent_by, text FROM messages WHERE conversation_id = ? ORDER BY id', d.ig_conversation_id) : [],
    };
  }));

  server.registerTool('create_deal', {
    title: 'Create a deal',
    description: 'Add a renter to the pipeline (or update the open deal with the same phone). Starts in the first stage unless stage is given; that stage\'s text goes out unless send_stage_text is false.',
    inputSchema: { ...DEAL_INPUT, stage: z.string().optional(), send_stage_text: z.boolean().optional() },
  }, safe(({ stage, send_stage_text, ...fields }) => {
    const r = crm.createDeal({ source: 'Claude', ...fields }, { stageId: stage ? stageFor(stage).id : undefined, sendAutoText: send_stage_text !== false });
    return { created: r.created, deal: brief(r.deal) };
  }));

  server.registerTool('update_deal', {
    title: 'Update a deal',
    description: 'Change a deal\'s details. deal = id, phone or name.',
    inputSchema: { deal: z.string(), ...DEAL_INPUT },
  }, safe(({ deal, ...fields }) => brief(crm.updateDeal(findDeal(deal).id, fields))));

  server.registerTool('move_deal', {
    title: 'Move a deal to a stage',
    description: 'Move a deal to another stage. The stage\'s automatic text is queued unless send_stage_text is false.',
    inputSchema: { deal: z.string(), stage: z.string(), send_stage_text: z.boolean().optional() },
  }, safe(({ deal, stage, send_stage_text }) => brief(crm.moveStage(findDeal(deal).id, stageFor(stage).id, { by: 'Claude', sendAutoText: send_stage_text !== false }))));

  server.registerTool('set_deal_status', {
    title: 'Mark a deal won, lost or open',
    inputSchema: { deal: z.string(), status: z.enum(['open', 'won', 'lost']), reason: z.string().optional() },
  }, safe(({ deal, status, reason }) => brief(crm.setStatus(findDeal(deal).id, status, reason))));

  server.registerTool('send_text', {
    title: 'Text a lead',
    description: 'Send a text from the JustCall apartment line to a deal. By default this pauses the AI for that lead so the conversation stays with the team.',
    inputSchema: { deal: z.string(), body: z.string(), pause_ai: z.boolean().optional() },
  }, safe(async ({ deal, body, pause_ai }) => {
    const d = findDeal(deal);
    await crm.sendNow(d.id, body, 'Claude');
    if (pause_ai !== false) run('UPDATE deals SET ai_on = 0 WHERE id = ?', d.id);
    return { sent: true, to: d.phone };
  }));

  server.registerTool('add_note', {
    title: 'Add a note to a deal',
    inputSchema: { deal: z.string(), text: z.string() },
  }, safe(({ deal, text }) => { const d = findDeal(deal); crm.activity(d.id, 'note', text); return { ok: true, deal: d.id }; }));

  server.registerTool('list_stages', {
    title: 'List stages and their automatic texts',
    inputSchema: {}, annotations: { readOnlyHint: true },
  }, safe(() => crm.listStages()));

  server.registerTool('update_stage', {
    title: 'Edit a stage\'s automatic texts',
    description: 'Change the text sent on entering a stage, and its follow-up cadence. Fill-ins: {first_name} {name} {move_date} {area} {property} {tour_at}.',
    inputSchema: { stage: z.string(), new_name: z.string().optional(), auto_text: z.string().optional(), followup_days: z.number().optional(), followup_text: z.string().optional(), max_followups: z.number().int().optional() },
  }, safe(({ stage, new_name, auto_text, followup_days, followup_text, max_followups }) => {
    const s = stageFor(stage);
    run('UPDATE stages SET name = ?, auto_text = ?, followup_days = ?, followup_text = ?, max_followups = ? WHERE id = ?',
      new_name ?? s.name, auto_text ?? s.auto_text, followup_days ?? s.followup_days, followup_text ?? s.followup_text, max_followups ?? s.max_followups, s.id);
    return crm.stageById(s.id);
  }));

  server.registerTool('lookup_properties', {
    title: 'Search the property list',
    description: 'Search the Airtable property list by name, area, price, bedrooms or special.',
    inputSchema: { query: z.string(), limit: z.number().int().min(1).max(25).optional() },
    annotations: { readOnlyHint: true },
  }, safe(async ({ query, limit }) => {
    if (!airtable.isConfigured()) throw new Error('Airtable isn’t connected (AIRTABLE_TOKEN, AIRTABLE_BASE_ID, AIRTABLE_TABLE).');
    return (await airtable.search(query, limit || 8)).map((r) => r.fields);
  }));

  server.registerTool('send_guest_card', {
    title: 'Email a guest card to the property',
    description: 'Emails the property that this client is a Rise referral, with their details. Uses the deal\'s property email unless "to" is given.',
    inputSchema: { deal: z.string(), to: z.string().optional() },
  }, safe(async ({ deal, to }) => { const d = await inv.sendGuestCard(findDeal(deal).id, { to }); return { sent: true, to: to || d.property_email }; }));

  server.registerTool('create_invoice', {
    title: 'Create a commission invoice',
    description: 'Creates an invoice to the property from a deal (resident, unit, move-in date, rent × commission %). Any field can be overridden. Does not send it.',
    inputSchema: {
      deal: z.string().optional(), property_name: z.string().optional(), property_email: z.string().optional(), property_address: z.string().optional(),
      tenant_name: z.string().optional(), unit_number: z.string().optional(), move_in_date: z.string().optional(),
      rent: z.number().optional(), commission_rate: z.number().optional(), amount: z.number().optional(), notes: z.string().optional(),
    },
  }, safe(({ deal, ...over }) => {
    const i = inv.createInvoice({ deal_id: deal ? findDeal(deal).id : undefined, ...over });
    return { ...i, view_url: inv.publicUrl(i) };
  }));

  server.registerTool('list_invoices', {
    title: 'List invoices',
    inputSchema: { status: z.enum(['draft', 'sent', 'paid', 'collections', 'void', 'unpaid', 'all']).optional() },
    annotations: { readOnlyHint: true },
  }, safe(({ status = 'unpaid' }) => {
    const where = status === 'all' ? '' : status === 'unpaid' ? "WHERE status IN ('draft','sent','collections')" : 'WHERE status = ?';
    return all(`SELECT id, number, deal_id, property_name, tenant_name, unit_number, move_in_date, amount, status, sent_at, paid_at, reminders_sent FROM invoices ${where} ORDER BY id DESC`, ...(where.includes('?') ? [status] : []));
  }));

  server.registerTool('send_invoice', {
    title: 'Email an invoice to the property',
    inputSchema: { invoice: z.string().describe('Invoice id or number'), to: z.string().optional() },
  }, safe(async ({ invoice, to }) => {
    const row = get('SELECT * FROM invoices WHERE id = ? OR number = ?', Number(invoice) || -1, invoice);
    if (!row) throw new Error('Invoice not found');
    const i = await inv.sendInvoice(row.id, { to });
    return { sent: true, number: i.number, to: to || i.property_email };
  }));

  server.registerTool('mark_invoice_paid', {
    title: 'Mark an invoice paid',
    inputSchema: { invoice: z.string().describe('Invoice id or number'), paid_date: z.string().optional().describe('YYYY-MM-DD') },
  }, safe(({ invoice, paid_date }) => {
    const row = get('SELECT * FROM invoices WHERE id = ? OR number = ?', Number(invoice) || -1, invoice);
    if (!row) throw new Error('Invoice not found');
    return inv.markPaid(row.id, paid_date);
  }));

  server.registerTool('list_instagram_conversations', {
    title: 'List Instagram DM conversations',
    inputSchema: { limit: z.number().int().min(1).max(200).optional() },
    annotations: { readOnlyHint: true },
  }, safe(({ limit = 30 }) => all(`SELECT c.id, c.username, c.name, c.mode, c.unread, c.last_inbound_at,
      (SELECT text FROM messages m WHERE m.conversation_id = c.id ORDER BY id DESC LIMIT 1) AS last_text
      FROM conversations c ORDER BY COALESCE(c.last_inbound_at, c.created_at) DESC LIMIT ?`, limit)));

  server.registerTool('list_keywords', {
    title: 'List Instagram keyword workflows',
    inputSchema: {}, annotations: { readOnlyHint: true },
  }, safe(() => bot.listRules()));

  server.registerTool('save_keyword', {
    title: 'Create or edit an Instagram keyword workflow',
    description: 'Someone who comments or DMs the keyword gets the public reply and first DM; then the AI chats using ai_context. Give id to edit an existing one.',
    inputSchema: {
      id: z.number().int().optional(), name: z.string(), keywords: z.array(z.string()), comment_replies: z.array(z.string()).optional(),
      dm_text: z.string(), ai_context: z.string().optional(), on_comments: z.boolean().optional(), on_dms: z.boolean().optional(), active: z.boolean().optional(),
    },
  }, safe((b) => {
    const f = [b.name, JSON.stringify(b.keywords), b.on_comments === false ? 0 : 1, b.on_dms === false ? 0 : 1, JSON.stringify(b.comment_replies || []), b.dm_text, b.ai_context || '', b.active === false ? 0 : 1];
    if (b.id) run('UPDATE rules SET name = ?, keywords = ?, on_comments = ?, on_dms = ?, comment_replies = ?, dm_text = ?, ai_context = ?, active = ? WHERE id = ?', ...f, b.id);
    else b.id = Number(run('INSERT INTO rules (name, keywords, on_comments, on_dms, comment_replies, dm_text, ai_context, active) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', ...f).lastInsertRowid);
    return bot.ruleRow(get('SELECT * FROM rules WHERE id = ?', b.id));
  }));

  server.registerTool('ai_flags', {
    title: 'AI flags',
    description: 'Open flags from the AI page: leads that need a person, leads waiting on us too long, tours not confirmed or guest cards not sent, and AI messages that broke the rules (made-up prices or specials, wrong cash-back wording, said it was a person, too long). Also the master switch state and AI stats for the last N days.',
    inputSchema: { days: z.number().optional().describe('Stats window in days (default 7)') }, annotations: { readOnlyHint: true },
  }, safe(async ({ days }) => {
    await aiControl.scan({ mailReady: require('./mailer').isConfigured(), autoGuestCard: inv.company().auto_guest_card === '1' });
    const flags = aiControl.openFlags();
    return {
      switches: aiControl.switches(), counts: aiControl.counts(flags),
      flags: flags.map((f) => ({ id: f.id, group: f.group, severity: f.severity, channel: f.channel, title: f.title, detail: f.detail, quote: f.quote, who: f.who, deal_id: f.deal_id, conversation_id: f.conversation_id, created_at: f.created_at })),
      stats: aiControl.stats(days || 7),
    };
  }));

  server.registerTool('resolve_ai_flag', {
    title: 'Resolve an AI flag',
    description: 'Mark a flag from ai_flags as handled. For a tour flag, confirmed_tour: true also records that the tour was confirmed with the property.',
    inputSchema: { id: z.number(), confirmed_tour: z.boolean().optional() },
  }, safe(({ id, confirmed_tour }) => {
    const f = get('SELECT * FROM ai_flags WHERE id = ?', id);
    if (!f) throw new Error('Flag not found');
    if (confirmed_tour && f.deal_id) crm.updateDeal(f.deal_id, { tour_confirmed_at: new Date().toISOString() });
    return aiControl.resolveFlag(id, confirmed_tour ? 'Claude: tour confirmed' : 'Claude');
  }));

  server.registerTool('set_ai_switch', {
    title: 'AI master switch',
    description: 'Turn the texting AI or the Instagram AI on or off for everyone. While off, no AI replies go out and waiting leads get flagged for a person.',
    inputSchema: { channel: z.enum(['text', 'instagram']), on: z.boolean() },
  }, safe(({ channel, on }) => aiControl.setSwitch(channel, on)));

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
  if (req.method !== 'POST') return res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null });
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
