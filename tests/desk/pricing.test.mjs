import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';
import {clerkPass} from '../integration-s01/platform-fixture.mjs';
import {day,next,last,hotel,makeFixture,ok} from '../integration-2b1/helpers.mjs';

const endpoint='reservations';
const role='admin';
const entry=fileURLToPath(new URL('../../dist/desk/server/apps/api/src/main.js',import.meta.url));
const refused=(r,status,code)=>assert.deepEqual([r.status,r.data.code],[status,code]);
const isBooking=r=>r.request().method()==='POST'&&r.url().endsWith('/'+endpoint);

async function bookingWrites(root){
  const result=await root.query("SELECT "+
    "(SELECT count(*)::int FROM pms_app.reservations) orders,"+
    "(SELECT count(*)::int FROM pms_app.reservation_nightly_prices) nights,"+
    "(SELECT count(*)::int FROM pms_app.operations WHERE command='inventory.book') receipts,"+
    "(SELECT count(*)::int FROM pms_app.audit_events WHERE command='inventory.book') audits,"+
    "(SELECT count(*)::int FROM pms_app.outbox o JOIN pms_app.audit_events a "+
    " ON (a.tenant_id,a.property_id,a.id)=(o.tenant_id,o.property_id,o.audit_id) "+
    " WHERE a.command='inventory.book' AND o.topic='inventory.changed') events");
  return result.rows[0];
}

