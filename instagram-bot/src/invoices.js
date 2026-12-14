// Apartment locating commission invoices (billed to the property) and guest cards.
// Separate from the appraisal / public adjusting invoice app.
const crypto = require('crypto');
const config = require('./config');
const { all, get, run, getSetting, setSetting } = require('./db');
const crm = require('./crm');
const mailer = require('./mailer');

const now = () => new Date().toISOString();
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: config.timezone });
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (n) => `$${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const fmtDate = (s) => { if (!s) return ''; const d = new Date(String(s).length === 10 ? `${s}T12:00:00` : s); return Number.isNaN(d.getTime()) ? String(s) : d.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' }); };

// ---- company details on the invoice (editable on the Settings page) ---------
const COMPANY_DEFAULTS = {
  company_name: 'TX Rising LLC',
  company_dba: 'Rise Apartments HTX',
  company_address: '5514 Imogen Dr, Belton, TX 76513',
  company_phone: '',
  company_email: '',
  payment_instructions: 'Please make checks payable to TX Rising LLC and include the invoice number. Thank you for the partnership!',
  invoice_prefix: 'RA-',
  invoice_next: '1001',
  invoice_terms_days: '30',
  invoice_reminder_days: '14',
  auto_guest_card: '1',
};
const company = () => Object.fromEntries(Object.keys(COMPANY_DEFAULTS).map((k) => [k, getSetting(k) ?? COMPANY_DEFAULTS[k]]));
function saveCompany(fields) {
  for (const k of Object.keys(COMPANY_DEFAULTS)) if (fields[k] !== undefined) setSetting(k, String(fields[k]));
  return company();
}

function nextNumber() {
  const c = company();
  let n = Number(c.invoice_next) || 1001;
  while (get('SELECT 1 FROM invoices WHERE number = ?', `${c.invoice_prefix}${n}`)) n++;
  setSetting('invoice_next', String(n + 1));
  return `${c.invoice_prefix}${n}`;
}

const byId = (id) => get('SELECT * FROM invoices WHERE id = ?', id);
const FIELDS = ['property_name', 'property_email', 'property_address', 'tenant_name', 'unit_number', 'move_in_date', 'rent', 'commission_rate', 'amount', 'issue_date', 'due_date', 'notes'];
const num = (v) => (v === '' || v === null || v === undefined ? null : Number(String(v).replace(/[^\d.]/g, '')) || 0);

function syncDeal(inv) {
  if (!inv.deal_id) return;
  crm.updateDeal(inv.deal_id, {
    invoice_number: inv.number, invoice_amount: inv.amount, invoice_sent_at: inv.sent_at ? inv.sent_at.slice(0, 10) : null,
    paid_at: inv.paid_at ? inv.paid_at.slice(0, 10) : null,
  });
}

// Builds an invoice from a deal (fields can be overridden). Amount = rent × commission % unless given.
function createInvoice({ deal_id, ...over } = {}) {
  const d = deal_id ? crm.dealById(Number(deal_id)) : null;
  if (deal_id && !d) throw new Error('Deal not found');
  const c = company();
  const pick = (k, dk = k) => (over[k] !== undefined && over[k] !== '' ? over[k] : d ? d[dk] : null);
  const rent = num(pick('rent'));
  const rate = num(pick('commission_rate'));
  const amount = over.amount !== undefined && over.amount !== '' ? num(over.amount) : rent && rate ? Math.round(rent * rate) / 100 : 0;
  if (!amount) throw new Error('Add the monthly rent and commission % (or an amount) first.');
  const issue = over.issue_date || today();
  const due = over.due_date || new Date(Date.parse(`${issue}T12:00:00`) + Number(c.invoice_terms_days || 30) * 86400e3).toISOString().slice(0, 10);
  const r = run(`INSERT INTO invoices (number, deal_id, property_name, property_email, property_address, tenant_name, unit_number, move_in_date,
      rent, commission_rate, amount, issue_date, due_date, notes, public_token) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    over.number || nextNumber(), d ? d.id : null, pick('property_name'), pick('property_email'), over.property_address || null,
    pick('tenant_name', 'name'), pick('unit_number'), pick('move_in_date'), rent, rate, amount, issue, due, over.notes || null,
    crypto.randomBytes(16).toString('base64url'));
  const inv = byId(Number(r.lastInsertRowid));
  if (d) { crm.activity(d.id, 'system', `Invoice ${inv.number} created (${money(inv.amount)})`); syncDeal(inv); }
  return inv;
}

