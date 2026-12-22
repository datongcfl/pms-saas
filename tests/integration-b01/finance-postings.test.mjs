import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {seed,DAY,NIGHT2,DEPARTURE,ok,artifact} from './pricing-fixture.mjs';

const p=(r,part)=>'reservations/'+r+'/'+part;
const account=(a,r)=>a.get(p(r,'account')).then(ok);
const reject=(r,status,code)=>{assert.equal(r.status,status,JSON.stringify(r));assert.equal(r.data.code,code);};
const audit=async a=>ok(await a.post('night-audit/run',ok(await a.get('night-audit/preview'))));
const checkout=async(a,r)=>{
 const q=ok(await a.get(p(r,'checkout-preview')));assert.equal(q.balanceCents,0);
 return ok(await a.post(p(r,'check-out'),{quoteVersion:q.quoteVersion}));
};
function inRoom(roomId,quotedCents,depositCents,roomPaymentCents){
 return {roomId,quotedCents,revision:1,depositCents,depositMethod:depositCents?'cash':null,
  roomPaymentCents,roomPaymentMethod:roomPaymentCents?'alipay':null,depositWaived:depositCents===0};
}

test('B01 posted amounts: manual total reaches cash/checkout; hourly conversion replaces estimated charge once', {timeout:120000},async t=>{
 const historical='2024-04-10';
 const f=await seed(t,{days:[DAY,historical,historical],bootstrapEvidence:false}),[o,h,z]=f.stores;
 const a=o.admin,b=h.admin,c=z.admin;
 const getNights=async(a,r)=>ok(await a.get(p(r,'nightly-prices')));
 const nightlyRows=async r=>(await f.root.query('SELECT stay_date::text AS date,cents::int FROM pms_app.nightly_postings WHERE reservation_id=$1 ORDER BY stay_date',[r])).rows;
 // Capture the equal-rate reservation before changing the second calendar
 // slot to an unequal weight. Existing snapshots are immutable.
 const tieRoom=await o.makeRoom('102'),tie=await o.book(tieRoom);
 ok(await a.post('daily-rates',{roomTypeId:o.type,date:NIGHT2,cents:13000,revision:1}));
 const positiveRoom=o.room, negativeRoom=await o.makeRoom('103');
 const cases=[
  {id:await o.book(positiveRoom),room:positiveRoom,delta:2000,original:25050,total:27050,nights:[13012,14038]},
  {id:await o.book(negativeRoom),room:negativeRoom,delta:-2000,original:25050,total:23050,nights:[11088,11962]},
  {id:tie,room:tieRoom,delta:1,original:24100,total:24101,nights:[12051,12050]},
 ];
 for(const x of cases){
  x.frozen=await getNights(a,x.id);
  ok(await a.post(p(x.id,'price-adjustments'),{deltaCents:x.delta,reason:'合成逐晚比例验证',role:'admin'}));
  assert.equal((await account(a,x.id)).plannedCents,x.total);
  reject(await a.post(p(x.id,'check-in'),inRoom(x.room,x.original,10000,x.original-10000)),409,'QUOTE_CHANGED');
  assert.deepEqual(ok(await a.get(p(x.id,'folio'))).entries,[]);
  ok(await a.post(p(x.id,'check-in'),inRoom(x.room,x.total,10000,x.total-10000)));
 }
 assert.equal((await audit(a)).nightlyPostedCents,36151);
 reject(await a.post(p(cases[0].id,'price-adjustments'),{deltaCents:1,reason:'不得重写已审房费',role:'admin'}),409,'PRICE_ADJUSTMENT_NOT_AVAILABLE');
 assert.equal((await audit(a)).nightlyPostedCents,38050);
 for(const x of cases){
  assert.deepEqual(await getNights(a,x.id),x.frozen);
  x.posted=await nightlyRows(x.id);
  assert.deepEqual(x.posted,[{date:DAY,cents:x.nights[0]},{date:NIGHT2,cents:x.nights[1]}]);
  x.settled=await checkout(a,x.id);
  assert.equal(x.settled.externalCents,x.total);assert.equal(x.settled.depositAppliedCents,10000);
  x.end=await account(a,x.id);
  assert.deepEqual([x.end.chargedCents,x.end.stayDepositHeldCents,x.end.postedBalanceCents],[x.total,0,0]);
 }
 const convert=async(s,api,rate,adjust,paid,deposit)=>{
  ok(await api.post('hourly-rules',{roomTypeId:s.type,baseMinutes:90,bufferMinutes:17,graceMinutes:9,cents:rate,revision:null}));
  const r=ok(await api.post('reservations',{kind:'hourly',roomId:s.room,roomTypeId:s.type,begin:historical+'T09:00',
   end:historical+'T10:30',channel:'FIXTURE'})).id;
  if(adjust)ok(await api.post(p(r,'price-adjustments'),{deltaCents:adjust,reason:'合成钟点差额',role:'admin'}));
  ok(await api.post(p(r,'check-in'),inRoom(s.room,rate+adjust,deposit,paid)));
  const before=await account(api,r);
  assert.equal(before.chargedCents,rate+adjust);
  const verdict=ok(await api.post(p(r,'convert-overnight'),{}));
  assert.equal(verdict.plannedCents,s.first);
  const after=await account(api,r);
  assert.equal(after.hourlyChargeCents,null);
  assert.equal(after.plannedCents,s.first);
  const priceHistory=ok(await api.get(p(r,'price-adjustments'),{role:'admin'}));
  assert.equal(priceHistory.accumulatedAbsCents,Math.abs(adjust));
  assert.deepEqual(priceHistory.adjustments.filter(x=>x.source==='system_auto').map(x=>[x.beforeCents,x.afterCents]),
   [[rate+adjust,s.first]]);
  assert.equal((await audit(api)).nightlyPostedCents,s.first);
  if(s.first-paid-deposit>0)ok(await api.post(p(r,'folio'),{category:'room_payment',cents:s.first-paid-deposit,method:'alipay'}));
  const receipt=await checkout(api,r);
  assert.equal(receipt.externalCents,s.first);
  assert.equal((await f.root.query('SELECT count(*)::int n FROM pms_app.hourly_postings WHERE reservation_id=$1',[r])).rows[0].n,0);
  assert.deepEqual(await nightlyRows(r),[{date:historical,cents:s.first}]);
  const record=await account(api,r);
  assert.deepEqual([record.chargedCents,record.stayDepositHeldCents,record.postedBalanceCents],[s.first,0,0]);
  return {reservationId:r,before,after,conversion:verdict,priceHistory,receipt,nightly:await nightlyRows(r)};
 };
 const positive=await convert(h,b,5200,500,4200,1000);
 // A configured zero-dollar calendar rate is a real nightly posting, not a
 // missing price, even when replacing a positive hourly contract.
 ok(await c.post('daily-rates',{roomTypeId:z.type,date:historical,cents:0,revision:1}));
 const zero=await convert({...z,first:0},c,5200,0,0,0);
 const [zFirst,zSecond,zEnd]=['2024-04-11','2024-04-12','2024-04-13'];
 for(const date of [zFirst,zSecond])ok(await c.post('daily-rates',{roomTypeId:z.type,date,cents:0,revision:1}));
 const zeroWeightRoom=await z.makeRoom('104');
 const zeroWeight=await z.book(zeroWeightRoom,zFirst,zEnd);
 const zeroFrozen=await getNights(c,zeroWeight);
 assert.deepEqual(zeroFrozen.nights.map(n=>n.cents),[0,0]);
 const splitPath=p(zeroWeight,'price-adjustments');
 const request={deltaCents:1,reason:'合成零权重均分验收',role:'admin'};
 reject(await c.post(splitPath,request),409,'PRICE_ALLOCATION_WEIGHTS_MISSING');
 reject(await c.post(splitPath,{...request,confirmZeroWeightSplit:false}),409,'PRICE_ALLOCATION_WEIGHTS_MISSING');
 assert.deepEqual(ok(await c.get(splitPath,{role:'admin'})).adjustments,[]);
 const viaOther=await f.client(f.secondApi,z.scope,z.owner);
 const op=randomUUID(),approved={...request,confirmZeroWeightSplit:true};
 const equal=ok(await c.post(splitPath,approved,op));
 assert.deepEqual(ok(await viaOther.post(splitPath,approved,op)),equal);
 reject(await viaOther.post(splitPath,{...request,confirmZeroWeightSplit:false},op),409,'OPERATION_CONFLICT');
 const {rows:durable}=await f.root.query(`SELECT delta_cents::int AS cents,confirm_zero_weight_split AS confirmed
  FROM pms_app.price_adjustments WHERE reservation_id=$1`,[zeroWeight]);
 assert.deepEqual(durable,[{cents:1,confirmed:true}]);
 ok(await c.post(p(zeroWeight,'check-in'),inRoom(zeroWeightRoom,1,0,1)));
 assert.equal((await audit(c)).nightlyPostedCents,1);
 assert.equal((await audit(c)).nightlyPostedCents,0);
 const splitPostings=await nightlyRows(zeroWeight);
 assert.deepEqual(splitPostings,[{date:zFirst,cents:1},{date:zSecond,cents:0}]);
 assert.deepEqual(await getNights(c,zeroWeight),zeroFrozen);
 const splitClosed=await checkout(c,zeroWeight),splitAccount=await account(c,zeroWeight);
 assert.equal(splitClosed.externalCents,1);
 assert.deepEqual([splitAccount.chargedCents,splitAccount.stayDepositHeldCents,splitAccount.postedBalanceCents],[1,0,0]);

 await artifact('B01-finance-postings.json',{
  manualOvernight:{arrival:DAY,departure:DEPARTURE,cases},
  convertedWithPrepayAndManualChange:positive,convertedToExplicitZero:zero,
  explicitZeroWeightEqual:{frozen:zeroFrozen,durable,posted:splitPostings,checkout:splitClosed},
 });
});

