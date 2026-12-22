import assert from 'node:assert/strict';
import test from 'node:test';
import {seed,ok,artifact,rp,account,rows,checkIn,audit,noWrite,stopWorker} from './helpers.mjs';

test('B02 actual 0016 retains B01 zero-weight phase consent, lifetime manual cap and ordinary configured hourly conversion through final settlement',{timeout:150000},async t=>{
 const f=await seed(t,{bootstrapEvidence:false,days:['2027-04-10','2024-04-10','2027-04-10']}),s=f.stores[1],a=s.admin,desk=await f.client(f.firstApi,s.scope,s.desk);await stopWorker(f);
 ok(await a.post('daily-rates',{roomTypeId:s.type,date:s.day,cents:0,revision:1}));ok(await a.post('price-limits',{role:'frontdesk',limitCents:1900,revision:null}));
 ok(await a.post('hourly-rules',{roomTypeId:s.type,baseMinutes:60,bufferMinutes:10,graceMinutes:0,cents:5000,revision:null}));
 const id=ok(await a.post('reservations',{kind:'hourly',roomTypeId:s.type,roomId:s.room,begin:s.day+'T10:00',end:s.day+'T11:00',channel:'DIRECT'})).id;
 ok(await desk.post(rp(id,'price-adjustments'),{deltaCents:500,reason:'合成转换前小时改价'}));await checkIn(a,id,s.room,{roomPaymentCents:5500,roomPaymentMethod:'alipay'});
 const converted=ok(await a.post(rp(id,'convert-overnight'),{}));assert.equal(converted.kind,'overnight');assert.equal((await account(a,id)).plannedCents,0);
 await noWrite(f.root,()=>desk.post(rp(id,'price-adjustments'),{deltaCents:1000,reason:'合成未确认零权重'}),409,'PRICE_ALLOCATION_WEIGHTS_MISSING');
 ok(await desk.post(rp(id,'price-adjustments'),{deltaCents:1000,reason:'合成确认零权重',confirmZeroWeightSplit:true}));
 const priceState=ok(await desk.get(rp(id,'price-adjustments')));assert.equal(priceState.accumulatedAbsCents,1500);
 await noWrite(f.root,()=>desk.post(rp(id,'price-adjustments'),{deltaCents:500,reason:'合成累计超额度',confirmZeroWeightSplit:true}),403,'PRICE_APPROVAL_REQUIRED');
 ok(await a.post(rp(id,'price-adjustments'),{deltaCents:500,reason:'合成管理员独立确认',confirmZeroWeightSplit:true}));
 const adjustments=(await f.root.query('SELECT source,command,delta_cents::int,confirm_zero_weight_split FROM pms_app.price_adjustments WHERE reservation_id=$1 ORDER BY sequence',[id])).rows;
 assert.deepEqual(adjustments.map(x=>[x.source,x.delta_cents,x.confirm_zero_weight_split]),[['manual',500,false],['system_auto',-5500,false],['manual',1000,true],['manual',500,true]]);
 const audited=await audit(a);assert.equal(audited.postedCents,1500);const posted=await rows(f.root,'nightly_postings',id);assert.equal(posted.length,1);assert.equal(Number(posted[0].cents),1500);
 const entry=(await rows(f.root,'folio_entries',id)).find(x=>x.category==='room_payment'&&Number(x.cents)>0),quote=ok(await a.get(rp(id,'checkout-preview')));assert.equal(quote.balanceCents,-4000);
 ok(await a.post(rp(id,'check-out'),{quoteVersion:quote.quoteVersion,refunds:[{category:'room_payment',originalId:entry.id,method:'alipay',cents:4000}]}));const first=await account(a,id);assert.equal(first.postedBalanceCents,0);assert.equal(first.stayDepositHeldCents,0);
 const task=(await rows(f.root,'cleaning_orders',id))[0];ok(await a.post('cleaning-orders/'+task.id+'/confirm',{}));
 const next='2024-04-11',normal=ok(await a.post('reservations',{kind:'hourly',roomTypeId:s.type,roomId:s.room,begin:next+'T10:00',end:next+'T11:00',channel:'DIRECT'})).id;
 await checkIn(a,normal,s.room,{roomPaymentCents:5000,roomPaymentMethod:'cash'});const normalConversion=ok(await a.post(rp(normal,'convert-overnight'),{}));assert.equal(normalConversion.plannedCents,s.second);
 ok(await a.post(rp(normal,'folio'),{category:'room_payment',method:'cash',cents:s.second-5000}));const normalAudit=await audit(a);assert.equal(normalAudit.postedCents,s.second);const normalQuote=ok(await a.get(rp(normal,'checkout-preview')));assert.equal(normalQuote.balanceCents,0);ok(await a.post(rp(normal,'check-out'),{quoteVersion:normalQuote.quoteVersion}));const final=await account(a,normal);assert.equal(final.postedBalanceCents,0);assert.equal(final.stayDepositHeldCents,0);
 await artifact('B02-B01-on-0016.json',{migration:'0016',converted,priceState,adjustments,audited,first,normalConversion,normalAudit,final,originalHourlyTermsRetained:true});
});
