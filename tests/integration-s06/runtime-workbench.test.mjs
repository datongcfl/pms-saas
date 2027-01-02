// Preserve real scoped authorization and known-answer room/rate projections.
// Optional prior 0031 API is for same-database byte-for-byte local comparison,
// not a substitute for the independently specified assertions on every run.
import assert from 'node:assert/strict';
import test from 'node:test';
import {setup,ok} from '../integration-s02/fixture.mjs';
import {hotel,day,next,last} from '../integration-2b1/helpers.mjs';
import {session,clerkPass} from '../integration-s01/platform-fixture.mjs';
const admin={role:'admin'};
const args=days=>({...admin,days});
async function board(client,days){return ok(await client.get('workbench',args(days)));}
for(const schema of ['0031','0014'])test('S06 explicit room and rate scope preserves authorized board semantics '+schema,{timeout:90000},async t=>{
 const f=await setup(t,schema),all=[];
 for(const [client,scope,n,rate] of [[f.a,f.S,3,13501],[f.sibling,f.T,2,14602],[f.foreign,f.U,1,15703]]){
  ok(await client.post('business-day/initialize',{businessDay:day}));
  const h=await hotel(client),roomIds=[];
  for(let i=0;i<n;i++)roomIds.push(await h.room());
  ok(await client.post('daily-rates',{roomTypeId:h.type,date:day,cents:rate,revision:1}));
  all.push({client,scope,roomIds,type:h.type,rate});
 }
 if(schema==='0031')ok(await f.a.post('maintenance',{roomId:all[0].roomIds[1],begin:day+'T00:00',end:next+'T00:00'}));
 const old=schema==='0031'&&process.env.PMS_S06_PRE_SCOPE_API?await f.open(process.env.PMS_S06_PRE_SCOPE_API):null;
 for(const [i,store] of all.entries()){
  const baseline=old?await f.client(old,store.scope):null;
  for(const days of [1,7,30]){
   const data=await board(store.client,days);
   assert.deepEqual([data.tenantId,data.propertyId,data.days],[store.scope.tenantId,store.scope.propertyId,days]);
   assert.deepEqual(data.rooms.map(r=>r.id),store.roomIds);
   assert.deepEqual(data.rooms.map(r=>r.status),store.roomIds.map((_id,j)=>schema==='0031'&&i===0&&j===1?'maintenance':'available'));
   assert.deepEqual(data.rates.map(r=>[r.room_type_id,r.stay_date,r.cents]),[[store.type,day,store.rate],...(days===1?[]:[[store.type,next,12050],[store.type,last,12050]])]);
   assert.deepEqual(ok(await store.client.get('workbench/changes',args(days))),{version:data.version});
   if(baseline)assert.deepEqual(await board(baseline,days),data,'same database, prior and narrowed board payloads/versions must match');
  }
 }
 const desk=await session(f.first,'linked-clerk',clerkPass);
 const chosen=ok(await desk.post('/me/properties/select',f.S));
 const current='/properties/'+f.S.propertyId+'/workbench?selectionVersion='+chosen.selectionVersion;
 const other='/properties/'+f.T.propertyId+'/workbench?selectionVersion='+chosen.selectionVersion;
 assert.equal((await desk.get(current+'&role=frontdesk&days=1')).status,200);
 assert.equal((await desk.get(current+'&role=admin&days=1')).status,403);
 assert.equal((await desk.get(other+'&role=frontdesk&days=1')).status,409);
 assert.equal((await desk.get(current+'&role=frontdesk&days=2')).status,422);
 t.diagnostic('3 stores, 2 tenants, identical room numbers but distinct known prices; 9 authorized ranges and version responses; wrong scope/role and range denied'+(old?'; same-database prior API full payload/versions equal':''));
});