test('B01 crossing midnight: overnight conversion preserves frozen occupancy tail without charging a second night', {timeout:115000},async t=>{
 const day='2024-04-10',next='2024-04-11';
 const f=await seed(t,{days:[day,day,day],bootstrapEvidence:false}),[s]=f.stores;
 const a=s.admin, other=await f.client(f.secondApi,s.scope,s.owner);
 ok(await a.post('hourly-rules',{roomTypeId:s.type,baseMinutes:120,bufferMinutes:120,graceMinutes:0,cents:5200,revision:null}));
 const hourly=(begin,end)=>({kind:'hourly',roomId:s.room,roomTypeId:s.type,begin,end,channel:'DIRECT'});
 const r=ok(await a.post('reservations',hourly(day+'T23:00',next+'T01:00'))).id;
 const bounds=async()=> (await f.root.query(`SELECT kind,begin_at,end_at,blocked_until,hourly_buffer_minutes
  FROM pms_app.reservations WHERE id=$1`,[r])).rows[0];
 const original=await bounds();
 assert.equal(original.blocked_until.toISOString(),'2024-04-10T19:00:00.000Z');
 ok(await a.post(p(r,'check-in'),inRoom(s.room,5200,1000,4200)));
 ok(await other.post(p(r,'convert-overnight'),{}));
 const converted=await bounds();
 assert.equal(converted.kind,'overnight');
 assert.equal(converted.begin_at.toISOString(),'2024-04-09T16:00:00.000Z');
 assert.equal(converted.end_at.toISOString(),'2024-04-10T16:00:00.000Z');
 assert.equal(converted.blocked_until.toISOString(),original.blocked_until.toISOString());
 assert.equal(converted.hourly_buffer_minutes,120);
 const nextRequest=hourly(next+'T01:30',next+'T03:30');
 let blocked=await other.post('reservations',nextRequest);
 assert.equal(blocked.status,409,JSON.stringify(blocked));
 const night=await audit(a);
 assert.equal(night.nightlyPostedCents,s.first);assert.equal(night.hourlyPostedCents,0);
 const stillBlocked=await other.post('reservations',nextRequest);
 assert.equal(stillBlocked.status,409,JSON.stringify(stillBlocked));
 ok(await other.post(p(r,'folio'),{category:'room_payment',cents:s.first-5200,method:'alipay'}));
 const closed=await checkout(other,r);
 assert.equal(closed.externalCents,s.first);
 const nextOrder=ok(await other.post('reservations',nextRequest)).id;
 reject(await other.post(p(nextOrder,'check-in'),inRoom(s.room,5200,0,5200)),409,'ROOM_DIRTY');
 ok(await a.post('cleaning-orders/'+r+'/confirm',{}));
 ok(await other.post(p(nextOrder,'check-in'),inRoom(s.room,5200,0,5200)));
 const postings=(await f.root.query('SELECT stay_date::text AS date,cents::int FROM pms_app.nightly_postings WHERE reservation_id=$1',[r])).rows;
 assert.deepEqual(postings,[{date:day,cents:s.first}]);
 await artifact('B01-cross-midnight-conversion.json',{original,converted,blocked:blocked.status,stillBlocked:stillBlocked.status,
  closed,nextOrder,nextOrderStatus:(await account(other,nextOrder)).status,postings});
});

