import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setup,hotel,check,day,next,ok,rejects,snap,rp,folio,quote,audit} from './helpers.mjs';

test('0013 employee waiver, causal original-channel early refunds and late-step rollback', {timeout:90000},async t=>{
 const {a,b,desk,two,three,root:q,S,clerk}=await setup(t),h=await hotel(a);
 const first=await h.room(),second=await h.room(),third=await h.room();
 const i=await h.book(first),j=await h.book(second),k=await h.book(third);
 const waived=check(first,{depositWaived:true});
 const checkin=rp(i)+'check-in';
 await rejects(q,()=>desk.post(checkin,check(first)),[409]);
 await rejects(q,()=>desk.post(checkin,{...waived,depositCents:100,depositMethod:'cash'}),[409,422]);
 const op=randomUUID(),r=ok(await desk.post(checkin,waived,op));
 assert.equal(r.depositWaived,true);assert.equal(r.waivedBy,clerk,'waiver receipt names actor');
 const account=ok(await a.get(rp(i)+'account'));assert.equal(account.depositWaived,true);assert.equal(account.depositWaivedBy,clerk);
 const aud=(await q.query('SELECT * FROM pms_app.audit_events WHERE operation_id=$1',[op])).rows;
 assert.equal(aud.length,1);assert.equal(aud[0].actor_id,clerk);assert.equal(aud[0].deposit_waived,true);
 assert.deepEqual(await folio(a,i),[],'waiver is not a fictitious payment');
 const old=ok(await a.post(rp(j)+'folio',{category:'booking_deposit',method:'cash',cents:4000})).id;
 await rejects(q,()=>a.post(rp(j)+'check-in',check(second,{depositWaived:true})),[409,422]);
 assert.equal(ok(await a.post(rp(j)+'check-in',check(second))).transferredDepositCents,4000);
 const entries=await folio(a,j);assert.equal(entries.filter(e=>e.method!==null).length,1);assert.ok(entries.some(e=>e.id===old));
 ok(await a.post(rp(k)+'check-in',check(third,{depositCents:10000,depositMethod:'cash'})));
 // Both ordinary order projections must retain waiver and the actual operator.
 const orders=ok(await b.get('reservations')).reservations;
 for(const [id,waived,actor] of [[i,true,clerk],[j,false,null],[k,false,null]]){
  const detail=ok(await b.get('reservations/'+id));
  for(const row of [detail,orders.find(x=>x.id===id)]){
   assert.equal(row.depositWaived,waived);assert.equal(row.depositWaivedBy,actor);
  }
 }
 await q.query("UPDATE pms_app.property_roles SET role='housekeeping' WHERE property_id=$1 AND user_id=$2",[S.propertyId,clerk]);
 for(const resource of ['reservations','reservations/'+i,rp(i)+'account']){
  const denied=await rejects(q,()=>desk.get(resource),[403]);
  assert.ok(!/deposit_waived|depositWaived/i.test(JSON.stringify(denied.data)));
 }
 await q.query("UPDATE pms_app.property_roles SET role='frontdesk' WHERE property_id=$1 AND user_id=$2",[S.propertyId,clerk]);
 const g=ok(await a.post('linked-groups',{reservationIds:[j,k],payerReservationId:j})).id, gp='linked-groups/'+g;
 const paid=ok(await a.post(gp+'/folio',{category:'room_payment',method:'alipay',cents:24000,allocations:[{reservationId:j,cents:14000},{reservationId:k,cents:10000}]})).id;
 const original=(await folio(a,j)).find(e=>e.category==='room_payment'&&e.method==='alipay').id;
 const getGroup=async()=>ok(await a.get(gp));
 const linkedQuote=ok(await a.get(gp+'/checkout-preview',{reservationIds:j}));
 const cmd={reservationIds:[j],quoteVersion:linkedQuote.quoteVersion,earlyCheckoutFees:[{reservationId:j,cents:0}],refunds:[
 {reservationId:j,category:'room_payment',originalId:original,cents:14000,method:'alipay'},
 {reservationId:j,category:'stay_deposit',originalId:old,cents:4000,method:'cash'}]};
 const survivor=async()=>({account:ok(await a.get(rp(k)+'account')),ledger:await folio(a,k),orders:(await q.query('SELECT * FROM pms_app.cleaning_orders WHERE reservation_id=$1',[k])).rows});
 const other=await survivor();
 const contracts=()=>q.query('SELECT * FROM pms_app.reservation_nightly_prices ORDER BY reservation_id,stay_date').then(x=>x.rows);
 const baselinePrices=await contracts();
 for(const outsider of [two,three])await rejects(q,()=>outsider.post(gp+'/checkout',cmd),[403,404,409]);
 await q.query(`CREATE SEQUENCE pms_app.qa_2b1_fault_seen;GRANT USAGE ON SEQUENCE pms_app.qa_2b1_fault_seen TO pms_web_runtime;
 CREATE FUNCTION pms_app.qa_2b1_clean_abort() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM nextval('pms_app.qa_2b1_fault_seen'); RAISE EXCEPTION 'synthetic unavailable cleaning sink'; END $$;
 CREATE TRIGGER qa_2b1_clean_abort BEFORE INSERT ON pms_app.cleaning_orders FOR EACH ROW EXECUTE FUNCTION pms_app.qa_2b1_clean_abort()`);
 await rejects(q,()=>a.post(gp+'/checkout',cmd),[500,503]);assert.equal((await q.query('SELECT is_called FROM pms_app.qa_2b1_fault_seen')).rows[0].is_called,true,'late cleaning fault must actually execute');await q.query('DROP TRIGGER qa_2b1_clean_abort ON pms_app.cleaning_orders;DROP FUNCTION pms_app.qa_2b1_clean_abort();DROP SEQUENCE pms_app.qa_2b1_fault_seen');
 const op2=randomUUID(),lost=await a.lose(gp+'/checkout');
 await assert.rejects(a.post(gp+'/checkout',cmd,op2));assert.equal(lost(),200);
 const after=await snap(q);assert.equal(ok(await b.get('operations/'+op2,{command:'linked.checkout'})).status,'completed');
 ok(await b.post(gp+'/checkout',cmd,op2));assert.deepEqual(await snap(q),after);
 await rejects(q,()=>b.post(gp+'/checkout',{...cmd,earlyCheckoutFees:[{reservationId:j,cents:1}]},op2),[409]);
 assert.deepEqual(await survivor(),other);assert.deepEqual(await contracts(),baselinePrices);
 const account2=ok(await b.get(rp(j)+'account'));assert.equal(account2.postedBalanceCents,0);assert.equal(account2.stayDepositHeldCents,0);
 const group=await getGroup();assert.equal(group.group.payer_reservation_id,j);assert.ok(group.transactions.some(x=>x.originalTransactionId===paid&&Number(x.cents)===-14000));
 const refs=(await folio(a,j)).filter(e=>Number(e.cents)<0&&e.method!==null);
 assert.deepEqual(refs.map(x=>[x.method,Number(x.cents)]).sort(),[['alipay',-14000],['cash',-4000]]);
 assert.equal((await q.query('SELECT count(*)::int n FROM pms_app.cleaning_orders WHERE reservation_id=$1',[j])).rows[0].n,1);
 // No extra payment on a zero-night waived order; nonzero penalty is an independent charge.
 const p=ok(await desk.post(rp(i)+'folio',{category:'room_payment',cents:700,method:'cash'})).id;
 const v=await quote(a,i);await rejects(q,()=>a.post(rp(i)+'check-out',{quoteVersion:v,earlyCheckoutFeeCents:701,refunds:[]}),[409]);
 const cmd3={quoteVersion:v,earlyCheckoutFeeCents:500,refunds:[{category:'room_payment',originalId:p,cents:200,method:'cash'}]};
 const raced=await Promise.all([a.post(rp(i)+'check-out',cmd3),b.post(rp(i)+'check-out',cmd3)]);
 assert.deepEqual(raced.map(x=>x.status).sort(),[200,409]);const end=ok(await b.get(rp(i)+'account'));assert.equal(end.postedBalanceCents,0);assert.equal(end.stayDepositHeldCents,0);assert.equal(end.depositAppliedCents,0);
 assert.deepEqual((await folio(b,i)).filter(x=>x.method!==null).map(x=>Number(x.cents)).sort((a,b)=>a-b),[-200,700]);
 const res=(await q.query('SELECT reservation_id AS id FROM pms_app.cleaning_orders WHERE reservation_id=$1',[i])).rows;
 assert.equal(res.length,1);
 const replacement=await h.book(first);await rejects(q,()=>a.post(rp(replacement)+'check-in',check(first,{depositWaived:true})),[409]);
 ok(await a.post('cleaning-orders/'+res[0].id+'/confirm',{}));ok(await a.post(rp(replacement)+'check-in',check(first,{depositWaived:true})));
 assert.equal((await q.query('SELECT count(*)::int n FROM pms_app.cleaning_orders WHERE reservation_id=$1',[i])).rows[0].n,1);
});
