import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {day, next, hotel, ok, rp, audit, folio} from '../integration-2b1/helpers.mjs';
import {checkIn} from '../integration-b02/helpers.mjs';
import {begin, hand, preview, history} from '../integration-b05/fixture.mjs';

// Known-answer A15 book: 1 room night 12050; genuine receipts 10000 cash + 2150
// Alipay; refund exactly 100 via that payment. Internal offset adds no receipt.
export async function openHotelBook(f, actor) {
  ok(await actor.post('business-day/initialize',{businessDay:day}));
  const setup=await hotel(actor), room=await setup.room(), id=await setup.book(room,day,next);
  await begin(actor);
  await checkIn(actor,id,room,{depositWaived:false,depositCents:10000,depositMethod:'cash',roomPaymentCents:2150,roomPaymentMethod:'alipay'});
  const original=(await folio(actor,id)).find(x=>x.category==='room_payment'&&x.method==='alipay');
  assert.ok(original?.id);
  assert.equal(Number(original.cents),2150);
  assert.equal((await preview(actor)).summary.netCents,12150);
  return {room,id,original:original.id,type:setup.type,scope:f.S};
}

export async function settleHotelBook(f, actor, otherInstance, book) {
  const path=rp(book.id), refundKey=randomUUID();
  const input={category:'room_payment',cents:100,method:'alipay',originalId:book.original};
  const refunded=ok(await actor.post(path+'folio',input,refundKey));
  assert.deepEqual(ok(await otherInstance.post(path+'folio',input,refundKey)),refunded);
  assert.deepEqual((await folio(otherInstance,book.id)).filter(x=>Number(x.cents)<0&&x.method!==null).map(x=>[x.method,Number(x.cents)]),[['alipay',-100]]);
  await audit(otherInstance);
  const quote=ok(await actor.get(path+'checkout-preview'));
  const body={quoteVersion:quote.quoteVersion}, key=randomUUID();
  const closed=ok(await actor.post(path+'check-out',body,key));
  assert.deepEqual(ok(await otherInstance.post(path+'check-out',body,key)),closed);
  const acct=ok(await actor.get(path+'account'));
  assert.equal(acct.postedBalanceCents,0);
  assert.equal(acct.stayDepositHeldCents,0);
  assert.equal(acct.depositAppliedCents,10000);
  const {rows}=await f.root.query('SELECT id FROM pms_app.cleaning_orders WHERE reservation_id=$1 AND property_id=$2',[book.id,book.scope.propertyId]);
  assert.equal(rows.length,1);
  const p=await preview(actor);
  assert.deepEqual([p.summary.receivedCents,p.summary.refundedCents,p.summary.cashNetCents,p.summary.netCents],[12150,100,10000,12050]);
  const receipt=ok(await actor.post('shifts/handover',hand(p,f.clerk,'synthetic-2a-employee',10000)));
  const archive=(await history(otherInstance)).items.find(s=>s.shiftId===p.shiftId);
  assert.deepEqual([archive.netCents,archive.expectedCashCents,archive.varianceCents],[12050,10000,0]);
  const filter={role:'admin',from:day,to:day};
  const report=ok(await otherInstance.get('reports/operating',filter));
  assert.equal(report.complete,true);
  assert.equal(report.stores.length,1);
  assert.equal(report.stores[0].days[0].metrics.roomRevenueCents,12050);
  const exported=ok(await actor.post('exports/operating',filter));
  assert.equal(exported.kind,'operating');assert.ok(exported.attachmentId);
  return {receipt,archive,exported};
}
