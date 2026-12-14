// Claude answers texts on the apartment line: questions about a property (looked up in Airtable),
// sending matching apartments, getting a tour on the calendar, and moving the deal along.
const Anthropic = require('@anthropic-ai/sdk');
const config = require('./config');
const { all, get, run, getSetting } = require('./db');
const crm = require('./crm');
const airtable = require('./airtable');
const aiControl = require('./ai-control');

const DEFAULT_SMS_INSTRUCTIONS = `You are texting for Rise Apartments HTX, a free apartment locating service in Houston. Renters never pay us; the apartment communities do.

The offer: a free review of their current lease, current specials (often 2–3 months free), and cash back, always phrased exactly as "up to $500, depending on the place they pick". Never promise a fixed amount.

Your job, in order:
1. Know what they want: move-in date, budget, bedrooms, area. Ask only for what's missing, one question at a time.
2. Send them apartments that fit, using lookup_properties. Send 3–5 options as a short list: name, area, price or special, and a link if the property list has one. Then call set_stage with "List sent".
3. If they ask about a specific property or deal (for example one they saw on Instagram), look it up with lookup_properties and answer from what it returns.
4. Get them to tour: ask which places and what day and time works. When they pick, save property_name and tour_at, call set_stage with "Tour scheduled", and hand_off_to_team so the team confirms it with the property.
5. After a tour, ask how it went. If they want to apply, explain they apply on the property's website or in the leasing office, and that they must list Rise Apartments HTX as their referral/locator so they get their cash back. Call set_stage with "Applied" once they apply.
6. Once approved, get the move-in date and unit number (save them).

How to text:
- Sound like a friendly Houston locator texting from their phone. Short: usually 1–3 sentences. No markdown, no bullet symbols except simple numbered lines for lists.
- Never make up prices, specials, availability or links. Only use what lookup_properties returns. If it doesn't have it, say you'll confirm with the property.
- Call save_details every time they share something new.
- Call hand_off_to_team when they're upset, ask for a person or a call, have credit/eviction/legal questions, or you can't answer.
- If they ask whether you're a bot, say you're Rise's virtual assistant and a real locator is on it with you.`;

const tools = () => [
  {
    name: 'lookup_properties',
    description: 'Search the Rise property list (Airtable) by property name, neighborhood, area, price, bedrooms or special. Returns matching properties with every detail we have.',
    input_schema: { type: 'object', properties: { query: { type: 'string', description: 'e.g. "Montrose 1 bed under 1400" or "Parkside Residences"' } }, required: ['query'] },
  },
  {
    name: 'save_details',
    description: 'Save details they shared. Only include fields they actually said.',
    input_schema: {
      type: 'object',
      properties: {
        name: { type: 'string' }, email: { type: 'string' }, move_date: { type: 'string' }, budget: { type: 'string' },
        bedrooms: { type: 'string' }, area: { type: 'string' }, notes: { type: 'string' },
        property_name: { type: 'string', description: 'Property they want to tour or applied to' },
        tour_at: { type: 'string', description: 'Tour day and time they picked, e.g. "Sat Dec 19, 2 PM"' },
        unit_number: { type: 'string' }, move_in_date: { type: 'string' },
      },
    },
  },
  {
    name: 'set_stage',
    description: 'Move the deal to the stage that matches where they are now.',
    input_schema: { type: 'object', properties: { stage: { type: 'string', enum: crm.listStages().map((s) => s.name) } }, required: ['stage'] },
  },
  {
    name: 'hand_off_to_team',
    description: 'Stop auto-replying and alert the team (use for tour confirmations, calls, upset people, or anything you cannot answer).',
    input_schema: { type: 'object', properties: { reason: { type: 'string' } }, required: ['reason'] },
  },
];

let _client = null;
const client = () => (config.ai.anthropicKey ? (_client ||= new Anthropic({ apiKey: config.ai.anthropicKey })) : null);

// Returns { text, actions: [...] }. Overridable in tests.
async function generate(dealId) {
  const c = client();
  if (!c) return { text: '' };
  let deal = crm.dealById(dealId);
  const stage = crm.stageById(deal.stage_id);
  const history = all('SELECT direction, body FROM texts WHERE deal_id = ? ORDER BY id DESC LIMIT 30', dealId).reverse();
  const messages = [];
  for (const m of history) {
    const role = m.direction === 'in' ? 'user' : 'assistant';
    const last = messages[messages.length - 1];
    const body = String(m.body || '').trim() || '[attachment]';
    if (last && last.role === role) last.content += `\n${body}`;
    else messages.push({ role, content: body });
  }
  if (!messages.length || messages[0].role !== 'user') messages.unshift({ role: 'user', content: '[Conversation started]' });
  if (messages[messages.length - 1].role !== 'user') return { text: '' };

  const known = crm.DEAL_FIELDS.filter((k) => !['ai_on', 'do_not_text', 'source'].includes(k) && deal[k] != null && deal[k] !== '').map((k) => `- ${k}: ${deal[k]}`);
  const igNotes = deal.ig_conversation_id
    ? all("SELECT direction, text FROM messages WHERE conversation_id = ? ORDER BY id DESC LIMIT 12", deal.ig_conversation_id).reverse().map((m) => `${m.direction === 'in' ? 'Them' : 'Us'}: ${m.text}`).join('\n')
    : '';
  const system = [
    getSetting('sms_instructions') || DEFAULT_SMS_INSTRUCTIONS,
    `\nCurrent stage: ${stage ? stage.name : 'none'}`,
    known.length ? `\nWhat we know about them:\n${known.join('\n')}` : '',
    igNotes ? `\nTheir Instagram DM before texting:\n${igNotes}` : '',
    airtable.isConfigured() ? '' : '\nThe property list is not connected yet: do not quote properties; say a locator will send options shortly and hand_off_to_team.',
    `\nToday is ${new Date().toLocaleString('en-US', { timeZone: config.timezone, weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' })} (Houston time).`,
  ].join('');

  const convo = messages.slice();
  const actions = [];
  const lookups = [];
  let text = '';
  for (let i = 0; i < 5; i++) {
    const res = await c.messages.create({ model: config.crm.smsModel, max_tokens: 700, system, tools: tools(), messages: convo });
    aiControl.recordUsage('text', config.crm.smsModel, res.usage);
    text = res.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
    const uses = res.content.filter((b) => b.type === 'tool_use');
    if (!uses.length || res.stop_reason !== 'tool_use') break;
    convo.push({ role: 'assistant', content: res.content });
    const results = [];
    for (const u of uses) results.push({ type: 'tool_result', tool_use_id: u.id, content: await runTool(dealId, u, actions, lookups) });
    convo.push({ role: 'user', content: results });
  }
  return { text, actions, lookups };
}

