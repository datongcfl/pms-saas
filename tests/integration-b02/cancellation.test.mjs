import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {seed,DAY,NIGHT2,DEPARTURE,ok,artifact,rp,reject,preview,changes,commit,account,rows,noWrite,stopWorker,injected,audit,checkIn} from './helpers.mjs';

const terminal=async(f,a,id,roomId)=>{
 const writes=[['check-in',{roomId,revision:1,quotedCents:24100,depositWaived:true,depositCents:0,depositMethod:null,roomPaymentCents:0,roomPaymentMethod:null}],['assign',{roomId,revision:1}],['move',{roomId}],['reschedule',{newBegin:DAY,newEnd:DEPARTURE}],['folio',{category:'booking_deposit',method:'cash',cents:1}],['price-adjustments',{deltaCents:1,reason:'合成终态防复活'}],['cancel',{refunds:[],forfeitedCents:0}],['no-show',{refunds:[],forfeitedCents:0}]];
 for(const [route,body]of writes)await noWrite(f.root,()=>a.post(rp(id,route),body),409);
};
test('B02 cancel/no-show settle four explicit deposit dispositions, remain permanent terminal and release inventory without fake stay/cash',{timeout:150000},async t=>{
 const f=await seed(t,{bootstrapEvidence:false}),[s]=f.stores,a=s.admin,b=await f.client(f.secondApi,s.scope,s.owner);await stopWorker(f);const evidence=[];
 for(const [i,mode]of ['cancel','no_show'].entries())for(const [j,refundAmount]of [0,12345,2345,0].entries()){
  const held=j?12345:0,forfeited=held-refundAmount,roomId=await s.makeRoom(String(110+i*10+j)),id=await s.book(roomId);
  let originalId=null;if(held)originalId=ok(await a.post(rp(id,'folio'),{category:'booking_deposit',method:'alipay',cents:held})).id;
  const input={refunds:refundAmount?[{originalId,method:'alipay',cents:refundAmount}]:[],forfeitedCents:forfeited};const q=await preview(a,id,mode);
  assert.equal(q.bookingDepositHeldCents,held);assert.equal(q.refundableOriginals.reduce((n,x)=>n+x.remainingCents,0),held);
  const key=randomUUID(),receipt=ok(await b.post(rp(id,mode==='no_show'?'no-show':mode),changes(q,input),key));
  const v=await account(a,id);assert.equal(v.status,mode==='cancel'?'cancelled':'no_show');for(const field of ['bookingDepositHeldCents','stayDepositHeldCents','postedBalanceCents'])assert.equal(v[field],0,field);
  assert.equal((await rows(f.root,'stay_settlements',id)).length,0);assert.equal((await rows(f.root,'cleaning_orders',id)).length,0);
  const folio=await rows(f.root,'folio_entries',id),external=folio.filter(x=>x.method!==null).reduce((n,x)=>n+Number(x.cents),0);assert.equal(external,held-refundAmount,'internal forfeiture must not add external cash');assert.equal(folio.filter(x=>x.category==='stay_deposit').length,0);
  const repl=await s.book(roomId);await checkIn(a,repl,roomId);await terminal(f,a,id,roomId);
  await noWrite(f.root,()=>a.post('linked-groups',{reservationIds:[id,repl],payerReservationId:repl}),409);
  const before=await import('./helpers.mjs').then(x=>x.snapshot(f.root));assert.deepEqual(ok(await a.post(rp(id,mode==='no_show'?'no-show':mode),changes(q,input),key)),receipt);assert.deepEqual(await import('./helpers.mjs').then(x=>x.snapshot(f.root)),before);
  evidence.push({mode,held,refundAmount,forfeited,receipt,account:v,external,replacement:repl});
 }
 const recon=ok(await a.get('day-reconciliation',{businessDay:DAY}));assert.equal(recon.bookingDepositHeldCents,0);assert.equal(recon.stayDepositHeldCents,0);assert.equal(recon.bookingDepositForfeitedCents,44690);assert.equal(recon.postedReceivableCents,0);assert.equal(recon.postedCreditCents,0);
 const archivedDay=await audit(a),archived=ok(await a.get('day-reconciliation',{businessDay:DAY}));assert.equal(archived.status,'archived');assert.equal(archived.bookingDepositForfeitedCents,44690);assert.equal(archived.bookingDepositHeldCents,0);assert.equal(archived.stayDepositHeldCents,0);assert.deepEqual(archived.external,recon.external,'night audit must not fabricate an additional external receipt');assert.equal(archivedDay.postedCents,96400);assert.equal(archived.postedReceivableCents,96400);
 await artifact('B02-terminal-dispositions.json',{scenarios:evidence,recon,archived});
});

