import { dashboard } from './dashboard.js';

const sections = ['inventory','finance','support','activity','categories','customers','social','vendors'];
const permissions = {
  owner: sections,
  inventory: ['inventory','categories','vendors'],
  finance: ['finance'],
  support: ['support','customers']
};

function authorize(request, env) {
  if (!request.headers.get('oai-authenticated-user-id')) return null;
  const email = request.headers.get('oai-authenticated-user-email')?.trim().toLowerCase();
  if (!email) return null;
  if (email === env.OUTSALERS_OWNER_EMAIL?.trim().toLowerCase()) return 'owner';
  const staff = JSON.parse(env.OUTSALERS_STAFF_ROLES || '{}');
  const role = Object.hasOwn(staff,email) ? staff[email] : null;
  return ['inventory','finance','support'].includes(role) ? role : null;
}

function validRecords(section, value) {
  const rows = list => Array.isArray(list) && list.every(row => row && typeof row === 'object' && !Array.isArray(row));
  return section === 'finance' ? value && rows(value.orders) && rows(value.payouts) : rows(value);
}

const json = (data, status = 200) => Response.json(data,{status,headers:{'Cache-Control':'no-store'}});

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/' && request.method === 'GET') {
      return new Response(dashboard,{headers:{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'}});
    }
    if (!url.pathname.startsWith('/api/shared/')) return json({error:'Not found'},404);
    try {
      const role = authorize(request,env);
      if (!role) return json({error:'Sign in with an approved account.'},403);
      const section = url.pathname.slice('/api/shared/'.length);
      if (section === 'session' && request.method === 'GET') return json({role,sections:permissions[role]});
      if (!permissions[role].includes(section)) return json({error:'This section is outside your role.'},403);
      if (!env.DB) return json({error:'Shared database is not available.'},503);
      if (request.method === 'GET') {
        const row = await env.DB.prepare('SELECT revision, payload FROM shared_records WHERE section = ?').bind(section).first();
        return json(row ? {revision:row.revision,records:JSON.parse(row.payload)} : {revision:0,records:null});
      }
      if (request.method !== 'PUT') return json({error:'Method not allowed'},405);
      if (request.headers.get('Origin') !== url.origin || !request.headers.get('Content-Type')?.startsWith('application/json')) {
        return json({error:'Submit from the dashboard.'},403);
      }
      const raw = await request.text();
      if (new TextEncoder().encode(raw).length > 500000) return json({error:'Record set exceeds the sync size limit.'},413);
      let change;
      try { change = JSON.parse(raw); }
      catch { return json({error:'Invalid JSON.'},400); }
      if (!Number.isSafeInteger(change?.revision) || change.revision < 0 || !validRecords(section,change.records)) {
        return json({error:'Invalid record set.'},400);
      }
      const revision = change.revision + 1;
      const payload = JSON.stringify(change.records);
      const statement = change.revision === 0
        ? env.DB.prepare('INSERT INTO shared_records (section, revision, payload) VALUES (?, 1, ?) ON CONFLICT(section) DO NOTHING').bind(section,payload)
        : env.DB.prepare('UPDATE shared_records SET revision = ?, payload = ? WHERE section = ? AND revision = ?').bind(revision,payload,section,change.revision);
      const result = await statement.run();
      if (!result.meta.changes) return json({error:'A teammate saved newer records. Load them before publishing again.'},409);
      return json({revision});
    } catch {
      return json({error:'Shared storage is temporarily unavailable.'},503);
    }
  }
};