async function runTool(dealId, u, actions, lookups = []) {
  const input = u.input || {};
  try {
    if (u.name === 'lookup_properties') {
      if (!airtable.isConfigured()) return 'Property list not connected.';
      const found = await airtable.search(input.query);
      const out = found.length ? found.map((r, i) => `#${i + 1}\n${airtable.describe(r)}`).join('\n\n') : 'No matching properties found.';
      if (found.length) lookups.push(out);
      return out;
    }
    if (u.name === 'save_details') { crm.updateDeal(dealId, input); actions.push({ type: 'save', input }); return 'Saved.'; }
    if (u.name === 'set_stage') {
      const s = crm.stageByName(input.stage);
      if (!s) return 'Unknown stage.';
      // Stage texts are skipped here: Claude's own reply covers it.
      crm.moveStage(dealId, s.id, { by: 'AI', sendAutoText: false });
      actions.push({ type: 'stage', stage: s.name });
      return `Moved to ${s.name}.`;
    }
    if (u.name === 'hand_off_to_team') { actions.push({ type: 'handoff', reason: input.reason }); return 'Team alerted. Tell them briefly that someone will follow up shortly.'; }
  } catch (e) { return `Error: ${e.message}`; }
  return 'Unknown tool.';
}

// Debounced per deal so a burst of texts gets one reply.
const timers = new Map();
const chains = new Map();
function scheduleReply(dealId, notify) {
  clearTimeout(timers.get(dealId));
  timers.set(dealId, setTimeout(() => {
    timers.delete(dealId);
    const job = (chains.get(dealId) || Promise.resolve()).then(() => reply(dealId, notify)).catch((e) => console.error('[sms-ai]', e.message));
    chains.set(dealId, job);
  }, config.crm.aiReplyDelayMs));
}

async function reply(dealId, notify) {
  let d = crm.dealById(dealId);
  if (!d || !d.ai_on || d.status !== 'open' || d.do_not_text) return;
  if (!aiControl.switches().text) return; // master switch off: the waiting-on-us flag picks it up
  const last = get('SELECT direction FROM texts WHERE deal_id = ? ORDER BY id DESC LIMIT 1', dealId);
  if (!last || last.direction !== 'in') return;
  const out = await module.exports.generate(dealId);
  d = crm.dealById(dealId);
  if (!d.ai_on || !aiControl.switches().text) return; // someone took over (or switched the AI off) while Claude was writing
  if (out.text) {
    await crm.sendNow(dealId, out.text, 'AI');
    const sent = get("SELECT id FROM texts WHERE deal_id = ? AND sent_by = 'AI' ORDER BY id DESC LIMIT 1", dealId);
    const context = [
      ...all("SELECT body FROM texts WHERE deal_id = ? AND direction = 'in' ORDER BY id DESC LIMIT 15", dealId).map((x) => x.body),
      d.budget, d.notes,
    ].filter(Boolean).join('\n');
    try {
      await aiControl.reviewReply({ channel: 'text', dealId, messageId: sent && sent.id, text: out.text, lookups: out.lookups, context, who: d.name || d.phone });
    } catch (e) { console.warn('[ai-review]', e.message); }
  }
  for (const a of out.actions || []) {
    if (a.type === 'stage') crm.activity(dealId, 'system', `AI moved deal to ${a.stage}`);
    if (a.type === 'handoff') {
      run('UPDATE deals SET ai_on = 0 WHERE id = ?', dealId);
      crm.activity(dealId, 'system', `AI handed off: ${a.reason}`);
      aiControl.flagHandoff({ channel: 'text', dealId, reason: a.reason });
      await notify(`:raising_hand: *Locating lead needs a person:* ${d.name || d.phone}: ${a.reason}${d.property_name ? ` (${d.property_name}${d.tour_at ? `, ${d.tour_at}` : ''})` : ''} ${config.publicUrl}/#d${dealId}`);
    }
  }
}

module.exports = { generate, scheduleReply, reply, DEFAULT_SMS_INSTRUCTIONS };
