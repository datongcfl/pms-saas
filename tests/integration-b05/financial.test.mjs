import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {fast,preview,begin,hand,seal,history,rp,ok,DAY,NIGHT2,audit,checkIn,noWrite,snapshot,injected,artifact} from './fixture.mjs';
import {hotel} from '../integration-2b1/helpers.mjs';
import {uri,charge,adjust} from '../integration-b04/fixture.mjs';

const PASS='synthetic-2a-employee';
const pay=(a,id,cents,method='cash',originalId)=>a.post(rp(id,'folio'),{category:'room_payment',cents,method,...(originalId?{originalId}:{})}).then(ok);
const compare=(v,receive,refund,net,count)=>assert.deepEqual(
 [v.summary.receivedCents,v.summary.refundedCents,v.summary.netCents,v.summary.count],[receive,refund,net,count]);

test('A08: a later 1000-yuan collection invalidates the preview; a payment plus exactly-offset refund also invalidates it; variance cannot be signed silently',{timeout:150000},async t=>{
 const f=await fast(t),{db,a,b,id,room}=f;
 await begin(a,5000);await checkIn(b,id,room); const old=await preview(a);
 const original=await pay(b,id,100000);
 await noWrite(db,()=>a.post('shifts/handover',hand(old,f.clerk,PASS,5000)),409,'SHIFT_PREVIEW_STALE');
 const net1000=await preview(a);compare(net1000,100000,0,100000,1);
 const plus=await pay(b,id,75,'wechat');await pay(a,id,75,'wechat',plus.id);
 const now=await preview(b);compare(now,100075,75,100000,3);assert.notEqual(net1000.version,now.version);
 await noWrite(db,()=>a.post('shifts/handover',hand(net1000,f.clerk,PASS,105000)),409,'SHIFT_PREVIEW_STALE');
 await noWrite(db,()=>a.post('shifts/seal',seal(now,105000)),409,'SHIFT_SUCCESSOR_AVAILABLE');
 const short=hand(now,f.clerk,PASS,104999);
 const den=await a.post('shifts/handover',short);assert.ok([409,422].includes(den.status),'unexplained 1-cent cash-short discrepancy must be rejected');
 assert.equal((await preview(b)).version,now.version);
 const body={...short,discrepancyReason:'count_short',nextOpeningCashCents:2500};
 const key=randomUUID(),lost=await a.lose('shifts/handover');
 await assert.rejects(()=>a.post('shifts/handover',body,key));assert.ok([200,201].includes(lost()));
 const confirm=ok(await b.get('operations/'+key,{command:'shift.handover',role:'admin'}));assert.equal(confirm.status,'completed');
 const before=await snapshot(db);assert.deepEqual(ok(await b.post('shifts/handover',body,key)),confirm.result);assert.deepEqual(await snapshot(db),before);
 await noWrite(db,()=>a.post('shifts/handover',{...body,nextOpeningCashCents:2501},key),409);
 const durable=await db.query("SELECT jsonb_build_object('input',input,'result',result)::text AS details FROM pms_app.operations WHERE operation_id=$1",[key]);
 assert.equal(durable.rows.length,1);assert.ok(!durable.rows[0].details.includes(PASS));assert.doesNotMatch(durable.rows[0].details,/password|credential|digest/i);
 const archived=(await history(a)).items.find(x=>x.shiftId===now.shiftId);
 assert.deepEqual([archived.countedCashCents,archived.expectedCashCents,archived.varianceCents,archived.cashNetCents],[104999,105000,-1,100000]);
 const next=await preview(f.desk,'frontdesk');assert.equal(next.ownerId,f.clerk);assert.equal(next.openingCashCents,2500);compare(next,0,0,0,0);
 await pay(b,id,501,'cash',original.id);compare(await preview(f.desk,'frontdesk'),0,501,-501,1);
 await artifact('B05-stale.json',{previousVersionStale:true,sameNetDifferentLedgerStale:true,cashReceived:100000,variance:-1,followingShiftRefund:501,replayedExactly:true});
});

