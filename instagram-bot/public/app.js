const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const when = (iso) => {
  if (!iso) return '';
  const d = new Date(iso.endsWith('Z') || iso.includes('+') ? iso : iso.replace(' ', 'T') + 'Z');
  const today = new Date().toDateString() === d.toDateString();
  return today ? d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : d.toLocaleDateString([], { month: 'short', day: 'numeric' });
};

async function api(path, opts = {}) {
  const res = await fetch(`/api${path}`, {
    method: opts.method || 'GET',
    headers: opts.body ? { 'Content-Type': 'application/json' } : {},
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== '/login') { showLogin(); throw new Error('Not logged in'); }
  if (!res.ok) throw new Error(data.error || `Error ${res.status}`);
  return data;
}

function showLogin() { $('#login').classList.remove('hidden'); $('#app').classList.add('hidden'); }
function showApp() { $('#login').classList.add('hidden'); $('#app').classList.remove('hidden'); route(); }

$('#loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  try { await api('/login', { method: 'POST', body: { email: f.get('email'), password: f.get('password') } }); showApp(); }
  catch (err) { $('#loginError').textContent = err.message; }
});
$('#logout').addEventListener('click', async () => { await api('/logout', { method: 'POST' }); showLogin(); });

// ---- routing -------------------------------------------------------------
let currentConvo = null;
function route() {
  let hash = location.hash.slice(1) || 'pipeline';
  if (/^c\d+$/.test(hash)) { currentConvo = Number(hash.slice(1)); hash = 'inbox'; }
  let dealId = null;
  if (/^d\d+$/.test(hash)) { dealId = Number(hash.slice(1)); hash = 'deal'; }
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('hidden', t.id !== `tab-${hash}`));
  document.querySelectorAll('nav a').forEach((a) => a.classList.toggle('active', a.dataset.tab === (hash === 'deal' ? 'pipeline' : hash)));
  ({ pipeline: CRM.loadPipeline, ai: AIPAGE.load, deal: () => CRM.openDeal(dealId), stages: CRM.loadStages, invoices: CRM.loadInvoices, inbox: loadInbox, keywords: loadRules, leads: loadLeads, comments: loadComments, settings: () => { loadSettings(); CRM.loadCrmStatus(); CRM.loadAdmin(); } }[hash] || CRM.loadPipeline)();
  checkBanner();
  if (hash !== 'ai') AIPAGE.refreshBadge();
}
window.addEventListener('hashchange', route);

async function checkBanner() {
  try {
    const s = await api('/status');
    const b = $('#banner');
    if (!s.connected) { b.innerHTML = 'Instagram isn’t connected yet. Go to <a href="#settings">Settings</a> to finish setup.'; b.classList.remove('hidden'); }
    else if (!s.ai) { b.textContent = 'ANTHROPIC_API_KEY is missing, so the AI can’t reply yet.'; b.classList.remove('hidden'); }
    else b.classList.add('hidden');
    
  } catch {}
}

// ---- inbox ---------------------------------------------------------------
async function loadInbox() {
  const list = await api('/conversations');
  $('#convoList').innerHTML = list.length ? list.map((c) => `
    <div class="citem ${c.id === currentConvo ? 'active' : ''}" data-id="${c.id}">
      <div class="top"><strong>${esc(c.name || (c.username ? '@' + c.username : 'Instagram user'))}</strong><span class="muted">${when(c.last_at)}</span></div>
      <div>${c.username && c.name ? `<span class="muted">@${esc(c.username)}</span>` : ''}
        <span class="pill ${c.mode}">${c.mode === 'bot' ? 'AI' : c.mode === 'human' ? 'Team' : 'Closed'}</span>
        ${c.qualified ? '<span class="pill lead">Lead</span>' : ''}${c.unread ? `<span class="pill unread">${c.unread}</span>` : ''}</div>
      <div class="snip">${esc(c.last_text || '')}</div>
    </div>`).join('') : '<p class="muted pad">No conversations yet. They show up here when someone comments a keyword or DMs the account.</p>';
  document.querySelectorAll('.citem').forEach((el) => el.addEventListener('click', () => { location.hash = `c${el.dataset.id}`; }));
  if (currentConvo) openConvo(currentConvo); else $('.inbox').classList.remove('open');
}

