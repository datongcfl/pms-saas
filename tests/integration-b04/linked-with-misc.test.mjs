import assert from 'node:assert/strict';
import test from 'node:test';
import {seed,DAY,NIGHT2,ok,charge,rp,account,checkIn,uri,audit,rows} from './fixture.mjs';

test('B04 linked members: one room consumes; deposits are not room payments; post-settlement credit affects only the original room', {timeout:180000}, async t=>{
 const f=await seed(t),[S,T]=f.stores,a=S.admin,other=await f.client(f.secondApi,S.scope,S.owner);
 const second=await S.makeRoom('102'),r1=await S.book(),r2=await S.book(second),outsider=await T.book();
 const group=ok(await a.post('linked-groups',{reservationIds:[r1,r2],payerReservationId:r1})).id;
 await checkIn(a,r1,S.room,{depositWaived:false,depositCents:1000,depositMethod:'cash'});
 await checkIn(a,r2,second);
 const ref=ok(await a.post(uri(r1),charge(DAY,3000,'合成茶具服务')));
 assert.ok(ok(await other.get(uri(r2))).suggestions.includes('合成茶具服务'));
 assert.ok(!ok(await T.admin.get(uri(outsider))).suggestions.includes('合成茶具服务'));
 const parent=await account(other,r1),peer=await account(other,r2);
 assert.equal(parent.miscNetCents,3000);assert.equal(peer.miscNetCents,0);
 assert.equal(parent.pendingCollectionCents,27100);assert.equal(parent.plannedBalanceCents,26100);
 assert.equal(peer.pendingCollectionCents,24100);
 await audit(a);await audit(a);
 // Pay 26100 to room one, use its already-held 1000 solely at settlement; room two owes 24100.
 ok(await a.post('linked-groups/'+group+'/folio',{method:'wechat',category:'room_payment',cents:50200,
   allocations:[{reservationId:r1,cents:26100},{reservationId:r2,cents:24100}]}));
 const p='linked-groups/'+group+'/checkout',q=ok(await a.get(p+'-preview'));
 assert.equal(q.quotes.find(x=>x.id===r1).chargedCents,27100);assert.equal(q.quotes.find(x=>x.id===r2).chargedCents,24100);
 ok(await a.post(p,{quoteVersion:q.quoteVersion,reservationIds:[r1,r2]}));
 const archives=(await f.root.query('SELECT to_jsonb(x) row FROM pms_app.day_audits x WHERE property_id=$1 ORDER BY business_day',[S.scope.propertyId])).rows;
 const originalCash=await rows(f.root,'folio_entries',r1),originalSettlement=await rows(f.root,'stay_settlements',r1),roomTwo=await account(a,r2);
 const d='2027-04-12';
 const credit=ok(await other.post(uri(r1)+'/'+ref.id+'/reduce',{businessDay:d,cents:1200,reasonCode:'AMOUNT_CORRECTION'}));
 assert.equal(credit.afterCheckout,true);assert.equal(credit.pendingRefundCents,1200);
 const now=await account(a,r1);
 assert.deepEqual([now.status,now.settlementClosed,now.pendingRefundCents,now.stayDepositHeldCents,now.depositAppliedCents,now.postedBalanceCents],
  ['checked_out',true,1200,0,1000,-1200]);
 assert.equal(ok(await a.get(uri(r1))).pendingRefundCents,1200);
 assert.equal((await a.get(rp(r1,'checkout-preview'))).status,409);
 assert.deepEqual(await account(other,r2),roomTwo);
 assert.deepEqual(await rows(f.root,'folio_entries',r1),originalCash);
 assert.deepEqual(await rows(f.root,'stay_settlements',r1),originalSettlement);
 assert.deepEqual((await f.root.query('SELECT to_jsonb(x) row FROM pms_app.day_audits x WHERE property_id=$1 ORDER BY business_day',[S.scope.propertyId])).rows,archives);
 const current=ok(await a.get('day-reconciliation',{businessDay:d}));
 assert.deepEqual([current.miscNetCents,current.postedCreditCents,current.external.length],[-1200,1200,1]);
 assert.deepEqual(current.external,[{method:'wechat',cents:50200}]);
 assert.equal(ok(await a.get('day-reconciliation',{businessDay:NIGHT2})).miscNetCents,0);
});