function updateInvoice(id, fields) {
  const inv = byId(id);
  if (!inv) throw new Error('Invoice not found');
  const set = {};
  for (const k of FIELDS) if (fields[k] !== undefined) set[k] = ['rent', 'commission_rate', 'amount'].includes(k) ? num(fields[k]) : (String(fields[k]).trim() || null);
  if (fields.status && ['draft', 'sent', 'paid', 'collections', 'void'].includes(fields.status)) set.status = fields.status;
  const keys = Object.keys(set);
  if (keys.length) run(`UPDATE invoices SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`, ...keys.map((k) => set[k]), now(), id);
  const out = byId(id);
  syncDeal(out);
  return out;
}

const publicUrl = (inv) => `${config.publicUrl}/i/${inv.public_token}`;

function renderHtml(inv, { forEmail = false } = {}) {
  const c = company();
  const row = (k, v) => (v ? `<tr><td style="color:#666;padding:4px 16px 4px 0">${k}</td><td style="padding:4px 0">${esc(v)}</td></tr>` : '');
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Invoice ${esc(inv.number)}</title>
<style>body{font:15px/1.5 -apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#1d1d1f;margin:0;background:#f6f6f4}.page{max-width:760px;margin:24px auto;background:#fff;padding:40px;border:1px solid #e3e3e0;border-radius:12px}
h1{margin:0;font-size:28px;letter-spacing:.5px}table{border-collapse:collapse}.items{width:100%;margin-top:24px}.items th{text-align:left;border-bottom:2px solid #1d1d1f;padding:8px 0;font-size:13px;text-transform:uppercase;color:#666}
.items td{padding:10px 0;border-bottom:1px solid #eee}.total{font-size:20px;font-weight:700}.muted{color:#666}.paid{display:inline-block;border:2px solid #1f8a4c;color:#1f8a4c;padding:2px 10px;border-radius:6px;font-weight:700;transform:rotate(-4deg)}
@media print{body{background:#fff}.page{border:0;margin:0}.noprint{display:none}}</style></head><body><div class="page">
<table style="width:100%"><tr><td style="vertical-align:top"><div style="font-size:20px;font-weight:700">${esc(c.company_dba || c.company_name)}</div>
<div class="muted">${c.company_dba ? esc(c.company_name) + '<br>' : ''}${esc(c.company_address)}${c.company_phone ? '<br>' + esc(c.company_phone) : ''}${c.company_email ? '<br>' + esc(c.company_email) : ''}</div></td>
<td style="text-align:right;vertical-align:top"><h1>INVOICE</h1><div>${esc(inv.number)}</div>${inv.status === 'paid' ? '<div class="paid">PAID</div>' : ''}</td></tr></table>
<table style="width:100%;margin-top:28px"><tr><td style="vertical-align:top"><div class="muted" style="font-size:13px;text-transform:uppercase">Bill to</div>
<div style="font-weight:600">${esc(inv.property_name || '')}</div><div class="muted">${esc(inv.property_address || '')}${inv.property_email ? '<br>' + esc(inv.property_email) : ''}</div></td>
<td style="vertical-align:top;text-align:right"><table style="margin-left:auto">${row('Invoice date', fmtDate(inv.issue_date))}${row('Due date', fmtDate(inv.due_date))}</table></td></tr></table>
<table class="items"><tr><th>Description</th><th style="text-align:right">Amount</th></tr>
<tr><td><b>Apartment locating referral commission</b><br><table style="margin-top:6px;font-size:14px">${row('Resident', inv.tenant_name)}${row('Unit', inv.unit_number)}${row('Move-in date', fmtDate(inv.move_in_date))}${row('Monthly rent', inv.rent ? money(inv.rent) : '')}${row('Commission rate', inv.commission_rate ? `${inv.commission_rate}%` : '')}</table></td>
<td style="text-align:right;vertical-align:top">${money(inv.amount)}</td></tr>
<tr><td style="text-align:right;border:0" class="total">Total due</td><td style="text-align:right;border:0" class="total">${money(inv.amount)}</td></tr></table>
${inv.notes ? `<p>${esc(inv.notes)}</p>` : ''}<p class="muted">${esc(c.payment_instructions)}</p>
${forEmail ? `<p><a href="${publicUrl(inv)}">View or print this invoice online</a></p>` : '<p class="noprint"><button onclick="print()" style="padding:8px 14px;border-radius:8px;border:0;background:#1d1d1f;color:#fff;font:inherit;cursor:pointer">Print / Save as PDF</button></p>'}
</div></body></html>`;
}

async function sendInvoice(id, { to } = {}) {
  const inv = byId(id);
  if (!inv) throw new Error('Invoice not found');
  const dest = to || inv.property_email;
  if (!dest) throw new Error('Add the property’s email first.');
  const c = company();
  await mailer.send({
    to: dest,
    subject: `Invoice ${inv.number} – ${inv.tenant_name || 'Resident'}${inv.unit_number ? `, Unit ${inv.unit_number}` : ''} – ${c.company_dba || c.company_name}`,
    html: renderHtml(inv, { forEmail: true }),
    text: `Invoice ${inv.number} for ${money(inv.amount)} (resident ${inv.tenant_name || ''}, unit ${inv.unit_number || ''}, move-in ${fmtDate(inv.move_in_date)}). View: ${publicUrl(inv)}`,
    replyTo: c.company_email || undefined,
  });
  run("UPDATE invoices SET status = CASE WHEN status = 'draft' THEN 'sent' ELSE status END, sent_at = COALESCE(sent_at, ?), property_email = COALESCE(property_email, ?), updated_at = ? WHERE id = ?", now(), dest, now(), id);
  const out = byId(id);
  if (out.deal_id) {
    crm.activity(out.deal_id, 'system', `Invoice ${out.number} emailed to ${dest}`);
    const s = crm.stageByName('Moved in – invoice sent');
    const d = crm.dealById(out.deal_id);
    if (s && d && d.stage_id !== s.id && d.status === 'open') crm.moveStage(d.id, s.id, { by: 'invoice', sendAutoText: false });
  }
  syncDeal(out);
  return out;
}

function markSent(id) {
  run("UPDATE invoices SET status = CASE WHEN status = 'draft' THEN 'sent' ELSE status END, sent_at = COALESCE(sent_at, ?), updated_at = ? WHERE id = ?", now(), now(), id);
  const out = byId(id); syncDeal(out); return out;
}

function markPaid(id, paidDate) {
  const inv = byId(id);
  if (!inv) throw new Error('Invoice not found');
  run("UPDATE invoices SET status = 'paid', paid_at = ?, updated_at = ? WHERE id = ?", paidDate ? `${paidDate}T12:00:00.000Z` : now(), now(), id);
  const out = byId(id);
  if (out.deal_id) {
    const paid = crm.stageByName('Paid');
    if (paid) crm.moveStage(out.deal_id, paid.id, { by: 'invoice', sendAutoText: false });
    run("UPDATE deals SET status = 'won' WHERE id = ?", out.deal_id);
    crm.activity(out.deal_id, 'system', `Invoice ${out.number} paid`);
  }
  syncDeal(out);
  return out;
}

// Reminder emails to the property every N days while unpaid; 6 months unpaid → collections.
async function runReminders(notify = async () => {}) {
  const c = company();
  const days = Number(c.invoice_reminder_days) || 0;
  let reminders = 0;
  let collections = 0;
  const sixMonths = new Date(Date.now() - 182 * 86400e3).toISOString();
  for (const inv of all("SELECT * FROM invoices WHERE status = 'sent' AND sent_at IS NOT NULL")) {
    if (inv.sent_at < sixMonths) {
      run("UPDATE invoices SET status = 'collections', collections_at = ?, updated_at = ? WHERE id = ?", now(), now(), inv.id);
      if (inv.deal_id) {
        const s = crm.stageByName('Collections');
        run('UPDATE deals SET collections_at = ? WHERE id = ?', now(), inv.deal_id);
        if (s) crm.moveStage(inv.deal_id, s.id, { by: 'automation', sendAutoText: false });
        crm.activity(inv.deal_id, 'system', `Invoice ${inv.number} unpaid 6 months: sent to collections`);
      }
      await notify(`:money_with_wings: *Send to collections:* invoice ${inv.number}, ${inv.property_name || 'property'}, ${inv.tenant_name || ''} unit ${inv.unit_number || ''}, ${money(inv.amount)} (sent ${inv.sent_at.slice(0, 10)}) ${config.publicUrl}/#invoices`);
      collections++;
      continue;
    }
    if (!days || !mailer.isConfigured() || !inv.property_email) continue;
    const last = Date.parse(inv.last_reminder_at || inv.sent_at);
    if (Date.now() - last < days * 86400e3) continue;
    try {
      await mailer.send({
        to: inv.property_email,
        subject: `Reminder: invoice ${inv.number} – ${inv.tenant_name || 'Resident'}${inv.unit_number ? `, Unit ${inv.unit_number}` : ''} (${money(inv.amount)})`,
        html: `<p>Hello,</p><p>Just a friendly reminder that invoice <b>${esc(inv.number)}</b> for ${money(inv.amount)} (resident ${esc(inv.tenant_name || '')}${inv.unit_number ? `, unit ${esc(inv.unit_number)}` : ''}, moved in ${esc(fmtDate(inv.move_in_date))}) is still open. Please let us know if you need anything to process it.</p>` + renderHtml(inv, { forEmail: true }),
        text: `Reminder: invoice ${inv.number} for ${money(inv.amount)} is still open. ${publicUrl(inv)}`,
        replyTo: c.company_email || undefined,
      });
      run('UPDATE invoices SET reminders_sent = reminders_sent + 1, last_reminder_at = ? WHERE id = ?', now(), inv.id);
      if (inv.deal_id) crm.activity(inv.deal_id, 'system', `Payment reminder emailed for ${inv.number}`);
      reminders++;
    } catch (e) { console.warn('[invoice reminder]', e.message); }
  }
  return { reminders, collections };
}

// ---- guest cards -------------------------------------------------------------
function guestCard(d) {
  const c = company();
  const lines = [
    ['Client', d.name], ['Phone', d.phone], ['Email', d.email], ['Desired move-in', d.move_date], ['Budget', d.budget],
    ['Bedrooms', d.bedrooms], ['Tour', d.tour_at], ['Notes', d.notes],
  ].filter(([, v]) => v);
  const subject = `Guest card: ${d.name || d.phone} – referred by ${c.company_dba || c.company_name}`;
  const text = `Hello ${d.property_name || ''} team,\n\nPlease register the client below as a referral from ${c.company_dba || c.company_name} (${c.company_name}).\n\n${lines.map(([k, v]) => `${k}: ${v}`).join('\n')}\n\nPlease note us as the referring locator on their application. Thank you!\n${c.company_dba || c.company_name}${c.company_phone ? `\n${c.company_phone}` : ''}${c.company_email ? `\n${c.company_email}` : ''}`;
  const html = `<p>Hello ${esc(d.property_name || '')} team,</p><p>Please register the client below as a referral from <b>${esc(c.company_dba || c.company_name)}</b> (${esc(c.company_name)}).</p><table>${lines.map(([k, v]) => `<tr><td style="color:#666;padding:3px 14px 3px 0">${k}</td><td>${esc(v)}</td></tr>`).join('')}</table><p>Please note us as the referring locator on their application. Thank you!</p><p>${esc(c.company_dba || c.company_name)}${c.company_phone ? `<br>${esc(c.company_phone)}` : ''}${c.company_email ? `<br>${esc(c.company_email)}` : ''}</p>`;
  return { subject, text, html };
}

async function sendGuestCard(dealId, { to } = {}) {
  const d = crm.dealById(dealId);
  if (!d) throw new Error('Deal not found');
  const dest = to || d.property_email;
  if (!dest) throw new Error('Add the property’s email first.');
  const g = guestCard(d);
  const c = company();
  await mailer.send({ to: dest, subject: g.subject, html: g.html, text: g.text, replyTo: c.company_email || undefined });
  run('UPDATE deals SET guest_card_sent_at = ?, property_email = COALESCE(property_email, ?) WHERE id = ?', now(), dest, dealId);
  crm.activity(dealId, 'system', `Guest card emailed to ${dest}`);
  return crm.dealById(dealId);
}

module.exports = {
  COMPANY_DEFAULTS, company, saveCompany, createInvoice, updateInvoice, sendInvoice, markSent, markPaid, byId,
  renderHtml, publicUrl, runReminders, guestCard, sendGuestCard, money,
};