async function openConvo(id) {
  const { conversation: c, messages, lead, rule } = await api(`/conversations/${id}`);
  $('.inbox').classList.add('open');
  const name = c.name || (c.username ? '@' + c.username : 'Instagram user');
  const L = lead || {};
  const field = (k, label) => `<label>${label}<input data-lead="${k}" value="${esc(L[k] || '')}"></label>`;
  $('#thread').innerHTML = `
    <div class="thead">
      <div><button class="link" id="back">←</button> <strong>${esc(name)}</strong>
        ${c.username ? `<a class="muted" href="https://instagram.com/${esc(c.username)}" target="_blank" rel="noopener">@${esc(c.username)}</a>` : ''}
        ${rule ? `<span class="pill">${esc(rule.name)}</span>` : ''}</div>
      <div class="row">
        <label class="check" style="margin:0"><input type="checkbox" id="aiToggle" ${c.mode === 'bot' ? 'checked' : ''}> AI replying</label>
        ${c.mode !== 'closed' ? '<button class="secondary" id="closeBtn">Close</button>' : ''}
      </div>
    </div>
    <div class="msgs" id="msgs">${messages.map((m) => `
      <div class="msg ${m.direction}">${esc(m.text)}<span class="who">${m.direction === 'in' ? when(m.created_at) : `${esc(m.sent_by)} · ${when(m.created_at)}`}</span></div>`).join('')}</div>
    <div class="leadbox">
      <div class="row" style="justify-content:space-between"><strong>Lead details</strong>
        <span>${L.pipedrive_ref ? `<span class="ok">In Pipedrive (${esc(L.pipedrive_ref)})</span>` : L.id ? '<button class="secondary" id="pdBtn">Send to Pipedrive</button>' : ''}
        ${L.pipedrive_error ? `<span class="bad">${esc(L.pipedrive_error)}</span>` : ''}</span></div>
      <div class="grid">${field('name', 'Name')}${field('phone', 'Phone')}${field('move_date', 'Move date')}${field('budget', 'Budget')}${field('bedrooms', 'Beds')}${field('area', 'Area')}${field('email', 'Email')}${field('notes', 'Notes')}</div>
      <button class="secondary" id="saveLead">Save details</button>
    </div>
    <form class="compose" id="compose">
      <textarea rows="2" name="text" placeholder="${c.can_reply ? 'Reply as the team (pauses the AI for this chat)…' : 'Instagram only allows replies within 24 hours of their last message.'}" ${c.can_reply ? '' : 'disabled'}></textarea>
      <button ${c.can_reply ? '' : 'disabled'}>Send</button>
    </form>`;
  const msgs = $('#msgs'); msgs.scrollTop = msgs.scrollHeight;
  $('#back').onclick = () => { currentConvo = null; location.hash = 'inbox'; };
  $('#aiToggle').onchange = async (e) => { await api(`/conversations/${id}/mode`, { method: 'POST', body: { mode: e.target.checked ? 'bot' : 'human' } }); loadInbox(); };
  if ($('#closeBtn')) $('#closeBtn').onclick = async () => { await api(`/conversations/${id}/mode`, { method: 'POST', body: { mode: 'closed' } }); loadInbox(); };
  $('#saveLead').onclick = async () => {
    const body = {}; document.querySelectorAll('[data-lead]').forEach((i) => { if (i.value.trim()) body[i.dataset.lead] = i.value.trim(); });
    await api(`/conversations/${id}/lead`, { method: 'PUT', body }); openConvo(id);
  };
  if ($('#pdBtn')) $('#pdBtn').onclick = async () => {
    try { await api(`/leads/${L.id}/pipedrive`, { method: 'POST' }); openConvo(id); } catch (e) { alertBox(e.message); }
  };
  $('#compose').onsubmit = async (e) => {
    e.preventDefault();
    const text = e.target.text.value.trim(); if (!text) return;
    try { await api(`/conversations/${id}/reply`, { method: 'POST', body: { text } }); openConvo(id); loadInbox(); }
    catch (err) { alertBox(err.message); }
  };
}
function alertBox(msg) { const b = $('#banner'); b.textContent = msg; b.classList.remove('hidden'); setTimeout(checkBanner, 6000); }

