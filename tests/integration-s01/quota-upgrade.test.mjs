import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {makeFixture,day,next,hotel,ok} from '../integration-2b1/helpers.mjs';
import {snapshot,noWrite} from '../integration-b02/helpers.mjs';
import {openHotelBook,settleHotelBook} from './hotel-evidence.mjs';
import {withOperator,platformUser,sub,call,reject} from './platform-fixture.mjs';

test('one last shop across provision CLI processes and one physical room across API/store boundaries; independent tenant unaffected',{timeout:180000},async t=>{
 const f=await makeFixture(t,{transport:'http'});await f.upgrade('0026');
 const first=await f.open(),second=await f.open(),id=f.S.tenantId;
 const [a,b,c]=await Promise.all([f.client(first,f.S),f.client(second,f.T),f.client(second,f.U)]);
 const defs=await Promise.all([a,b,c].map(async client=>{
  ok(await client.post('business-day/initialize',{businessDay:day}));return hotel(client);
 }));
 await withOperator(f.root,async op=>{
  const p=await platformUser(f,op,first,second),state=()=>p.a.get(sub(id)).then(ok);
  const base=await state();assert.deepEqual([base.propertyCount,base.roomCount],[2,0]);
  const bad={action:'limits',reference:'SYN-limit',expectedVersion:base.version,maxProperties:1,maxRooms:1};
  const rejected=await call(p.a,id,bad);assert.ok([409,422].includes(rejected.status));assert.deepEqual(await state(),base);
  ok(await call(p.a,id,{...bad,maxProperties:3}));
  const provision=(label,tenant=f.S.tenantId)=>op('provision',{propertyName:label,tenantId:tenant,account:'linked-fixture'});
  const [s1,s2]=await Promise.all([provision('试验分店甲'),provision('试验分店乙')]);
  assert.deepEqual([s1.code,s2.code].sort(),[0,1]);
  assert.match((s1.code===0?s2:s1).stderr,/SUBSCRIPTION_QUOTA_REACHED/);
  const actual=(await f.root.query('select count(*)::int as n from pms_app.properties where tenant_id=$1',[id])).rows[0].n;
  assert.equal(actual,3);assert.equal((await state()).propertyCount,3);
  const create=(client,d,number)=>client.catalog('room.create',{roomNo:number,floorId:d.floor,roomTypeId:d.type});
  const result=await Promise.all([create(a,defs[0],'231'),create(b,defs[1],'409')]);
  assert.equal(result.filter(x=>[200,201].includes(x.status)).length,1);
  reject(result.find(x=>x.status>=400),409,'SUBSCRIPTION_QUOTA_REACHED');
  const count=(await f.root.query('select count(*)::int as n from pms_app.rooms where tenant_id=$1',[id])).rows[0].n;
  assert.equal(count,1);assert.equal((await state()).roomCount,count);
  const third=ok(await create(c,defs[2],'231'));assert.ok(third.id);
  assert.equal((await provision('另一客户分店',f.U.tenantId)).code,0);
  const independent=ok(await p.b.get(sub(f.U.tenantId)));
  assert.deepEqual([independent.propertyCount,independent.roomCount],[2,1]);
  assert.deepEqual([(await state()).propertyCount,(await state()).roomCount],[3,1]);
  // Both race losers use valid input; once capacity is increased the same business data succeeds.
  const prior=await state();ok(await call(p.b,id,{action:'limits',expectedVersion:prior.version,reference:'SYN-credit',maxProperties:4,maxRooms:2}));
  assert.equal((await provision(s1.code===0?'试验分店乙':'试验分店甲')).code,0);
  const loser=result[0].status>=400?0:1;ok(await create([a,b][loser],defs[loser],['231','409'][loser]));
  assert.deepEqual([(await state()).propertyCount,(await state()).roomCount],[4,2]);
 });
});

test('real nonempty 0025 to 0026 with old API alive, original sale replay and existing free hotel booking, refund, checkout and handover',{timeout:160000},async t=>{
 const old=process.env.PMS_S01_0025_API;assert.ok(old,'PMS_S01_0025_API must point to the compiled pinned 0025 API');
 const f=await makeFixture(t,{transport:'http'});await f.upgrade('0025');
 const past=await f.client(await f.open(old),f.S);
 const book=await openHotelBook(f,past);
 const another=await f.client(await f.open(old),f.T);
 const op=randomUUID(),data={businessDay:day},prev=ok(await another.post('business-day/initialize',data,op));
 const original=await snapshot(f.root);await f.upgrade('0026');
 assert.deepEqual(await snapshot(f.root),original,'no 0025 hotel row may be rewritten, including identities/receipts/ledger');
 const records=(await f.root.query('select tenant_id,state,version,max_rooms,max_properties,property_count,room_count,valid_until from pms_service.subscriptions order by tenant_id')).rows;
 assert.deepEqual(records.map(x=>x.tenant_id).sort(),[f.S.tenantId,f.U.tenantId].sort());
 for(const x of records)assert.deepEqual([x.state,x.version,x.max_rooms,x.max_properties,x.valid_until],['active',1,null,null,null]);
 assert.deepEqual(records.map(x=>[x.property_count,x.room_count]).sort(),[[1,0],[2,1]]);
 assert.equal((await f.root.query('select count(*)::int as n from pms_service.ledger')).rows[0].n,0);
 assert.deepEqual(ok(await another.post('business-day/initialize',data,op)),prev);
 await noWrite(f.root,()=>another.post('business-day/initialize',data),503,'DATABASE_WRITE_VERSION_MISMATCH');
 await noWrite(f.root,()=>past.post('reservations',{kind:'overnight',begin:next,end:'2027-04-12',roomTypeId:book.type,channel:'SYN-UPGRADE'}),503,'DATABASE_WRITE_VERSION_MISMATCH');
 await noWrite(f.root,()=>past.catalog('floor.create',{code:'OBS',displayName:'旧进程对照'}),503,'DATABASE_WRITE_VERSION_MISMATCH');
 await f.verifyWorker();
 const [now,other]=await Promise.all([f.client(await f.open(),f.S),f.client(await f.open(),f.S)]);
 assert.equal(ok(await now.get('subscription',{role:'admin'})).salesAllowed,true);
 await settleHotelBook(f,now,other,book);
 t.diagnostic('0025 nonempty 2 tenant/3 stores; 0 hotel differences from migration; pre-upgrade in-house 12050 cents closed for free; new writes from old API refused, pre-upgrade receipt retained.');
});
