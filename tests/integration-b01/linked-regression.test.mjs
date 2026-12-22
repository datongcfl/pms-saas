import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {seed,DAY,NIGHT2,DEPARTURE,ok,artifact} from './pricing-fixture.mjs';

test('0015 preserves overnight linked split receipts, nightly postings and atomic group checkout', {timeout:110000},async t=>{
 const f=await seed(t,{bootstrapEvidence:false}),[s]=f.stores,a=s.admin,b=await f.client(f.secondApi,s.scope,s.owner);
 const rooms=[s.room,await s.makeRoom('102')],total=s.first+s.second,ids=[];
 for(const roomId of rooms){
  const id=await s.book(roomId,DAY,DEPARTURE);
  ids.push(id);
  ok(await a.post('reservations/'+id+'/check-in',{roomId,revision:1,quotedCents:total,
   depositWaived:true,depositCents:0,depositMethod:null,roomPaymentCents:0,roomPaymentMethod:null}));
 }
 const group=ok(await a.post('linked-groups',{reservationIds:ids,payerReservationId:ids[0]})).id;
 const prefix='linked-groups/'+group;
 const payment=ok(await b.post(prefix+'/folio',{category:'room_payment',method:'alipay',cents:total*2,
  allocations:ids.map(reservationId=>({reservationId,cents:total}))}));
 assert.ok(payment.id);
 for(const [idx,day] of [DAY,NIGHT2].entries()){
  const draft=ok(await a.get('night-audit/preview'));
  assert.equal(draft.businessDay,day);
  assert.equal(draft.ready,true);
  const audit=ok(await b.post('night-audit/run',draft));
  assert.equal(audit.postedCents,[s.first,s.second][idx]*2);
  assert.equal(audit.hourlyPostedCents,0);
 }
 const quote=ok(await a.get(prefix+'/checkout-preview',{reservationIds:ids.join(',')}));
 assert.equal(quote.businessDay,DEPARTURE);
 assert.equal(quote.quotes.length,2);
 for(const q of quote.quotes){
  assert.equal(q.kind,'overnight');
  assert.equal(q.chargedCents,total);
  assert.equal(q.balanceCents,0);
  assert.equal(q.missingNights,false);
 }
 const op=randomUUID(),body={reservationIds:ids,quoteVersion:quote.quoteVersion,refunds:[]};
 const receipt=ok(await b.post(prefix+'/checkout',body,op));
 assert.equal(receipt.checkedOutCount,2);
 assert.equal(receipt.balanceCents,0);
 assert.deepEqual(ok(await a.post(prefix+'/checkout',body,op)),receipt);
 const actual=[];
 for(const [idx,id] of ids.entries()){
  const client=idx===0?a:b;
  const account=ok(await client.get('reservations/'+id+'/account'));
  assert.deepEqual([account.status,account.plannedCents,account.chargedCents,account.externalCents,
    account.stayDepositHeldCents,account.postedBalanceCents,account.hourlyChargeCents],
    ['checked_out',total,total,total,0,0,null]);
  const clean=(await f.root.query('SELECT room_id,completed_at FROM pms_app.cleaning_orders WHERE reservation_id=$1',[id])).rows;
  assert.deepEqual(clean,[{room_id:rooms[idx],completed_at:null}]);
  const nights=(await f.root.query('SELECT stay_date::text,cents::int FROM pms_app.nightly_postings WHERE reservation_id=$1 ORDER BY stay_date',[id])).rows;
  assert.deepEqual(nights,[{stay_date:DAY,cents:s.first},{stay_date:NIGHT2,cents:s.second}]);
  const entries=(await f.root.query(`SELECT category,method,cents::int FROM pms_app.folio_entries WHERE reservation_id=$1`,[id])).rows;
  assert.deepEqual(entries,[{category:'room_payment',method:'alipay',cents:total}]);
  actual.push({account,clean,nights,entries});
 }
 assert.equal((await f.root.query('SELECT count(*)::int n FROM pms_app.hourly_postings WHERE reservation_id=ANY($1::uuid[])',[ids])).rows[0].n,0);
 await artifact('B01-0015-linked-regression.json',{group,payment,receipt,operation:op,totalPerOrder:total,actual,hourlyPostings:0});
});