// ---- keywords ------------------------------------------------------------
async function loadRules() {
  const rules = await api('/rules');
  $('#rules').innerHTML = '';
  rules.forEach((r) => $('#rules').appendChild(ruleForm(r)));
  if (!rules.length) $('#rules').innerHTML = '<p class="muted">No keywords yet.</p>';
}
function ruleForm(r) {
  const f = $('#ruleTpl').content.firstElementChild.cloneNode(true);
  f.name.value = r.name || '';
  f.active.checked = r.active !== 0;
  f.keywords.value = (r.keywords || []).join(', ');
  f.on_comments.checked = r.on_comments !== 0;
  f.on_dms.checked = r.on_dms !== 0;
  f.comment_replies.value = (r.comment_replies || []).join('\n');
  f.dm_text.value = r.dm_text || '';
  f.ai_context.value = r.ai_context || '';
  f.media_ids.value = (r.media_ids || []).join(', ');
  f.onsubmit = async (e) => {
    e.preventDefault();
    const body = {
      name: f.name.value, active: f.active.checked, keywords: f.keywords.value, on_comments: f.on_comments.checked, on_dms: f.on_dms.checked,
      comment_replies: f.comment_replies.value, dm_text: f.dm_text.value, ai_context: f.ai_context.value, media_ids: f.media_ids.value,
    };
    const saved = r.id ? await api(`/rules/${r.id}`, { method: 'PUT', body }) : await api('/rules', { method: 'POST', body });
    r.id = saved.id;
    $('[data-saved]', f).textContent = 'Saved ✓';
    setTimeout(() => { $('[data-saved]', f).textContent = ''; }, 2500);
  };
  $('[data-delete]', f).onclick = async () => {
    if (r.id && !confirm(`Delete "${r.name}"?`)) return;
    if (r.id) await api(`/rules/${r.id}`, { method: 'DELETE' });
    f.remove();
  };
  return f;
}
$('#newRule').addEventListener('click', () => {
  const f = ruleForm({ name: 'New keyword', active: 1, on_comments: 1, on_dms: 1, comment_replies: ['Sent you a DM! 📩'], dm_text: 'Hey {first_name}! Thanks for commenting 🙌 When are you looking to move?' });
  $('#rules').prepend(f);
  f.name.focus();
});

// ---- leads & comments ----------------------------------------------------
async function loadLeads() {
  const leads = await api('/leads');
  $('#leadsTable').innerHTML = `<tr><th>Updated</th><th>Instagram</th><th>Name</th><th>Phone</th><th>Move</th><th>Budget</th><th>Beds</th><th>Area</th><th>Pipedrive</th></tr>` +
    (leads.length ? leads.map((l) => `<tr>
      <td>${when(l.updated_at)}</td><td><a href="#c${l.conversation_id}">${l.username ? '@' + esc(l.username) : 'open'}</a></td>
      <td>${esc(l.name)}</td><td>${esc(l.phone)}</td><td>${esc(l.move_date)}</td><td>${esc(l.budget)}</td><td>${esc(l.bedrooms)}</td><td>${esc(l.area)}</td>
      <td>${l.pipedrive_ref ? `<span class="ok">${esc(l.pipedrive_ref)}</span>` : l.pipedrive_error ? `<span class="bad">${esc(l.pipedrive_error)}</span>` : l.qualified ? '<span class="warn">not sent</span>' : '<span class="muted">collecting</span>'}</td>
    </tr>`).join('') : '<tr><td colspan="9" class="muted">No leads yet.</td></tr>');
}
async function loadComments() {
  const rows = await api('/comments');
  $('#commentsTable').innerHTML = `<tr><th>When</th><th>From</th><th>Comment</th><th>Post ID</th><th>Result</th></tr>` +
    (rows.length ? rows.map((c) => `<tr><td>${when(c.created_at)}</td><td>${c.username ? '@' + esc(c.username) : esc(c.ig_user_id)}</td><td>${esc(c.text)}</td><td><code>${esc(c.media_id)}</code></td><td>${esc(c.result)}</td></tr>`).join('')
      : '<tr><td colspan="5" class="muted">No comments yet.</td></tr>');
}

