import assert from 'node:assert/strict';
import test from 'node:test';
import {seed,DAY,DEPARTURE,ok,artifact,rp,checkIn,rows,account,preview,changes,noWrite,stopWorker,reservation} from './helpers.mjs';
const plus=n=>new Date(Date.parse(DAY+'T00:00:00Z')+n*86400000).toISOString().slice(0,10);
async function rawCheckIn(a,id,roomId){const r=await reservation(a,id),q=await account(a,id);return a.post(rp(id,'check-in'),{roomId,revision:r.revision,quotedCents:q.plannedCents,depositWaived:true,depositCents:0,depositMethod:null,roomPaymentCents:0,roomPaymentMethod:null});}

test('B02 F2 today dirty room permits future confirmed reschedule/move but still rejects in-house move and check-in, preserving conflicts and the original cleaning task',{timeout:120000},async t=>{
 const f=await seed(t,{bootstrapEvidence:false}),[s]=f.stores,a=s.admin,b=await f.client(f.secondApi,s.scope,s.owner);await stopWorker(f);
 for(let n=3;n<18;n++)ok(await a.post('daily-rates',{roomTypeId:s.type,date:plus(n),cents:s.second,revision:null}));
 const source=await s.makeRoom('102'),live=await s.makeRoom('103'),maintenance=await s.makeRoom('104'),occupied=await s.makeRoom('105');
 // Real check-in and real same-day early checkout, not a fabricated dirty flag.
 const dirtyOrder=await s.book();await checkIn(a,dirtyOrder,s.room);const checkout=ok(await a.get(rp(dirtyOrder,'checkout-preview')));ok(await b.post(rp(dirtyOrder,'check-out'),{quoteVersion:checkout.quoteVersion,earlyCheckoutFeeCents:0}));const dirtyBefore=await rows(f.root,'cleaning_orders',dirtyOrder);assert.equal(dirtyBefore.length,1);assert.equal(dirtyBefore[0].completed_at,null);
 const current=await s.book(live);await checkIn(b,current,live);await noWrite(f.root,()=>a.post(rp(current,'change-preview'),{action:'move',roomId:s.room,priceMode:'keep_rate'}),409,'ROOM_DIRTY');
 const checkInOrder=await s.book(s.room,DAY,DEPARTURE);await noWrite(f.root,()=>rawCheckIn(b,checkInOrder,s.room),409,'ROOM_DIRTY');
 const futureReschedule=await s.book(s.room,plus(5),plus(7)),futureMove=await s.book(source,plus(9),plus(11));
 // Existing booking and explicit assignment are controls for the same semantics.
 const created=await s.book(s.room,plus(12),plus(14)),assignable=await s.book(source,plus(15),plus(17)),assignableBefore=await reservation(a,assignable);const assigned=ok(await b.post(rp(assignable,'assign'),{roomId:s.room,revision:assignableBefore.revision}));assert.equal(assigned.assignedRoomId,s.room);
 ok(await a.post('maintenance',{roomId:maintenance,begin:plus(9)+'T00:00',end:plus(11)+'T00:00'}));await s.book(occupied,plus(9),plus(11));
 for(const roomId of [maintenance,occupied])await noWrite(f.root,()=>a.post(rp(futureMove,'change-preview'),{action:'move',roomId,priceMode:'keep_rate'}),409,'INVENTORY_CONFLICT');
 const prices=await rows(f.root,'reservation_nightly_prices',futureMove),inputDate={action:'reschedule',newBegin:plus(6),newEnd:plus(8)},inputMove={action:'move',roomId:s.room,priceMode:'keep_rate'};
 const datePreview=await a.post(rp(futureReschedule,'change-preview'),inputDate),movePreview=await b.post(rp(futureMove,'change-preview'),inputMove);await artifact('B02-F2-future-dirty-previews.json',{businessDay:DAY,dirtyBefore,created,assigned,datePreview,movePreview,currentMoveRefused:true,directCheckInRefused:true});
 assert.equal(datePreview.status,200,'today unclean must not block a future confirmed reschedule');assert.equal(movePreview.status,200,'today unclean must not block a future confirmed move');
 const dateResult=ok(await b.post(rp(futureReschedule,'reschedule'),changes(datePreview.data,inputDate))),moveResult=ok(await a.post(rp(futureMove,'move'),changes(movePreview.data,inputMove)));
 assert.equal(dateResult.begin,plus(6));assert.equal(dateResult.end,plus(8));assert.equal(moveResult.roomId,s.room);assert.equal(moveResult.deltaCents,0);
 assert.equal((await reservation(a,futureReschedule)).status,'confirmed');assert.equal((await reservation(b,futureMove)).status,'confirmed');assert.equal((await account(a,futureMove)).roomId,s.room);assert.deepEqual(await rows(f.root,'reservation_nightly_prices',futureMove),prices,'future free move must preserve frozen price rows');
 assert.deepEqual(await rows(f.root,'cleaning_orders',dirtyOrder),dirtyBefore,'future booking edits cannot mark today clean');for(const id of [futureMove,futureReschedule]){assert.deepEqual(await rows(f.root,'cleaning_orders',id),[]);assert.deepEqual(await rows(f.root,'folio_entries',id),[]);}
 await noWrite(f.root,()=>rawCheckIn(a,checkInOrder,s.room),409,'ROOM_DIRTY');const release=await preview(a,checkInOrder,'cancel');ok(await b.post(rp(checkInOrder,'cancel'),changes(release,{refunds:[],forfeitedCents:0})));await noWrite(f.root,()=>b.post(rp(current,'change-preview'),{action:'move',roomId:s.room}),409,'ROOM_DIRTY');await artifact('B02-F2-future-dirty-green.json',{dateResult,moveResult,dirtyBefore,dirtyAfter:await rows(f.root,'cleaning_orders',dirtyOrder),futureCreatesAndAssignmentAccepted:true,actualOccupancyStillBlocked:true});
});
