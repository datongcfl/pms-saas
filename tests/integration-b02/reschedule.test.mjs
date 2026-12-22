import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {seed,DAY,NIGHT2,DEPARTURE,NEXT,ok,artifact,rp,reject,preview,changes,commit,checkIn,audit,type,noWrite,stopWorker,reservation,rows,account,injected} from './helpers.mjs';

test('B02 confirmed rescheduling reprices continuously; frozen originals survive; hourly/date/fragment conflicts fail closed',{timeout:120000},async t=>{
 const f=await seed(t,{bootstrapEvidence:false}),[s]=f.stores,a=s.admin,b=await f.client(f.secondApi,s.scope,s.owner);await stopWorker(f);
 ok(await a.post('daily-rates',{roomTypeId:s.type,date:NEXT,cents:17000,revision:null}));
 const id=await s.book(),before=await rows(f.root,'reservation_nightly_prices',id),used=ok(await a.get(rp(id,'price-adjustments'))).accumulatedAbsCents;
 const input={newBegin:NIGHT2,newEnd:NEXT},q=await preview(a,id,'reschedule',input);
 assert.equal(q.expectedTotalCents,s.second*2);const failedKey=randomUUID();await injected(f.root,failedKey,()=>b.post(rp(id,'reschedule'),changes(q,input),failedKey));const result=ok(await b.post(rp(id,'reschedule'),changes(q,input)));
 const after=await reservation(a,id);assert.equal(after.status,'confirmed');assert.equal((await account(a,id)).plannedCents,s.second*2);
 assert.equal(ok(await a.get(rp(id,'price-adjustments'))).accumulatedAbsCents,used);
 for(const row of before){const persisted=(await f.root.query('SELECT to_jsonb(x) row FROM pms_app.reservation_nightly_price_versions x WHERE reservation_id=$1 AND stay_date=$2',[id,row.stay_date])).rows.map(x=>x.row);assert.ok(persisted.length,'old snapshot must remain traceable');}
 await noWrite(f.root,()=>a.post(rp(id,'change-preview'),{action:'reschedule',newBegin:'2027-04-09',newEnd:NIGHT2}),422);
 await noWrite(f.root,()=>a.post(rp(id,'change-preview'),{action:'reschedule',newBegin:NIGHT2,newEnd:'2027-05-20'}),422);
 await noWrite(f.root,()=>a.post(rp(id,'change-preview'),{action:'reschedule',newBegin:NEXT,newEnd:'2027-04-15'}),409,'RATE_NOT_CONFIGURED');
 ok(await a.post('hourly-rules',{roomTypeId:s.type,baseMinutes:60,bufferMinutes:10,graceMinutes:5,cents:5000,revision:null}));
 const hroom=await s.makeRoom('103'),hid=ok(await a.post('reservations',{kind:'hourly',roomTypeId:s.type,roomId:hroom,begin:DAY+'T10:00',end:DAY+'T11:00',channel:'DIRECT'})).id;
 await noWrite(f.root,()=>a.post(rp(hid,'change-preview'),{action:'reschedule',newBegin:NIGHT2,newEnd:DEPARTURE}),409);
 const otherHourly=await s.makeRoom('104');await commit(b,hid,'move',{roomId:otherHourly,priceMode:'keep_rate'});assert.equal((await account(a,hid)).plannedCents,5000);
 // Two physical rooms have opposite blocked nights. A soft order cannot use
 // a fictitious sum of one room-night from each to satisfy a continuous stay.
 const fragmentType=await type(s,'FRAG',10000),x=await s.makeRoom('301',fragmentType),y=await s.makeRoom('302',fragmentType);
 const blocker=(roomId,begin,end)=>a.post('reservations',{kind:'overnight',roomTypeId:fragmentType,roomId,begin,end,channel:'DIRECT'}).then(ok);
 await blocker(x,DAY,NIGHT2);await blocker(y,NIGHT2,DEPARTURE);
 const soft=ok(await a.post('reservations',{kind:'overnight',roomTypeId:fragmentType,begin:DEPARTURE,end:NEXT,channel:'DIRECT'})).id;
 const internalBefore=(await f.root.query('SELECT held_room_id,assigned_room_id FROM pms_app.reservations WHERE id=$1',[soft])).rows[0];assert.equal(internalBefore.assigned_room_id,null);assert.ok(internalBefore.held_room_id);
 assert.equal((await reservation(a,soft)).held_room_id,undefined,'detail must not disclose a soft-held room');
 const softInput={newBegin:NEXT,newEnd:'2027-04-14'},softQ=await preview(a,soft,'reschedule',softInput);assert.equal(softQ.roomId,null);assert.equal(softQ.oldRoomId,null);assert.ok(!JSON.stringify(softQ).includes(internalBefore.held_room_id),'preview leaked the hidden physical assignment');
 const softResult=ok(await b.post(rp(soft,'reschedule'),changes(softQ,softInput)));assert.equal(softResult.roomId,null);assert.equal(softResult.oldRoomId,null);const internalAfter=(await f.root.query('SELECT held_room_id,assigned_room_id FROM pms_app.reservations WHERE id=$1',[soft])).rows[0];assert.equal(internalAfter.assigned_room_id,null);assert.ok([x,y].includes(internalAfter.held_room_id));assert.equal((await reservation(a,soft)).held_room_id,undefined);

 await noWrite(f.root,()=>a.post(rp(soft,'change-preview'),{action:'reschedule',newBegin:DAY,newEnd:DEPARTURE}),409,'INVENTORY_CONFLICT');
 await artifact('B02-reschedule.json',{input,q,result,before,after,zeroManualAllowance:true,fragmentedRejected:true,hourlyRejected:true});
});