test('desk booking rejects swapped equal-total nights and explicitly requotes across two APIs',{timeout:120000},async t=>{
  const f=await makeFixture(t,{transport:'http'});
  await f.upgrade('0030');
  const [first,second]=await Promise.all([f.open(entry),f.open(entry)]);
  const a=await f.client(second,f.S);
  await f.root.query('UPDATE pms_app.properties SET display_name=$1 WHERE tenant_id=$2 AND id=$3',
    ['合成报价甲店',f.S.tenantId,f.S.propertyId]);
  ok(await a.post('business-day/initialize',{businessDay:day}));
  const h=await hotel(a);
  const [room,spare]=[await h.room(),await h.room()];
  const setRate=async(date,cents,revision)=>ok(await a.post('daily-rates',{roomTypeId:h.type,date,cents,revision}));
  await setRate(day,10015,1);
  await setRate(next,14085,1);
  await setRate(last,14085,1);
  const stay={role,kind:'overnight',roomTypeId:h.type,begin:day,end:last};
  const preview=async()=>ok(await a.get('price-preview',stay));
  const before=await preview();
  const stock=ok(await a.get('availability',{...stay,checkQuote:1}));
  for(const key of ['tenantId','propertyId','actorId','selectionVersion','role','kind','roomTypeId','begin','end','blockedUntil','quoteVersion'])
    assert.equal(stock[key],before[key],key);
  assert.equal(stock.available,2);
  assert.equal(stock.blockedUntil,'2027-04-11T16:00:00.000Z');
  assert.match(before.quoteVersion,/^[a-f0-9]{64}$/);
  const fields={role,roomTypeId:h.type,begin:day,end:last,roomId:room,channel:'DIRECT',expectedPriceCents:24100};
  const body={...fields,quotedKind:stay.kind},unquoted={...fields,kind:stay.kind};
  const full={...body,quoteVersion:before.quoteVersion};
  for(const malformed of [body,{...body,quoteVersion:null},{...full,quoteVersion:'invalid'},
    {...full,quotedKind:null},{...full,kind:stay.kind},{...full,kind:'hourly'},{...full,kind:null},
    {...full,role:undefined},{...full,expectedPriceCents:undefined},{...unquoted,quoteVersion:null}])
    refused(await a.post(endpoint,malformed),422,'INVALID_INVENTORY_INPUT');
  refused(await a.post(endpoint,{...full,role:'housekeeping'}),403,'STORE_ROLE_REQUIRED');

  const browser=await chromium.launch({executablePath:process.env.PMS_C01_CHROMIUM_BINARY||undefined});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1024,height:768}});
  page.setDefaultTimeout(10000);
  const errors=[],writes=[];
  page.on('pageerror',e=>errors.push(e.name));
  page.on('request',r=>{if(r.method()==='POST'&&r.url().endsWith('/reservations'))writes.push(r);});
  const button=name=>page.getByRole('button',{name,exact:true});
  const confirm=button('确认预订'),retry=button('重新核价');
  const price=page.locator('.booking .quote');
  await page.goto(first);
  await page.locator('input[name=account]').fill('linked-fixture');
  await page.locator('input[name=password]').fill(clerkPass);
  await button('登录').click();
  await page.locator('.property').filter({hasText:'合成报价甲店'}).getByRole('button',{name:/店长/}).click();
  await page.getByRole('button',{name:/新建预订/}).click();
  await price.locator('strong').filter({hasText:'¥100.15'}).waitFor();

  // Corrupt only read responses. The original version cannot vouch for altered
  // nights, and valid room IDs from a different interval cannot enable submit.
  const corrupt=async(path,edit)=>page.route('**/'+path+'?**',async route=>{
    const response=await route.fetch();
    await route.fulfill({response,json:edit(await response.json())});
  },{times:1});
  await corrupt('price-preview',q=>({...q,nights:q.nights.map((n,i)=>({...n,cents:q.nights[1-i].cents}))}));
  await page.getByLabel('离店日期').fill(last);
  await price.getByRole('alert').filter({hasText:'报价与当前预订不一致'}).waitFor();
  assert.equal(await confirm.isEnabled(),false);
  await corrupt('availability',r=>({...r,end:next}));
  await retry.click();
  await price.getByRole('alert').filter({hasText:'时段已变化'}).waitFor();
  assert.equal(await confirm.isEnabled(),false);
  assert.equal(writes.length,0);
  await retry.click();
  await price.locator('strong').filter({hasText:'¥241'}).waitFor();
  const lines=async()=>price.locator('div').allTextContents();
  assert.deepEqual(await lines(),[day+'　¥100.15',next+'　¥140.85']);
  const assigned=page.getByRole('dialog').getByRole('button',{name:'101',exact:true});
  await assigned.click();
  const reference=page.getByLabel('渠道订单号');
  await reference.fill('synthetic-quotation');

  // The old API rejects the absent legacy kind before any write. Simulate
  // that exact JSON reply and check that only the failed attempt is cleared.
  const hasPending=()=>page.evaluate(()=>Object.keys(localStorage).some(k=>k.startsWith('pms.c09.pending.v1.')));
  await page.route('**/'+endpoint,route=>route.fulfill({
    status:422,json:{code:'INVALID_INVENTORY_INPUT',request_id:randomUUID()},
  }),{times:1});
  const [legacyRefusal]=await Promise.all([page.waitForResponse(isBooking),confirm.click()]);
  assert.equal(legacyRefusal.status(),422);
  const original=legacyRefusal.request().postDataJSON();
  assert.equal(Object.hasOwn(original,'kind'),false);
  assert.equal(original.quotedKind,'overnight');
  assert.equal(original.quoteVersion,before.quoteVersion);
  await page.locator('.booking [role=status]').filter({hasText:'房态或时段参数无效'}).waitFor();
  assert.equal(await hasPending(),false);
  assert.equal(await confirm.isEnabled(),false);
  assert.equal(await reference.inputValue(),'synthetic-quotation');
  await retry.click();
  await price.locator('strong').filter({hasText:'¥241'}).waitFor();
  assert.equal(writes.length,1,'no automatic fallback to an unquoted write');

  // Hold the browser request, then commit both edits on the other live API
  // before forwarding it unchanged. The aggregate stays exactly 24100 cents.
  const swapped=Promise.withResolvers();
  await page.route('**/'+endpoint,async route=>{
    try{
      await setRate(day,14085,2);
      await setRate(next,10015,2);
      swapped.resolve();
    }catch(error){swapped.reject(error);}
    finally{await route.continue();}
  },{times:1});
  const [denied]=await Promise.all([page.waitForResponse(isBooking),confirm.click(),swapped.promise]);
  assert.equal(denied.status(),409);
  assert.equal((await denied.json()).code,'RATE_VERSION_CONFLICT');
  assert.equal(denied.request().postDataJSON().quoteVersion,before.quoteVersion);
  await page.locator('.booking [role=status]').filter({hasText:'门市价已变化'}).waitFor();
  assert.equal(await confirm.isEnabled(),false);
  assert.equal(await reference.inputValue(),'synthetic-quotation');
  assert.equal(await hasPending(),false);
  const failedId=denied.request().headers()['idempotency-key'];
  assert.notEqual(failedId,legacyRefusal.request().headers()['idempotency-key']);
  const lookup=async id=>ok(await a.get('operations/'+id,{command:'inventory.book',role}));
  assert.deepEqual(await lookup(failedId),{status:'unknown'});
  assert.deepEqual(await bookingWrites(f.root),{orders:0,nights:0,receipts:0,audits:0,events:0});

  const fresh=await preview();
  assert.equal(fresh.totalCents,before.totalCents);
  assert.notEqual(fresh.quoteVersion,before.quoteVersion);
  refused(await a.post(endpoint,{...unquoted,quoteVersion:before.quoteVersion}),409,'RATE_VERSION_CONFLICT');
  // The next overlapping two-night window has exactly the same total.
  refused(await a.post(endpoint,{...body,begin:next,end:'2027-04-13',quoteVersion:fresh.quoteVersion}),409,'RATE_VERSION_CONFLICT');
  await retry.click();
  await price.locator('strong').filter({hasText:'¥241'}).waitFor();
  assert.deepEqual(await lines(),[day+'　¥140.85',next+'　¥100.15']);
  assert.equal(await assigned.getAttribute('aria-pressed'),'true');
  assert.equal(await reference.inputValue(),'synthetic-quotation');
  assert.equal(writes.length,2,'no automatic retry after repricing');
  const [saved]=await Promise.all([page.waitForResponse(isBooking),confirm.click()]);
  assert.equal(saved.status(),201);
  const receipt=await saved.json(),request=saved.request().postDataJSON();
  const op=saved.request().headers()['idempotency-key'];
  assert.notEqual(op,failedId);
  assert.equal(request.quotedKind,'overnight');
  assert.equal(Object.hasOwn(request,'kind'),false);
  assert.equal(request.quoteVersion,fresh.quoteVersion);
  assert.equal(request.expectedPriceCents,24100);
  assert.equal(receipt.assignedRoomId,room);
  assert.equal(receipt.priceTotalCents,24100);
  await page.getByRole('heading',{name:/订单办理.*101/}).waitFor();
  assert.deepEqual(await lookup(op),{status:'completed',result:receipt});
  const snapshot=async()=>ok(await a.get('reservations/'+receipt.id+'/nightly-prices'));
  const frozen=await snapshot();
  assert.deepEqual(frozen,{status:'captured',nights:fresh.nights.map(n=>({...n,currency:'CNY'}))});

  // A write of the same amount still advances the source revision. Keep
  // established receipts replayable, but reject changed input for that key.
  await setRate(next,10015,3);
  const updated=await preview();
  assert.notEqual(updated.quoteVersion,fresh.quoteVersion);
  assert.equal(updated.totalCents,fresh.totalCents);
  refused(await a.post(endpoint,{...body,roomId:spare,quoteVersion:fresh.quoteVersion}),409,'RATE_VERSION_CONFLICT');
  assert.deepEqual(ok(await a.post(endpoint,request,op)),receipt);
  const {quotedKind,...args}=request;
  assert.deepEqual(ok(await a.post(endpoint,{...args,kind:quotedKind},op)),receipt);
  refused(await a.post(endpoint,{...request,quoteVersion:updated.quoteVersion},op),409,'OPERATION_CONFLICT');
  assert.deepEqual(await bookingWrites(f.root),{orders:1,nights:2,receipts:1,audits:1,events:1});
  const oldKey=randomUUID(),legacy={...unquoted,roomId:spare};
  const oldResult=ok(await a.post('reservations',legacy,oldKey));
  await setRate(day,14100,3);
  assert.deepEqual(ok(await a.post('reservations',legacy,oldKey)),oldResult);
  assert.deepEqual(await snapshot(),frozen);
  assert.deepEqual(await bookingWrites(f.root),{orders:2,nights:4,receipts:2,audits:2,events:2});
  assert.equal(writes.length,3);
  assert.deepEqual(errors,[]);

  // Move the business day on the other process. Even with unchanged rates
  // and free inventory, a new arrival before that day cannot be committed.
  const extra=await h.room();
  const oldQuote=await preview();
  const future={...stay,begin:last,end:'2027-04-13'};
  const later=ok(await a.get('price-preview',future));
  const hourlyRule=ok(await a.post('hourly-rules',{roomTypeId:h.type,baseMinutes:60,
    bufferMinutes:15,graceMinutes:5,cents:7200,revision:null}));
  const timed=async(begin,end)=>{
    const q=ok(await a.get('price-preview',{kind:'hourly',roomTypeId:h.type,begin,role}));
    return {...body,roomId:extra,quotedKind:'hourly',begin,end,quoteVersion:q.quoteVersion,
      expectedPriceCents:q.totalCents,expectedHourlyRuleRevision:hourlyRule.revision};
  };
  const overnightHour=await timed(day+'T23:50',next+'T00:50');
  const earlyHour=await timed(next+'T00:15',next+'T01:15');
  refused(await a.post(endpoint,{...earlyHour,expectedHourlyRuleRevision:undefined}),422,'INVALID_INVENTORY_INPUT');
  const peer=await f.client(first,f.S);
  const audit=ok(await peer.get('night-audit/preview',{role}));
  assert.equal(audit.ready,true);
  assert.equal(ok(await peer.post('night-audit/run',{...audit,role})).businessDay,next);
  const written=await bookingWrites(f.root);
  const stale={...fields,roomId:extra,expectedPriceCents:oldQuote.totalCents,quoteVersion:oldQuote.quoteVersion};
  for(const attempt of [{...stale,quotedKind:stay.kind},{...stale,kind:stay.kind},overnightHour]){
    const id=randomUUID();
    refused(await a.post(endpoint,attempt,id),409,'STALE_BUSINESS_DAY');
    assert.deepEqual(await lookup(id),{status:'unknown'});
  }
  assert.deepEqual(ok(await a.post(endpoint,request,op)),receipt);
  assert.deepEqual(ok(await a.post(endpoint,legacy,oldKey)),oldResult);
  assert.deepEqual(await bookingWrites(f.root),written);
  // Beijing 00:15 still falls on yesterday in UTC.
  assert.equal(ok(await a.post(endpoint,earlyHour)).priceTotalCents,7200);
  assert.equal(ok(await a.post(endpoint,{...body,roomId:extra,begin:future.begin,end:future.end,
    quoteVersion:later.quoteVersion,expectedPriceCents:later.totalCents})).priceTotalCents,14085);
  assert.deepEqual(await bookingWrites(f.root),{orders:4,nights:5,receipts:4,audits:4,events:4});
  t.diagnostic('Chromium '+browser.version()+' / two desk API processes / PostgreSQL '+(await f.root.query('SHOW server_version')).rows[0].server_version);
});
