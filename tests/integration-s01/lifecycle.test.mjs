import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {makeFixture,hotel,day,next,ok,check} from '../integration-2b1/helpers.mjs';
import {snapshot,noWrite} from '../integration-b02/helpers.mjs';
import {openHotelBook,settleHotelBook} from './hotel-evidence.mjs';
import {withOperator,platformUser,session,clerkPass,sub,call,reject,future} from './platform-fixture.mjs';

function fields(object, allowed){
  for(const key of Object.keys(object))assert.ok(allowed.includes(key),'unexpected platform field: '+key);
}
const metadata=['tenantId','displayName','status','validUntil','graceUntil','maxProperties','maxRooms','propertyCount','roomCount','version','salesAllowed','notice'];
const overnight=(roomId,roomTypeId)=>({kind:'overnight',roomId,roomTypeId,channel:'FIXTURE',begin:day,end:next});
const hourly=(roomId,roomTypeId)=>({kind:'hourly',roomId,roomTypeId,channel:'FIXTURE',begin:day+'T09:00',end:day+'T10:30'});

test('A15 original hotel book is preserved: free service, fresh/old sales, restricted settlement, renewal, tenant and platform separation',{timeout:180000},async t=>{
  const f=await makeFixture(t,{transport:'http'});await f.upgrade('0026');
  const first=await f.open(),second=await f.open(),tenant=f.S.tenantId;
  const [desk,backup,other,foreign]=await Promise.all([f.client(first,f.S),f.client(second,f.S),f.client(second,f.T),f.client(second,f.U)]);
  const book=await openHotelBook(f,desk);
  const hotel2=await (async()=>{ok(await other.post('business-day/initialize',{businessDay:day}));return hotel(other);})();
  const hotel3=await (async()=>{ok(await foreign.post('business-day/initialize',{businessDay:day}));return hotel(foreign);})();
  const nextRoom=await hotel2.room(), spare=await hotel2.room(), untied=await hotel3.room();
  const oldKey=randomUUID(), oldInput=overnight(nextRoom,hotel2.type), previous=ok(await other.post('reservations',oldInput,oldKey));
  ok(await other.post('hourly-rules',{roomTypeId:hotel2.type,baseMinutes:90,bufferMinutes:0,graceMinutes:0,cents:6500,revision:null}));
  await withOperator(f.root,async op=>{
    const p=await platformUser(f,op,first,second), s=await session(first,'linked-fixture',clerkPass);
    reject(await s.get('/platform/subscriptions'),403,'PLATFORM_OPERATOR_REQUIRED');
    const all=ok(await p.a.get('/platform/subscriptions')).items;assert.deepEqual(all.map(x=>x.tenantId).sort(),[tenant,f.U.tenantId].sort());
    all.forEach(row=>fields(row,metadata));
    const selected=ok(await p.a.get('/me/properties'));assert.deepEqual(selected.properties,[]);assert.equal(selected.selected,null);
    reject(await p.a.post('/me/properties/select',f.S),404);
    let d=ok(await p.a.get(sub(tenant)));fields(d,[...metadata,'ledger','nextBeforeVersion']);
    assert.deepEqual([d.status,d.salesAllowed,d.validUntil,d.maxRooms,d.version],['active',true,null,null,1]);
    assert.deepEqual(d.ledger,[],'no invented invoices/renewals during migration');
    const bizBefore=await snapshot(f.root);const foreignBefore=ok(await p.a.get(sub(f.U.tenantId)));
    const change=async(action,extras={})=>{
      const body={action,reference:'S01-SYN-'+action,expectedVersion:d.version,...extras};
      const r=ok(await call(p.a,tenant,body));d=ok(await p.b.get(sub(tenant)));
      assert.equal(d.version,body.expectedVersion+1);assert.equal(d.ledger[0].operationId,r.operationId);
      assert.equal(r.actorId,p.actor);assert.equal(r.reference,body.reference);return r;
    };
    const validUntil=future(2),graceUntil=future(3);
    await change('trial',{validUntil,graceUntil});assert.equal(d.status,'trial');
    await change('activate',{validUntil});assert.equal(d.status,'active');
    await change('restrict');assert.equal(d.status,'restricted');
    assert.deepEqual(await snapshot(f.root),bizBefore,'subscription configuration must not update any pms_app row');
    assert.deepEqual(ok(await p.a.get(sub(f.U.tenantId))),foreignBefore);
    const store=ok(await other.get('subscription',{role:'admin'}));
    assert.equal(store.salesAllowed,false);assert.ok(store.notice?.length);
    assert.deepEqual([store.tenantId,store.propertyId],[tenant,f.T.propertyId]);
    assert.ok(!Object.hasOwn(store,'ledger'),'hotel staff do not receive internal platform vouchers on the hotel route');
    assert.equal(ok(await foreign.get('subscription',{role:'admin'})).salesAllowed,true);
    // Existing sold room: original reservation receipt is still recoverable after restriction.
    assert.deepEqual(ok(await other.post('reservations',oldInput,oldKey)),previous);
    await noWrite(f.root,()=>other.post('reservations',overnight(spare,hotel2.type)),409,'SUBSCRIPTION_SALES_RESTRICTED');
    await noWrite(f.root,()=>other.post('reservations',hourly(spare,hotel2.type)),409,'SUBSCRIPTION_SALES_RESTRICTED');
    ok(await foreign.post('reservations',overnight(untied,hotel3.type)));
    ok(await other.post('reservations/'+previous.id+'/check-in',check(nextRoom,{quotedCents:12050,depositWaived:true})));
    await settleHotelBook(f,desk,backup,book);
    // Platform renew has one durable entry and one extra term across two API processes, no folio/shift/export changes.
    const expectedVersion=d.version,key=randomUUID(),body={action:'renew',reference:'VOUCHER-SYN-431',expectedVersion,validUntil:future(45)};
    const bills=await snapshot(f.root);
    const ans=await Promise.all([call(p.a,tenant,body,key),call(p.b,tenant,body,key)]);
    const firstResult=ok(ans[0]);assert.deepEqual(ok(ans[1]),firstResult);
    assert.deepEqual([firstResult.actorId,firstResult.tenantId,firstResult.version,firstResult.validUntil],[p.actor,tenant,expectedVersion+1,body.validUntil]);
    await p.b.lost(sub(tenant)+'/commands',body,key);
    reject(await call(p.a,tenant,{...body,reference:'OTHER'},key),409,'OPERATION_CONFLICT');
    reject(await call(p.a,tenant,body),409,'SUBSCRIPTION_VERSION_CONFLICT');
    assert.deepEqual(await snapshot(f.root),bills,'renewal never enters hotel balances, audits or half-open shifts');
    d=ok(await p.a.get(sub(tenant)));assert.equal(d.status,'active');assert.equal(d.ledger.filter(x=>x.operationId===key).length,1);
    assert.deepEqual(ok(await call(p.b,tenant,body,key)),firstResult);
    ok(await other.post('reservations',overnight(spare,hotel2.type)));
    await change('close');assert.equal(d.status,'closed');assert.equal(d.salesAllowed,false);
    await change('restore',{validUntil:null});assert.equal(d.status,'active');assert.equal(d.salesAllowed,true);
    assert.deepEqual(ok(await p.a.get(sub(f.U.tenantId))),foreignBefore);
    t.diagnostic('2 customers/3 hotels; 2 API workers; real pre-existing check-in, refund 100+handover/export and independently reconciled 12050 cents; platform renewals 0 hotel cents.');
  });
});

