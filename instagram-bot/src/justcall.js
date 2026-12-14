// JustCall: texts go out through its API; calls open the JustCall dialer with the number filled in.
const config = require('./config');

const isConfigured = () => Boolean(config.justcall.apiKey && config.justcall.apiSecret && config.justcall.numbers.length);
const fromNumber = () => config.justcall.numbers[0] || '';

function e164(input) {
  if (!input) return '';
  const s = String(input).trim();
  const d = s.replace(/[^\d]/g, '');
  if (s.startsWith('+')) return '+' + d;
  if (d.length === 10) return '+1' + d;
  if (d.length === 11 && d.startsWith('1')) return '+' + d;
  return d ? '+' + d : '';
}

const isOurNumber = (n) => config.justcall.numbers.map(e164).includes(e164(n));

async function jc(method, path, { params, body } = {}) {
  const u = new URL(`${config.justcall.apiBase}/${path.replace(/^\//, '')}`);
  for (const [k, v] of Object.entries(params || {})) if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, v);
  const res = await fetch(u, {
    method,
    headers: { Authorization: `${config.justcall.apiKey}:${config.justcall.apiSecret}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.status === 'error') throw new Error(data.message || data.error || `JustCall HTTP ${res.status}`);
  return data;
}

// Returns the JustCall text record.
async function sendText(to, body, from = fromNumber()) {
  const r = await jc('POST', 'texts/new', { body: { justcall_number: e164(from), contact_number: e164(to), body: String(body).slice(0, 1600) } });
  return r.data || r;
}

async function listTexts(contactNumber, { perPage = 50 } = {}) {
  const r = await jc('GET', 'texts', { params: { contact_number: e164(contactNumber), per_page: perPage, sort: 'datetime', order: 'desc' } });
  return Array.isArray(r.data) ? r.data : [];
}

// Opens JustCall's dialer with the number ready to call (JustCall's documented click-to-call link).
const dialerUrl = (phone) => `https://app.justcall.io/dialer?numbers=${encodeURIComponent(e164(phone))}`;

// Normalizes a JustCall text (API record or webhook data) into our shape.
function normalize(t) {
  const dir = String(t.direction || '').toLowerCase();
  const when = t.sms_date && t.sms_time ? new Date(`${t.sms_date}T${t.sms_time}Z`) : null;
  return {
    justcall_id: t.id != null ? String(t.id) : null,
    direction: dir.startsWith('in') ? 'in' : 'out',
    contact_number: e164(t.contact_number),
    justcall_number: e164(t.justcall_number),
    body: (t.sms_info && t.sms_info.body) || t.body || '',
    agent: t.agent_name || '',
    status: t.delivery_status || '',
    created_at: when && !Number.isNaN(when.getTime()) ? when.toISOString() : new Date().toISOString(),
  };
}

module.exports = { isConfigured, fromNumber, e164, isOurNumber, sendText, listTexts, dialerUrl, normalize };
