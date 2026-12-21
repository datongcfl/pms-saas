import test from 'node:test';
import assert from 'node:assert/strict';
import {setup,hotel,check,day,next,last,ok,rejects,rp,folio,quote} from './helpers.mjs';

test('business-day and quote interlock in both orderings; single/linked original refund competes once', {timeout:90000},async t=>{
 const {a,b,root:q}=await setup(t),h=await hotel(a),ids=[];
 for(let i=0;i<3;i++){
  const room=await h.room(),id=await h.book(room);
  ok(await a.post(rp(id)+'check-in',check(room,{depositWaived:true})));ids.push(id);
 }
 const g=ok(await a.post('linked-groups',{reservationIds:ids.slice(0,2),payerReservationId:ids[0]})).id,gp='linked-groups/'+g;
 const pay={category:'room_payment',method:'cash',cents:100,allocations:[{reservationId:ids[0],cents:100}]};
 const pv=async()=>ok(await a.get('night-audit/preview')),run=x=>b.post('night-audit/run',x);
 const beforePay=await pv(),tx=ok(await b.post(gp+'/folio',pay)).id;
 await rejects(q,()=>run(beforePay),[409]);
 const ref=(await folio(a,ids[0])).find(e=>e.method==='cash').id;
 const race=await Promise.all([
  a.post(rp(ids[0])+'folio',{category:'room_payment',method:'cash',cents:100,originalId:ref}),
  b.post(gp+'/folio',{...pay,originalTransactionId:tx})]);
 assert.deepEqual(race.map(r=>r.status).sort(),[200,409],JSON.stringify(race));
 assert.equal((await folio(a,ids[0])).filter(e=>e.original_id===ref&&e.method==='cash').length,1);
 const first=await pv(),v1=await quote(a,ids[2]);
 ok(await b.post(rp(ids[2])+'check-out',{quoteVersion:v1,earlyCheckoutFeeCents:0,refunds:[]}));
 await rejects(q,()=>run(first),[409]);
 const single=await quote(a,ids[1]);
 const grouped=ok(await a.get(gp+'/checkout-preview',{reservationIds:ids[0]}));
 const prices=(await q.query('SELECT * FROM pms_app.reservation_nightly_prices ORDER BY reservation_id,stay_date')).rows;
 ok(await run(await pv()));
 await rejects(q,()=>a.post(rp(ids[1])+'check-out',{quoteVersion:single,earlyCheckoutFeeCents:0,refunds:[]}),[409]);
 await rejects(q,()=>b.post(gp+'/checkout',{quoteVersion:grouped.quoteVersion,reservationIds:[ids[0]],earlyCheckoutFees:[{reservationId:ids[0],cents:0}],refunds:[]}),[409]);
 // One night already posted; settled charge + explicit penalty must be exactly the net payment.
 const dayCut=(await q.query('SELECT * FROM pms_app.day_audits ORDER BY business_day')).rows;
 ok(await a.post(rp(ids[1])+'folio',{category:'room_payment',method:'wechat',cents:12051}));
 const receipt=ok(await b.post(rp(ids[1])+'check-out',{quoteVersion:await quote(a,ids[1]),earlyCheckoutFeeCents:1,refunds:[]}));
 assert.equal(receipt.depositAppliedCents,0);
 const account=ok(await a.get(rp(ids[1])+'account'));assert.equal(account.earlyCheckoutFeeCents,1);assert.equal(account.postedBalanceCents,0);assert.equal(account.stayDepositHeldCents,0);
 assert.deepEqual((await q.query('SELECT * FROM pms_app.day_audits ORDER BY business_day')).rows,dayCut);
 assert.deepEqual((await q.query('SELECT * FROM pms_app.reservation_nightly_prices ORDER BY reservation_id,stay_date')).rows,prices);
 const live=ok(await a.get('day-reconciliation',{businessDay:next}));assert.equal(live.earlyCheckoutFeeCents,1);
 assert.deepEqual(live.external.map(x=>[x.method,Number(x.cents)]),[['wechat',12051]],'fee is not an external receipt');
 ok(await run(await pv()));const archived=ok(await a.get('day-reconciliation',{businessDay:next}));assert.equal(archived.status,'archived');
 assert.equal(archived.earlyCheckoutFeeCents,1);assert.deepEqual(archived.external,live.external);
});
