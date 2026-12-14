// Imports a Pipedrive deals export (CSV) into the pipeline. No texts are sent for imported deals.
const crm = require('./crm');
const { get, run } = require('./db');

function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let q = false;
  const s = String(text || '').replace(/^﻿/, '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) {
      if (ch === '"') { if (s[i + 1] === '"') { field += '"'; i++; } else q = false; }
      else field += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && s[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some((c) => c !== '')) rows.push(row);
      row = [];
    } else field += ch;
  }
  row.push(field);
  if (row.some((c) => c !== '')) rows.push(row);
  return rows;
}

// Pipedrive headers look like "Deal - Title", "Person - Phone", "Deal - Stage". Custom fields keep their names.
const RULES = [
  ['name', [/^(person|contact person)( - name)?$/, /person - name/, /^name$/, /contact person/]],
  ['title', [/deal - title/, /^title$/]],
  ['phone', [/phone/]],
  ['email', [/e-?mail/]],
  ['stage', [/deal - stage/, /^stage$/]],
  ['status', [/deal - status/, /^status$/]],
  ['owner', [/owner/]],
  ['created', [/deal created/, /add time/, /created/]],
  ['lost_reason', [/lost reason/]],
  ['value', [/deal - value$/, /^value$/]],
  ['move_date', [/move/]],
  ['budget', [/budget/, /price range/]],
  ['bedrooms', [/bed/]],
  ['area', [/area/, /neighborhood/, /location/, /side of town/]],
  ['property_name', [/property/, /complex/, /community/, /apartment/]],
  ['unit_number', [/unit/]],
  ['rent', [/rent/]],
  ['commission_rate', [/commission/]],
  ['source', [/source/, /channel/]],
];

function mapHeaders(headers) {
  const map = {};
  const used = new Set();
  headers.forEach((h, i) => {
    const key = String(h).toLowerCase().trim();
    for (const [field, pats] of RULES) {
      if (map[field] !== undefined) continue;
      if (field === 'phone' && /owner/.test(key)) continue;
      if (field === 'email' && /owner/.test(key)) continue;
      if (pats.some((p) => p.test(key))) { map[field] = i; used.add(i); break; }
    }
  });
  return { map, used };
}

function rowToDeal(headers, r, { map, used }) {
  const v = (f) => (map[f] !== undefined ? String(r[map[f]] || '').trim() : '');
  const phones = v('phone').split(/[,;]/).map((x) => x.trim()).filter(Boolean);
  const emails = v('email').split(/[,;]/).map((x) => x.trim()).filter(Boolean);
  const extras = headers.map((h, i) => (!used.has(i) && String(r[i] || '').trim() ? `${h}: ${String(r[i]).trim()}` : null)).filter(Boolean);
  const status = v('status').toLowerCase();
  return {
    name: v('name') || v('title').replace(/\s+deal$/i, ''),
    phone: phones[0] || '',
    email: emails[0] || '',
    stage: v('stage'),
    status: /won/.test(status) ? 'won' : /lost/.test(status) ? 'lost' : 'open',
    owner: v('owner'), lost_reason: v('lost_reason'),
    move_date: v('move_date'), budget: v('budget'), bedrooms: v('bedrooms'), area: v('area'),
    property_name: v('property_name'), unit_number: v('unit_number'), rent: v('rent'), commission_rate: v('commission_rate'),
    source: v('source') || 'Pipedrive',
    notes: [v('value') && `Pipedrive value: ${v('value')}`, v('created') && `Created in Pipedrive: ${v('created')}`, ...extras, phones.length > 1 ? `Other phones: ${phones.slice(1).join(', ')}` : ''].filter(Boolean).join('; ').slice(0, 4000),
  };
}

function importCsv(text, { dryRun = false } = {}) {
  const rows = parseCsv(text);
  if (rows.length < 2) throw new Error('That file has no rows.');
  const headers = rows[0];
  const m = mapHeaders(headers);
  const deals = rows.slice(1).map((r) => rowToDeal(headers, r, m));
  const mapping = Object.fromEntries(Object.entries(m.map).map(([f, i]) => [f, headers[i]]));
  const stagesNeeded = [...new Set(deals.map((d) => d.stage).filter(Boolean))];
  const missingStages = stagesNeeded.filter((s) => !crm.stageByName(s));
  const summary = { rows: deals.length, mapping, newStages: missingStages, sample: deals.slice(0, 5), created: 0, updated: 0, skipped: 0, errors: [] };
  if (dryRun) return summary;

  let pos = (get('SELECT MAX(position) AS m FROM stages') || {}).m ?? 0;
  for (const s of missingStages) run('INSERT INTO stages (name, position) VALUES (?, ?)', s, ++pos);
  deals.forEach((d, i) => {
    if (!d.name && !d.phone && !d.email) { summary.skipped++; return; }
    try {
      const stage = d.stage ? crm.stageByName(d.stage) : crm.firstStage();
      if (d.status !== 'open' && d.phone) {
        // Closed deals don't block a new open deal with the same phone, so insert them directly.
        const { deal } = crm.createDeal({ ...d, phone: null }, { stageId: stage.id, sendAutoText: false });
        run('UPDATE deals SET phone = ?, status = ?, lost_reason = ? WHERE id = ?', crm.dealById(deal.id).phone || require('./justcall').e164(d.phone), d.status, d.status === 'lost' ? d.lost_reason || null : null, deal.id);
        summary.created++;
        return;
      }
      const { deal, created } = crm.createDeal(d, { stageId: stage.id, sendAutoText: false });
      if (d.status !== 'open') run('UPDATE deals SET status = ?, lost_reason = ? WHERE id = ?', d.status, d.status === 'lost' ? d.lost_reason || null : null, deal.id);
      if (created) summary.created++; else summary.updated++;
    } catch (e) { summary.errors.push(`Row ${i + 2}: ${e.message}`); }
  });
  summary.sample = undefined;
  return summary;
}

module.exports = { parseCsv, mapHeaders, importCsv };
