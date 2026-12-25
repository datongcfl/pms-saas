import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {seed,uri,charge,adjust,refused,artifact,ok,DAY,DEPARTURE,audit,checkIn,account,rows,rp,signIn,choose} from './fixture.mjs';

test('settled stay: reduce only an already-audited original in the current day, keep cash and checkout frozen, report pending not paid refund',{timeout:180000},async t=>{
 const f=await seed(t),s=f.stores[0],a=s.admin,b=await f.client(f.secondApi,s.scope,s.owner),db=f.root,path=id=>uri(id);
 const id=await s.book();await checkIn(a,id,s.room,{depositWaived:false,depositCents:10000,depositMethod:'cash',roomPaymentCents:17100,roomPaymentMethod:'alipay'});
 const e=ok(await a.post(path(id),charge(DAY,3000)));await audit(a);await audit(b);
 // A different charge made on departure day is NOT eligible for void/reduce once this stay is settled.
 const same=ok(await a.post(path(id),charge(DEPARTURE,400)));ok(await a.post(rp(id,'folio'),{category:'room_payment',method:'cash',cents:400}));
 const q=ok(await a.get(rp(id,'checkout-preview')));assert.equal(q.balanceCents,0);
 ok(await a.post(rp(id,'check-out'),{quoteVersion:q.quoteVersion}));const qpath=path(id)+'/'+e.id+'/reduce';
 const tables=['stay_settlements','reservations','cleaning_orders','folio_entries','day_audits','nightly_postings','reservation_nightly_prices','rooms'];
 const snapshot=async()=>Object.fromEntries(await Promise.all(tables.map(async n=>[n,(await db.query('SELECT to_jsonb(t)::text v FROM pms_app.'+n+' t ORDER BY v')).rows])));
 const before=await snapshot(),funds=ok(await a.get('day-reconciliation',{businessDay:DEPARTURE})).external;
 await refused(db,()=>b.post(path(id)+'/'+same.id+'/void',adjust(DEPARTURE)),[409]);await refused(db,()=>b.post(path(id)+'/'+same.id+'/reduce',adjust(DEPARTURE,1)),[409]);
 await refused(db,()=>a.post(path(id),charge(DEPARTURE,1)),[409]);
 const page=await f.browser.newPage({viewport:{width:390,height:844}});page.setDefaultTimeout(10000);
 await signIn(page,s.api,s.owner);await choose(page,s,'店长');await page.getByRole('button',{name:'历史订单',exact:true}).click();
 await page.getByTestId('c09-history-list').getByTitle(id,{exact:true}).click();await page.getByTestId('b04-misc-open').click();
 const pending=page.getByTestId('b04-pending-refund');await pending.waitFor();assert.match(await pending.innerText(),/0\.00/);
 assert.equal(await page.getByTestId('b04-charge').count(),0);assert.equal(await page.getByTestId('b04-adjust-'+same.id).count(),0);
 await page.getByTestId('b04-adjust-'+e.id).click();await page.getByTestId('b04-adjust-reason').selectOption('AMOUNT_CORRECTION');
 await page.getByTestId('b04-adjust-amount').fill('30.00');assert.equal(await page.getByTestId('b04-adjust-submit').isEnabled(),true);
 const secondAdmin='b04-review-desk';await f.employee(secondAdmin,[[s,'admin']]);const peer=await f.client(f.secondApi,s.scope,secondAdmin);
 const key=randomUUID(),payload=adjust(DEPARTURE,1200),r=ok(await peer.post(qpath,payload,key));assert.equal(r.afterCheckout,true);assert.equal(r.pendingRefundCents,1200);
 assert.deepEqual(ok(await peer.post(qpath,payload,key)),r);await refused(db,()=>b.post(qpath,adjust(DEPARTURE,1801)),[409]);
 const v=await account(b,id),ledger=ok(await b.get(path(id),{role:'admin'}));assert.deepEqual([ledger.settlementClosed,ledger.pendingRefundCents,v.status,v.postedBalanceCents,v.pendingRefundCents,v.externalCents,v.stayDepositHeldCents],[true,1200,'checked_out',-1200,1200,27500,0]);
 assert.deepEqual(await snapshot(),before);
 // A separate authorized employee changes the balance while a correction is staged.
 await page.getByRole('button',{name:'刷新杂费明细'}).click();
 await page.getByText(/原流水可调余额或营业日已变化/).waitFor();
 assert.equal(await page.getByTestId('b04-adjust-submit').isDisabled(),true);assert.match(await pending.innerText(),/12\.00/);
 await page.close();
 assert.deepEqual(ok(await a.get('day-reconciliation',{businessDay:DEPARTURE})).external,funds);
 const cut=ok(await a.get('day-reconciliation',{businessDay:DEPARTURE}));assert.equal(cut.miscNetCents,-800);assert.equal(cut.postedCreditCents,1200);
 await refused(db,()=>b.post(rp(id,'check-out'),{quoteVersion:q.quoteVersion}),[409]);
 assert.equal((await rows(db,'cleaning_orders',id)).length,1);
 await artifact('B04-post-checkout.json',{original:3000,manualAdjustment:-1200,pendingRefund:1200,actualCashChange:0,settledAssignment:'unchanged',remainingDeposit:0,unchangedTables:tables});
});
