import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {makeFixture,hotel,check,day,next,last,ok,snap,rp} from '../integration-2b1/helpers.mjs';
import {artifact} from './fixture.mjs';

test('B02 live 0015 API is fenced after 0016 on all protected write families; all prior receipts remain queryable/replayable',{timeout:120000},async t=>{
 const f=await makeFixture(t),db=f.root,oldEntry=process.env.PMS_B02_OLD_API_ENTRYPOINT;assert.ok(oldEntry,'0015 pinned API required');await f.upgrade('0015');
 const origin=await f.open(oldEntry),old=await f.client(origin,f.S),uninit=await f.client(origin,f.T);ok(await old.post('business-day/initialize',{businessDay:day}));
 const h=await hotel(old),rooms=await Promise.all(Array.from({length:10},()=>h.room())),history=[];
 const ids=[];for(const room of rooms)ids.push(await h.book(room,day,last));
 const record=async(command,uri,body)=>{const key=randomUUID(),receipt=ok(await old.post(uri,body,key));history.push({command,uri,body,key,receipt});return receipt;};
 await record('folio.check_in',rp(ids[0])+'check-in',check(rooms[0],{depositWaived:true}));
 await record('folio.post',rp(ids[0])+'folio',{category:'room_payment',method:'cash',cents:100});
 await record('b01.hourly_rule','hourly-rules',{roomTypeId:h.type,baseMinutes:90,bufferMinutes:17,graceMinutes:5,cents:5000,revision:null});
 await record('b01.price_limit','price-limits',{role:'frontdesk',limitCents:1000,revision:null});
 await record('b01.daily_range','daily-rates/range',{roomTypeId:h.type,begin:day,end:last,weekdays:[0,1,2,3,4,5,6],cents:12050,expectedRevisions:{[day]:1,[next]:1}});
 await record('b01.price_adjust',rp(ids[1])+'price-adjustments',{deltaCents:100,reason:'合成升级前已生效改价'});
 const groupBody={reservationIds:[ids[2],ids[3]],payerReservationId:ids[2]},group=(await record('linked.create','linked-groups',groupBody)).id;
 await record('linked.post','linked-groups/'+group+'/folio',{category:'booking_deposit',method:'cash',cents:100,allocations:[{reservationId:ids[2],cents:100}]});
 await record('folio.check_in',rp(ids[2])+'check-in',check(rooms[2]));
 await record('folio.check_in',rp(ids[3])+'check-in',check(rooms[3],{depositWaived:true}));
 const clean=ids[4];await record('folio.check_in',rp(clean)+'check-in',check(rooms[4],{depositWaived:true}));
 const earlyQuote=ok(await old.get(rp(clean)+'checkout-preview'));await record('stay.checkout',rp(clean)+'check-out',{quoteVersion:earlyQuote.quoteVersion,earlyCheckoutFeeCents:0});
 const past=await f.client(origin,f.U);ok(await past.post('business-day/initialize',{businessDay:'2024-04-10'}));const ph=await hotel(past);ok(await past.post('daily-rates',{roomTypeId:ph.type,date:'2024-04-10',cents:12050,revision:null}));ok(await past.post('hourly-rules',{roomTypeId:ph.type,baseMinutes:60,bufferMinutes:0,graceMinutes:0,cents:5000,revision:null}));
 const pastRooms=[await ph.room(),await ph.room()],pastIds=[];for(const roomId of pastRooms){const id=ok(await past.post('reservations',{kind:'hourly',roomTypeId:ph.type,roomId,begin:'2024-04-10T10:00',end:'2024-04-10T11:00',channel:'DIRECT'})).id;pastIds.push(id);ok(await past.post(rp(id)+'check-in',check(roomId,{quotedCents:5000,depositWaived:true})));}
 const conversionKey=randomUUID(),conversionReceipt=ok(await past.post(rp(pastIds[0])+'convert-overnight',{},conversionKey));
 const assignRoom=await h.room(),pending=ok(await old.post('reservations',{kind:'overnight',roomTypeId:h.type,begin:day,end:last,channel:'DIRECT'}));
 const before=await snap(db);await f.upgrade('0016');const migrated=await snap(db);for(const name of ['folio_entries','nightly_postings','operations','audit_events','outbox'])assert.deepEqual(migrated[name],before[name],name+' history changed');
 assert.equal((await fetch(origin+'/api/saas/v1/ready')).status,503);
 const fresh=await f.client(await f.open(),f.S),fenced=[];
 const q=ok(await old.get(rp(ids[0])+'checkout-preview')),gq=ok(await old.get('linked-groups/'+group+'/checkout-preview',{reservationIds:ids[2]}));
 const requests=[
 ['reservations',{kind:'overnight',roomTypeId:h.type,begin:last,end:'2027-04-13',channel:'DIRECT'}],
 [rp(pending.id)+'assign',{roomId:assignRoom,revision:pending.revision}],
 [rp(ids[5])+'check-in',check(rooms[5],{depositWaived:true})],
 [rp(ids[0])+'folio',{category:'room_payment',method:'cash',cents:10}],
 ['night-audit/run',ok(await old.get('night-audit/preview'))],
 ['daily-rates',{roomTypeId:h.type,date:last,cents:15000,revision:1}],
 ['daily-rates/range',{roomTypeId:h.type,begin:day,end:last,weekdays:[0,1,2,3,4,5,6],cents:12050,expectedRevisions:{[day]:2,[next]:2}}],
 ['maintenance',{roomId:assignRoom,begin:last+'T12:00',end:'2027-04-13T12:00'}],
 [rp(ids[0])+'check-out',{quoteVersion:q.quoteVersion,earlyCheckoutFeeCents:0,refunds:[{category:'room_payment',method:'cash',cents:100,originalId:history.find(x=>x.command==='folio.post').receipt.id}]}],
 ['cleaning-orders/'+clean+'/confirm',{}],
 ['linked-groups/'+group+'/folio',{category:'room_payment',method:'cash',cents:100,allocations:[{reservationId:ids[3],cents:100}]}],
 ['linked-groups/'+group+'/checkout',{quoteVersion:gq.quoteVersion,reservationIds:[ids[2]],refunds:[],earlyCheckoutFees:[{reservationId:ids[2],cents:100}]}],
 ['linked-groups',{reservationIds:[ids[6],ids[7]],payerReservationId:ids[6]}],
 ['hourly-rules',{roomTypeId:h.type,baseMinutes:95,bufferMinutes:18,graceMinutes:6,cents:5100,revision:1}],
 ['price-limits',{role:'frontdesk',limitCents:2000,revision:1}],
 [rp(ids[1])+'price-adjustments',{deltaCents:100,reason:'合成旧进程拒写'}],
 [rp(ids[0])+'night-price',{stayDate:day,cents:12050}],
 ['cleaning-confirm-permissions/'+f.clerk,{enabled:true}],
 ];
 for(const [uri,body]of requests){const prior=await snap(db),r=await old.post(uri,body);assert.deepEqual([r.status,r.data.code],[503,'DATABASE_WRITE_VERSION_MISMATCH'],uri);assert.deepEqual(await snap(db),prior,uri+' left a row');fenced.push({uri,status:r.status,code:r.data.code});}
 const convBefore=await snap(db),conversion=await past.post(rp(pastIds[1])+'convert-overnight',{});assert.deepEqual([conversion.status,conversion.data.code],[503,'DATABASE_WRITE_VERSION_MISMATCH']);assert.deepEqual(await snap(db),convBefore);fenced.push({uri:'convert-overnight',status:503});
 const initBefore=await snap(db),init=await uninit.post('business-day/initialize',{businessDay:day});assert.deepEqual([init.status,init.data.code],[503,'DATABASE_WRITE_VERSION_MISMATCH']);assert.deepEqual(await snap(db),initBefore);fenced.push({uri:'business-day/initialize',status:503});
 for(const [action,data]of [['room.maintenance',{locked:true}],['room.enabled',{enabled:false}],['room.manual_rate',{cents:10000}],['floor.create',{code:'F2',displayName:'合成升级拒写楼层'}],['room_type.create',{code:'T2',displayName:'合成升级拒写房型'}],['room.create',{floorId:h.floor,roomTypeId:h.type,roomNo:'999'}]]){const prior=await snap(db),r=await old.catalog(action,{roomId:rooms[9],revision:1,...data});assert.deepEqual([r.status,r.data.code],[503,'DATABASE_WRITE_VERSION_MISMATCH']);assert.deepEqual(await snap(db),prior);fenced.push({uri:'me/catalog:'+action,status:503});}
 const stable=await snap(db);for(const oldResult of history){const {command,key,uri,body,receipt}=oldResult;assert.deepEqual(ok(await fresh.get('operations/'+key,{command})),{status:'completed',result:receipt});assert.deepEqual(ok(await fresh.post(uri,body,key)),receipt);}assert.deepEqual(await snap(db),stable);
 const freshPast=await f.client(await f.open(),f.U);assert.deepEqual(ok(await freshPast.get('operations/'+conversionKey,{command:'hourly.convert'})),{status:'completed',result:conversionReceipt});assert.deepEqual(ok(await freshPast.post(rp(pastIds[0])+'convert-overnight',{},conversionKey)),conversionReceipt);
 ok(await fresh.post('cleaning-confirm-permissions/'+f.clerk,{enabled:true}));
 const newWrite=ok(await fresh.post(rp(ids[8])+'change-preview',{action:'cancel'}));assert.equal(newWrite.action,'cancel');
 await artifact('B02-upgrade.json',{oldVersion:'0015',newVersion:'0016',fenced,recovered:[...history.map(({command,key})=>({command,key})),{command:'hourly.convert',key:conversionKey}],financialHistoryUnchanged:true});
});
