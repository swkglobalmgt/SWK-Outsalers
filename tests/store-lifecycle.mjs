import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
execFileSync(process.execPath, ['worker/build.mjs'], { cwd: fileURLToPath(root) });
const { default: worker } = await import('../dist/server/index.js');
const database = new DatabaseSync(':memory:');
for (const migration of ['0000_shared_records', '0001_record_history']) {
  database.exec(readFileSync(new URL('drizzle/' + migration + '.sql', root), 'utf8'));
}
const env = {
  OUTSALERS_OWNER_EMAIL: 'owner@example.test',
  OUTSALERS_STAFF_ROLES: '{"warehouse@example.test":"inventory","finance@example.test":"finance"}',
  DB: {
    prepare(query) {
      return {
        bind(...args) {
          const statement = database.prepare(query);
          return {
            first: async () => statement.get(...args),
            all: async () => ({ results: statement.all(...args) }),
            run: async () => ({ meta: statement.run(...args) })
          };
        }
      };
    }
  }
};
async function request(path, actor = 'owner', method = 'GET', body) {
  const response = await worker.fetch(new Request('https://test.example/api/shared/' + path, {
    method,
    headers: {
      Origin: 'https://test.example',
      'Content-Type': 'application/json',
      'oai-authenticated-user-id': actor,
      'oai-authenticated-user-email': actor + '@example.test'
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  }), env);
  return { status: response.status, data: await response.json() };
}
function change(path, actor, id, before, after) {
  return request(path, actor, 'PATCH', { changes: [{ id, before, after }] });
}
const setup = {
  slug: 'qa-store', name: 'QA Store', location: 'Dallas', timeZone: 'America/Chicago',
  channels: 'eBay', fulfillment: 'both', revision: 0,
  members: [{ email: 'qa-owner@example.test', role: 'owner' }, { email: 'qa-staff@example.test', role: 'inventory' }]
};
assert.equal((await request('store-setup', 'qa-staff', 'PUT', setup)).status, 403);
assert.equal((await request('store-setup', 'owner', 'PUT', {...setup,facebookUrl:'https://facebook.com.example.test/'})).status,400);
assert.equal((await request('store-setup', 'owner', 'PUT', {...setup,
  businessEmail:'store@example.test',facebookUrl:'https://www.facebook.com/example-store'})).status, 200);
const storeSession = (await request('session?store=qa-store','qa-owner')).data;
assert.equal(storeSession.settings.businessEmail,'store@example.test');
assert.equal(storeSession.settings.facebookUrl,'https://www.facebook.com/example-store');
const washer = { id: 'washer', sku: 'W-01', product: 'Mock washer', platform: 'Craigslist', localStatus: 'available' };
const reserved = { ...washer, localStatus: 'reserved', holdUntil: '2099-01-01T15:00' };
const order = {
  key: 'mock-ebay-1', order: 'mock-ebay-1', sku: 'W-01', product: 'Mock washer', platform: 'eBay',
  customerId: 'buyer', gross: 10000, fees: 1000, withheld: 0, refunds: 0, fulfillment: 'pack'
};
assert.equal((await change('inventory', 'warehouse', washer.id, null, washer)).status, 200);
assert.equal((await change('inventory?store=qa-store', 'qa-staff', washer.id, null,
  { ...washer, product: 'Other store washer' })).status, 200);
assert.equal((await change('inventory', 'warehouse', washer.id, washer, reserved)).status, 200);
const writes = await Promise.all([
  change('finance', 'finance', order.key, null, order),
  change('inventory', 'warehouse', 'second', null, { id: 'second', sku: 'W-02' })
]);
assert.deepEqual(writes.map(result => result.status), [200, 200]);
assert.equal((await change('finance', 'finance', order.key, null, order)).status, 409);
assert.equal((await change('inventory', 'warehouse', washer.id, reserved, { ...reserved, localStatus: 'pickedUp' })).status, 409);
const tasks = (await request('operations')).data.tasks;
for (const kind of ['pickup', 'shipment', 'payout']) assert.equal(tasks.filter(task => task.kind === kind).length, 1);
const pickup = tasks.find(task => task.kind === 'pickup');
assert.equal((await request('operations', 'warehouse', 'PATCH', {
  id: pickup.id, assignee: 'Warehouse QA', status: 'In progress', revision: pickup.revision
})).status, 200);
assert.equal((await change('inventory', 'warehouse', washer.id, reserved, washer)).status, 200);
assert.equal((await request('operations')).data.tasks.find(task => task.id === pickup.id).status, 'Resolved');
assert.equal((await change('inventory', 'warehouse', washer.id, washer, reserved)).status, 409);
const shipped = { ...order, fulfillment: 'shipped' };
assert.equal((await change('finance', 'finance', order.key, order, shipped)).status, 200);
assert.ok(!(await request('operations')).data.tasks.some(task => task.kind === 'shipment'));
assert.equal((await change('customers','owner','buyer',null,{id:'buyer',name:'Mock buyer',email:'buyer@example.test',emailOptIn:false})).status,200);
assert.equal((await request('purchase-thanks')).data.drafts.length,0);
for (const [ref, amount] of [['part-1', 4000], ['part-2', 5000]]) {
  const payout = { key: order.key, ref, amount };
  assert.equal((await change('finance', 'finance', JSON.stringify(['payout', order.key, ref]), null, payout)).status, 200);
  assert.equal((await request('operations')).data.tasks.some(task => task.kind === 'payout'), ref === 'part-1');
  assert.equal((await request('purchase-thanks')).data.drafts.length, ref === 'part-1' ? 0 : 1);
}
assert.equal((await request('purchase-thanks')).data.drafts[0].email,'buyer@example.test');
assert.equal((await request('purchase-thanks','warehouse')).status,403);
assert.equal((await request('purchase-thanks?store=qa-store','qa-owner')).data.drafts.length,0);
assert.equal((await request('finance', 'warehouse')).status, 403);
assert.equal((await request('inventory?store=qa-store', 'warehouse')).status, 403);
assert.equal((await request('inventory/history', 'qa-staff')).status, 403);
assert.equal((await request('operations?store=qa-store', 'qa-owner')).data.tasks.length, 0);
assert.equal((await request('finance?store=qa-store', 'qa-owner')).data.records, null);
assert.deepEqual((await request('inventory/history?store=qa-store', 'qa-staff')).data.history.map(row => row.actor), ['qa-staff']);
assert.equal((await request('inventory?store=qa-store','qa-staff')).data.records[0].product, 'Other store washer');
console.log('PASS: concurrent hold and sale, duplicate protection, payout reconciliation, task handoff, and store isolation.');

const qaFinance = 'finance?store=qa-store';
const payroll = 'commission-payroll?store=qa-store';
const qaSale = {...order,cost:5001,shipping:0};
const split = [
  {staff:'qa-owner@example.test',share:5000},
  {staff:'qa-staff@example.test',share:5000}
];
const draft = {key:qaSale.key,action:'calculate',revision:0,rate:2500,period:'2026-11',splits:split};
assert.equal((await change(qaFinance,'qa-owner',qaSale.key,null,qaSale)).status,200);
assert.equal((await request(payroll,'qa-owner','POST',draft)).status,409);
const payment = {key:qaSale.key,ref:'mock-deposit',amount:9000};
assert.equal((await change(qaFinance,'qa-owner',JSON.stringify(['payout',payment.key,payment.ref]),null,payment)).status,200);
assert.equal((await request(payroll,'qa-owner','POST',{...draft,splits:[split[0]]})).status,400);
assert.equal((await request(payroll,'qa-staff','POST',draft)).status,403);
assert.equal((await request(payroll,'qa-owner','POST',draft)).status,200);
assert.deepEqual((await request(payroll,'qa-owner')).data.entries[0].splits.map(row=>row.amount),[500,500]);
assert.equal((await request(payroll,'qa-owner','POST',{key:qaSale.key,action:'approve',revision:1})).status,200);
assert.equal((await request(payroll,'qa-owner','POST',{...draft,rate:5000,revision:2})).status,409);
assert.equal((await request(payroll,'qa-owner','POST',{key:qaSale.key,action:'mark-paid',revision:2})).status,200);
assert.equal((await request(payroll,'qa-owner','POST',{key:qaSale.key,action:'adjust',revision:3,
  staff:split[0].staff,amount:-125,period:'2026-12',reason:'Mock refund adjustment'})).status,200);
const statement = (await request(payroll,'qa-owner')).data.entries[0];
assert.equal(statement.status,'Paid (simulated)');
assert.equal(statement.adjustments[0].amount,-125);
assert.equal(statement.history.length,4);
assert.equal((await request('commission-payroll')).status,403);
console.log('PASS: payroll payment gate, splits, rule snapshot, approval, simulated payment, adjustments and access.');

const html = readFileSync(new URL('dist/index.html', root), 'utf8');
const script = html.split('<script>')[1].split('</script>')[0];
new Function(script);
const routeSource = script.slice(script.indexOf('function showWorkspace('),script.indexOf('function revealWorkspace('));
const keys = ['overviewPage','watchlist','products','finance','customers','payroll','storeSetup','sharedRecords','testControls'];
const makeRoutes = (testMode,alternateMock,owner) => {
  const nodes = new Map(keys.map(id=>[id,{
    id,hidden:id==='storeSetup'&&!owner,matches:()=>false,
    classList:{toggle(name,off){this.off=off;}}
  }]));
  const links = new Map(keys.map(id=>[id,{
    textContent:id,setAttribute(name,value){this.current=value;},removeAttribute(){delete this.current;}
  }]));
  const route = new Function('testPages','testMode','alternateMock','linkById','byId','workspaceItems',
    'pageTitle','menu','nav',routeSource+'return showWorkspace;')(
    ['testControls','ebayImport','houstonMock'],testMode,alternateMock,links,id=>nodes.get(id),
    [...nodes.values()],{},{setAttribute(){}},{classList:{remove(){}}});
  return target => {
    route(target);
    const active = [...links].filter(([,link])=>link.current==='page');
    assert.equal(active.length,1);
    assert.equal(nodes.get(active[0][0]).classList.off,false);
    return active[0][0];
  };
};
const mainRoutes = makeRoutes(false,false,true);
assert.equal(mainRoutes(''),'overviewPage');
for (const page of ['watchlist','products','finance','customers','payroll','storeSetup']) {
  assert.match(html,new RegExp('href="#'+page+'"'));
  assert.equal(mainRoutes(page),page);
}
assert.equal(makeRoutes(false,false,false)('storeSetup'),'storeSetup');
const storeRoutes = makeRoutes(true,true,true);
assert.equal(storeRoutes('overviewPage'),'overviewPage');
assert.equal(storeRoutes('payroll'),'payroll');
assert.equal(storeRoutes('sharedRecords'),'sharedRecords');
assert.equal(makeRoutes(true,false,false)('sharedRecords'),'overviewPage');

const exportSource = script.slice(script.indexOf("byId('payrollExport').onclick"),script.indexOf("byId('purchaseThanks').hidden = true"));
const exportButton = {};
let exported;
let clicked = false;
const download = {click(){clicked=true;}};
new Function('byId','showPayrollEntries','URL','document','setTimeout',exportSource)(
  ()=>exportButton,
  ()=>[{staff:'test@example.test',order:'TEST-1',period:'2026-11',amount:-125,status:'Adjustment recorded',reason:'Refund, partial'}],
  {createObjectURL(blob){exported=blob;return 'blob:mock';}},
  {createElement:()=>download},()=>{});
exportButton.onclick();
assert.equal(download.download,'test-commission-statement.csv');
assert.equal(clicked,true);
assert.match(await exported.text(),/"test@example.test","TEST-1","2026-11",-125,"Adjustment recorded","Refund, partial"/);
console.log('PASS: dashboard routes, store landing, and commission CSV export.');
