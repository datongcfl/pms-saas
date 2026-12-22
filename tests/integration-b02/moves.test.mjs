import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {seed,DAY,NIGHT2,DEPARTURE,ok,artifact,rp,reject,account,rows,preview,changes,commit,checkIn,audit,type,noWrite,stopWorker,injected,reservation} from './helpers.mjs';

test('B02 real moves: keep-rate is free; explicit repricing changes only unposted nights; each vacated physical room gets independent cleaning', {timeout:120000},async t=>{
 const f=await seed(t,{bootstrapEvidence:'B02-bootstrap.json'}),[s]=f.stores,a=s.admin,b=await f.client(f.secondApi,s.scope,s.owner);await stopWorker(f);
 for(const date of [DAY,NIGHT2])ok(await a.post('daily-rates',{roomTypeId:s.type,date,cents:10000,revision:1}));
 const deluxe=await type(s,'DLX',20000),r2=await s.makeRoom('201',deluxe),r3=await s.makeRoom('202',deluxe);
 const id=await s.book();await checkIn(a,id,s.room);await audit(a);
 const frozen=await rows(f.root,'nightly_postings',id),allowance=ok(await a.get(rp(id,'price-adjustments'))).accumulatedAbsCents;
 assert.equal(frozen.length,1);assert.equal(Number(frozen[0].cents),10000);
 const input={roomId:r2,priceMode:'keep_rate'},q=await preview(a,id,'move',input);
 assert.deepEqual([q.beforeTotalCents,q.expectedTotalCents,q.deltaCents],[20000,20000,0]);
 const key=randomUUID(),moved=ok(await b.post(rp(id,'move'),changes(q,input),key));
 assert.equal((await account(a,id)).plannedCents,20000);assert.deepEqual(await rows(f.root,'nightly_postings',id),frozen);
 assert.equal(ok(await a.get(rp(id,'price-adjustments'))).accumulatedAbsCents,allowance);
 const afterMove=await rows(f.root,'cleaning_orders',id);assert.equal(afterMove.length,1);assert.equal(afterMove[0].room_id,s.room);assert.equal(afterMove[0].completed_at,null);
 const rebook=await s.book(s.room,NIGHT2,DEPARTURE);await noWrite(f.root,()=>checkInRaw(a,rebook,s.room,10000),409,'ROOM_DIRTY');
 ok(await a.post('cleaning-orders/'+afterMove[0].id+'/confirm',{}));
 const desk=await f.client(f.secondApi,s.scope,s.desk);assert.equal(ok(await desk.get(rp(id,'price-adjustments'))).callerLimitCents,0);
 const repriced={roomId:r3,priceMode:'recalculate'},q2=await preview(desk,id,'move',repriced);
 assert.deepEqual([q2.beforeTotalCents,q2.expectedTotalCents,q2.deltaCents],[20000,30000,10000]);
 const second=ok(await desk.post(rp(id,'move'),changes(q2,repriced)));
 assert.equal((await account(a,id)).plannedCents,30000);assert.deepEqual(await rows(f.root,'nightly_postings',id),frozen);
 assert.equal(ok(await a.get(rp(id,'price-adjustments'))).accumulatedAbsCents,allowance);
 await audit(b);const postings=await rows(f.root,'nightly_postings',id);assert.deepEqual(postings.map(x=>Number(x.cents)).sort((a,b)=>a-b),[10000,20000]);
 ok(await a.post(rp(id,'folio'),{category:'room_payment',cents:30000,method:'cash'}));
 const out=ok(await a.get(rp(id,'checkout-preview')));assert.equal(out.balanceCents,0);ok(await b.post(rp(id,'check-out'),{quoteVersion:out.quoteVersion}));
 const tasks=await rows(f.root,'cleaning_orders',id);assert.equal(tasks.length,3);assert.equal(new Set(tasks.map(x=>x.id)).size,3);assert.deepEqual(tasks.map(x=>x.room_id).sort(),[s.room,r2,r3].sort());
 for(const task of tasks.filter(x=>!x.completed_at))ok(await a.post('cleaning-orders/'+task.id+'/confirm',{}));
 const final=await account(a,id);assert.equal(final.postedBalanceCents,0);assert.equal(final.stayDepositHeldCents,0);
 assert.deepEqual(ok(await b.post(rp(id,'move'),changes(q,input),key)),moved,'original successful move replays after later moves/checkout');
 await artifact('B02-moves-ledger.json',{free:q,recalculate:q2,moved,second,postings,tasks,allowance,final});
});
const checkInRaw=async(a,id,roomId,total)=>a.post(rp(id,'check-in'),{roomId,revision:(await reservation(a,id)).revision,quotedCents:total,depositWaived:true,depositCents:0,depositMethod:null,roomPaymentCents:0,roomPaymentMethod:null});

