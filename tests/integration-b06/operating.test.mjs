import assert from 'node:assert/strict';
import test from 'node:test';
import {full,DAY,NIGHT2,group,operating,account,type,checkIn,audit,ok,artifact,snapshot} from './fixture.mjs';
const PRE='2027-04-09';
const dimensions=m=>[m.sellableRooms,m.soldRoomNights,m.roomRevenueCents,m.occupancyBps,m.adrCents,m.revparCents];
// Create the same standardized reporting day through official property endpoints.
// Room numbers and channel references intentionally overlap across the stores.
async function trade(s,available,sold,rate,cash){
 const a=s.admin,rt=await type(s,'REP',rate,[DAY]);const rooms=[];
 for(let i=1;i<available;i++)rooms.push(await s.makeRoom(String(200+i),rt));
 for(let i=0;i<sold;i++){
  const id=ok(await a.post('reservations',{kind:'overnight',begin:DAY,end:NIGHT2,channel:'SYNTH',channelOrderNo:'A12-order-'+i,roomId:rooms[i],roomTypeId:rt})).id;
  await checkIn(a,id,rooms[i],i===0?{depositWaived:false,depositCents:cash,depositMethod:'cash',roomPaymentCents:177,roomPaymentMethod:'wechat'}:{});
  assert.equal((await account(a,id)).postedBalanceCents,i===0?-177:0);
 }
}
test('A12 actual two-tenant/three-property day close: 10/8 and 30/12 yield 40/20 and 480000; preserve zero, unclosed, historical inventory and funds apart', {timeout:240000}, async t=>{
 const f=await full(t,{days:[PRE,PRE,PRE]}),[one,two,foreign]=f.stores;
 for(const s of f.stores)await audit(s.admin); // a legitimately closed empty day, not an absent archive
 await trade(one,10,8,30000,6531);await trade(two,30,12,20000,3200);await trade(foreign,2,1,77777,999);
 const disabled=await one.makeRoom('block-1'),repair=await one.makeRoom('block-2');
 ok(await one.admin.catalog('room.enabled',{roomId:disabled,revision:1,enabled:false}));
 ok(await one.admin.post('maintenance',{roomId:repair,begin:DAY+'T00:00',end:NIGHT2+'T00:00'}));
 for(const s of f.stores)await audit(s.admin);
 const archived=ok(await group(one.admin,DAY));assert.equal(archived.complete,true);assert.deepEqual(dimensions(archived.totals),[40,20,480000,5000,24000,12000]);
 assert.deepEqual(archived.stores.map(s=>s.propertyId).sort(),[f.S.propertyId,f.T.propertyId].sort());
 const sm1=archived.stores.find(s=>s.propertyId===f.S.propertyId),sm2=archived.stores.find(s=>s.propertyId===f.T.propertyId);
 assert.deepEqual(dimensions(sm1.totals),[10,8,240000,8000,30000,24000]);assert.deepEqual(dimensions(sm2.totals),[30,12,240000,4000,20000,8000]);
 assert.deepEqual([sm1.totals.physicalRooms,sm1.totals.disabledRooms,sm1.totals.maintenanceRooms],[12,1,1]);
 assert.equal(sm1.days[0].externalByMethod.find(x=>x.method==='cash')?.cents,6531);assert.equal(sm1.days[0].externalByMethod.find(x=>x.method==='wechat')?.cents,177);
 const peer=await f.client(f.secondApi,one.scope);assert.deepEqual(ok(await group(peer,DAY)),archived);
 const empty=ok(await group(peer,PRE));assert.equal(empty.complete,true);assert.deepEqual(dimensions(empty.totals),[2,0,0,0,null,0]);
 const missing=ok(await group(peer,NIGHT2));assert.equal(missing.complete,false);assert.equal(missing.totals,null);assert.ok(missing.stores.every(s=>s.days[0].status==='unclosed'&&s.days[0].metrics===null));
 const partial=ok(await group(peer,PRE,NIGHT2));assert.equal(partial.complete,false);assert.ok(partial.stores.every(s=>s.days.map(x=>x.status).join(',')==='archived,archived,unclosed'));assert.deepEqual([partial.totals.sellableRooms,partial.totals.soldRoomNights],[42,20]);
 // The freeze must not re-read current catalog or today's maintenance state.
 ok(await one.admin.catalog('room.enabled',{roomId:disabled,revision:2,enabled:true}));await one.makeRoom('after-close');
 assert.deepEqual(ok(await group(peer,DAY)),archived);assert.deepEqual(dimensions(ok(await operating(foreign.admin,DAY)).totals),[2,1,77777,5000,77777,38889]);
 await artifact('A12-operating',{input:[{physical:12,disabled:1,maintenance:1,sold:8,rate:30000},{physical:30,sold:12,rate:20000}],reported:archived,empty,partial});
});
test('zero physical sellable denominator is null rather than 0% and store authorization differs by working role', {timeout:175000},async t=>{
 const f=await full(t),[s,other]=f.stores,a=s.admin;
 ok(await a.catalog('room.enabled',{roomId:s.room,revision:1,enabled:false}));await audit(a);
 const g=ok(await operating(a,DAY));assert.deepEqual(dimensions(g.totals),[0,0,0,null,null,null]);
 const manager=await f.client(f.secondApi,s.scope,s.manager),desk=await f.client(f.secondApi,s.scope,s.desk);
 assert.deepEqual(dimensions(ok(await operating(manager,DAY,DAY,'manager')).totals),dimensions(g.totals));assert.equal((await group(manager,DAY,DAY,'manager')).status,403);
 assert.equal((await operating(desk,DAY,DAY,'frontdesk')).status,403);
 const clerk='synthetic-b06-dual',hk='synthetic-b06-clean';
 await f.employee(clerk,[[s,'admin'],[other,'frontdesk']]);await f.employee(hk,[[s,'housekeeping']]);
 const client=await f.client(f.secondApi,s.scope,clerk),clean=await f.client(f.secondApi,s.scope,hk);
 assert.deepEqual(ok(await group(client,DAY)).stores.map(row=>row.propertyId),[s.scope.propertyId]);
 const old=client.selectionVersion;ok(await client.call('/me/properties/select',other.scope));assert.ok([403,409].includes((await client.get('reports/operating',{from:DAY,to:DAY,role:'admin',selectionVersion:old})).status));
 assert.equal((await operating(clean,DAY,DAY,'housekeeping')).status,403);
 const before=await snapshot(f.root);for(const [from,to] of [['2027-02-30',DAY],[NIGHT2,DAY],['2025-01-01','2026-01-02']])assert.equal((await operating(a,from,to)).status,422);assert.deepEqual(await snapshot(f.root),before);
});
test('zero-price physical stay and two hourly sales of the same room are reported separately, never sold as three overnight room-nights',{timeout:105000},async t=>{
 const {makeFixture,hotel}=await import('../integration-2b1/helpers.mjs');
 const f=await makeFixture(t);await f.upgrade('0020');const a=await f.client(await f.open(),f.S),b=await f.client(await f.open(),f.S);
 ok(await a.post('business-day/initialize',{businessDay:DAY}));const h=await hotel(a),free=await h.room(),hour=await h.room();
 ok(await a.post('daily-rates',{roomTypeId:h.type,date:DAY,cents:0,revision:1}));
 const freeStay=await h.book(free,DAY,NIGHT2);await checkIn(a,freeStay,free);
 ok(await a.post('hourly-rules',{roomTypeId:h.type,baseMinutes:90,bufferMinutes:10,graceMinutes:0,cents:3141,revision:null}));
 for(const [begin,end] of [['09:00','10:30'],['11:00','12:30']]){
  const order=ok(await b.post('reservations',{kind:'hourly',roomTypeId:h.type,roomId:hour,begin:DAY+'T'+begin,end:DAY+'T'+end,channel:'DIRECT'}));
  await checkIn(b,order.id,hour,{roomPaymentCents:3141,roomPaymentMethod:'wechat'});
  const q=ok(await a.get('reservations/'+order.id+'/checkout-preview'));assert.equal(q.balanceCents,0);
  ok(await a.post('reservations/'+order.id+'/check-out',{quoteVersion:q.quoteVersion}));
  const clean=ok(await a.get('workbench',{role:'admin',days:1})).cleaningOrders.find(x=>x.roomId===hour);assert.ok(clean);
  ok(await a.post('cleaning-orders/'+clean.id+'/confirm',{role:'admin'}));
 }
 await audit(a);const m=ok(await operating(b,DAY)).totals;
 assert.deepEqual(dimensions(m),[2,0,0,0,null,0]);assert.deepEqual([m.zeroRoomNights,m.hourlyPostingsCount,m.hourlyRevenueCents],[1,2,6282]);
});
