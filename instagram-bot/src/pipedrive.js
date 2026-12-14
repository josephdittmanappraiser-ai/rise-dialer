// Pushes qualified Instagram leads into Pipedrive: a Person, then a Deal (if a stage is set) or a Lead.
const config = require('./config');

const isConfigured = () => Boolean(config.pipedrive.apiToken);

async function pd(method, path, body) {
  const u = new URL(`${config.pipedrive.apiBase}/${path.replace(/^\//, '')}`);
  u.searchParams.set('api_token', config.pipedrive.apiToken);
  const res = await fetch(u, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.success === false) throw new Error(data.error || data.error_info || `Pipedrive HTTP ${res.status}`);
  return data.data;
}

function noteFor(lead, convo) {
  const rows = [
    ['Instagram', convo.username ? `@${convo.username}` : convo.ig_user_id],
    ['Name', lead.name], ['Phone', lead.phone], ['Email', lead.email],
    ['Move date', lead.move_date], ['Budget', lead.budget], ['Bedrooms', lead.bedrooms],
    ['Area', lead.area], ['Notes', lead.notes],
  ].filter(([, v]) => v);
  return `<b>Instagram DM lead (${config.businessName})</b><br>` + rows.map(([k, v]) => `${k}: ${String(v).replace(/</g, '&lt;')}`).join('<br>');
}

async function pushLead(lead, convo) {
  const owner = config.pipedrive.ownerId ? Number(config.pipedrive.ownerId) : undefined;
  const name = lead.name || (convo.username ? `@${convo.username}` : `Instagram ${convo.ig_user_id}`);
  const person = await pd('POST', 'persons', {
    name,
    phone: lead.phone ? [{ value: lead.phone, primary: true, label: 'mobile' }] : undefined,
    email: lead.email ? [{ value: lead.email, primary: true, label: 'home' }] : undefined,
    owner_id: owner,
  });
  const title = `${name} – Instagram${lead.area ? ` – ${lead.area}` : ''}`;
  let ref;
  if (config.pipedrive.stageId) {
    const deal = await pd('POST', 'deals', {
      title, person_id: person.id, stage_id: Number(config.pipedrive.stageId),
      pipeline_id: config.pipedrive.pipelineId ? Number(config.pipedrive.pipelineId) : undefined, user_id: owner,
    });
    await pd('POST', 'notes', { content: noteFor(lead, convo), deal_id: deal.id, person_id: person.id });
    ref = `deal:${deal.id}`;
  } else {
    const l = await pd('POST', 'leads', { title, person_id: person.id, owner_id: owner });
    await pd('POST', 'notes', { content: noteFor(lead, convo), lead_id: l.id, person_id: person.id });
    ref = `lead:${l.id}`;
  }
  return ref;
}

module.exports = { isConfigured, pushLead };
