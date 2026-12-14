// Read-only lookup of the property / deal list in Airtable, so the AI can answer
// "which property is this?" and send matching apartments. Works with any column names.
const config = require('./config');

let cache = { at: 0, records: [] };
const isConfigured = () => Boolean(config.airtable.token && config.airtable.baseId && config.airtable.table);

async function loadAll() {
  if (Date.now() - cache.at < 10 * 60e3 && cache.records.length) return cache.records;
  const out = [];
  let offset;
  do {
    const u = new URL(`${config.airtable.apiBase}/${config.airtable.baseId}/${encodeURIComponent(config.airtable.table)}`);
    u.searchParams.set('pageSize', '100');
    if (config.airtable.view) u.searchParams.set('view', config.airtable.view);
    if (offset) u.searchParams.set('offset', offset);
    const res = await fetch(u, { headers: { Authorization: `Bearer ${config.airtable.token}` } });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error((data.error && (data.error.message || data.error.type)) || `Airtable HTTP ${res.status}`);
    for (const r of data.records || []) out.push({ id: r.id, fields: r.fields || {} });
    offset = data.offset;
  } while (offset && out.length < 5000);
  cache = { at: Date.now(), records: out };
  return out;
}

const flat = (v) => (Array.isArray(v) ? v.map(flat).join(', ') : v && typeof v === 'object' ? (v.name || v.url || v.filename || JSON.stringify(v)) : String(v ?? ''));

// Plain-text field values for the AI (attachments become their URLs, long text is trimmed).
function describe(r) {
  const parts = [];
  for (const [k, v] of Object.entries(r.fields)) {
    const s = flat(v).trim();
    if (s) parts.push(`${k}: ${s.length > 400 ? s.slice(0, 400) + '…' : s}`);
  }
  return parts.join('\n');
}

// Word-match search across every column; best matches first.
async function search(query, limit = 6) {
  const words = String(query || '').toLowerCase().split(/[^a-z0-9$]+/).filter((w) => w.length > 1);
  if (!words.length) return [];
  const records = await loadAll();
  const scored = records.map((r) => {
    const text = Object.values(r.fields).map(flat).join(' ').toLowerCase();
    const name = flat(Object.values(r.fields)[0]).toLowerCase();
    let score = 0;
    for (const w of words) {
      if (text.includes(w)) score += 1;
      if (name.includes(w)) score += 2;
    }
    return { r, score };
  }).filter((x) => x.score > 0).sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((x) => x.r);
}

module.exports = { isConfigured, search, describe, loadAll, _resetCache: () => { cache = { at: 0, records: [] }; } };