test('seal then receive/refund in gap then race two openers and two sealers against real collection: exact partition, no missing entries or repeated posting',{timeout:150000},async t=>{
 const f=await fast(t), db=f.db,a=await f.client(f.first,f.T),b=await f.client(f.second,f.T);
 ok(await a.post('business-day/initialize',{businessDay:DAY}));const h=await hotel(a),room=await h.room(),id=await h.book(room);await checkIn(a,id,room);
 await begin(a,400);const first=await pay(b,id,300);const old=await preview(a);assert.deepEqual(old.successors,[]);
 const op=randomUUID(),payload=seal(old,700);
 await injected(db,op,()=>a.post('shifts/seal',payload,op));
 ok(await a.post('shifts/seal',payload));const sealed=await preview(b);assert.equal(sealed.state,'sealed');
 const gapPayment=await pay(b,id,200,'cash'),gapRefund=await pay(a,id,50,'cash',first.id);
 await noWrite(db,()=>a.post('shifts/open',{role:'admin',version:sealed.version,openingCashCents:0}),409,'SHIFT_PREVIEW_STALE');
 const gap=await preview(b),openBody={role:'admin',version:gap.version,openingCashCents:0};
 const openers=await Promise.all([a.post('shifts/open',openBody),b.post('shifts/open',openBody)]);assert.equal(openers.filter(r=>[200,201].includes(r.status)).length,1);assert.equal(openers.filter(r=>r.status===409).length,1);
 const active=await preview(b);compare(active,200,50,150,2);
 const closes=await Promise.all([a.post('shifts/seal',seal(active,150)),b.post('shifts/seal',seal(active,150)),pay(b,id,37)]);
 assert.ok(closes.slice(0,2).every(r=>[200,201,409].includes(r.status)));assert.ok(closes.slice(0,2).filter(r=>r.status<300).length<=1);
 const after=await preview(a);
 if(after.state==='open'){compare(after,237,50,187,3);ok(await b.post('shifts/seal',seal(after,187)));}
 await begin(a,0);
 const last=await preview(a),arch=(await history(a)).items;
 assert.equal(arch.length,2);assert.equal(new Set(arch.map(x=>x.shiftId)).size,2);
 assert.equal(arch.reduce((sum,x)=>sum+x.netCents,0)+last.summary.netCents,487);
 const totals=(await db.query('select count(*)::int n, sum(cents)::int v from pms_app.folio_entries where property_id=$1 and method is not null',[f.T.propertyId])).rows[0];
 assert.deepEqual(totals,{n:4,v:487});
 const assignments=(await db.query('SELECT folio_id,shift_id FROM pms_app.shift_receipt_allocations WHERE property_id=$1',[f.T.propertyId])).rows;
 const map=Object.fromEntries(assignments.map(x=>[x.folio_id,x.shift_id]));assert.equal(assignments.length,4);assert.equal(Object.keys(map).length,4);
 assert.equal(map[first.id],old.shiftId);assert.equal(map[gapPayment.id],active.shiftId);assert.equal(map[gapRefund.id],active.shiftId);
 assert.equal(map[closes[2].id],after.state==='open'?active.shiftId:last.shiftId);
 await artifact('B05-gap.json',{acrossSealedOpenGap:{payment:200,refund:50},racingPayment:37,openWinners:1,concurrentSealStatuses:closes.slice(0,2).map(r=>r.status),totalLedger:totals,archivedNet:arch.map(x=>x.netCents),liveNet:last.summary.netCents});
});

test('0019 money sources: linked external allocations counted once, deposit transfer and application not actual receipts, audited misc reduction on a closed stay is pending not refunded',{timeout:150000},async t=>{
 const f=await fast(t),{a,b,id,room,h}=f;await begin(a);
 const room2=await h.room(),id2=await h.book(room2);const g=ok(await a.post('linked-groups',{reservationIds:[id,id2],payerReservationId:id}));
 ok(await a.post('linked-groups/'+g.id+'/folio',{category:'booking_deposit',method:'cash',cents:20000,allocations:[{reservationId:id,cents:10000},{reservationId:id2,cents:10000}]}));
 for(const [r,rm] of [[id,room],[id2,room2]])await checkIn(a,r,rm,{depositWaived:false,roomPaymentCents:14100,roomPaymentMethod:'alipay'});
 const item=ok(await a.post(uri(id),charge(DAY,2500)));await pay(b,id,2500,'wechat');
 const amount=async()=>{const q=(await preview(a)).summary;const methods=Object.fromEntries(q.byMethod.filter(x=>x.count>0).map(x=>[x.method,x.netCents]));assert.deepEqual(methods,{cash:20000,alipay:28200,wechat:2500});assert.equal(q.netCents,50700);assert.equal(q.cashNetCents,20000);};
 await amount();await audit(b);await audit(a);
 const groupPath='linked-groups/'+g.id+'/checkout';const q=ok(await a.get(groupPath+'-preview',{reservationIds:id}));ok(await b.post(groupPath,{reservationIds:[id],quoteVersion:q.quoteVersion,refunds:[]}));
 ok(await a.post(uri(id)+'/'+item.id+'/reduce',adjust('2027-04-12',1001)));
 assert.equal(ok(await b.get(uri(id),{role:'admin'})).pendingRefundCents,1001);await amount();
 await artifact('B05-sources.json',{actual:{cash:20000,alipay:28200,wechat:2500},linkedDeposit:20000,internalApplicationExtraReceipt:0,afterCheckoutPending:1001,actualRefund:0});
});

