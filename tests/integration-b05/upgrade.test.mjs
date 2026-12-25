import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {makeFixture,hotel,day} from '../integration-2b1/helpers.mjs';
import {ok,checkIn,begin,preview,rp,snapshot,noWrite,artifact} from './fixture.mjs';
import {charge,uri} from '../integration-b04/fixture.mjs';
test('0018 → 0019 upgrade: old traffic has no fabricated owner or shift, pre-running old API fails closed; pre-upgrade receipt replays exactly',{timeout:135000},async t=>{
 const f=await makeFixture(t);await f.upgrade('0018');const prev=process.env.PMS_B05_OLD_API_ENTRYPOINT;
 assert.ok(prev,'requires pinned 0018 API built from d72392c4 (not current API in compatibility mode)');
 const old=await f.open(prev),db=f.root,a=await f.client(old,f.S);
 ok(await a.post('business-day/initialize',{businessDay:day}));const h=await hotel(a),room=await h.room(),id=await h.book(room);
 await checkIn(a,id,room);const path=rp(id,'folio'),key=randomUUID(),payload={category:'room_payment',method:'cash',cents:601},paid=ok(await a.post(path,payload,key));
 const extraRooms=[await h.room(),await h.room(),await h.room()],waiting=await h.book(extraRooms[0]),r2=await h.book(extraRooms[1]);
 const group=ok(await a.post('linked-groups',{reservationIds:[waiting,r2],payerReservationId:waiting}));
 const featureRows=[
  [path,payload],[uri(id),charge(day,30)],['rooms/'+room+'/faults',{role:'admin',impact:'advisory',summary:'合成'}],
  ['night-audit/run',ok(await a.get('night-audit/preview'))],
  ['linked-groups/'+group.id+'/folio',{category:'booking_deposit',method:'cash',cents:100,allocations:[{reservationId:waiting,cents:100}]}],
  ['daily-rates',{roomTypeId:h.type,date:'2027-04-13',cents:15020,revision:null}],
  ['price-limits',{role:'frontdesk',limitCents:1900,revision:null}],
  ['reservations',{kind:'overnight',roomTypeId:h.type,roomId:extraRooms[2],begin:day,end:'2027-04-12',channel:'DIRECT'}],
  [rp(id,'check-out'),{quoteVersion:ok(await a.get(rp(id,'checkout-preview'))).quoteVersion,earlyCheckoutFeeCents:0,refunds:[{category:'room_payment',method:'cash',cents:601,originalId:paid.id}]}],
 ];
 const before=await snapshot(db);await f.upgrade('0019');const after=await snapshot(db);
 for(const tbl of Object.keys(before))assert.deepEqual(after[tbl],before[tbl],'upgrade rewrote historical '+tbl);
 assert.equal((await fetch(old+'/api/saas/v1/ready')).status,503);
 for(const [route,data] of featureRows){
  await noWrite(db,()=>a.post(route,data),503,'DATABASE_WRITE_VERSION_MISMATCH');
 }
 await noWrite(db,()=>a.catalog('floor.create',{code:'F2',displayName:'合成二层'}),503,'DATABASE_WRITE_VERSION_MISMATCH');
 const b=await f.client(await f.open(),f.S);
 assert.deepEqual(ok(await b.get('operations/'+key,{command:'folio.post'})),{status:'completed',result:paid});
 const fence=await snapshot(db);assert.deepEqual(ok(await b.post(path,payload,key)),paid);assert.deepEqual(await snapshot(db),fence);
 const boundary=await preview(b);assert.equal(boundary.unattributedPrior,true);await begin(b,700);
 assert.equal((await preview(b)).summary.netCents,0);
 ok(await b.post(path,{...payload,cents:880}));assert.equal((await preview(b)).summary.netCents,880);
 await artifact('B05-upgrade.json',{oldCommit:'d72392c4a5e522c37a0f1dada7d80a5293772c50',from:'0018',to:'0019',preUpgradeUnattributedCents:601,newShiftOnlyCents:880,preservedOldTables:Object.keys(before).length,migratedRealData:false,oldWriteFamiliesTested:[...featureRows.map(([route])=>route),'me/catalog:floor.create']});
});
