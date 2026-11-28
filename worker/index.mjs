import { dashboard } from './dashboard.js';

const sections = ['inventory','finance','support','activity','categories','customers','social','vendors','imports','drops','campaigns'];
const permissions = {
  owner: sections,
  inventory: ['inventory','categories','vendors'],
  finance: ['finance','imports'],
  support: ['support','customers']
};

const stores = new Map([['outsellers',''],['harbor-test','store:harbor-test:']]);
const scopedSection = (store,section) => store + section;
const storeSlug = /^[a-z][a-z0-9-]{1,39}$/;
const setupKey = slug => 'store-setup:'+slug;
const identity = request => request.headers.get('oai-authenticated-user-id') ?
  request.headers.get('oai-authenticated-user-email')?.trim().toLowerCase() : null;
const platformOwner = (request,env) => Boolean(identity(request) && identity(request) === env.OUTSALERS_OWNER_EMAIL?.trim().toLowerCase());
async function storeSetup(request,env,url) {
  if (!platformOwner(request,env)) return json({error:'Store setup is restricted to the platform owner.'},403);
  if (!env.DB) return json({error:'Shared database is not available.'},503);
  if (request.method === 'GET') {
    const result = await env.DB.prepare("SELECT revision,payload FROM shared_records WHERE section LIKE 'store-setup:%' ORDER BY section").bind().all();
    return json({stores:result.results.map(row => ({...JSON.parse(row.payload),revision:row.revision}))});
  }
  if (request.method !== 'PUT') return json({error:'Method not allowed'},405);
  if (request.headers.get('Origin') !== url.origin || !request.headers.get('Content-Type')?.startsWith('application/json')) {
    return json({error:'Submit from the dashboard.'},403);
  }
  const raw = await request.text();
  if (raw.length > 12000) return json({error:'Store setup is too large.'},413);
  let form;
  try { form = JSON.parse(raw); } catch { return json({error:'Invalid store settings.'},400); }
  const {slug,name,location,timeZone,channels,fulfillment,members,revision,businessEmail = '',facebookUrl = ''} = form ?? {};
  if (typeof slug !== 'string' || !storeSlug.test(slug) || stores.has(slug) ||
      typeof name !== 'string' || !name.trim() || name.length > 80 ||
      typeof location !== 'string' || location.length > 120 ||
      typeof timeZone !== 'string' || timeZone.length > 80 ||
      typeof channels !== 'string' || channels.length > 200 ||
      !['shipping','pickup','both'].includes(fulfillment) || !Number.isSafeInteger(revision) || revision < 0 ||
      !Array.isArray(members) || !members.length || members.length > 30 ||
      members.some(row => typeof row?.email !== 'string' || row.email.length > 254 ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(row.email) || !Object.hasOwn(permissions,row.role)) ||
      new Set(members.map(row => row.email.toLowerCase())).size !== members.length ||
      !members.some(row => row.role === 'owner')) return json({error:'Enter valid store settings and at least one store owner.'},400);
  if (typeof businessEmail !== 'string' || businessEmail.length > 254 ||
      (businessEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(businessEmail.trim()))) {
    return json({error:'Enter a valid business email.'},400);
  }
  let facebook = '';
  if (facebookUrl) {
    try {
      if (typeof facebookUrl !== 'string' || facebookUrl.length > 500) throw new Error();
      const link = new URL(facebookUrl);
      if (link.protocol !== 'https:' || !['facebook.com','www.facebook.com','m.facebook.com'].includes(link.hostname) ||
          link.username || link.password || link.port) throw new Error();
      facebook = link.href;
    } catch { return json({error:'Enter an HTTPS Facebook profile or Page link.'},400); }
  }
  try { new Intl.DateTimeFormat('en-US',{timeZone}); } catch { return json({error:'Enter a valid IANA time zone, such as America/Chicago.'},400); }
  const settings = {slug,name:name.trim(),location:location.trim(),timeZone,channels:channels.trim(),fulfillment,businessEmail:businessEmail.trim(),facebookUrl:facebook,
    members:members.map(row => ({email:row.email.toLowerCase(),role:row.role})),mode:'test'};
  const key = setupKey(slug);
  const statement = revision === 0 ?
    env.DB.prepare('INSERT INTO shared_records(section,revision,payload) VALUES(?,1,?) ON CONFLICT(section) DO NOTHING').bind(key,JSON.stringify(settings)) :
    env.DB.prepare('UPDATE shared_records SET revision=?,payload=? WHERE section=? AND revision=?').bind(revision+1,JSON.stringify(settings),key,revision);
  if (!(await statement.run()).meta.changes) return json({error:'This store changed or already exists. Reload Store Setup.'},409);
  return json({store:settings,revision:revision+1});
}
async function storeBackup(request,env,url) {
  if (!platformOwner(request,env)) return json({error:'Backups are restricted to the platform owner.'},403);
  if (!env.DB) return json({error:'Shared database is not available.'},503);
  const slug = url.searchParams.get('store') ?? 'outsellers';
  if (!storeSlug.test(slug)) return json({error:'Unknown store.'},404);
  const known = stores.has(slug);
  const registered = known || await env.DB.prepare('SELECT 1 AS found FROM shared_records WHERE section=?').bind(setupKey(slug)).first();
  if (!registered) return json({error:'Unknown store.'},404);
  const prefix = stores.get(slug) ?? 'store:'+slug+':';
  const keys = sections.map(section => scopedSection(prefix,section));
  if (request.method === 'GET') {
    const slots = keys.map(() => '?').join(',');
    const rows = await env.DB.prepare('SELECT section,payload FROM shared_records WHERE section IN ('+slots+')').bind(...keys).all();
    const records = Object.fromEntries(rows.results.map(row => [row.section.slice(prefix.length),JSON.parse(row.payload)]));
    return json({format:'swk-store-records',version:1,source:slug,exportedAt:new Date().toISOString(),records});
  }
  if (request.method !== 'POST') return json({error:'Method not allowed'},405);
  if (known) return json({error:'Choose a new, empty private test store as the restore destination.'},409);
  if (request.headers.get('Origin') !== url.origin || !request.headers.get('Content-Type')?.startsWith('application/json')) {
    return json({error:'Submit from the dashboard.'},403);
  }
  const raw = await request.text();
  if (new TextEncoder().encode(raw).length > 1500000) return json({error:'Backup exceeds the 1.5 MB restore limit.'},413);
  let backup;
  try { backup = JSON.parse(raw); } catch { return json({error:'Invalid backup JSON.'},400); }
  const records = backup?.records;
  if (backup?.format !== 'swk-store-records' || backup.version !== 1 || !records ||
      typeof records !== 'object' || Array.isArray(records) || !Object.keys(records).length ||
      Object.entries(records).some(([section,value]) => !sections.includes(section) || !validRecords(section,value))) {
    return json({error:'Choose a valid SWK store backup with records.'},400);
  }
  if (typeof backup.source !== 'string' || !storeSlug.test(backup.source) || backup.source === 'outsellers') {
    return json({error:'Restore requires a backup from a private test store.'},400);
  }
  if (backup.source === slug) return json({error:'Restore into a different private test store.'},409);
  const values = Object.fromEntries(Object.entries(records).map(([section,value]) => [scopedSection(prefix,section),value]));
  const result = await env.DB.prepare(`
    INSERT INTO shared_records(section,revision,payload)
    SELECT key,1,value FROM json_each(?)
    WHERE NOT EXISTS (SELECT 1 FROM shared_records WHERE substr(section,1,?)=?)
  `).bind(JSON.stringify(values),prefix.length,prefix).run();
  if (!result.meta.changes) return json({error:'The destination already contains shared records.'},409);
  return json({restored:result.meta.changes,store:slug});
}
function authorize(request, env, store, settings) {
  if (settings) {
    if (platformOwner(request,env)) return 'owner';
    return settings.members.find(row => row.email === identity(request))?.role ?? null;
  }
  if (!request.headers.get('oai-authenticated-user-id')) return null;
  const email = request.headers.get('oai-authenticated-user-email')?.trim().toLowerCase();
  if (!email) return null;
  if (email === env.OUTSALERS_OWNER_EMAIL?.trim().toLowerCase()) return 'owner';
  const staff = JSON.parse((store ? env.HARBOR_TEST_STAFF_ROLES : env.OUTSALERS_STAFF_ROLES) || '{}');
  const role = Object.hasOwn(staff,email) ? staff[email] : null;
  return ['inventory','finance','support'].includes(role) ? role : null;
}

