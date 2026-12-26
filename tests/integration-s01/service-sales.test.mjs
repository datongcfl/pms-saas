import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {makeFixture,hotel,day,next,last,ok,rp,audit} from '../integration-2b1/helpers.mjs';
import {snapshot,checkIn,preview,changes,commit,reservation,account} from '../integration-b02/helpers.mjs';
import {withOperator,platformUser,sub,call,reject} from './platform-fixture.mjs';
const nextNext='2027-04-13',oldDay='2024-04-10';
const request=(roomId,roomTypeId,begin=day,end=next,kind='overnight')=>({roomId,roomTypeId,kind,begin,end,channel:'FIXTURE'});
async function guarded(f,run){
 const pms=await snapshot(f.root),service=async()=>(await f.root.query('SELECT to_jsonb(s)::text AS state FROM pms_service.subscriptions s ORDER BY tenant_id')).rows;
 const ledger=async()=>(await f.root.query('SELECT to_jsonb(l)::text AS state FROM pms_service.ledger l ORDER BY tenant_id,version')).rows;
 const before=[await service(),await ledger()];
 reject(await run(),409,'SUBSCRIPTION_SALES_RESTRICTED');
 assert.deepEqual(await snapshot(f.root),pms,'refused sale leaves every hotel table unchanged');
 assert.deepEqual([await service(),await ledger()],before,'refused sale neither changes capacity/state nor generates a subscription receipt');
}

test('S01 restricted and closed prevent new orders, extra nights and hourly conversion but preserve legitimate existing reservations and actual-overstay accounting',{timeout:180000},async t=>{
 const f=await makeFixture(t,{transport:'http'});await f.upgrade('0026');
 const first=await f.open(),second=await f.open();
 const [a,b,hourA,hourB]=await Promise.all([f.client(first,f.S),f.client(second,f.S),f.client(first,f.T),f.client(second,f.T)]);
 for(const [c,date] of [[a,day],[hourA,oldDay]])ok(await c.post('business-day/initialize',{businessDay:date}));
 const h=await hotel(a),hh=await hotel(hourA);
 ok(await hourA.post('daily-rates',{roomTypeId:hh.type,date:oldDay,cents:12050,revision:null}));
 ok(await hourA.post('hourly-rules',{roomTypeId:hh.type,baseMinutes:60,bufferMinutes:10,graceMinutes:0,cents:5000,revision:null}));
 const book=async(begin,end)=>{const room=await h.room();return {room,id:await h.book(room,begin,end)};};
 const overnightControl=await book(day,next),overnightTarget=await book(day,next),confirmedToday=await book(day,next);
 const changeControl=await book(next,last),changeTarget=await book(next,last),reduce=await book(next,nextNext),equal=await book(next,last);
 const spare=await h.room();
 for(const order of [overnightControl,overnightTarget])await checkIn(a,order.id,order.room);
 const configureHour=async()=>{const room=await hh.room(),id=ok(await hourA.post('reservations',request(room,hh.type,oldDay+'T09:00',oldDay+'T10:00','hourly'))).id;
   await checkIn(hourA,id,room,{roomPaymentCents:5000,roomPaymentMethod:'cash'});return {id,room};};
 const hControl=await configureHour(),hTarget=await configureHour();
 // Ordinary allowed controls with identical business semantics via deployed endpoints.
 const controlExtend=await commit(a,overnightControl.id,'extend',{newEnd:last});
 assert.equal(controlExtend.result.end,last);
 const controlChange=await commit(b,changeControl.id,'reschedule',{newBegin:next,newEnd:nextNext});
 assert.equal(controlChange.result.end,nextNext);
 const hourlyKey=randomUUID(),converted=ok(await hourA.post(rp(hControl.id)+'convert-overnight',{},hourlyKey));assert.equal(converted.kind,'overnight');
 const extendBody=changes(await preview(a,overnightTarget.id,'extend',{newEnd:last}),{newEnd:last});
 const changeBody=changes(await preview(a,changeTarget.id,'reschedule',{newBegin:next,newEnd:nextNext}),{newBegin:next,newEnd:nextNext});
 const newInput=request(spare,h.type,next,last);
 await withOperator(f.root,async op=>{
  const p=await platformUser(f,op,first,second),id=f.S.tenantId;
  let d=ok(await p.a.get(sub(id)));
  const state=async(action)=>{const cmd={action,expectedVersion:d.version,reference:'SYN-sales-'+action};ok(await call(p.a,id,cmd));d=ok(await p.b.get(sub(id)));assert.equal(d.salesAllowed,false);};
  // Existing legal operation receipts are not invalidated by a contract status change.
  await state('restrict');
  assert.deepEqual(ok(await b.post(rp(overnightControl.id)+'extend',changes(controlExtend.q,{newEnd:last}),controlExtend.key)),controlExtend.result);
  assert.deepEqual(ok(await a.post(rp(changeControl.id)+'reschedule',changes(controlChange.q,{newBegin:next,newEnd:nextNext}),controlChange.key)),controlChange.result);
  assert.deepEqual(ok(await hourB.post(rp(hControl.id)+'convert-overnight',{},hourlyKey)),converted);
  for(const mode of ['restricted','closed']){
   if(mode==='closed')await state('close');
   await guarded(f,()=>b.post('reservations',newInput));
   await guarded(f,()=>a.post(rp(overnightTarget.id)+'extend',extendBody));
   await guarded(f,()=>b.post(rp(changeTarget.id)+'reschedule',changeBody));
   await guarded(f,()=>hourB.post(rp(hTarget.id)+'convert-overnight',{}));
  }
  // Same number of room nights moved to a future date and a true reduction
  // still fulfill the same contract; neither may become blocked by the service gate.
  assert.equal((await commit(a,equal.id,'reschedule',{newBegin:last,newEnd:nextNext})).result.end,nextNext);
  assert.equal((await commit(b,reduce.id,'reschedule',{newBegin:next,newEnd:last})).result.end,last);
  await checkIn(a,confirmedToday.id,confirmedToday.room);
  const early=ok(await a.get(rp(confirmedToday.id)+'checkout-preview'));
  ok(await b.post(rp(confirmedToday.id)+'check-out',{quoteVersion:early.quoteVersion,earlyCheckoutFeeCents:0,refunds:[]}));
  assert.equal((await reservation(a,confirmedToday.id)).status,'checked_out');
  // The guest actually remains in a booked room after its planned end. The
  // factual missing-night lock and day close are required to settle the account.
  await audit(a);
  const u=ok(await a.get('night-audit/preview'));assert.equal(u.businessDay,next);assert.equal(u.ready,false);
  assert.ok(u.missingPrices.some(row=>row.reservationId===overnightTarget.id));
  ok(await b.post(rp(overnightTarget.id)+'night-price',{stayDate:next,cents:12050}));
  await audit(a);
  const oldPayments=ok(await b.post(rp(overnightTarget.id)+'folio',{category:'room_payment',method:'cash',cents:24200}));
  ok(await a.post(rp(overnightTarget.id)+'folio',{category:'room_payment',method:'cash',cents:100,originalId:oldPayments.id}));
  const q=ok(await a.get(rp(overnightTarget.id)+'checkout-preview'));assert.equal(q.balanceCents,0);
  ok(await b.post(rp(overnightTarget.id)+'check-out',{quoteVersion:q.quoteVersion}));
  const final=await account(a,overnightTarget.id);assert.equal(final.postedBalanceCents,0);assert.equal(final.stayDepositHeldCents,0);
  const postings=(await f.root.query('SELECT stay_date::text AS day,cents::int FROM pms_app.nightly_postings WHERE reservation_id=$1 ORDER BY stay_date',[overnightTarget.id])).rows;
  assert.deepEqual(postings,[{day,cents:12050},{day:next,cents:12050}]);
 });
});