test('A15 real UTC trial/active expiry evaluates on both API instances before, during, after grace',{timeout:90000},async t=>{
 const f=await makeFixture(t,{transport:'http'});await f.upgrade('0026');
 const first=await f.open(),second=await f.open(), id=f.S.tenantId;
 const store=await f.client(second,f.S);
 await withOperator(f.root,async op=>{
  const {a,b}=await platformUser(f,op,first,second);
  const now=(await f.root.query('select clock_timestamp() as t')).rows[0].t.getTime();
  const end=new Date(now+3000).toISOString(),grace=new Date(now+6500).toISOString();
  const command={action:'trial',reference:'SYN-LIFETIME',expectedVersion:1,validUntil:end,graceUntil:grace};
  ok(await call(a,id,command));assert.equal(ok(await b.get(sub(id))).status,'trial');
  async function until(status,timeout){
    const deadline=Date.now()+timeout;let got;
    do{got=ok(await b.get(sub(id)));if(got.status===status)return got;await delay(70);}while(Date.now()<deadline);
    assert.fail('did not observe '+status+', last state '+JSON.stringify(got));
  }
  assert.equal((await until('grace',7000)).salesAllowed,true);
  assert.equal((await until('restricted',8500)).salesAllowed,false);
  assert.equal(ok(await store.get('subscription',{role:'admin'})).salesAllowed,false);
  assert.equal(ok(await a.get(sub(id))).ledger.length,1,'clock crossings do not fabricate subscription payments');
 });
});