test('safe cent ceiling is per whole business window as well as per reservation: gross inflow, gross refunds, pending totals and opening float cannot overflow by one cent',{timeout:150000},async t=>{
 const f=await fast(t),{a,b,desk,db,id,room,h}=f,limit=Number.MAX_SAFE_INTEGER;
 const secondRoom=await h.room(),other=await h.book(secondRoom);await checkIn(a,id,room);await checkIn(b,other,secondRoom);
 const plus=(c,r,cents,method='cash',originalId)=>c.post(rp(r,'folio'),{category:'room_payment',method,cents,...(originalId?{originalId}:{})});
 await begin(a);const key=randomUUID(),payload={category:'room_payment',method:'cash',cents:limit-1};
 const x=ok(await a.post(rp(id,'folio'),payload,key)),y=ok(await plus(b,other,1,'wechat'));
 await noWrite(db,()=>plus(b,other,1,'alipay'),409,'SHIFT_AMOUNT_OUT_OF_RANGE');const p=await preview(a);compare(p,limit,0,limit,2);
 ok(await a.post('shifts/handover',hand(p,f.clerk,PASS,limit-1)));
 const newer=ok(await plus(b,other,1));const d=await preview(desk,'frontdesk');
 ok(await desk.post('shifts/handover',hand(d,f.actor,PASS,1,'frontdesk')));
 ok(await plus(a,id,limit-1,'cash',x.id));ok(await plus(a,other,1,'wechat',y.id));
 await noWrite(db,()=>plus(b,other,1,'cash',newer.id),409,'SHIFT_AMOUNT_OUT_OF_RANGE');
 const refunded=await preview(a);compare(refunded,0,limit,-limit,2);
 assert.deepEqual(ok(await b.post(rp(id,'folio'),payload,key)),x);
 assert.ok((await history(a)).items.some(r=>r.netCents===limit));
 // Use another (single-eligible-cashier) property so a genuine post-seal gap is possible.
 const c=await f.client(f.first,f.T),d2=await f.client(f.second,f.T);ok(await c.post('business-day/initialize',{businessDay:DAY}));
 const tHotel=await hotel(c),r1=await tHotel.room(),r2=await tHotel.room(),t1=await tHotel.book(r1),t2=await tHotel.book(r2);
 await checkIn(c,t1,r1);await checkIn(c,t2,r2);await begin(c);ok(await c.post('shifts/seal',seal(await preview(c))));
 ok(await plus(c,t1,limit-1));ok(await plus(d2,t2,1,'wechat'));
 await noWrite(db,()=>plus(c,t2,1,'wechat'),409,'SHIFT_AMOUNT_OUT_OF_RANGE');const gap=await preview(c);
 assert.deepEqual([gap.pendingSummary.receivedCents,gap.pendingSummary.cashNetCents],[limit,limit-1]);
 await noWrite(db,()=>d2.post('shifts/open',{role:'admin',version:gap.version,openingCashCents:2}),409,'SHIFT_AMOUNT_OUT_OF_RANGE');
 const opened=ok(await c.post('shifts/open',{role:'admin',version:gap.version,openingCashCents:1}));assert.equal(opened.expectedCashCents,limit);
 const q=await preview(d2);ok(await c.post('shifts/seal',seal(q,limit)));assert.equal((await history(c)).items[0].expectedCashCents,limit);
 // Just one cent of business this window is valid on its own; adding it to a full float is not.
 await begin(c,limit);await noWrite(db,()=>plus(d2,t2,1,'cash'),409,'SHIFT_AMOUNT_OUT_OF_RANGE');
 const last=await preview(c);compare(last,0,0,0,0);assert.equal(last.openingCashCents,limit);
 await artifact('B05-safe-cents.json',{limit,overflow:'409; full pms_app table snapshot unchanged',grossIn:limit,grossOut:limit,priorReceiptReplayed:true,gapGross:limit,drawerAtMax:true});
});
