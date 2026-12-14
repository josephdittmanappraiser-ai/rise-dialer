// Pipeline, deal page and stage editor. Uses $, esc, when, api and alertBox from app.js.
const CRM = (() => {
  let stages = [];
  let view = 'board';
  let currentDeal = null;
  let lastTextCount = -1;
  const pretty = (p) => { const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(p || ''); return m ? `(${m[1]}) ${m[2]}-${m[3]}` : (p || ''); };
  const money = (n) => (n || n === 0 ? `$${Number(n).toLocaleString()}` : '');

  async function loadStagesList() {
    stages = await api('/stages');
    const sel = $('#filters [name=stage]');
    const keep = sel.value;
    sel.innerHTML = '<option value="">All stages</option>' + stages.map((s) => `<option value="${s.id}">${esc(s.name)}</option>`).join('');
    sel.value = keep;
    return stages;
  }

  // ---- pipeline ------------------------------------------------------------
  function filterQuery() {
    const f = $('#filters');
    const p = new URLSearchParams();
    for (const k of ['q', 'stage', 'status', 'source', 'area', 'beds', 'budget_max']) if (f[k].value) p.set(k, f[k].value);
    if (f.waiting.checked) p.set('waiting', '1');
    if (f.needs_person.checked) p.set('needs_person', '1');
    if (f.move_soon.checked) {
      const t = new Date();
      p.set('move_from', t.toISOString().slice(0, 10));
      p.set('move_to', new Date(t.getTime() + 30 * 86400e3).toISOString().slice(0, 10));
    }
    return p.toString();
  }

  function card(d) {
    const badges = [
      d.unread ? `<span class="pill unread">${d.unread} new</span>` : '',
      !d.ai_on && d.status === 'open' ? '<span class="pill human">Person</span>' : '',
      d.do_not_text ? '<span class="pill">No texts</span>' : '',
      d.source === 'Instagram' ? '<span class="pill bot">IG</span>' : '',
    ].join('');
    const facts = [d.move_date && `📅 ${esc(d.move_date)}`, d.budget && `💵 ${esc(d.budget)}`, d.bedrooms && `🛏 ${esc(d.bedrooms)}`, d.area && `📍 ${esc(d.area)}`].filter(Boolean).join(' · ');
    return `<a class="dcard" draggable="true" data-id="${d.id}" href="#d${d.id}">
      <div class="top"><strong>${esc(d.name || pretty(d.phone) || 'No name')}</strong>${badges}</div>
      ${d.name && d.phone ? `<div class="muted small">${pretty(d.phone)}</div>` : ''}
      ${facts ? `<div class="small">${facts}</div>` : ''}
      ${d.property_name ? `<div class="small">🏢 ${esc(d.property_name)}${d.tour_at ? ` · ${esc(d.tour_at)}` : ''}</div>` : ''}
      ${d.last_text ? `<div class="snip">${esc(d.last_text)}</div>` : ''}
    </a>`;
  }

  async function loadPipeline() {
    if (!stages.length) await loadStagesList();
    const deals = await api(`/deals?${filterQuery()}`);
    const stageFilter = $('#filters [name=stage]').value;
    const shown = stageFilter ? stages.filter((s) => String(s.id) === stageFilter) : stages;
    $('#board').innerHTML = shown.map((s) => {
      const list = deals.filter((d) => d.stage_id === s.id);
      return `<div class="col" data-stage="${s.id}">
        <div class="colhead"><strong>${esc(s.name)}</strong><span class="muted">${list.length}</span></div>
        <div class="cards">${list.map(card).join('') || '<p class="muted small pad">—</p>'}</div>
      </div>`;
    }).join('');
    $('#dealList').innerHTML = `<table><tr><th>Name</th><th>Phone</th><th>Stage</th><th>Move</th><th>Budget</th><th>Beds</th><th>Area</th><th>Property</th><th>Source</th><th>Last text</th></tr>${
      deals.map((d) => `<tr class="click" data-href="#d${d.id}"><td><a href="#d${d.id}">${esc(d.name || '—')}</a>${d.unread ? ' <span class="pill unread">new</span>' : ''}</td><td>${pretty(d.phone)}</td>
        <td>${esc(d.stage ? d.stage.name : '')}</td><td>${esc(d.move_date)}</td><td>${esc(d.budget)}</td><td>${esc(d.bedrooms)}</td><td>${esc(d.area)}</td>
        <td>${esc(d.property_name)}</td><td>${esc(d.source)}</td><td class="snip">${esc(d.last_text)}</td></tr>`).join('') || '<tr><td colspan="10" class="muted">No deals match.</td></tr>'}</table>`;
    $('#board').classList.toggle('hidden', view !== 'board');
    $('#dealList').classList.toggle('hidden', view !== 'list');
    wireDrag();
  }

  function wireDrag() {
    document.querySelectorAll('.dcard').forEach((c) => c.addEventListener('dragstart', (e) => { e.dataTransfer.setData('text/plain', c.dataset.id); }));
    document.querySelectorAll('.col').forEach((col) => {
      col.addEventListener('dragover', (e) => { e.preventDefault(); col.classList.add('over'); });
      col.addEventListener('dragleave', () => col.classList.remove('over'));
      col.addEventListener('drop', async (e) => {
        e.preventDefault(); col.classList.remove('over');
        const id = e.dataTransfer.getData('text/plain');
        const s = stages.find((x) => String(x.id) === col.dataset.stage);
        try {
          await api(`/deals/${id}/stage`, { method: 'POST', body: { stage_id: Number(col.dataset.stage) } });
          if (s && s.auto_text) alertBox(`Moved to ${s.name}. Its automatic text is queued.`);
        } catch (err) { alertBox(err.message); }
        loadPipeline();
      });
    });
  }

  function initPipeline() {
    let t;
    $('#filters').addEventListener('input', () => { clearTimeout(t); t = setTimeout(loadPipeline, 300); });
    $('#filters').addEventListener('submit', (e) => { e.preventDefault(); loadPipeline(); });
    $('#clearFilters').onclick = () => { $('#filters').reset(); loadPipeline(); };
    document.querySelectorAll('[data-view]').forEach((b) => b.addEventListener('click', () => {
      view = b.dataset.view;
      document.querySelectorAll('[data-view]').forEach((x) => x.classList.toggle('on', x === b));
      loadPipeline();
    }));
    $('#dealList').addEventListener('click', (e) => { const tr = e.target.closest('tr[data-href]'); if (tr && !e.target.closest('a')) location.hash = tr.dataset.href; });
    $('#newDeal').onclick = async () => {
      const name = prompt('Name'); if (name === null) return;
      const phone = prompt('Cell phone'); if (phone === null) return;
      try {
        const d = await api('/deals', { method: 'POST', body: { name, phone, source: 'Manual', send_auto_text: confirm('Send the first stage’s intro text now?') } });
        location.hash = `d${d.id}`;
      } catch (e) { alertBox(e.message); }
    };
  }

  // ---- deal page -------------------------------------------------------------
  const FIELDS = [
    ['Lead', [['name', 'Name'], ['phone', 'Cell phone'], ['email', 'Email'], ['move_date', 'Move date'], ['budget', 'Budget'], ['bedrooms', 'Beds'], ['area', 'Area'], ['source', 'Source'], ['owner', 'Owner']]],
    ['Tour & property', [['property_name', 'Property'], ['property_email', 'Property email (guest card)'], ['tour_at', 'Tour'], ['tour_confirmed_at', 'Tour confirmed with property', 'date']]],
    ['Lease & commission', [['unit_number', 'Unit #'], ['move_in_date', 'Move-in date', 'date'], ['rent', 'Monthly rent', 'number'], ['commission_rate', 'Commission %', 'number']]],
    ['Invoice', [['invoice_number', 'Invoice #'], ['invoice_amount', 'Amount', 'number'], ['invoice_sent_at', 'Sent', 'date'], ['paid_at', 'Paid', 'date']]],
  ];

  async function openDeal(id, { sync = true } = {}) {
    if (!stages.length) await loadStagesList();
    currentDeal = id;
    const data = await api(`/deals/${id}${sync ? '?sync=1' : ''}`);
    render(data);
  }
  async function refreshDeal() {
    if (!currentDeal) return;
    const data = await api(`/deals/${currentDeal}`);
    if (data.texts.length !== lastTextCount) render(data, { keepForm: true });
  }

  function render({ deal: d, texts, activities, outbox, instagram }, { keepForm = false } = {}) {
    lastTextCount = texts.length;
    const typed = keepForm && $('#textBox') ? $('#textBox').value : '';
    const commission = d.rent && d.commission_rate ? d.rent * d.commission_rate / 100 : null;
    $('#dealView').innerHTML = `
      <div class="dealhead">
        <div>
          <a href="#pipeline" class="muted">← Pipeline</a>
          <h2 style="margin:4px 0">${esc(d.name || pretty(d.phone) || 'Deal')} <span class="pill ${d.status === 'won' ? 'lead' : d.status === 'lost' ? '' : 'bot'}">${d.status}</span></h2>
          <div class="muted">${pretty(d.phone)} · ${esc(d.source)} · since ${when(d.created_at)}</div>
        </div>
        <div class="row">
          ${d.phone ? `<button id="callBtn" class="call">📞 Call in JustCall</button>` : ''}
          <select id="stageSel">${stages.map((s) => `<option value="${s.id}" ${s.id === d.stage_id ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}</select>
          <button class="secondary" id="guestBtn">Guest card</button>
          <button class="secondary" id="invBtn">Create invoice</button>
          ${d.status === 'open' ? '<button class="secondary" id="wonBtn">Won</button><button class="danger" id="lostBtn">Lost</button>' : '<button class="secondary" id="reopenBtn">Reopen</button>'}
        </div>
      </div>
      <div class="dealgrid">
        <div>
          <form id="dealForm" class="card">
            ${FIELDS.map(([title, fields]) => `<h3>${title}</h3><div class="fgrid">${fields.map(([k, label, type]) => `<label>${label}<input name="${k}" type="${type || 'text'}" ${type === 'number' ? 'step="any"' : ''} value="${esc(type === 'date' && d[k] ? String(d[k]).slice(0, 10) : d[k] ?? '')}"></label>`).join('')}</div>`).join('')}
            ${commission ? `<p class="muted">Commission: ${money(commission.toFixed(2))} (${d.commission_rate}% of ${money(d.rent)})</p>` : ''}
            <label>Notes<textarea name="notes" rows="3">${esc(d.notes || '')}</textarea></label>
            <div class="row">
              <label class="check"><input type="checkbox" name="ai_on" ${d.ai_on ? 'checked' : ''}> AI answers their texts</label>
              <label class="check"><input type="checkbox" name="do_not_text" ${d.do_not_text ? 'checked' : ''}> Do not text</label>
            </div>
            <button type="submit">Save</button> <span class="muted" id="dealSaved"></span>
          </form>
          <div class="card">
            <h3>Activity</h3>
            <form id="noteForm" class="row"><input name="text" class="grow" placeholder="Add a note…"><button>Add</button></form>
            <div class="acts">${activities.map((a) => `<div class="act"><span class="muted small">${when(a.created_at)}</span> ${a.kind === 'note' ? '📝' : a.kind === 'call' ? '📞' : a.kind === 'stage' ? '➡️' : '•'} ${esc(a.text)}</div>`).join('')}</div>
          </div>
          ${instagram.length ? `<div class="card"><h3>Instagram DMs</h3><div class="msgs small">${instagram.map((m) => `<div class="msg ${m.direction}">${esc(m.text)}</div>`).join('')}</div></div>` : ''}
        </div>
        <div class="card textcol">
          <div class="row" style="justify-content:space-between"><h3 style="margin:0">Texts</h3><button class="link" id="syncBtn">↻ Sync from JustCall</button></div>
          <div class="msgs" id="textMsgs">${texts.map((t) => `<div class="msg ${t.direction}">${esc(t.body)}<span class="who">${t.direction === 'in' ? when(t.created_at) : `${esc(t.sent_by || '')} · ${when(t.created_at)}${t.status && t.status !== 'delivered' ? ` · ${esc(t.status)}` : ''}`}</span></div>`).join('') || '<p class="muted pad">No texts yet.</p>'}</div>
          ${outbox.length ? `<div class="queued">${outbox.map((o) => `<div class="small">⏱ ${esc(o.sent_by)} text scheduled ${when(o.send_after)}: “${esc(o.body.slice(0, 80))}${o.body.length > 80 ? '…' : ''}” <button class="link" data-cancel="${o.id}">Cancel</button></div>`).join('')}</div>` : ''}
          <form class="compose" id="textForm">
            <textarea id="textBox" rows="3" placeholder="${d.do_not_text ? 'Opted out of texts' : 'Text from the JustCall line… (pauses the AI for this lead)'}" ${d.do_not_text ? 'disabled' : ''}></textarea>
            <button ${d.do_not_text ? 'disabled' : ''}>Send</button>
          </form>
        </div>
      </div>`;
    if (typed) $('#textBox').value = typed;
    const box = $('#textMsgs'); box.scrollTop = box.scrollHeight;

    if ($('#callBtn')) $('#callBtn').onclick = () => {
      window.open(d.dialer_url, 'justcall', 'width=385,height=665');
      api(`/deals/${d.id}/call`, { method: 'POST' }).catch(() => {});
    };
    $('#stageSel').onchange = async (e) => {
      const s = stages.find((x) => String(x.id) === e.target.value);
      const send = s && s.auto_text ? confirm(`Send the “${s.name}” text now?\n\n${s.auto_text}`) : false;
      try { await api(`/deals/${d.id}/stage`, { method: 'POST', body: { stage_id: Number(e.target.value), send_auto_text: send } }); } catch (err) { alertBox(err.message); }
      openDeal(d.id, { sync: false });
    };
    const status = async (st, reason) => { await api(`/deals/${d.id}/status`, { method: 'POST', body: { status: st, reason } }); openDeal(d.id, { sync: false }); };
    if ($('#wonBtn')) $('#wonBtn').onclick = () => status('won');
    if ($('#lostBtn')) $('#lostBtn').onclick = () => { const r = prompt('Why was it lost?'); if (r !== null) status('lost', r); };
    if ($('#reopenBtn')) $('#reopenBtn').onclick = () => status('open');
    $('#dealForm').onsubmit = async (e) => {
      e.preventDefault();
      const f = e.target;
      const body = {};
      for (const [, fields] of FIELDS) for (const [k] of fields) body[k] = f[k].value;
      body.notes = f.notes.value; body.ai_on = f.ai_on.checked; body.do_not_text = f.do_not_text.checked;
      try { await api(`/deals/${d.id}`, { method: 'PUT', body }); $('#dealSaved').textContent = 'Saved ✓'; setTimeout(() => openDeal(d.id, { sync: false }), 700); }
      catch (err) { alertBox(err.message); }
    };
    $('#noteForm').onsubmit = async (e) => { e.preventDefault(); if (!e.target.text.value.trim()) return; await api(`/deals/${d.id}/note`, { method: 'POST', body: { text: e.target.text.value } }); openDeal(d.id, { sync: false }); };
    $('#textForm').onsubmit = async (e) => {
      e.preventDefault();
      const text = $('#textBox').value.trim(); if (!text) return;
      try { await api(`/deals/${d.id}/text`, { method: 'POST', body: { text } }); $('#textBox').value = ''; openDeal(d.id, { sync: false }); }
      catch (err) { alertBox(err.message); }
    };
    $('#syncBtn').onclick = () => openDeal(d.id);
    $('#guestBtn').onclick = async () => {
      const g = await api(`/deals/${d.id}/guest-card`);
      if (g.email_ready) {
        const to = prompt(`Email this guest card to:\n\n${g.text}`, g.to || '');
        if (!to) return;
        try { await api(`/deals/${d.id}/guest-card`, { method: 'POST', body: { to } }); alertBox('Guest card sent.'); openDeal(d.id, { sync: false }); } catch (e) { alertBox(e.message); }
      } else {
        location.href = `mailto:${encodeURIComponent(g.to || '')}?subject=${encodeURIComponent(g.subject)}&body=${encodeURIComponent(g.text)}`;
      }
    };
    $('#invBtn').onclick = async () => {
      try {
        const i = await api('/invoices', { method: 'POST', body: { deal_id: d.id } });
        alertBox(`Invoice ${i.number} created for ${money(i.amount)}. Review and send it from the Invoices tab.`);
        location.hash = 'invoices';
      } catch (e) { alertBox(e.message); }
    };
    document.querySelectorAll('[data-cancel]').forEach((b) => { b.onclick = async () => { await api(`/outbox/${b.dataset.cancel}`, { method: 'DELETE' }); openDeal(d.id, { sync: false }); }; });
  }

  // ---- stages editor ---------------------------------------------------------
  async function loadStages() {
    await loadStagesList();
    const st = await api('/crm/status').catch(() => ({}));
    if (st.textHours) $('#textHours').textContent = st.textHours.replace('-', '–');
    $('#stages').innerHTML = '';
    stages.forEach((s) => $('#stages').appendChild(stageForm(s)));
    const cs = await api('/crm/settings');
    const f = $('#smsSettings');
    f.sms_instructions.value = cs.sms_instructions;
    f.onsubmit = async (e) => { e.preventDefault(); await api('/crm/settings', { method: 'PUT', body: { sms_instructions: f.sms_instructions.value } }); $('#smsSaved').textContent = 'Saved ✓'; setTimeout(() => { $('#smsSaved').textContent = ''; }, 2500); };
  }
  function stageForm(s) {
    const f = $('#stageTpl').content.firstElementChild.cloneNode(true);
    for (const k of ['name', 'position', 'auto_text', 'followup_days', 'max_followups', 'followup_text']) f[k].value = s[k] ?? '';
    f.is_won.checked = Boolean(s.is_won);
    f.onsubmit = async (e) => {
      e.preventDefault();
      const body = { name: f.name.value, position: Number(f.position.value) || 0, auto_text: f.auto_text.value, followup_days: f.followup_days.value, max_followups: f.max_followups.value, followup_text: f.followup_text.value, is_won: f.is_won.checked };
      const saved = s.id ? await api(`/stages/${s.id}`, { method: 'PUT', body }) : await api('/stages', { method: 'POST', body });
      s.id = saved.id; stages = [];
      $('[data-saved]', f).textContent = 'Saved ✓'; setTimeout(() => { $('[data-saved]', f).textContent = ''; }, 2000);
    };
    $('[data-delete]', f).onclick = async () => {
      if (s.id && !confirm(`Delete stage “${s.name}”?`)) return;
      try { if (s.id) await api(`/stages/${s.id}`, { method: 'DELETE' }); f.remove(); stages = []; } catch (err) { alertBox(err.message); }
    };
    return f;
  }
  function initStages() {
    $('#newStage').onclick = () => { const f = stageForm({ name: 'New stage', position: stages.length, followup_days: 0, max_followups: 0 }); $('#stages').appendChild(f); f.name.focus(); };
  }

  async function loadCrmStatus() {
    const s = await api('/crm/status');
    const yes = (v, ok, no) => (v ? `<span class="ok">✓ ${ok}</span>` : `<span class="bad">✗ ${no}</span>`);
    $('#crmStatus').innerHTML = `
      <p>JustCall texting: ${yes(s.justcall, `on (${esc(s.justcallNumbers.join(', '))})`, 'needs JUSTCALL_API_KEY, JUSTCALL_API_SECRET and JUSTCALL_NUMBER')}</p>
      <p>JustCall webhook (JustCall → Settings → Webhooks, events: SMS Received, SMS Sent, SMS Status Updated):<br><code>${esc(s.justcallWebhookUrl)}</code>
        ${s.lastJustcallWebhookAt ? `<br><span class="muted">last event ${when(s.lastJustcallWebhookAt)}</span>` : '<br><span class="muted">no events received yet</span>'}</p>
      <p>Airtable property list: ${yes(s.airtable, 'connected', 'needs AIRTABLE_TOKEN, AIRTABLE_BASE_ID, AIRTABLE_TABLE')}</p>
      <p>AI texting model: <code>${esc(s.smsModel)}</code> · automatic texts between ${esc(s.textHours)}h Central</p>`;
  }

  // ---- invoices ---------------------------------------------------------------
  async function loadInvoices() {
    const list = await api(`/invoices?status=${$('#invStatus').value}`);
    $('#invTable').innerHTML = `<tr><th>#</th><th>Property</th><th>Resident</th><th>Unit</th><th>Move-in</th><th>Amount</th><th>Status</th><th>Sent</th><th></th></tr>` + (list.map((i) => `<tr>
      <td><a href="${esc(i.view_url)}" target="_blank" rel="noopener">${esc(i.number)}</a></td>
      <td>${esc(i.property_name)}<div class="muted small">${esc(i.property_email || 'no email')}</div></td>
      <td>${i.deal_id ? `<a href="#d${i.deal_id}">${esc(i.tenant_name || i.deal_name || '')}</a>` : esc(i.tenant_name)}</td>
      <td>${esc(i.unit_number)}</td><td>${esc(i.move_in_date)}</td><td>${money(i.amount)}</td>
      <td><span class="pill ${i.status === 'paid' ? 'lead' : i.status === 'collections' ? 'human' : ''}">${esc(i.status)}</span>${i.reminders_sent ? `<div class="muted small">${i.reminders_sent} reminder(s)</div>` : ''}</td>
      <td>${when(i.sent_at)}</td>
      <td class="row" style="gap:4px">
        ${i.status !== 'paid' ? `<button class="secondary" data-edit="${i.id}">Edit</button><button data-send="${i.id}">Email</button><button class="secondary" data-marksent="${i.id}">Mark sent</button><button class="secondary" data-paid="${i.id}">Paid</button>` : ''}
      </td></tr>`).join('') || '<tr><td colspan="9" class="muted">No invoices.</td></tr>');
    const act = (sel, fn) => document.querySelectorAll(sel).forEach((b) => { b.onclick = async () => { try { await fn(b); } catch (e) { alertBox(e.message); } loadInvoices(); }; });
    act('[data-send]', async (b) => { const i = list.find((x) => String(x.id) === b.dataset.send); const to = prompt('Email invoice to:', i.property_email || ''); if (to) { await api(`/invoices/${i.id}/send`, { method: 'POST', body: { to } }); alertBox(`Invoice ${i.number} emailed.`); } });
    act('[data-marksent]', (b) => api(`/invoices/${b.dataset.marksent}/mark-sent`, { method: 'POST' }));
    act('[data-paid]', (b) => { const dt = prompt('Paid on (YYYY-MM-DD)', new Date().toISOString().slice(0, 10)); return dt ? api(`/invoices/${b.dataset.paid}/paid`, { method: 'POST', body: { paid_date: dt } }) : null; });
    act('[data-edit]', async (b) => {
      const i = list.find((x) => String(x.id) === b.dataset.edit);
      const body = {};
      for (const [k, label] of [['property_name', 'Property'], ['property_email', 'Property email'], ['property_address', 'Property address'], ['tenant_name', 'Resident'], ['unit_number', 'Unit'], ['move_in_date', 'Move-in date'], ['rent', 'Monthly rent'], ['commission_rate', 'Commission %'], ['amount', 'Amount']]) {
        const v = prompt(label, i[k] ?? ''); if (v === null) return; body[k] = v;
      }
      await api(`/invoices/${i.id}`, { method: 'PUT', body });
    });
  }

  // ---- settings: company, import, backups ---------------------------------------
  async function loadAdmin() {
    const c = await api('/company');
    const f = $('#companyForm');
    for (const k of ['company_name', 'company_dba', 'company_address', 'company_phone', 'company_email', 'invoice_prefix', 'invoice_next', 'invoice_terms_days', 'invoice_reminder_days', 'payment_instructions']) f[k].value = c[k] ?? '';
    f.auto_guest_card.checked = c.auto_guest_card === '1';
    $('#emailStatus').innerHTML = c.email_ready ? `<span class="ok">✓ Email on, sending as ${esc(c.mail_from)}</span>` : '<span class="bad">✗ Email off: set SMTP_HOST, SMTP_USER, SMTP_PASS and MAIL_FROM in Railway to email invoices and guest cards</span>';
    f.onsubmit = async (e) => {
      e.preventDefault();
      const body = {};
      for (const k of ['company_name', 'company_dba', 'company_address', 'company_phone', 'company_email', 'invoice_prefix', 'invoice_next', 'invoice_terms_days', 'invoice_reminder_days', 'payment_instructions']) body[k] = f[k].value;
      body.auto_guest_card = f.auto_guest_card.checked ? '1' : '0';
      await api('/company', { method: 'PUT', body });
      $('#companySaved').textContent = 'Saved ✓'; setTimeout(() => { $('#companySaved').textContent = ''; }, 2500);
    };
    const b = await api('/backups');
    $('#backupCard').innerHTML = `
      <p>Nightly backups: ${b.last ? `last one ${when(b.last)}` : 'first one runs tonight'} · ${b.files.length} kept on the server</p>
      <div class="row"><a href="/api/backups/download"><button type="button">Download full backup</button></a>
        <a href="/api/export/deals.csv"><button type="button" class="secondary">Export deals (CSV)</button></a>
        <a href="/api/export/invoices.csv"><button type="button" class="secondary">Export invoices (CSV)</button></a>
        <button type="button" class="secondary" id="backupNow">Back up now</button></div>
      <p style="margin-top:14px">Claude connector link (add as a custom connector in Claude; keep it private):<br><code>${esc(b.mcpUrl)}</code></p>`;
    $('#backupNow').onclick = async () => { await api('/backups', { method: 'POST' }); loadAdmin(); };
    $('#importFile').onchange = async (e) => {
      const file = e.target.files[0]; if (!file) return;
      const text = await file.text();
      const post = (dry) => fetch(`/api/import/pipedrive${dry ? '?dry=1' : ''}`, { method: 'POST', headers: { 'Content-Type': 'text/csv' }, body: text }).then(async (r) => { const j = await r.json(); if (!r.ok) throw new Error(j.error); return j; });
      try {
        const p = await post(true);
        $('#importResult').innerHTML = `<p><b>${p.rows}</b> deals found.</p>
          <p class="muted small">Columns matched: ${Object.entries(p.mapping).map(([k, v]) => `${esc(k)} ← “${esc(v)}”`).join(', ')}</p>
          ${p.newStages.length ? `<p class="muted small">New stages that will be added: ${p.newStages.map(esc).join(', ')}</p>` : ''}
          <div class="tablewrap"><table><tr><th>Name</th><th>Phone</th><th>Stage</th><th>Status</th></tr>${p.sample.map((d) => `<tr><td>${esc(d.name)}</td><td>${esc(d.phone)}</td><td>${esc(d.stage)}</td><td>${esc(d.status)}</td></tr>`).join('')}</table></div>
          <button id="doImport" style="margin-top:10px">Import ${p.rows} deals</button>`;
        $('#doImport').onclick = async () => {
          const r = await post(false);
          $('#importResult').innerHTML = `<p class="ok">Imported: ${r.created} new, ${r.updated} merged with existing, ${r.skipped} skipped.</p>${r.errors.length ? `<p class="bad small">${r.errors.slice(0, 20).map(esc).join('<br>')}</p>` : ''}`;
          stages = [];
        };
      } catch (err) { $('#importResult').innerHTML = `<p class="bad">${esc(err.message)}</p>`; }
    };
  }

  document.addEventListener('DOMContentLoaded', () => {
    initPipeline(); initStages();
    $('#invStatus').addEventListener('change', loadInvoices);
  });
  return { loadPipeline, openDeal, refreshDeal, loadStages, loadCrmStatus, loadInvoices, loadAdmin };
})();
