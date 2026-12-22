import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {seed,ok,artifact,cleaner,board,noWrite,noPrivateFields,reportUri,resolveUri,confirmUri,rp,checkIn,checkout,rows,account,reservation,changes,DAY,DEPARTURE} from './fixture.mjs';
async function rawCheckIn(a,id,roomId){const r=await reservation(a,id),v=await account(a,id);return a.post(rp(id,'check-in'),{roomId,revision:r.revision,quotedCents:v.plannedCents,depositWaived:true,depositCents:0,depositMethod:null,roomPaymentCents:0,roomPaymentMethod:null});}
test('B03 blocking fault preserves in-house history, permits real checkout, survives cleaning, then permits re-entry only after authorized resolution',{timeout:120000},async t=>{
 const f=await seed(t),[s]=f.stores,db=f.root,a=s.admin,desk=await f.client(f.secondApi,s.scope,s.desk),manager=await f.client(f.firstApi,s.scope,s.manager),hk=await cleaner(f,s,'b03-cleaner-fault');
 const id=await s.book(),another=await s.makeRoom('102'),mover=await s.book(another);
 await checkIn(a,id,s.room,{roomPaymentCents:5000,roomPaymentMethod:'cash'});await checkIn(a,mover,another);
 const roomView=async(c,r)=>{const b=await board(c,r);return b.rooms.find(z=>z.id===s.room).status;};
 const beforeOrder=await reservation(a,id),beforeMoney=await rows(db,'folio_entries',id),beforePrices=await rows(db,'reservation_nightly_prices',id);
 const key=randomUUID(),summary='窗锁损坏需要处理',fault=ok(await hk.client.post(reportUri(s.room),{impact:'blocking',summary},key)),advisory=ok(await desk.post(reportUri(s.room),{impact:'advisory',summary:'合成墙面划痕'}));
 assert.deepEqual(await reservation(a,id),beforeOrder);assert.deepEqual(await rows(db,'folio_entries',id),beforeMoney);assert.deepEqual(await rows(db,'reservation_nightly_prices',id),beforePrices);
 assert.equal(await roomView(a,'admin'),'occupied');assert.equal(await roomView(hk.client,'housekeeping'),'occupied');
 const safe=await board(hk.client,'housekeeping');noPrivateFields(safe,[id,mover,summary]);assert.ok(safe.faults.some(z=>z.id===fault.id&&z.impact==='blocking'));
 const receiver=ok(await hk.client.get('operations/'+key,{command:'b03.fault_report'}));noPrivateFields(receiver,[id,summary]);
 const q=ok(await a.get(rp(id,'checkout-preview')));
 ok(await a.post(rp(id,'check-out'),{quoteVersion:q.quoteVersion,earlyCheckoutFeeCents:0,refunds:[{category:'room_payment',originalId:beforeMoney.find(z=>z.category==='room_payment').id,cents:5000,method:'cash'}]}));
 const task=(await rows(db,'cleaning_orders',id))[0];assert.ok(task);assert.equal((await reservation(a,id)).status,'checked_out');
 const move={action:'move',roomId:s.room,priceMode:'keep_rate'};
 // Blocking must be distinct from dirt; checking off housekeeping does not release the fault.
 ok(await hk.client.post(confirmUri(task.id),{}));assert.equal(await roomView(a,'admin'),'maintenance');assert.equal(await roomView(hk.client,'housekeeping'),'maintenance');
 // Isolate the open fault as the only candidate exclusion; do not pre-book the target room.
 await noWrite(db,()=>desk.post(rp(mover,'change-preview'),move),409,'ROOM_FAULT_BLOCKED');
 const replacement=await s.book();await noWrite(db,()=>rawCheckIn(a,replacement,s.room),409,'ROOM_FAULT_BLOCKED');
 for(const c of [desk,hk.client])await noWrite(db,()=>c.post(resolveUri(fault.id),{resolutionNote:'修复复验'}),403);
 ok(await manager.post(resolveUri(fault.id),{resolutionNote:'检查完成'}));assert.equal(await roomView(a,'admin'),'available');
 assert.equal(await roomView(hk.client,'housekeeping'),'available');ok(await rawCheckIn(a,replacement,s.room));
 assert.ok((await board(a)).faults.some(z=>z.id===advisory.id));ok(await a.post(resolveUri(advisory.id),{resolutionNote:'复核完毕'}));
 await artifact('B03-fault-lifecycle.json',{blocking:fault.id,advisory:advisory.id,occupiedUnchanged:true,normalCheckout:true,cleaningIndependent:true,checkInAndMoveRefused:'ROOM_FAULT_BLOCKED',managerReleased:true,replacementCheckedIn:true});
});
test('B03 advisory is nonblocking for inventory, reservation, assignment and in-house move; classification and private text reject without records',{timeout:120000},async t=>{
 const f=await seed(t),[s]=f.stores,a=s.admin,db=f.root,target=await s.makeRoom('102');
 const fault=ok(await a.post(reportUri(target),{impact:'advisory',summary:'走廊灯罩划痕'}));
 for(const invalid of [{impact:null,summary:'检验'},{impact:'urgent',summary:'检验'},{impact:'blocking',summary:' '},{impact:'blocking',summary:'甲'.repeat(121)},{impact:'blocking',summary:'联系 synthetic@example.invalid'}])await noWrite(db,()=>a.post(reportUri(target),invalid),422,'INVALID_FAULT_INPUT');
 const available=ok(await a.get('availability',{kind:'overnight',roomTypeId:s.type,begin:DAY,end:DEPARTURE}));assert.ok(available.rooms.some(z=>z.id===target));
 const future=await s.book(target,DEPARTURE,'2027-04-13');assert.equal((await reservation(a,future)).assigned_room_id,target);
 const now=await s.book();await checkIn(a,now,s.room);const input={action:'move',roomId:target,priceMode:'keep_rate'};
 const preview=ok(await a.post(rp(now,'change-preview'),input));ok(await a.post(rp(now,'move'),changes(preview,input)));
 assert.equal((await account(a,now)).roomId,target);assert.ok((await board(a)).faults.some(z=>z.id===fault.id));
});