test('B01 zero-weight consent belongs to overnight phase after conversion; hourly history remains immutable', {timeout:120000},async t=>{
 const day='2024-04-10';
 const f=await seed(t,{days:[day,day,day],bootstrapEvidence:false}),[s]=f.stores;
 const a=s.admin,b=await f.client(f.secondApi,s.scope,s.owner);
 ok(await a.post('daily-rates',{roomTypeId:s.type,date:day,cents:0,revision:1}));
 ok(await a.post('hourly-rules',{roomTypeId:s.type,baseMinutes:90,bufferMinutes:17,graceMinutes:0,cents:5000,revision:null}));
 const id=ok(await a.post('reservations',{kind:'hourly',roomTypeId:s.type,roomId:s.room,
  begin:day+'T09:00',end:day+'T10:30',channel:'DIRECT'})).id;
 const path=p(id,'price-adjustments'),hourly={deltaCents:500,reason:'合成钟点差额',role:'admin'};
 reject(await b.post(path,{...hourly,confirmZeroWeightSplit:true}),422,'INVALID_ZERO_WEIGHT_CONFIRMATION');
 ok(await a.post(path,hourly));
 ok(await a.post(p(id,'check-in'),inRoom(s.room,5500,0,5500)));
 const original=(await f.root.query('SELECT id,cents::int,method FROM pms_app.folio_entries WHERE reservation_id=$1',[id])).rows;
 assert.equal(original.length,1);assert.equal(original[0].cents,5500);
 const before=ok(await a.get(path,{role:'admin'})).adjustments;
 assert.equal(before.length,1);assert.equal(before[0].confirmZeroWeightSplit,false);
 const convertKey=randomUUID();
 const conversion=ok(await b.post(p(id,'convert-overnight'),{},convertKey));
 assert.equal(conversion.plannedCents,0);
 assert.deepEqual(ok(await a.post(p(id,'convert-overnight'),{},convertKey)),conversion);
 const zeroPreview=ok(await a.get('night-audit/preview'));assert.equal(zeroPreview.ready,true);
 const overnight={deltaCents:1000,reason:'合成转全天后零权重均分',role:'admin'};
 reject(await a.post(path,overnight),409,'PRICE_ALLOCATION_WEIGHTS_MISSING');
 reject(await b.post(path,{...overnight,confirmZeroWeightSplit:false}),409,'PRICE_ALLOCATION_WEIGHTS_MISSING');
 const approved={...overnight,confirmZeroWeightSplit:true},op=randomUUID();
 const adjusted=ok(await b.post(path,approved,op));
 assert.deepEqual(ok(await a.post(path,approved,op)),adjusted);
 reject(await a.post(path,{...overnight,confirmZeroWeightSplit:false},op),409,'OPERATION_CONFLICT');
 const history=ok(await b.get(path,{role:'admin'}));
 assert.deepEqual(history.adjustments.slice(0,1),before);
 assert.equal(history.accumulatedAbsCents,1500);
 assert.deepEqual(history.adjustments.map(x=>[x.source,x.beforeCents,x.afterCents,x.confirmZeroWeightSplit]),[
  ['manual',5000,5500,false],['system_auto',5500,0,false],['manual',0,1000,true]]);
 reject(await b.post('night-audit/run',zeroPreview),409,'STALE_AUDIT');
 const preview=ok(await a.get('night-audit/preview'));assert.equal(preview.ready,true);
 const auditKey=randomUUID(),posted=ok(await b.post('night-audit/run',preview,auditKey));
 assert.deepEqual(ok(await a.post('night-audit/run',preview,auditKey)),posted);
 assert.equal(posted.nightlyPostedCents,1000);assert.equal(posted.hourlyPostedCents,0);
 const quote=ok(await a.get(p(id,'checkout-preview')));assert.equal(quote.balanceCents,-4500);
 const refund={category:'room_payment',method:original[0].method,cents:4500,originalId:original[0].id};
 const payload={quoteVersion:quote.quoteVersion,refunds:[refund]},checkoutKey=randomUUID();
 const settled=ok(await b.post(p(id,'check-out'),payload,checkoutKey));
 assert.deepEqual(ok(await a.post(p(id,'check-out'),payload,checkoutKey)),settled);
 assert.equal(settled.externalCents,1000);
 const finalAccount=await account(a,id);
 assert.deepEqual([finalAccount.chargedCents,finalAccount.stayDepositHeldCents,finalAccount.postedBalanceCents],[1000,0,0]);
 const nights=(await f.root.query('SELECT stay_date::text AS date,cents::int FROM pms_app.nightly_postings WHERE reservation_id=$1',[id])).rows;
 assert.deepEqual(nights,[{date:day,cents:1000}]);
 const hourlyPostings=(await f.root.query('SELECT count(*)::int AS n FROM pms_app.hourly_postings WHERE reservation_id=$1',[id])).rows[0].n;
 assert.equal(hourlyPostings,0);
 const refunds=(await f.root.query('SELECT cents::int,method,original_id FROM pms_app.folio_entries WHERE reservation_id=$1 AND original_id=$2',[id,original[0].id])).rows;
 assert.deepEqual(refunds,[{cents:-4500,method:original[0].method,original_id:original[0].id}]);
 assert.deepEqual(ok(await a.get(path,{role:'admin'})),history);
 await artifact('B01-converted-zero-weight-phase.json',{id,original,conversion,adjusted,history,preview,posted,quote,settled,finalAccount,nights,hourlyPostings,refunds});
});
