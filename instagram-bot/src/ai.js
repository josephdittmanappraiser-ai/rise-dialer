// Claude writes the DM replies and pulls out lead details with tools.
const Anthropic = require('@anthropic-ai/sdk');
const config = require('./config');
const { getSetting } = require('./db');
const aiControl = require('./ai-control');

const DEFAULT_INSTRUCTIONS = `You are the Instagram DM assistant for Rise Apartments HTX, a free apartment locating service in Houston, Texas. Renters never pay us; the apartment communities do.

Instagram is only for getting their contact info. Everything else (apartment lists, specials, tours) happens by text, so your main goal is their name and cell number, fast.

What we offer renters:
- A free review of their current lease (what they pay now) to see if they can do better.
- Current specials, often 2–3 months free.
- Cash back, always phrased exactly as "up to $500, depending on the place they pick". Never promise a fixed amount.

How to run the chat:
1. Answer their first question briefly and warmly.
2. Ask for their name and best cell number so a locator can text them the best options and specials. If they hesitate, explain it's free and the list is easier to send by text.
3. If it comes up naturally, also note move-in date, budget, bedrooms and area, but don't hold up getting the number for them.
4. Once you have the number, tell them they'll get a text from Rise Apartments shortly, and wrap up.

How to write:
- Sound like a friendly Houston locator texting from their phone, not a company or a bot. Casual, warm, 1–3 short sentences. One question at a time. Emoji are fine but sparing.
- Never make up rents, availability, addresses or specials. If they ask about a specific unit or price, say you'll text them current pricing and ask for their number.
- Only help with renting in the Houston area.
- If they ask whether you're a bot, say you're Rise's virtual assistant and a real locator follows up personally.
- Call save_lead_details every time they share any detail, especially the phone number.
- Call hand_off_to_team if they're upset, ask for a person, or ask something you can't answer.`;

const TOOLS = [
  {
    name: 'save_lead_details',
    description: 'Save any details the renter has shared. Call it whenever they share something new. Only include fields they actually said.',
    input_schema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        phone: { type: 'string', description: 'Phone number as they wrote it' },
        email: { type: 'string' },
        move_date: { type: 'string', description: 'When they want to move, e.g. "Jan 15" or "end of February"' },
        budget: { type: 'string', description: 'Monthly budget, e.g. "$1,200–1,400"' },
        bedrooms: { type: 'string', description: 'e.g. "studio", "1", "2"' },
        area: { type: 'string', description: 'Areas or neighborhoods they want' },
        notes: { type: 'string', description: 'Anything else useful: pets, parking, credit, current rent, etc.' },
      },
    },
  },
  {
    name: 'hand_off_to_team',
    description: 'Stop auto-replying and alert the team to take over this conversation.',
    input_schema: { type: 'object', properties: { reason: { type: 'string' } }, required: ['reason'] },
  },
];

let _client = null;
const client = () => {
  if (!config.ai.anthropicKey) return null;
  if (!_client) _client = new Anthropic({ apiKey: config.ai.anthropicKey });
  return _client;
};
const isConfigured = () => Boolean(config.ai.anthropicKey);

// history: [{direction: 'in'|'out', text}] oldest first. Returns { text, lead: {...}, handoff: reason|null }.
async function generate({ history, ruleContext, lead, username }) {
  const c = client();
  if (!c) return { text: '', lead: {}, handoff: null };
  const instructions = getSetting('ai_instructions') || DEFAULT_INSTRUCTIONS;
  const known = Object.entries(lead || {}).filter(([k, v]) => v && ['name', 'phone', 'email', 'move_date', 'budget', 'bedrooms', 'area', 'notes'].includes(k));
  const system = [
    instructions,
    ruleContext ? `\nAbout the post they came from:\n${ruleContext}` : '',
    username ? `\nTheir Instagram username: @${username}` : '',
    known.length ? `\nDetails already saved (don't ask again):\n${known.map(([k, v]) => `- ${k}: ${v}`).join('\n')}` : '',
    `\nToday is ${new Date().toLocaleDateString('en-US', { timeZone: config.timezone, weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })}.`,
  ].join('');

  // Claude needs strict user/assistant turns starting with the user.
  const messages = [];
  for (const m of history) {
    const role = m.direction === 'in' ? 'user' : 'assistant';
    const text = String(m.text || '').trim() || '[sent an attachment]';
    const last = messages[messages.length - 1];
    if (last && last.role === role) last.content += `\n${text}`;
    else messages.push({ role, content: text });
  }
  if (!messages.length || messages[0].role !== 'user') messages.unshift({ role: 'user', content: '[They reached out on Instagram]' });
  if (messages[messages.length - 1].role !== 'user') return { text: '', lead: {}, handoff: null };

  const saved = {};
  let handoff = null;
  let text = '';
  const convo = messages.map((m) => ({ role: m.role, content: m.content }));
  for (let i = 0; i < 4; i++) {
    const res = await c.messages.create({ model: config.ai.model, max_tokens: 600, system, tools: TOOLS, messages: convo });
    aiControl.recordUsage('instagram', config.ai.model, res.usage);
    text = res.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
    const uses = res.content.filter((b) => b.type === 'tool_use');
    if (!uses.length || res.stop_reason !== 'tool_use') break;
    convo.push({ role: 'assistant', content: res.content });
    const results = [];
    for (const u of uses) {
      if (u.name === 'save_lead_details') {
        for (const [k, v] of Object.entries(u.input || {})) if (v && String(v).trim()) saved[k] = String(v).trim();
        results.push({ type: 'tool_result', tool_use_id: u.id, content: 'Saved.' });
      } else if (u.name === 'hand_off_to_team') {
        handoff = (u.input && u.input.reason) || 'Asked for a person';
        results.push({ type: 'tool_result', tool_use_id: u.id, content: 'The team has been alerted. Tell them briefly that someone will reply soon.' });
      } else {
        results.push({ type: 'tool_result', tool_use_id: u.id, content: 'Unknown tool', is_error: true });
      }
    }
    convo.push({ role: 'user', content: results });
  }
  return { text, lead: saved, handoff };
}

module.exports = { generate, isConfigured, DEFAULT_INSTRUCTIONS };