function validRecords(section, value) {
  const rows = list => Array.isArray(list) && list.every(row => row && typeof row === 'object' && !Array.isArray(row));
  return section === 'finance' ? value && rows(value.orders) && rows(value.payouts) : rows(value);
}

const json = (data, status = 200) => Response.json(data,{status,headers:{'Cache-Control':'no-store'}});

const payoutId = row => JSON.stringify(['payout',row.key,row.ref]);
const recordId = (section,row) => section !== 'finance' ? row.id :
  typeof row.ref === 'string' && row.ref ? payoutId(row) : row.key;
const patchable = section => ['inventory','finance','customers','imports','drops','campaigns'].includes(section);
function applyRecordChanges(section,value,changes) {
  const rows = section === 'finance' ? [...value.orders,...value.payouts] : value;
  const result = new Map(rows.map(row => [recordId(section,row),row]));
  for (const {id,before,after} of changes) {
    if (JSON.stringify(result.get(id) ?? null) !== JSON.stringify(before)) return null;
    if (after === null) result.delete(id);
    else result.set(id,after);
  }
  const next = [...result.values()];
  return section === 'finance' ? {...value,orders:next.filter(row => !row.ref),payouts:next.filter(row => row.ref)} : next;
}
const storeClock = timeZone => new Intl.DateTimeFormat('sv-SE',{
  timeZone,dateStyle:'short',timeStyle:'short',hourCycle:'h23'
});
const normalizedSku = row => typeof row.sku === 'string' ? row.sku.trim().toLowerCase() : '';
const held = row => ['reserved','scheduled'].includes(row.localStatus);
function inventoryConflict(previous,next,orders,settings,now = new Date()) {
  const old = new Map(previous.map(row => [row.id,row]));
  const minute = storeClock(settings?.timeZone || 'America/Chicago').format(now).replace(' ','T');
  for (const row of next) {
    if (!held(row) && row.localStatus !== 'pickedUp') continue;
    const before = old.get(row.id);
    if (before && ['sku','localStatus','holdUntil','pickupAt'].every(key => before[key] === row[key])) continue;
    if (settings?.fulfillment === 'shipping') return 'This store is configured for shipping only.';
    const sku = normalizedSku(row);
    if (!sku) return 'Enter an Inventory ID for this pickup item.';
    if (held(row) && (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(row.holdUntil || '') ||
        row.holdUntil <= minute || (row.pickupAt && row.pickupAt > row.holdUntil))) {
      return 'Set a future local hold expiration that covers the pickup time.';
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
const financeRevisionCheck = "COALESCE((SELECT revision FROM shared_records WHERE section=?),0)=?";
async function inventoryGuard(db,store,section,previous,next,settings) {
  if (section !== 'inventory') return {revision:null,error:''};
  const finance = await db.prepare("SELECT revision,payload FROM shared_records WHERE section=?").bind(scopedSection(store,'finance')).first();
  return {revision:finance?.revision ?? 0,error:inventoryConflict(previous,next,finance ? JSON.parse(finance.payload).orders : [],settings)};
}
function writeSection(db,{store,section,current,revision,payload,event,financeRevision}) {
  const storageSection = scopedSection(store,section);
  const guarded = financeRevision !== null;
  if (current) {
    const sql = 'UPDATE shared_records SET revision=?,payload=?,change_event=COALESCE(?,change_event) WHERE section=? AND revision=?' +
      (guarded ? ' AND ' + financeRevisionCheck : '');
    return db.prepare(sql).bind(revision,payload,event,storageSection,current.revision,...(guarded ? [scopedSection(store,'finance'),financeRevision] : []));
  }
  const sql = 'INSERT INTO shared_records(section,revision,payload,change_event) SELECT ?,1,?,? WHERE ' +
    (guarded ? financeRevisionCheck : '1') + ' ON CONFLICT(section) DO NOTHING';
  return db.prepare(sql).bind(storageSection,payload,event,...(guarded ? [scopedSection(store,'finance'),financeRevision] : []));
}
async function patchRecords(db,store,section,change,actor,settings) {
  if (!Array.isArray(change?.changes) || !change.changes.length || change.changes.length > 250 ||
      new Set(change.changes.map(row => row?.id)).size !== change.changes.length ||
      change.changes.some(row => !row || typeof row.id !== 'string' || !row.id || row.id.length > 1000 ||
        !['before','after'].every(field => row[field] === null ||
          (row[field] && typeof row[field] === 'object' && recordId(section,row[field]) === row.id)))) {
    return json({error:'Invalid record changes.'},400);
  }
  const event = JSON.stringify({actor,operation:crypto.randomUUID(),records:change.changes.map(({id,before,after}) =>
    ({id,action:after === null ? 'delete' : before === null ? 'create' : 'update'}))});
  for (let attempt = 0; attempt < 4; attempt++) {
    const current = await db.prepare('SELECT revision,payload FROM shared_records WHERE section = ?').bind(scopedSection(store,section)).first();
    const value = current ? JSON.parse(current.payload) : section === 'finance' ? {orders:[],payouts:[]} : [];
    const next = applyRecordChanges(section,value,change.changes);
    if (!next) return json({error:'A shared record changed. Load the latest version before editing again.'},409);
    const payload = JSON.stringify(next);
    const revision = (current?.revision ?? 0)+1;
    const guard = await inventoryGuard(db,store,section,value,next,settings);
    if (guard.error) return json({error:guard.error},409);
    const statement = writeSection(db,{store,section,current,revision,payload,event,financeRevision:guard.revision});
    if ((await statement.run()).meta.changes) return json({revision,records:next});
  }
  return json({error:'Shared records are busy. Retry after loading the latest version.'},409);
}

const taskRoles = {
  sku:['owner','inventory'],pickup:['owner','inventory'],shipment:['owner','inventory','finance'],payout:['owner','finance']
};
const taskTitles = {
  sku:'Match marketplace SKU',pickup:'Resolve Houston pickup conflict',
  shipment:'Prepare shipment',payout:'Review payout discrepancy'
};
function activeTasks(inventory,finance) {
  const tasks = new Map();
  const received = new Map();
  for (const payout of finance.payouts) received.set(payout.key,(received.get(payout.key) ?? 0)+payout.amount);
  const holds = new Map();
  for (const row of inventory.filter(held)) {
    const sku = normalizedSku(row);
    if (sku && !holds.has(sku)) holds.set(sku,row);
  }
  for (const order of finance.orders) {
    const add = (kind,due = '',target = order.key) => {
      const id = JSON.stringify([kind,order.key,target]);
      tasks.set(id,{id,kind,target,product:order.product,platform:order.platform,due});
    };
    const sku = normalizedSku(order);
    const status = order.fulfillment || (['Craigslist','Facebook Marketplace'].includes(order.platform) ? 'pickup' : 'pack');
    if (order.importedSku && !sku && status !== 'cancelled') add('sku');
    if (sku && holds.has(sku) && !['cancelled','pickup','scheduled','pickedUp'].includes(status)) {
      const row = holds.get(sku);
      add('pickup',row.pickupAt?.slice(0,10) || row.holdUntil?.slice(0,10),row.id);
    }
    if (status === 'pack' && (!order.importedSku || sku)) add('shipment',order.fulfillBy);
    const balance = order.gross-order.fees-order.withheld-order.refunds-(received.get(order.key) ?? 0);
    if (order.csvFeesPending || balance) add('payout');
  }
  return tasks;
}
async function operationsEndpoint(request,env,url,role,store) {
  const db = env.DB;
  const snapshot = await db.prepare("SELECT section,revision,payload FROM shared_records WHERE section IN (?,?) OR section LIKE ?")
    .bind(scopedSection(store,'inventory'),scopedSection(store,'finance'),scopedSection(store,'task:%')).all();
  const sets = new Map(snapshot.results.map(row => [row.section.slice(store.length),row]));
  const value = (section,fallback) => sets.has(section) ? JSON.parse(sets.get(section).payload) : fallback;
  const active = activeTasks(value('inventory',[]),value('finance',{orders:[],payouts:[]}));
  const visible = task => taskRoles[task.kind]?.includes(role);
  if (request.method === 'GET') {
    const rows = [...active.values()].filter(visible).map(task => {
      const saved = sets.get('task:'+task.id);
      return {...task,title:taskTitles[task.kind],revision:saved?.revision ?? 0,
        assignee:'',status:'Open',history:[],...(saved ? JSON.parse(saved.payload) : {}),...task};
    });
    for (const saved of [...sets].filter(([key]) => key.startsWith('task:')).map(([,row]) => row)) {
      const task = JSON.parse(saved.payload);
      if (!active.has(task.id) && visible(task)) rows.push({...task,title:taskTitles[task.kind],revision:saved.revision,status:'Resolved'});
    }
    return json({tasks:rows});
  }
  if (request.method !== 'PATCH') return json({error:'Method not allowed'},405);
  if (request.headers.get('Origin') !== url.origin || !request.headers.get('Content-Type')?.startsWith('application/json')) {
    return json({error:'Submit from the dashboard.'},403);
  }
  const raw = await request.text();
  if (raw.length > 4000) return json({error:'Task update is too large.'},413);
  let change;
  try { change = JSON.parse(raw); } catch { return json({error:'Invalid task update.'},400); }
  const {id,assignee,status,revision} = change ?? {};
  if (typeof id !== 'string' || typeof assignee !== 'string' || assignee.length > 100 ||
      !['Open','In progress'].includes(status) || !Number.isSafeInteger(revision)) return json({error:'Invalid task update.'},400);
  const task = active.get(id);
  if (!task) return json({error:'This task is no longer open. Refresh the queue.'},409);
  if (!visible(task)) return json({error:'This task is outside your role.'},403);
  const section = 'task:'+id;
  const current = sets.get(section);
  if ((current?.revision ?? 0) !== revision) return json({error:'A teammate updated this task. Refresh the queue.'},409);
  const history = current ? JSON.parse(current.payload).history : [];
  const event = {at:new Date().toISOString(),actor:request.headers.get('oai-authenticated-user-id'),assignee:assignee.trim(),status};
  const payload = JSON.stringify({...task,assignee:event.assignee,status,history:[event,...history].slice(0,30)});
  const statement = writeSection(db,{store,section,current,revision:revision+1,payload,event:null,financeRevision:null});
  if (!(await statement.run()).meta.changes) return json({error:'A teammate updated this task. Refresh the queue.'},409);
  return json({saved:true});
}

function purchaseThanks(finance,customers,storeName) {
  const contacts = new Map(customers.map(row => [row.id,row]));
  const payments = new Map();
  for (const row of finance.payouts) payments.set(row.key,(payments.get(row.key) ?? 0)+row.amount);
  const drafts = new Map();
  for (const order of finance.orders) {
    if (order.fulfillment === 'cancelled' || order.refunds > 0 || !order.key) continue;
    const received = payments.get(order.key) ?? 0;
    const expected = order.gross-order.fees-order.withheld-order.refunds;
    const confirmed = order.paymentConfirmed === true || (!order.csvFeesPending && received > 0 && received >= expected);
    if (!confirmed) continue;
    const contact = contacts.get(order.customerId);
    const address = contact?.email?.trim() || '';
    const email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address) ? address : '';
    drafts.set(order.key,{id:order.key,order:order.order,product:order.product,platform:order.platform,
      email,status:email ? 'Ready to send when email is connected' : 'Customer email needed',
      subject:'Thanks for your purchase from '+storeName,
      body:'Hi '+(contact?.name?.trim() || 'there')+',\n\nThank you for purchasing '+order.product+
        '. We appreciate your business. If you have a question about order '+order.order+
        ', reply through the channel you used to purchase.\n\n'+storeName});
  }
  return [...drafts.values()];
}
function commissionSnapshot(order,payouts,rate,splits) {
  const received = payouts.filter(row => row.key === order.key).reduce((total,row) => total + row.amount,0);
  const expected = order.gross - (order.fees ?? 0) - (order.withheld ?? 0) - (order.refunds ?? 0);
  if (order.fulfillment === 'cancelled' || order.csvFeesPending || !Number.isSafeInteger(order.cost) ||
      received !== expected || received <= 0) return null;
  const profit = received-order.cost-(order.shipping ?? 0);
  const total = Math.round(Math.max(0,profit)*rate/10000);
  const allocations = splits.map(row => ({...row,amount:Math.floor(total*row.share/10000),
    remainder:total*row.share%10000}));
  const remaining = total-allocations.reduce((sum,row)=>sum+row.amount,0);
  for (const row of [...allocations].sort((a,b)=>b.remainder-a.remainder).slice(0,remaining)) row.amount++;
  return {profit,total,rate,splits:allocations.map(({remainder,...row})=>row)};
}
async function payrollEndpoint(request,env,url,store,role,settings) {
  if (!['owner','finance'].includes(role)) return json({error:'This workspace is restricted to Finance.'},403);
  if (!store) return json({error:'Commission Payroll is available in private test stores for now.'},403);
  const db = env.DB;
  const prefix = scopedSection(store,'commission:');
  const financeKey = scopedSection(store,'finance');
  const result = await db.prepare('SELECT section,revision,payload FROM shared_records WHERE section=? OR substr(section,1,?)=?')
    .bind(financeKey,prefix.length,prefix).all();
  const rows = result.results;
  const financeRow = rows.find(row=>row.section===financeKey);
  const finance = JSON.parse(financeRow?.payload ?? '{"orders":[],"payouts":[]}');
  const entries = rows.filter(row=>row.section.startsWith(prefix)).map(row=>({...JSON.parse(row.payload),revision:row.revision}));
  if (request.method === 'GET') return json({entries,orders:finance.orders.map(order=>({
    key:order.key,label:[order.platform,order.order,order.product].filter(Boolean).join(' · ')
  })),members:settings?.members.map(row=>row.email) ?? []});
  if (request.method !== 'POST' || request.headers.get('Origin') !== url.origin ||
      !request.headers.get('Content-Type')?.startsWith('application/json')) return json({error:'Submit from the dashboard.'},403);
  const raw = await request.text();
  if (raw.length > 12000) return json({error:'Request is too large.'},413);
  let change;
  try { change = JSON.parse(raw); } catch { return json({error:'Invalid commission request.'},400); }
  const {key,action,revision} = change ?? {};
  if (typeof key !== 'string' || !key || key.length > 500 || !Number.isSafeInteger(revision)) return json({error:'Choose an order.'},400);
  const current = entries.find(row=>row.key===key);
  if ((current?.revision ?? 0) !== revision) return json({error:'This commission changed. Refresh and retry.'},409);
  const actor = identity(request);
  const at = new Date().toISOString();
  let next;
  if (action === 'calculate') {
    if (current && current.status !== 'Pending') return json({error:'Use an adjustment for approved or paid commissions.'},409);
    const {rate,splits,period} = change;
    if (!Number.isInteger(rate) || rate < 0 || rate > 10000 || !/^\d{4}-(0[1-9]|1[0-2])$/.test(period || '') ||
        !Array.isArray(splits) || !splits.length || splits.length > 20 ||
        splits.some(row=>!row || typeof row.staff !== 'string' || !row.staff.trim() || row.staff.length>254 ||
          (settings && !settings.members.some(member=>member.email === row.staff)) ||
          !Number.isInteger(row.share) || row.share <= 0) ||
        new Set(splits.map(row=>row.staff.toLowerCase())).size !== splits.length ||
        splits.reduce((sum,row)=>sum+row.share,0)!==10000) return json({error:'Enter a rate, month and distinct staff splits totaling 100%.'},400);
    const order = finance.orders.find(row=>row.key===key);
    const snapshot = order && commissionSnapshot(order,finance.payouts,rate,splits);
    if (!snapshot) return json({error:'The sale needs a reconciled positive payment and a recorded item cost.'},409);
    next = {key,order:order.order || key,period,status:'Pending',...snapshot,adjustments:current?.adjustments ?? []};
  } else if (action === 'approve' && current?.status === 'Pending') {
    const order = finance.orders.find(row=>row.key===key);
    const snapshot = order && commissionSnapshot(order,finance.payouts,current.rate,current.splits);
    if (!snapshot || snapshot.profit !== current.profit) return json({error:'Order profit changed. Recalculate before approval.'},409);
    next = {...current,status:'Approved'};
  } else if (action === 'mark-paid' && current?.status === 'Approved') {
    next = {...current,status:'Paid (simulated)'};
  } else if (action === 'adjust' && current && current.status !== 'Pending') {
    const {staff,amount,reason,period} = change;
    if (!current.splits.some(row=>row.staff===staff) || !Number.isSafeInteger(amount) || !amount ||
        Math.abs(amount)>100000000 || typeof reason !== 'string' || !reason.trim() || reason.length > 300 ||
        !/^\d{4}-(0[1-9]|1[0-2])$/.test(period || '')) return json({error:'Enter a signed adjustment, pay month, and reason for credited staff.'},400);
    next = {...current,adjustments:[...current.adjustments,{staff,amount,reason:reason.trim(),period,actor,at}]};
  } else return json({error:'This payroll action is unavailable at the current stage.'},409);
  const {revision:ignored,...record} = next;
  const payload = JSON.stringify({...record,history:[...(current?.history ?? []),{action,actor,at}]});
  const statement = writeSection(db,{store,section:'commission:'+key,current,revision:revision+1,payload,event:null,
    financeRevision:['calculate','approve'].includes(action) ? (financeRow?.revision ?? 0) : null});
  if (!(await statement.run()).meta.changes) return json({error:'This commission changed. Refresh and retry.'},409);
  return json({saved:true});
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/' && request.method === 'GET') {
      return new Response(dashboard,{headers:{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'}});
    }
    if (!url.pathname.startsWith('/api/shared/')) return json({error:'Not found'},404);
    try {
      if (url.pathname === '/api/shared/store-backup') return await storeBackup(request,env,url);
      if (url.pathname === '/api/shared/store-setup') return await storeSetup(request,env,url);
      const storeId = url.searchParams.get('store') ?? 'outsellers';
      let settings = null;
      if (!stores.has(storeId)) {
        if (!storeSlug.test(storeId)) return json({error:'Unknown store.'},404);
        if (!env.DB) return json({error:'Shared database is not available.'},503);
        const setup = await env.DB.prepare('SELECT payload FROM shared_records WHERE section=?').bind(setupKey(storeId)).first();
        if (!setup) return json({error:'Unknown store.'},404);
        settings = JSON.parse(setup.payload);
      }
      const store = stores.get(storeId) ?? 'store:'+storeId+':';
      const role = authorize(request,env,store,settings);
      if (!role) return json({error:'Sign in with an approved account.'},403);
      const [section,action,...extra] = url.pathname.slice('/api/shared/'.length).split('/');
      if (extra.length || (action && (action !== 'history' || !patchable(section)))) return json({error:'Not found'},404);
      if (section === 'session' && request.method === 'GET') return json({role,store:storeId,sections:permissions[role],platformOwner:platformOwner(request,env),
        settings:settings ? {name:settings.name,location:settings.location,timeZone:settings.timeZone,channels:settings.channels,fulfillment:settings.fulfillment,businessEmail:settings.businessEmail,facebookUrl:settings.facebookUrl} : null});
      if (section === 'commission-payroll' && !action) {
        if (!env.DB) return json({error:'Shared database is not available.'},503);
        return await payrollEndpoint(request,env,url,store,role,settings);
      }
      if (section === 'purchase-thanks' && !action) {
        if (!['owner','support'].includes(role)) return json({error:'This queue is outside your role.'},403);
        if (request.method !== 'GET') return json({error:'Method not allowed'},405);
        if (!env.DB) return json({error:'Shared database is not available.'},503);
        const result = await env.DB.prepare('SELECT section,payload FROM shared_records WHERE section IN (?,?)')
          .bind(scopedSection(store,'finance'),scopedSection(store,'customers')).all();
        const values = new Map(result.results.map(row => [row.section.slice(store.length),JSON.parse(row.payload)]));
        return json({drafts:purchaseThanks(values.get('finance') ?? {orders:[],payouts:[]},values.get('customers') ?? [],
          settings?.name || (storeId === 'harbor-test' ? 'Harbor Supply' : 'SWK Outsellers'))});
      }
      if (section === 'operations' && !action) {
        if (!env.DB) return json({error:'Shared database is not available.'},503);
        return await operationsEndpoint(request,env,url,role,store);
      }
      if (!permissions[role].includes(section)) return json({error:'This section is outside your role.'},403);
      if (!env.DB) return json({error:'Shared database is not available.'},503);
      if (action === 'history') {
        if (request.method !== 'GET') return json({error:'Method not allowed'},405);
        const history = await env.DB.prepare('SELECT occurred_at,event FROM record_history WHERE section=? ORDER BY id DESC LIMIT 25').bind(scopedSection(store,section)).all();
        return json({history:history.results.map(row => ({at:row.occurred_at,...JSON.parse(row.event)}))});
      }
      if (request.method === 'GET') {
        const row = await env.DB.prepare('SELECT revision, payload FROM shared_records WHERE section = ?').bind(scopedSection(store,section)).first();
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
      if (request.method === 'PATCH') return await patchRecords(env.DB,store,section,change,request.headers.get('oai-authenticated-user-id'),settings);
      if (!Number.isSafeInteger(change?.revision) || change.revision < 0 || !validRecords(section,change.records)) {
        return json({error:'Invalid record set.'},400);
      }
      const revision = change.revision + 1;
      const payload = JSON.stringify(change.records);
      const current = await env.DB.prepare('SELECT revision,payload FROM shared_records WHERE section=?').bind(scopedSection(store,section)).first();
      if ((current?.revision ?? 0) !== change.revision) return json({error:'Load the latest shared records before publishing.'},409);
      const previous = section === 'inventory' && current ? JSON.parse(current.payload) : [];
      const guard = await inventoryGuard(env.DB,store,section,previous,change.records,settings);
      if (guard.error) return json({error:guard.error},409);
      const statement = writeSection(env.DB,{store,section,current,revision,payload,event:null,financeRevision:guard.revision});
      const result = await statement.run();
      if (!result.meta.changes) return json({error:'A teammate saved newer records. Load them before publishing again.'},409);
      return json({revision});
    } catch {
      return json({error:'Shared storage is temporarily unavailable.'},503);
    }
  }
};