test('B02 checked-in extension only appends new frozen nights; contiguous booking and maintenance stop extension; shortening cannot evade early checkout',{timeout:120000},async t=>{
 const f=await seed(t,{bootstrapEvidence:false}),[s]=f.stores,a=s.admin,b=await f.client(f.secondApi,s.scope,s.owner);await stopWorker(f);
 const id=await s.book();await checkIn(a,id,s.room);await audit(a);
 const frozen=await rows(f.root,'reservation_nightly_prices',id),posted=await rows(f.root,'nightly_postings',id);
 const input={newEnd:NEXT},q=await preview(a,id,'extend',input);assert.equal(q.expectedTotalCents,s.first+s.second*2);
 const failedKey=randomUUID();await injected(f.root,failedKey,()=>b.post(rp(id,'extend'),changes(q,input),failedKey));const result=ok(await b.post(rp(id,'extend'),changes(q,input)));
 const after=await rows(f.root,'reservation_nightly_prices',id);for(const row of frozen)assert.ok(after.some(x=>JSON.stringify(x)===JSON.stringify(row)),'original frozen row modified');assert.equal(after.length,frozen.length+1);
 assert.deepEqual(await rows(f.root,'nightly_postings',id),posted);
 assert.equal((await account(a,id)).plannedCents,s.first+s.second*2);
 await noWrite(f.root,()=>a.post(rp(id,'change-preview'),{action:'reschedule',newBegin:DAY,newEnd:DEPARTURE}),409);
 await noWrite(f.root,()=>a.post(rp(id,'change-preview'),{action:'extend',newEnd:DEPARTURE}),409);
 const r2=await s.makeRoom('102'),pending=await s.book(r2,NIGHT2,DEPARTURE),nextOrder=await s.book(r2,DEPARTURE,NEXT);await checkIn(a,pending,r2);
 await noWrite(f.root,()=>a.post(rp(pending,'change-preview'),{action:'extend',newEnd:NEXT}),409);
 const r3=await s.makeRoom('103');ok(await a.post('maintenance',{roomId:r3,begin:DEPARTURE+'T12:00',end:NEXT+'T12:00'}));
 const pending3=await s.book(r3,NIGHT2,DEPARTURE);await checkIn(a,pending3,r3);
 await noWrite(f.root,()=>a.post(rp(pending3,'change-preview'),{action:'extend',newEnd:NEXT}),409);
 await artifact('B02-extension.json',{input,q,result,frozen,after,posted,nextOrder,shorteningRejected:true,maintenanceRejected:true});
});

test('B02 overdue extension preserves controlled overstay and posted nightly snapshots and freezes only genuinely new dates',{timeout:120000},async t=>{
 const f=await seed(t,{bootstrapEvidence:false}),[s]=f.stores,a=s.admin,b=await f.client(f.secondApi,s.scope,s.owner);await stopWorker(f);
 const id=await s.book();await checkIn(a,id,s.room);await audit(a);await audit(b);
 const unready=ok(await a.get('night-audit/preview'));assert.equal(unready.businessDay,DEPARTURE);assert.equal(unready.ready,false);
 ok(await a.post(rp(id,'night-price'),{stayDate:DEPARTURE,cents:15000}));const target=await s.makeRoom('102'),free=await commit(a,id,'move',{roomId:target,priceMode:'keep_rate'});assert.deepEqual([free.q.deltaCents,free.q.expectedTotalCents],[0,24100]);const extraAudit=await audit(a);assert.equal(extraAudit.postedCents,15000,'outside-contract controlled overstay posts exactly once');
 ok(await a.post('daily-rates',{roomTypeId:s.type,date:NEXT,cents:16000,revision:null}));
 const before=await rows(f.root,'reservation_nightly_prices',id),posted=await rows(f.root,'nightly_postings',id);assert.equal(posted.length,3);assert.equal(Number(before.find(x=>String(x.stay_date).startsWith(DEPARTURE)).cents),15000);
 const input={newEnd:'2027-04-14'},q=await preview(a,id,'extend',input);assert.equal(q.expectedTotalCents,55100);ok(await b.post(rp(id,'extend'),changes(q,input)));
 const after=await rows(f.root,'reservation_nightly_prices',id);assert.equal(after.length,4);for(const row of before)assert.ok(after.some(x=>JSON.stringify(x)===JSON.stringify(row)),'controlled/posted original changed');assert.deepEqual(await rows(f.root,'nightly_postings',id),posted);
 await audit(b);ok(await a.post(rp(id,'folio'),{category:'room_payment',method:'cash',cents:55100}));const out=ok(await a.get(rp(id,'checkout-preview')));assert.equal(out.balanceCents,0);ok(await b.post(rp(id,'check-out'),{quoteVersion:out.quoteVersion}));const final=await account(a,id);assert.equal(final.postedBalanceCents,0);assert.equal(final.stayDepositHeldCents,0);
 await artifact('B02-overstay-extension.json',{before,after,posted,quote:q,final,onlyNewDateFrozen:true});
});
