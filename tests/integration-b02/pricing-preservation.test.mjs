import assert from 'node:assert/strict';
import test from 'node:test';
import {seed,DAY,NIGHT2,DEPARTURE,NEXT,ok,artifact,rp,rows,account,commit,checkIn,audit,noWrite,stopWorker} from './helpers.mjs';

test('B02 free keep-rate move retains original zero-weight snapshots and does not waive the next manual zero-weight confirmation',{timeout:120000},async t=>{
 const f=await seed(t,{bootstrapEvidence:false}),[s]=f.stores,a=s.admin;await stopWorker(f);
 for(const date of [DAY,NIGHT2])ok(await a.post('daily-rates',{roomTypeId:s.type,date,cents:0,revision:1}));
 const target=await s.makeRoom('102'),id=await s.book();ok(await a.post(rp(id,'price-adjustments'),{deltaCents:100,reason:'合成全零权重已确认调价',confirmZeroWeightSplit:true}));
 const frozen=await rows(f.root,'reservation_nightly_prices',id),versionsBefore=await rows(f.root,'reservation_nightly_price_versions',id);assert.deepEqual(frozen.map(x=>Number(x.cents)),[0,0]);const used=ok(await a.get(rp(id,'price-adjustments'))).accumulatedAbsCents;
 const move=await commit(a,id,'move',{roomId:target,priceMode:'keep_rate'});assert.deepEqual([move.q.beforeTotalCents,move.q.expectedTotalCents,move.q.deltaCents],[100,100,0]);
 assert.deepEqual(await rows(f.root,'reservation_nightly_prices',id),frozen,'FREE_MOVE must not materialize adjusted prices into the original zero-weight frozen snapshots');assert.deepEqual(await rows(f.root,'reservation_nightly_price_versions',id),versionsBefore,'free move must not invent replacement price versions');
 assert.equal(ok(await a.get(rp(id,'price-adjustments'))).accumulatedAbsCents,used);
 await noWrite(f.root,()=>a.post(rp(id,'price-adjustments'),{deltaCents:100,reason:'合成下一笔未确认均分'}),409,'PRICE_ALLOCATION_WEIGHTS_MISSING');
 ok(await a.post(rp(id,'price-adjustments'),{deltaCents:100,reason:'合成下一笔显式确认均分',confirmZeroWeightSplit:true}));assert.equal(ok(await a.get(rp(id,'price-adjustments'))).accumulatedAbsCents,200);assert.deepEqual(await rows(f.root,'reservation_nightly_prices',id),frozen);
 await checkIn(a,id,target,{roomPaymentCents:200,roomPaymentMethod:'cash'});const nightly=[];for(const unused of [DAY,NIGHT2])nightly.push((await audit(a)).postedCents);assert.deepEqual(nightly,[100,100]);const q=ok(await a.get(rp(id,'checkout-preview')));assert.equal(q.balanceCents,0);ok(await a.post(rp(id,'check-out'),{quoteVersion:q.quoteVersion}));const final=await account(a,id);assert.equal(final.postedBalanceCents,0);assert.equal(final.stayDepositHeldCents,0);
 await artifact('B02-free-move-zero-weights.json',{frozen,move,nightly,final,nextUnconfirmedStillRefused:true});
});

test('B02 extension with previous manual pricing appends new dates only; later manual delta uses original weights without redistributing the earlier effective nights',{timeout:120000},async t=>{
 const f=await seed(t,{bootstrapEvidence:false}),[s]=f.stores,a=s.admin,desk=await f.client(f.secondApi,s.scope,s.desk);await stopWorker(f);
 ok(await a.post('price-limits',{role:'frontdesk',limitCents:200,revision:null}));const id=await s.book();ok(await desk.post(rp(id,'price-adjustments'),{deltaCents:101,reason:'合成续住前人工差额'}));await checkIn(a,id,s.room);
 const frozen=await rows(f.root,'reservation_nightly_prices',id);assert.deepEqual(frozen.map(x=>Number(x.cents)),[12050,12050]);
 const extended=await commit(a,id,'extend',{newEnd:NEXT});assert.equal(extended.q.expectedTotalCents,36251);
 const after=await rows(f.root,'reservation_nightly_prices',id);for(const row of frozen)assert.ok(after.some(x=>JSON.stringify(x)===JSON.stringify(row)),'EXTEND must preserve each existing raw frozen snapshot byte-for-byte');assert.equal(after.length,3);assert.equal(Number(after.find(x=>String(x.stay_date).startsWith(DEPARTURE)).cents),12050);
 assert.equal(ok(await desk.get(rp(id,'price-adjustments'))).accumulatedAbsCents,101);
 ok(await desk.post(rp(id,'price-adjustments'),{deltaCents:3,reason:'合成续住后人工差额'}));assert.equal(ok(await desk.get(rp(id,'price-adjustments'))).accumulatedAbsCents,104);assert.equal((await account(a,id)).plannedCents,36254);await noWrite(f.root,()=>a.post(rp(id,'price-adjustments'),{deltaCents:-36200,reason:'合成总价非负但逐晚会为负'}),409,'AMOUNT_OUT_OF_RANGE');
 ok(await a.post(rp(id,'folio'),{category:'room_payment',method:'cash',cents:36254}));const nightly=[];for(const unused of [DAY,NIGHT2,DEPARTURE])nightly.push((await audit(a)).postedCents);assert.deepEqual(nightly,[12102,12101,12051],'new manual +3 adds one cent to each original-weight night; it does not redistribute the pre-extension +101');
 const q=ok(await a.get(rp(id,'checkout-preview')));assert.equal(q.balanceCents,0);ok(await a.post(rp(id,'check-out'),{quoteVersion:q.quoteVersion}));const final=await account(a,id);assert.equal(final.postedBalanceCents,0);assert.equal(final.stayDepositHeldCents,0);
 await artifact('B02-extension-manual-freeze.json',{frozen,after,extended,nightly,final,lifetimeManualUsage:104});
});
