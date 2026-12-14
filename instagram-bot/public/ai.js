// AI control page: master switches, flags, per-lead AI on/off and performance stats.
// Uses $, esc, when, api and alertBox from app.js.
const AIPAGE = (() => {
  let group = 'all';
  let data = null;
  const pretty = (p) => { const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(p || ''); return m ? `(${m[1]}) ${m[2]}-${m[3]}` : (p || ''); };
  const ago = (iso) => {
    if (!iso) return '';
    const t = Date.parse(iso.endsWith('Z') || iso.includes('+') ? iso : iso.replace(' ', 'T') + 'Z');
    const m = Math.round((Date.now() - t) / 60000);
    if (m < 1) return 'just now';
    if (m < 60) return `${m} min ago`;
    if (m < 48 * 60) return `${Math.round(m / 60)} h ago`;
    return `${Math.round(m / 1440)} days ago`;
  };
  const secs = (s) => (s === null || s === undefined ? '—' : s < 90 ? `${Math.round(s)} sec` : s < 5400 ? `${Math.round(s / 60)} min` : `${Math.round(s / 360) / 10} h`);
  const money = (n) => (n === null || n === undefined ? '—' : `$${Number(n).toFixed(2)}`);
  const pct = (n) => (n === null || n === undefined ? '—' : `${n}%`);
  const GROUPS = [['all', 'All'], ['person', 'Needs a person'], ['waiting', 'Waiting on us'], ['tours', 'Tours & guest cards'], ['mistakes', 'AI mistakes']];
  const RULES = {
    human_claim: 'Said it was a person', cash_amount: 'Wrong cash-back amount', cash_fixed: 'Cash back not “up to $500”', cash_wording: 'Offer wording',
    ig_price: 'Price on Instagram', price_unchecked: 'Price without lookup', price_not_listed: 'Price not in list', ig_special: 'Special on Instagram',
    special_unchecked: 'Special without lookup', special_not_listed: 'Special not in list', tour_confirmed: 'Said tour confirmed', too_long: 'Too long', formatting: 'Formatting symbols',
  };

  async function load() {
    const days = $('#aiDays').value;
    try { data = await api(`/ai/overview?days=${days}`); }
    catch (e) { $('#aiFlags').innerHTML = `<p class="bad">${esc(e.message)}</p>`; return; }
    render();
    badge(data.counts);
  }

  function badge(c) {
    const a = document.querySelector('nav a[data-tab="ai"]');
    if (!a) return;
    a.innerHTML = `AI${c && c.total ? ` <span class="navcount ${c.high ? 'hot' : ''}">${c.total}</span>` : ''}`;
  }
  async function refreshBadge() { try { const d = await api('/ai/overview?days=1'); badge(d.counts); } catch {} }

  function render() {
    const { switches: sw, health: h, counts: c, stats: s } = data;
    // ---- switches & health
    const sw1 = (ch, label, on, at) => `
      <div class="switchrow ${on ? 'on' : 'off'}">
        <div><strong>${label}</strong><div class="muted small">${on ? 'Answering leads' : 'Off: no AI replies; waiting leads get flagged'}${at ? ` · changed ${ago(at)}` : ''}</div></div>
        <button type="button" class="toggle ${on ? 'on' : ''}" data-switch="${ch}" data-on="${on ? 1 : 0}" aria-pressed="${on}" aria-label="${label}"><span></span></button>
      </div>`;
    const dot = (ok, label, extra = '') => `<span class="health ${ok ? 'ok' : 'bad'}">${ok ? '●' : '○'} ${label}${extra}</span>`;
    $('#aiSwitches').innerHTML = `
      ${sw1('text', 'Texting AI', sw.text, sw.text_changed_at)}
      ${sw1('instagram', 'Instagram AI', sw.instagram, sw.instagram_changed_at)}
      <div class="healthrow">
        ${dot(h.claude, 'Claude')}${dot(h.justcall, 'JustCall', h.last_text_webhook_at ? ` <span class="muted">· last text ${ago(h.last_text_webhook_at)}</span>` : '')}
        ${dot(h.airtable, 'Property list')}${dot(h.instagram, 'Instagram')}${dot(h.email, 'Email')}${dot(h.slack, 'Slack')}
      </div>
      <p class="muted small" style="margin:8px 0 0">${data.active_leads} open leads have the AI on · flags checked ${ago(data.last_scan_at) || 'never'}</p>`;
    document.querySelectorAll('[data-switch]').forEach((b) => {
      b.onclick = async () => {
        const turnOn = b.dataset.on !== '1';
        if (!turnOn && !confirm(`Turn off the ${b.dataset.switch === 'text' ? 'texting' : 'Instagram'} AI for every lead?\n\nNo AI replies go out until you turn it back on. Leads who write in get flagged for a person.`)) return;
        try { await api('/ai/switch', { method: 'POST', body: { channel: b.dataset.switch, on: turnOn } }); } catch (e) { alertBox(e.message); }
        load();
      };
    });

    // ---- chips
    $('#aiChips').innerHTML = GROUPS.map(([k, label]) => {
      const n = k === 'all' ? c.total : c[k] || 0;
      return `<button type="button" class="chip ${group === k ? 'on' : ''} ${k !== 'all' && n ? `g-${k}` : ''}" data-group="${k}">${label}<span>${n}</span></button>`;
    }).join('');
    document.querySelectorAll('[data-group]').forEach((b) => { b.onclick = () => { group = b.dataset.group; render(); }; });

    // ---- flags
    const flags = merge(data.flags.filter((f) => group === 'all' || f.group === group));
    $('#aiFlags').innerHTML = flags.length ? flags.map(flagCard).join('') : `<div class="card empty"><strong>All clear</strong><div class="muted">${group === 'all' ? 'Nothing needs you right now.' : 'Nothing in this group.'}</div></div>`;
    wireFlags();

    // ---- KPIs
    const k = (label, value, sub, tone = '') => `<div class="kpi ${tone}"><div class="muted small">${label}</div><div class="kval">${value}</div>${sub ? `<div class="muted small">${sub}</div>` : ''}</div>`;
    const t = s.text; const ig = s.instagram;
    $('#aiKpis').innerHTML = [
      k('AI replies', (t.replies + ig.replies).toLocaleString(), `${t.replies} texts · ${ig.replies} DMs`),
      k('Median reply time', secs(t.median_reply_seconds), 'texts, from their message'),
      k('Leads the AI handled', (t.leads + ig.chats).toLocaleString(), `${t.leads} by text · ${ig.chats} on Instagram`),
      k('Handed to a person', (t.handoffs + ig.handoffs).toLocaleString(), t.handoff_rate !== null ? `${pct(t.handoff_rate)} of texting leads` : ''),
      k('Numbers captured (IG)', ig.numbers_captured.toLocaleString(), ig.capture_rate !== null ? `${pct(ig.capture_rate)} of new chats` : ''),
      k('Tours booked by AI', s.tours_booked_by_ai.toLocaleString(), `${s.ai_stage_moves} stage moves by AI`),
      k('AI mistakes', s.mistakes.total.toLocaleString(), s.mistakes.per_100_replies !== null ? `${s.mistakes.per_100_replies} per 100 replies · ${s.mistakes.high} serious` : '', s.mistakes.high ? 'warnk' : ''),
      k('AI cost', money(s.cost.total), `${money(s.cost.per_day)}/day${s.cost.per_lead !== null ? ` · ${money(s.cost.per_lead)}/lead` : ''}${s.cost.unpriced ? ' · some models unpriced' : ''}`),
    ].join('');

    // ---- chart: AI replies per day with flags
    $('#aiChart').innerHTML = chart(s.series);

    // ---- funnel
    const top = Math.max(1, ...s.funnel.map((f) => f.count));
    $('#aiFunnel').innerHTML = `<h3>Leads created in this period, how far they got</h3>${s.funnel.map((f) => `
      <div class="frow"><span>${esc(f.step)}</span><div class="fbar"><i style="width:${Math.round((f.count / top) * 100)}%"></i></div><b>${f.count}</b></div>`).join('')}`;
    const rules = Object.entries(s.mistakes.by_rule).sort((a, b) => b[1] - a[1]);
    $('#aiMistakeRules').innerHTML = `<h3>AI mistakes by type</h3>${rules.length ? rules.map(([r, n]) => `<div class="frow"><span>${esc(RULES[r] || r)}</span><b>${n}</b></div>`).join('') : '<p class="muted">None in this period.</p>'}
      <p class="muted small">Fix repeat mistakes in the <a href="#stages">texting instructions</a> or the <a href="#settings">Instagram instructions</a>.</p>`;

    // ---- paused leads
    const p = data.paused;
    $('#aiPaused').innerHTML = `
      <form id="pauseSearch" class="row"><input name="q" class="grow" placeholder="Pause the AI for a lead: name or phone"><button>Find</button></form>
      <div id="pauseResults"></div>
      <h3 style="margin-top:14px">AI off for these leads (${p.deals.length + p.chats.length})</h3>
      ${p.deals.length || p.chats.length ? `<div class="plist">${p.deals.map((d) => `
        <div class="prow"><a href="#d${d.id}"><strong>${esc(d.name || pretty(d.phone) || `Deal ${d.id}`)}</strong></a>
          <span class="muted small">${esc(d.stage || '')}${d.last_inbound_at && d.last_inbound_at > (d.last_outbound_at || '') ? ' · <span class="bad">waiting on us</span>' : ''}</span>
          <button type="button" class="secondary" data-dealai="${d.id}" data-on="1">Turn AI on</button></div>`).join('')}
        ${p.chats.map((cv) => `
        <div class="prow"><a href="#c${cv.id}"><strong>${esc(cv.name || (cv.username ? '@' + cv.username : 'Instagram user'))}</strong></a>
          <span class="muted small">Instagram</span>
          <button type="button" class="secondary" data-convai="${cv.id}" data-on="1">Turn AI on</button></div>`).join('')}</div>` : '<p class="muted">The AI is on for every open lead.</p>'}`;
    wireLeadToggles();
    $('#pauseSearch').onsubmit = async (e) => {
      e.preventDefault();
      const q = e.target.q.value.trim(); if (!q) return;
      const rows = await api(`/deals?q=${encodeURIComponent(q)}`);
      $('#pauseResults').innerHTML = rows.length ? `<div class="plist">${rows.slice(0, 8).map((d) => `
        <div class="prow"><a href="#d${d.id}"><strong>${esc(d.name || pretty(d.phone))}</strong></a><span class="muted small">${esc(d.stage ? d.stage.name : '')} · AI ${d.ai_on ? 'on' : 'off'}</span>
          <button type="button" class="${d.ai_on ? 'danger' : 'secondary'}" data-dealai="${d.id}" data-on="${d.ai_on ? 0 : 1}">${d.ai_on ? 'Pause AI' : 'Turn AI on'}</button></div>`).join('')}</div>` : '<p class="muted small">No open leads match.</p>';
      wireLeadToggles();
    };

    // ---- settings & history
    const st = data.settings;
    const models = [...new Set([st.models.text, st.models.instagram, ...Object.keys(st.prices)])];
    $('#aiSettings').innerHTML = `
      <form id="aiSettingsForm">
        <label style="max-width:320px">Flag a lead as waiting on us after (minutes)<input name="waiting_minutes" type="number" min="5" max="1440" value="${st.waiting_minutes}"></label>
        <p class="muted small">Models in use: texting <code>${esc(st.models.text)}</code>, Instagram <code>${esc(st.models.instagram)}</code>. Prices are dollars per million tokens, used for the cost numbers.</p>
        <div class="tablewrap"><table><tr><th>Model</th><th>Input $/M</th><th>Output $/M</th></tr>${models.map((m) => `
          <tr><td><code>${esc(m)}</code></td><td><input data-price="${esc(m)}" data-k="input" type="number" step="0.01" min="0" value="${st.prices[m] ? st.prices[m].input : ''}"></td>
          <td><input data-price="${esc(m)}" data-k="output" type="number" step="0.01" min="0" value="${st.prices[m] ? st.prices[m].output : ''}"></td></tr>`).join('')}</table></div>
        <button type="submit" style="margin-top:10px">Save</button> <span class="muted" id="aiSettingsSaved"></span>
      </form>
      <h3 style="margin-top:18px">Recently cleared</h3>
      ${data.resolved.length ? data.resolved.map((f) => `<div class="act"><span class="muted small">${ago(f.resolved_at)}</span> ${esc(f.title)}${f.who ? ` · ${esc(f.who)}` : ''} <span class="muted small">(${esc(f.resolved_by || '')})</span></div>`).join('') : '<p class="muted">Nothing yet.</p>'}`;
    $('#aiSettingsForm').onsubmit = async (e) => {
      e.preventDefault();
      const prices = {};
      document.querySelectorAll('[data-price]').forEach((i) => {
        if (i.value === '') return;
        prices[i.dataset.price] = prices[i.dataset.price] || {};
        prices[i.dataset.price][i.dataset.k] = Number(i.value);
      });
      await api('/ai/settings', { method: 'PUT', body: { waiting_minutes: Number(e.target.waiting_minutes.value), prices } });
      $('#aiSettingsSaved').textContent = 'Saved ✓'; setTimeout(load, 800);
    };
  }

  // Several problems in one AI message show as one card.
  const whoLink = (f) => (f.who ? ` · ${f.deal_id ? `<a href="#d${f.deal_id}">${esc(f.who)}</a>` : f.conversation_id ? `<a href="#c${f.conversation_id}">${esc(f.who)}</a>` : esc(f.who)}` : '');
  function merge(flags) {
    const out = [];
    const byMsg = new Map();
    for (const f of flags) {
      if (f.kind !== 'mistake') { out.push({ ...f, ids: [f.id], problems: null }); continue; }
      const key = String(f.auto_key || f.id).replace(/:[a-z_]+$/, '');
      let card = byMsg.get(key);
      if (!card) { card = { ...f, ids: [], problems: [] }; byMsg.set(key, card); out.push(card); }
      card.ids.push(f.id);
      card.problems.push(f);
      if (f.severity === 'high') card.severity = 'high';
    }
    return out;
  }

  function flagCard(f) {
    const open = f.deal_id ? `<a class="btnlink" href="#d${f.deal_id}">Open lead</a>` : f.conversation_id ? `<a class="btnlink" href="#c${f.conversation_id}">Open chat</a>` : '';
    const act = (action, label, cls = 'secondary') => `<button type="button" class="${cls}" data-flag="${f.ids.join(',')}" data-action="${action}">${label}</button>`;
    const aiBtn = f.ai_on === false ? act('ai_on', 'Turn AI back on') : '';
    const pauseBtn = f.ai_on ? `<button type="button" class="danger" data-pause="${f.deal_id || ''}" data-pausec="${f.conversation_id || ''}">Pause AI for this lead</button>` : '';
    let buttons = '';
    if (f.kind === 'needs_person') buttons = `${act('done', 'Handled', '')}${aiBtn}`;
    else if (f.kind === 'waiting' || f.kind === 'ig_waiting') buttons = `${f.ai_on === false ? act('ai_on', 'Let the AI answer', '') : ''}${act('done', 'Handled')}`;
    else if (f.kind === 'tour') buttons = act('confirm_tour', 'Confirmed with property', '');
    else if (f.kind === 'guest_card') buttons = `${act('guest_card', 'Send guest card', '')}${act('done', 'Sent another way')}`;
    else if (f.kind === 'tour_passed') buttons = `${act('toured', 'Move to Toured', '')}${act('done', 'Dismiss')}`;
    else if (f.kind === 'mistake') buttons = `${act('done', 'Fixed', '')}${act('fine', 'Looks fine')}${pauseBtn}`;
    const label = { person: 'Needs a person', waiting: 'Waiting on us', tours: 'Tours & guest cards', mistakes: 'AI mistake' }[f.group] || '';
    return `<div class="card flag sev-${f.severity}">
      <div class="fhead"><span class="ftag g-${f.group}">${label}</span><span class="muted small">${f.channel === 'instagram' ? 'Instagram' : 'Text'} · ${ago(f.created_at)}</span></div>
      ${f.problems && f.problems.length > 1 ? `
      <div class="ftitle"><strong>${f.problems.length} problems in one AI message</strong>${whoLink(f)}</div>
      <ul class="fprobs">${f.problems.map((p) => `<li class="sev-${p.severity}"><strong>${esc(p.title)}</strong>${p.detail ? ` · ${esc(p.detail)}` : ''}</li>`).join('')}</ul>` : `
      <div class="ftitle"><strong>${esc(f.title)}</strong>${whoLink(f)}</div>
      ${f.detail ? `<div class="fdetail">${esc(f.detail)}</div>` : ''}`}
      ${f.quote ? `<blockquote>${esc(f.quote)}</blockquote>` : ''}
      <div class="row factions">${buttons}${open}</div>
    </div>`;
  }

  function wireFlags() {
    document.querySelectorAll('[data-flag]').forEach((b) => {
      b.onclick = async () => {
        const ids = b.dataset.flag.split(',');
        const f = data.flags.find((x) => String(x.id) === ids[0]);
        const body = { action: b.dataset.action };
        if (body.action === 'guest_card') {
          const to = prompt('Email the guest card to:', (f && f.property_email) || '');
          if (!to) return;
          body.to = to;
        }
        if (body.action === 'toured' && !confirm('Move to Toured? This sends the “How did the tour go?” text.')) return;
        b.disabled = true;
        try {
          await api(`/ai/flags/${ids[0]}/resolve`, { method: 'POST', body });
          // The rest of a merged card: same outcome, no second guest card or stage move.
          for (const id of ids.slice(1)) await api(`/ai/flags/${id}/resolve`, { method: 'POST', body: { action: body.action === 'fine' ? 'fine' : 'done' } });
        } catch (e) { alertBox(e.message); }
        load();
      };
    });
    document.querySelectorAll('[data-pause]').forEach((b) => {
      b.onclick = async () => {
        if (b.dataset.pause) await api(`/ai/deals/${b.dataset.pause}/ai`, { method: 'POST', body: { on: false } });
        else if (b.dataset.pausec) await api(`/ai/conversations/${b.dataset.pausec}/ai`, { method: 'POST', body: { on: false } });
        load();
      };
    });
  }
  function wireLeadToggles() {
    document.querySelectorAll('[data-dealai]').forEach((b) => {
      b.onclick = async () => { try { await api(`/ai/deals/${b.dataset.dealai}/ai`, { method: 'POST', body: { on: b.dataset.on === '1' } }); } catch (e) { alertBox(e.message); } load(); };
    });
    document.querySelectorAll('[data-convai]').forEach((b) => {
      b.onclick = async () => { try { await api(`/ai/conversations/${b.dataset.convai}/ai`, { method: 'POST', body: { on: b.dataset.on === '1' } }); } catch (e) { alertBox(e.message); } load(); };
    });
  }

  // Bars = AI replies per day, dots = flags raised that day.
  function chart(series) {
    if (!series.length) return '';
    const box = $('#aiChart');
    const W = Math.max(300, Math.round((box && box.clientWidth ? box.clientWidth : 640) - 30)); const H = 180; const pad = { l: 34, r: 10, t: 14, b: 26 };
    const maxR = Math.max(4, ...series.map((x) => x.ai_replies));
    const maxF = Math.max(1, ...series.map((x) => x.flags));
    const bw = (W - pad.l - pad.r) / series.length;
    const y = (v) => pad.t + (H - pad.t - pad.b) * (1 - v / maxR);
    const yf = (v) => pad.t + (H - pad.t - pad.b) * (1 - v / maxF);
    const every = Math.ceil(series.length / Math.max(3, Math.floor(W / 70)));
    const short = (d) => new Date(`${d}T12:00:00`).toLocaleDateString([], { month: 'short', day: 'numeric' });
    const bars = series.map((x, i) => `<rect x="${(pad.l + i * bw + bw * 0.18).toFixed(1)}" y="${y(x.ai_replies).toFixed(1)}" width="${(bw * 0.64).toFixed(1)}" height="${(H - pad.b - y(x.ai_replies)).toFixed(1)}" rx="3" class="cbar"><title>${short(x.day)}: ${x.ai_replies} AI replies, ${x.flags} flags, $${x.cost.toFixed(2)}</title></rect>`).join('');
    const dots = series.map((x, i) => (x.flags ? `<circle cx="${(pad.l + i * bw + bw / 2).toFixed(1)}" cy="${yf(x.flags).toFixed(1)}" r="4" class="cdot"><title>${x.flags} flags</title></circle>` : '')).join('');
    const labels = series.map((x, i) => (i % every === 0 || i === series.length - 1 ? `<text x="${(pad.l + i * bw + bw / 2).toFixed(1)}" y="${H - 8}" text-anchor="middle" class="clab">${short(x.day)}</text>` : '')).join('');
    const grid = [0, 0.5, 1].map((g) => `<line x1="${pad.l}" x2="${W - pad.r}" y1="${y(maxR * g).toFixed(1)}" y2="${y(maxR * g).toFixed(1)}" class="cgrid"/><text x="${pad.l - 6}" y="${(y(maxR * g) + 4).toFixed(1)}" text-anchor="end" class="clab">${Math.round(maxR * g)}</text>`).join('');
    return `<div class="row" style="justify-content:space-between"><h3 style="margin:0">AI replies per day</h3>
      <span class="muted small"><span class="lg bar"></span> replies <span class="lg dot"></span> flags</span></div>
      <svg viewBox="0 0 ${W} ${H}" class="chart" role="img" aria-label="AI replies per day">${grid}${bars}${dots}${labels}</svg>`;
  }

  document.addEventListener('DOMContentLoaded', () => {
    $('#aiDays').addEventListener('change', load);
    $('#aiRefresh').addEventListener('click', load);
  });
  return { load, refreshBadge };
})();