// ---- settings ------------------------------------------------------------
async function loadSettings() {
  const [s, st] = await Promise.all([api('/status'), api('/settings')]);
  const yes = (v, ok, no) => (v ? `<span class="ok">✓ ${ok}</span>` : `<span class="bad">✗ ${no}</span>`);
  const params = new URLSearchParams(location.search);
  $('#statusCard').innerHTML = `
    ${params.get('connect') === 'ok' ? '<p class="ok">Instagram connected.</p>' : ''}
    ${params.get('connect') === 'failed' ? `<p class="bad">Connecting failed${s.connectError ? ': ' + esc(s.connectError) : ''}.</p>` : ''}
    <p>Instagram: ${s.connected ? `<span class="ok">✓ connected as @${esc(s.username)}</span>` : '<span class="bad">✗ not connected</span>'}
      ${s.appConfigured ? ` <a href="/auth/instagram/start"><button type="button">${s.connected ? 'Reconnect' : 'Connect Instagram'}</button></a>` : ' <span class="warn">(set IG_APP_ID and IG_APP_SECRET in Railway first)</span>'}</p>
    ${s.connected ? `<p>Webhooks: ${s.subscribedAt ? '<span class="ok">✓ turned on</span>' : `<span class="bad">✗ ${esc(s.subscribeError || 'not turned on')}</span>`} <button type="button" class="secondary" id="subBtn">Turn on again</button>
      ${s.lastWebhookAt ? ` · last event ${when(s.lastWebhookAt)}` : ' · no events received yet'}</p>` : ''}
    <p>AI replies: ${yes(s.ai, `on (${esc(s.aiModel)})`, 'needs ANTHROPIC_API_KEY')}</p>
    <p>Pipedrive: ${yes(s.pipedrive, `on (creates a ${s.pipedriveMode === 'deal' ? 'deal' : 'lead in the Leads Inbox'})`, 'needs PIPEDRIVE_API_TOKEN')}</p>
    <p>Slack alerts: ${yes(s.slack, 'on', 'off (optional SLACK_WEBHOOK_URL)')}</p>
    <hr>
    <p class="muted">Paste these into your Meta app (Instagram → API setup with Instagram login):</p>
    <p>Webhook callback URL<br><code>${esc(s.webhookUrl)}</code></p>
    <p>Verify token<br><code>${esc(s.verifyToken)}</code></p>
    <p>OAuth redirect URI (Business login settings)<br><code>${esc(s.redirectUri)}</code></p>
    <p class="muted">Webhook fields to subscribe: <code>comments</code>, <code>messages</code>, <code>messaging_postbacks</code>.</p>`;
  if ($('#subBtn')) $('#subBtn').onclick = async () => { try { await api('/subscribe', { method: 'POST' }); } catch (e) { alertBox(e.message); } loadSettings(); };
  const f = $('#settingsForm');
  f.ai_instructions.value = st.ai_instructions;
  f.followup_hours.value = st.followup_hours;
  f.followup_text.value = st.followup_text;
  f.onsubmit = async (e) => {
    e.preventDefault();
    await api('/settings', { method: 'PUT', body: { ai_instructions: f.ai_instructions.value, followup_hours: f.followup_hours.value, followup_text: f.followup_text.value } });
    $('#settingsSaved').textContent = 'Saved ✓'; setTimeout(() => { $('#settingsSaved').textContent = ''; }, 2500);
  };
}

setInterval(() => {
  if ($('#app').classList.contains('hidden') || (document.activeElement && document.activeElement.closest('form'))) return;
  const h = location.hash || '#pipeline';
  if (/^#(inbox|c\d+)$/.test(h)) loadInbox();
  else if (/^#d\d+$/.test(h)) CRM.refreshDeal();
  else if (h === '#pipeline') CRM.loadPipeline();
  else if (h === '#ai' && !document.querySelector('#tab-ai details[open]')) AIPAGE.load();
}, 10000);
setInterval(() => { if (!$('#app').classList.contains('hidden') && location.hash !== '#ai') AIPAGE.refreshBadge(); }, 60000);
api('/me').then((m) => (m.loggedIn ? showApp() : showLogin())).catch(showLogin);