test('B02 move guards: read-only quote, missing/changed rates, lock consent, dirty/maintenance/occupied targets, dual-instance opposed types and rollback/replay',{timeout:120000},async t=>{
 const f=await seed(t,{bootstrapEvidence:false}),[s,other]=f.stores,a=s.admin,b=await f.client(f.secondApi,s.scope,s.owner);await stopWorker(f);
 const deluxe=await type(s,'DLX',20000),r2=await s.makeRoom('201',deluxe),r3=await s.makeRoom('102'),missingType=ok(await a.catalog('room_type.create',{code:'MISSING',displayName:'未配置价格'})).id,missingRoom=await s.makeRoom('301',missingType);
 const id=await s.book();ok(await a.post(rp(id,'price-adjustments'),{deltaCents:100,reason:'合成历史手工额度保留'}));const original=await reservation(a,id);
 const before=await import('./helpers.mjs').then(x=>x.snapshot(f.root));const q=await preview(a,id,'move',{roomId:r2,priceMode:'recalculate'});assert.deepEqual(await import('./helpers.mjs').then(x=>x.snapshot(f.root)),before,'preview has no writes');
 await noWrite(f.root,()=>a.post(rp(id,'change-preview'),{action:'move',roomId:missingRoom,priceMode:'recalculate'}),409,'RATE_NOT_CONFIGURED');
 ok(await a.post('daily-rates',{roomTypeId:deluxe,date:DAY,cents:21000,revision:1}));await noWrite(f.root,()=>b.post(rp(id,'move'),changes(q,{roomId:r2,priceMode:'recalculate'})),409);
 const locked=ok(await a.post('reservations',{kind:'overnight',roomTypeId:s.type,roomId:r3,roomLocked:true,begin:DAY,end:DEPARTURE,channel:'DIRECT'})).id;
 await noWrite(f.root,()=>a.post(rp(locked,'change-preview'),{action:'move',roomId:r2}),409);
 const unlocked=await commit(a,locked,'move',{roomId:r2,priceMode:'keep_rate',unlockConfirmed:true,roomLocked:false});assert.equal((await rows(f.root,'cleaning_orders',locked)).length,0,'confirmed free move must not dirty old room');
 // Opposing type moves compete over occupied confirmed targets: no wait-cycle,
 // no silent swapping or movement of either unrelated reservation.
 const beforePair=[await reservation(a,id),await reservation(a,locked)];
 const outcomes=await Promise.all([a.post(rp(id,'change-preview'),{action:'move',roomId:r2}),b.post(rp(locked,'change-preview'),{action:'move',roomId:s.room})]);outcomes.forEach(r=>reject(r,409));assert.deepEqual([await reservation(a,id),await reservation(a,locked)],beforePair);
 const spare=await s.makeRoom('202',deluxe),stable=await preview(a,id,'move',{roomId:spare});
 const intruder=await s.book(r3);await checkIn(a,intruder,r3);
 await noWrite(f.root,()=>a.post(rp(id,'change-preview'),{action:'move',roomId:r3}),409);
 const maintenance=ok(await a.post('maintenance',{roomId:spare,begin:DAY+'T12:00',end:NIGHT2+'T12:00'}));await noWrite(f.root,()=>b.post(rp(id,'move'),changes(stable,{roomId:spare})),409);
 const disabled=await s.makeRoom('204',deluxe);ok(await a.catalog('room.enabled',{roomId:disabled,revision:1,enabled:false}));await noWrite(f.root,()=>a.post(rp(id,'change-preview'),{action:'move',roomId:disabled}),409);
 const safe=await s.makeRoom('203',deluxe),input={roomId:safe,priceMode:'keep_rate'},fresh=await preview(a,id,'move',input),fault=randomUUID();await injected(f.root,fault,()=>b.post(rp(id,'move'),changes(fresh,input),fault));assert.deepEqual(await reservation(a,id),original);
 const lost=randomUUID(),landed=await b.lose(rp(id,'move'));await assert.rejects(b.post(rp(id,'move'),changes(fresh,input),lost));assert.equal(landed(),200);
 const recovered=ok(await a.get('operations/'+lost,{command:'b02.move'}));assert.equal(recovered.status,'completed');assert.deepEqual(ok(await a.post(rp(id,'move'),changes(fresh,input),lost)),recovered.result);
 await noWrite(f.root,()=>a.post(rp(id,'move'),changes(fresh,{...input,priceMode:'recalculate'}),lost),409);assert.equal(ok(await a.get(rp(id,'price-adjustments'))).accumulatedAbsCents,100);
 const cross=await f.client(f.secondApi,other.scope,other.owner);await noWrite(f.root,()=>cross.post(rp(id,'move'),changes(fresh,input)),409);
 await artifact('B02-move-guards.json',{quoteReadOnly:true,rateStaleRefused:true,lock:unlocked,opposedTypes:outcomes.map(x=>({status:x.status,code:x.data.code})),maintenance,rollback:true,lostResponse:recovered,original});
});