test('S01 race of legitimate new sale and restriction has one serialized result; same original operation never repeats sale',{timeout:120000},async t=>{
 const f=await makeFixture(t,{transport:'http'});await f.upgrade('0026');const first=await f.open(),second=await f.open();
 const [a,b]=await Promise.all([f.client(first,f.U),f.client(second,f.U)]);
 ok(await a.post('business-day/initialize',{businessDay:day}));const h=await hotel(a),room=await h.room(),spare=await h.room(),id=f.U.tenantId;
 await withOperator(f.root,async op=>{
  const p=await platformUser(f,op,first,second),current=ok(await p.a.get(sub(id)));
  const saleKey=randomUUID(),cmdKey=randomUUID(),body=request(room,h.type),restriction={action:'restrict',expectedVersion:current.version,reference:'SYN-race'};
  const [s,l]=await Promise.all([a.post('reservations',body,saleKey),call(p.b,id,restriction,cmdKey)]);
  assert.equal(l.status,200);
  assert.ok([201,409].includes(s.status),JSON.stringify(s));if(s.status===409)reject(s,409,'SUBSCRIPTION_SALES_RESTRICTED');
  const orders=(await f.root.query('SELECT id FROM pms_app.reservations WHERE property_id=$1',[f.U.propertyId])).rows;
  assert.equal(orders.length,s.status===201?1:0);
  const after=await snapshot(f.root);
  if(s.status===201)assert.deepEqual(ok(await b.post('reservations',body,saleKey)),s.data);
  else await guarded(f,()=>b.post('reservations',body,saleKey));
  assert.deepEqual(ok(await call(p.a,id,restriction,cmdKey)),l.data);
  assert.deepEqual(await snapshot(f.root),after);
  const receiptRows=(await f.root.query('SELECT count(*)::int AS n FROM pms_app.operations WHERE operation_id=$1',[saleKey])).rows[0].n;
  assert.equal(receiptRows,s.status===201?1:0);
  assert.equal(ok(await p.a.get(sub(id))).ledger.filter(x=>x.operationId===cmdKey).length,1);
  await guarded(f,()=>b.post('reservations',request(spare,h.type)));
  t.diagnostic('Concurrent valid new sale response '+s.status+'; subscription restriction response '+l.status+'; durable receipts '+receiptRows+'; all later fresh sales denied.');
 });
});
