import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {makeFixture,hotel,check,day,next,last,ok,snap,rp} from '../integration-2b1/helpers.mjs';
import {artifact} from './pricing-fixture.mjs';

test('B01: live 0014 API rejects fresh protected writes after 0015 while real old receipts stay recoverable', {timeout:120000}, async t=>{
 const f=await makeFixture(t), db=f.root;
 const oldEntry=process.env.PMS_B01_OLD_API_ENTRYPOINT;
 assert.ok(oldEntry,'PMS_B01_OLD_API_ENTRYPOINT must identify built 2cac27c API');
 await f.upgrade('0014');
 const origin=await f.open(oldEntry),old=await f.client(origin,f.S);
 ok(await old.post('business-day/initialize',{businessDay:day}));
 const h=await hotel(old), room=await h.room(),second=await h.room(), spare=await h.room(),history=[];
 const legacyRoom=await h.room();
 const legacyHourly=ok(await old.post('reservations',{kind:'hourly',roomTypeId:h.type,roomId:legacyRoom,begin:day+'T10:00',end:day+'T11:00',channel:'DIRECT'}));
 const legacyPath=rp(legacyHourly.id)+'check-in';
 const legacyCheck=check(legacyRoom,{quotedCents:0,depositWaived:true});
 const legacyBeforeOld=await snap(db);
 const oldReject=await old.post(legacyPath,legacyCheck,randomUUID());
 assert.deepEqual([oldReject.status,oldReject.data.code],[409,'ARRIVAL_BUSINESS_DAY_MISMATCH']);
 assert.deepEqual(await snap(db),legacyBeforeOld,'0014 failure preserved the legacy booking and ledger');
 const one=await h.book(room,day,next);
 const another=await h.book(second,day,next);
 const noRoomBody={kind:'overnight',begin:day,end:next,channel:'DIRECT',roomTypeId:h.type};
 const pending=ok(await old.post('reservations',noRoomBody));
 const assign={roomId:spare,revision:pending.revision};
 async function record(command,uri,body) {
  const key=randomUUID(), receipt=ok(await old.post(uri,body,key));
  history.push({command,uri,body,key,receipt});
 }
 await record('folio.check_in',rp(one)+'check-in',check(room,{quotedCents:12050,depositCents:12050,depositMethod:'cash'}));
 const third=await h.room(),fourth=await h.room(),fifth=await h.room(),sixth=await h.room();
 const three=await h.book(third,day,next), four=await h.book(fourth,day,next), five=await h.book(fifth,day,next), six=await h.book(sixth,day,next);
 for(const [id,room] of [[three,third],[four,fourth],[five,fifth]])
  await record('folio.check_in',rp(id)+'check-in',check(room,{quotedCents:12050,depositWaived:true}));
 const emptyEarly=async id=>({quoteVersion:ok(await old.get(rp(id)+'checkout-preview')).quoteVersion,earlyCheckoutFeeCents:0});
 await record('stay.checkout',rp(five)+'check-out',await emptyEarly(five));
 const groupBody={reservationIds:[three,four],payerReservationId:three};
 await record('linked.create','linked-groups',groupBody);
 const group=history.at(-1).receipt.id;
 const groupBase='linked-groups/'+group, groupQuote=ok(await old.get(groupBase+'/checkout-preview',{reservationIds:three}));
 const unusedRoom=await h.room(), oldUninitialized=await f.client(origin,f.T);
 const preMigration=await snap(db);
 await f.upgrade('0015');
 const afterMigration=await snap(db);
 for(const key of ['folio_entries','operations','outbox','audit_events'])
  assert.deepEqual(afterMigration[key],preMigration[key],key+' changed during migration');
 const added=['hourly_base_cents','hourly_base_minutes','hourly_grace_minutes','hourly_buffer_minutes'];
 const normalized=afterMigration.reservations.map(s=>{
  const row=JSON.parse(s);
  for(const k of added){assert.equal(row[k],null,'legacy booking must not acquire fabricated hourly config');delete row[k];}
  return row;
 });
 assert.deepEqual(normalized,preMigration.reservations.map(JSON.parse),'legacy reservation fields changed');
 const fresh=await f.client(await f.open(),f.S);
 const legacyRead=ok(await fresh.get('reservations/'+legacyHourly.id));
 assert.equal(legacyRead.kind,'hourly');
 // Even if the shop later configures a valid rule, do not retroactively
 // calculate a price for a legacy reservation with no frozen terms.
 ok(await fresh.post('hourly-rules',{roomTypeId:h.type,baseMinutes:60,bufferMinutes:10,graceMinutes:5,cents:3200,revision:null}));
 const legacyBeforeNew=await snap(db);
 const newReject=await fresh.post(legacyPath,legacyCheck,randomUUID());
 assert.deepEqual([newReject.status,newReject.data.code],[409,'HOURLY_RATE_NOT_CONFIGURED']);
 assert.deepEqual(await snap(db),legacyBeforeNew,'0015 rejection must not add receipt, folio, audit or business rows');
 assert.deepEqual(ok(await fresh.get('reservations/'+legacyHourly.id)),legacyRead);

 const readiness=await fetch(origin+'/api/saas/v1/ready');
 assert.equal(readiness.status,503);
 const hourly={kind:'hourly',roomTypeId:h.type,roomId:spare,begin:next+'T10:00',end:next+'T11:00',channel:'DIRECT'};
 const oldCommands=[
  ['reservations',hourly],
  [rp(pending.id)+'assign',assign],
  [rp(another)+'check-in',check(second,{quotedCents:12050,depositCents:12050,depositMethod:'cash'})],
  [rp(one)+'folio',{category:'room_payment',cents:10,method:'cash'}],
  ['night-audit/run',ok(await old.get('night-audit/preview'))],
  ['daily-rates',{roomTypeId:h.type,date:last,cents:14000,revision:1}],
  ['maintenance',{roomId:fifth,begin:last+'T12:00',end:last+'T13:00'}],
  [rp(one)+'check-out',{quoteVersion:ok(await old.get(rp(one)+'checkout-preview')).quoteVersion,earlyCheckoutFeeCents:12050}],
  ['cleaning-orders/'+five+'/confirm',{}],
  [groupBase+'/folio',{category:'room_payment',method:'cash',cents:200,allocations:[{reservationId:three,cents:200}]}],
  [groupBase+'/checkout',{quoteVersion:groupQuote.quoteVersion,reservationIds:[three],refunds:[],earlyCheckoutFees:[{reservationId:three,cents:0}]}],
  ['linked-groups',{reservationIds:[another,six],payerReservationId:another}],
 ];
 const evidence=[];
 for(const [uri,body] of oldCommands){
  const key=randomUUID(),before=await snap(db),res=await old.post(uri,body,key);
  assert.equal(res.status,503,JSON.stringify({uri,response:res}));
  assert.equal(res.data.code,'DATABASE_WRITE_VERSION_MISMATCH',uri);
  assert.deepEqual(await snap(db),before,uri+' left side effects');
  evidence.push({uri,key,status:res.status,code:res.data.code});
 }
 const initKey=randomUUID(), initBefore=await snap(db);
 const initResponse=await oldUninitialized.post('business-day/initialize',{businessDay:day},initKey);
 assert.deepEqual([initResponse.status,initResponse.data.code],[503,'DATABASE_WRITE_VERSION_MISMATCH']);
 assert.deepEqual(await snap(db),initBefore);
 evidence.push({uri:'business-day/initialize',key:initKey,status:503,code:initResponse.data.code});
 for(const [action,data] of [['room.maintenance',{locked:true}],['room.enabled',{enabled:false}]]) {
  const before=await snap(db), response=await old.catalog(action,{roomId:unusedRoom,revision:1,...data});
  assert.deepEqual([response.status,response.data.code],[503,'DATABASE_WRITE_VERSION_MISMATCH'],action);
  assert.deepEqual(await snap(db),before,action+' left side effects');
  evidence.push({uri:'me/catalog:'+action,status:503,code:response.data.code});
 }
 const beforeReplay=await snap(db);
 for(const {command,key,uri,body,receipt} of history){
  assert.deepEqual(ok(await fresh.get('operations/'+key,{command})),{status:'completed',result:receipt});
  assert.deepEqual(ok(await fresh.post(uri,body,key)),receipt);
 }
 assert.deepEqual(await snap(db),beforeReplay,'historical result replay may not collect twice');
 await artifact('B01-upgrade.json',{oldVersion:'0014',newVersion:'0015',readiness:readiness.status, fenced:evidence, recovered:history});
});
