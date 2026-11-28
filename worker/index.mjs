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

const recordId = (section,row) => section === 'inventory' ? row.id : row.key;
const patchable = section => ['inventory','finance'].includes(section);
function applyRecordChanges(section,value,changes) {
  const rows = section === 'inventory' ? value : value.orders;
  const result = new Map(rows.map(row => [recordId(section,row),row]));
  for (const {id,before,after} of changes) {
    if (JSON.stringify(result.get(id) ?? null) !== JSON.stringify(before)) return null;
    if (after === null) result.delete(id);
    else result.set(id,after);
  }
  return section === 'inventory' ? [...result.values()] : {...value,orders:[...result.values()]};
}
const houstonTime = new Intl.DateTimeFormat('sv-SE',{
  timeZone:'America/Chicago',dateStyle:'short',timeStyle:'short',hourCycle:'h23'
});
const normalizedSku = row => typeof row.sku === 'string' ? row.sku.trim().toLowerCase() : '';
const held = row => ['reserved','scheduled'].includes(row.localStatus);
function inventoryConflict(previous,next,orders,now = new Date()) {
  const old = new Map(previous.map(row => [row.id,row]));
  const minute = houstonTime.format(now).replace(' ','T');
  for (const row of next) {
    if (!held(row) && row.localStatus !== 'pickedUp') continue;
    const before = old.get(row.id);
    if (before && ['sku','localStatus','holdUntil','pickupAt'].every(key => before[key] === row[key])) continue;
    const sku = normalizedSku(row);
    if (!sku) return 'Enter an Inventory ID for this Houston item.';
    if (held(row) && (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(row.holdUntil || '') ||
        row.holdUntil <= minute || (row.pickupAt && row.pickupAt > row.holdUntil))) {
      return 'Set a future Houston hold expiration that covers the pickup time.';
    }
    if (row.localStatus === 'scheduled' && !row.pickupAt) return 'Enter the pickup appointment.';
    if (row.localStatus === 'pickedUp' && before?.holdUntil && before.holdUntil <= minute) {
      return 'Extend the expired hold before confirming pickup.';
    }
    if (next.some(other => other.id !== row.id && normalizedSku(other) === sku &&
        (other.listing === 'sold' || other.localStatus === 'pickedUp' ||
          (held(other) && (!other.holdUntil || other.holdUntil > minute)))) ||
        orders.some(order => normalizedSku(order) === sku && order.platform !== 'Craigslist' &&
          !['cancelled','pickup','scheduled','pickedUp'].includes(order.fulfillment))) {
      return 'This Inventory ID already has a sale or another hold. Resolve the conflict before saving.';
    }
  }
  return '';
}
const financeRevisionCheck = "COALESCE((SELECT revision FROM shared_records WHERE section='finance'),0)=?";
async function inventoryGuard(db,section,previous,next) {
  if (section !== 'inventory') return {revision:null,error:''};
  const finance = await db.prepare("SELECT revision,payload FROM shared_records WHERE section='finance'").bind().first();
  return {revision:finance?.revision ?? 0,error:inventoryConflict(previous,next,finance ? JSON.parse(finance.payload).orders : [])};
}
function writeSection(db,{section,current,revision,payload,event,financeRevision}) {
  const guarded = financeRevision !== null;
  if (current) {
    const sql = 'UPDATE shared_records SET revision=?,payload=?,change_event=COALESCE(?,change_event) WHERE section=? AND revision=?' +
      (guarded ? ' AND ' + financeRevisionCheck : '');
    return db.prepare(sql).bind(revision,payload,event,section,current.revision,...(guarded ? [financeRevision] : []));
  }
  const sql = 'INSERT INTO shared_records(section,revision,payload,change_event) SELECT ?,1,?,? WHERE ' +
    (guarded ? financeRevisionCheck : '1') + ' ON CONFLICT(section) DO NOTHING';
  return db.prepare(sql).bind(section,payload,event,...(guarded ? [financeRevision] : []));
}
async function patchRecords(db,section,change,actor) {
  if (!Array.isArray(change?.changes) || !change.changes.length || change.changes.length > 250 ||
      new Set(change.changes.map(row => row?.id)).size !== change.changes.length ||
      change.changes.some(row => !row || typeof row.id !== 'string' || !row.id || row.id.length > 500 ||
        !['before','after'].every(field => row[field] === null ||
          (row[field] && typeof row[field] === 'object' && recordId(section,row[field]) === row.id)))) {
    return json({error:'Invalid record changes.'},400);
  }
  const event = JSON.stringify({actor,operation:crypto.randomUUID(),records:change.changes.map(({id,before,after}) =>
    ({id,action:after === null ? 'delete' : before === null ? 'create' : 'update'}))});
  for (let attempt = 0; attempt < 4; attempt++) {
    const current = await db.prepare('SELECT revision,payload FROM shared_records WHERE section = ?').bind(section).first();
    const value = current ? JSON.parse(current.payload) : section === 'inventory' ? [] : {orders:[],payouts:[]};
    const next = applyRecordChanges(section,value,change.changes);
    if (!next) return json({error:'A shared record changed. Load the latest version before editing again.'},409);
    const payload = JSON.stringify(next);
    const revision = (current?.revision ?? 0)+1;
    const guard = await inventoryGuard(db,section,value,next);
    if (guard.error) return json({error:guard.error},409);
    const statement = writeSection(db,{section,current,revision,payload,event,financeRevision:guard.revision});
    if ((await statement.run()).meta.changes) return json({revision,records:next});
  }
  return json({error:'Shared records are busy. Retry after loading the latest version.'},409);
}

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
      const [section,action,...extra] = url.pathname.slice('/api/shared/'.length).split('/');
      if (extra.length || (action && (action !== 'history' || !patchable(section)))) return json({error:'Not found'},404);
      if (section === 'session' && request.method === 'GET') return json({role,sections:permissions[role]});
      if (!permissions[role].includes(section)) return json({error:'This section is outside your role.'},403);
      if (!env.DB) return json({error:'Shared database is not available.'},503);
      if (action === 'history') {
        if (request.method !== 'GET') return json({error:'Method not allowed'},405);
        const history = await env.DB.prepare('SELECT occurred_at,event FROM record_history WHERE section=? ORDER BY id DESC LIMIT 25').bind(section).all();
        return json({history:history.results.map(row => ({at:row.occurred_at,...JSON.parse(row.event)}))});
      }
      if (request.method === 'GET') {
        const row = await env.DB.prepare('SELECT revision, payload FROM shared_records WHERE section = ?').bind(section).first();
        return json(row ? {revision:row.revision,records:JSON.parse(row.payload)} : {revision:0,records:null});
      }
      if (request.method !== 'PUT' && !(request.method === 'PATCH' && patchable(section))) return json({error:'Method not allowed'},405);
      if (request.headers.get('Origin') !== url.origin || !request.headers.get('Content-Type')?.startsWith('application/json')) {
        return json({error:'Submit from the dashboard.'},403);
      }
      const raw = await request.text();
      if (new TextEncoder().encode(raw).length > 500000) return json({error:'Record set exceeds the sync size limit.'},413);
      let change;
      try { change = JSON.parse(raw); }
      catch { return json({error:'Invalid JSON.'},400); }
      if (request.method === 'PATCH') return await patchRecords(env.DB,section,change,request.headers.get('oai-authenticated-user-id'));
      if (!Number.isSafeInteger(change?.revision) || change.revision < 0 || !validRecords(section,change.records)) {
        return json({error:'Invalid record set.'},400);
      }
      const revision = change.revision + 1;
      const payload = JSON.stringify(change.records);
      const current = await env.DB.prepare('SELECT revision,payload FROM shared_records WHERE section=?').bind(section).first();
      if ((current?.revision ?? 0) !== change.revision) return json({error:'Load the latest shared records before publishing.'},409);
      const previous = section === 'inventory' && current ? JSON.parse(current.payload) : [];
      const guard = await inventoryGuard(env.DB,section,previous,change.records);
      if (guard.error) return json({error:guard.error},409);
      const statement = writeSection(env.DB,{section,current,revision,payload,event:null,financeRevision:guard.revision});
      const result = await statement.run();
      if (!result.meta.changes) return json({error:'A teammate saved newer records. Load them before publishing again.'},409);
      return json({revision});
    } catch {
      return json({error:'Shared storage is temporarily unavailable.'},503);
    }
  }
};