test('B02 no-show date, exact split, original channel capacity, final-step rollback, lost response and simultaneous refund remain atomic',{timeout:120000},async t=>{
 const f=await seed(t,{bootstrapEvidence:false}),[s,two]=f.stores,a=s.admin,b=await f.client(f.secondApi,s.scope,s.owner);await stopWorker(f);
 const future=await s.book(s.room,NIGHT2,DEPARTURE);await noWrite(f.root,()=>a.post(rp(future,'change-preview'),{action:'no_show'}),409);
 const r2=await s.makeRoom('102'),id=await s.book(r2),original=ok(await a.post(rp(id,'folio'),{category:'booking_deposit',method:'cash',cents:10000})).id;
 const q=await preview(a,id,'cancel'),input={refunds:[{originalId:original,method:'cash',cents:6000}],forfeitedCents:4000};
 for(const value of [true,[4000],-1,1.5,Number.MAX_SAFE_INTEGER+1,'4000'])await noWrite(f.root,()=>a.post(rp(id,'cancel'),changes(q,{...input,forfeitedCents:value})),422);
 for(const value of [true,[6000],-1,1.5,'6000'])await noWrite(f.root,()=>a.post(rp(id,'cancel'),changes(q,{...input,refunds:[{originalId:original,method:'cash',cents:value}]})),422);
 await noWrite(f.root,()=>a.post(rp(id,'cancel'),changes(q,{...input,forfeitedCents:3999})),409);
 await noWrite(f.root,()=>a.post(rp(id,'cancel'),changes(q,{...input,refunds:[{originalId:original,method:'alipay',cents:6000}]})),409);
 await noWrite(f.root,()=>a.post(rp(id,'cancel'),changes(q,{refunds:[{originalId:original,method:'cash',cents:10001}],forfeitedCents:0})),409);
 const other=await f.client(f.secondApi,two.scope,two.owner);await noWrite(f.root,()=>other.post(rp(id,'cancel'),changes(q,input)),409);
 const key=randomUUID();await injected(f.root,key,()=>b.post(rp(id,'cancel'),changes(q,input),key));
 const lost=randomUUID(),landed=await b.lose(rp(id,'cancel'));await assert.rejects(b.post(rp(id,'cancel'),changes(q,input),lost));assert.equal(landed(),200);
 const receipt=ok(await a.get('operations/'+lost,{command:'b02.cancel'}));assert.equal(receipt.status,'completed');assert.deepEqual(ok(await a.post(rp(id,'cancel'),changes(q,input),lost)),receipt.result);
 await audit(a);const noq=await preview(a,future,'no_show');const noFault=randomUUID();await injected(f.root,noFault,()=>b.post(rp(future,'no-show'),changes(noq,{refunds:[],forfeitedCents:0}),noFault));const no=ok(await b.post(rp(future,'no-show'),changes(noq,{refunds:[],forfeitedCents:0})));assert.equal((await account(a,future)).status,'no_show');
 const r3=await s.makeRoom('103'),raceId=await s.book(r3,NIGHT2,DEPARTURE),raceOriginal=ok(await a.post(rp(raceId,'folio'),{category:'booking_deposit',method:'wechat',cents:10000})).id;
 const rq=await preview(a,raceId,'cancel'),body=changes(rq,{refunds:[{originalId:raceOriginal,method:'wechat',cents:10000}],forfeitedCents:0});
 const racing=await Promise.all([a.post(rp(raceId,'cancel'),body),b.post(rp(raceId,'folio'),{category:'booking_deposit',originalId:raceOriginal,method:'wechat',cents:10000})]);assert.equal(racing.filter(x=>x.status===200).length,1);assert.equal(racing.filter(x=>x.status===409).length,1);
 const ent=await rows(f.root,'folio_entries',raceId);assert.equal(ent.filter(x=>x.method!==null).reduce((n,x)=>n+Number(x.cents),0),0);assert.equal(ent.filter(x=>x.original_id===raceOriginal&&x.method!==null).length,1);
 await artifact('B02-cancel-reliability.json',{dateBeforeRefused:true,dateAfter:no,exactSumRefused:true,channelMismatchRefused:true,overRefundRefused:true,rollback:true,receipt,racing:racing.map(x=>({status:x.status,code:x.data.code})),entries:ent});
});
