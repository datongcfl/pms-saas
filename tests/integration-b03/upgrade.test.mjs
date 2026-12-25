import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {makeFixture,hotel,day,next,last,check,rp,ok,snap} from '../integration-2b1/helpers.mjs';
import {artifact} from './fixture.mjs';
test('B03 pinned running 0016 -> 0017: resource-bound legacy receipts and historical cleaning IDs preserved; old new writes fenced',{timeout:120000},async t=>{
 const f=await makeFixture(t),db=f.root;await f.upgrade('0016');
 const oldEntry=process.env.PMS_B03_OLD_API_ENTRYPOINT;assert.ok(oldEntry,'must build the pinned 0016 API; never substitute new API');
 const oldOrigin=await f.open(oldEntry),a=await f.client(oldOrigin,f.S);
 ok(await a.post('business-day/initialize',{businessDay:day}));const h=await hotel(a),history=[];
 const rooms=await Promise.all(Array.from({length:12},()=>h.room()));const ids=[];
 for(const roomId of rooms.slice(0,8))ids.push(await h.book(roomId));await a.post('daily-rates',{roomTypeId:h.type,date:'2027-04-13',cents:12050,revision:null}).then(ok);
 const save=async(command,route,body)=>{const key=randomUUID(),receipt=ok(await a.post(route,body,key));history.push({command,route,body,key,receipt});return receipt;};
 for(const i of [0,1,2])await save('folio.check_in',rp(ids[i])+'check-in',check(rooms[i],{depositWaived:true}));
 for(const i of [0,1]){const q=ok(await a.get(rp(ids[i])+'checkout-preview'));await save('stay.checkout',rp(ids[i])+'check-out',{quoteVersion:q.quoteVersion,earlyCheckoutFeeCents:0});}
 // 0016 first-clean IDs are the historical reservation IDs. One is completed, one is in flight.
 const cleanHistory=await save('cleaning.confirm','cleaning-orders/'+ids[0]+'/confirm',{});
 assert.equal(cleanHistory.id,ids[0]);const pending=ids[1];
 assert.equal((await db.query('SELECT id FROM pms_app.cleaning_orders WHERE id=$1 AND completed_at IS NULL',[pending])).rowCount,1);
 const pathChange=async(id,input)=>{const q=ok(await a.post(rp(id)+'change-preview',input));return {...input,quoteVersion:q.quoteVersion,expectedTotalCents:q.expectedTotalCents};};
 const moved=await pathChange(ids[3],{action:'move',roomId:rooms[8],priceMode:'keep_rate'});await save('b02.move',rp(ids[3])+'move',moved);
 const pastEntry=await save('folio.post',rp(ids[2])+'folio',{category:'room_payment',method:'cash',cents:101});
 const oldMaintenance=await save('inventory.maintenance','maintenance',{roomId:rooms[11],begin:day+'T02:00',end:next+'T04:00'});
 const inputs=[
 [rp(ids[3])+'move',await pathChange(ids[3],{action:'move',roomId:rooms[9],priceMode:'keep_rate'})],
 [rp(ids[4])+'reschedule',await pathChange(ids[4],{action:'reschedule',newBegin:next,newEnd:last})],
 [rp(ids[2])+'extend',await pathChange(ids[2],{action:'extend',newEnd:'2027-04-13'})],
 [rp(ids[5])+'cancel',{...await pathChange(ids[5],{action:'cancel'}),refunds:[],forfeitedCents:0}],
 [rp(ids[6])+'no-show',{...await pathChange(ids[6],{action:'no_show'}),refunds:[],forfeitedCents:0}],
 ['maintenance',{roomId:rooms[10],begin:day+'T12:00',end:next+'T12:00'}],
 ['cleaning-orders/'+pending+'/confirm',{}],['cleaning-confirm-permissions/'+f.clerk,{enabled:true}],
 [rp(ids[7])+'check-in',check(rooms[7],{depositWaived:true})],[rp(ids[2])+'folio',{category:'room_payment',method:'cash',cents:101}],
 ['night-audit/run',ok(await a.get('night-audit/preview'))],['reservations',{kind:'overnight',roomTypeId:h.type,roomId:rooms[10],begin:day,end:last,channel:'DIRECT'}]];
 const before=await snap(db);await f.upgrade('0017');const after=await snap(db);
 for(const tbl of ['reservations','folio_entries','nightly_postings','operations','audit_events','outbox'])assert.deepEqual(after[tbl],before[tbl],tbl+' history drifted');
 const preserved=(await db.query('SELECT id,completed_by FROM pms_app.cleaning_orders WHERE reservation_id=$1 AND completed_at IS NOT NULL',[ids[0]])).rows[0];assert.equal(preserved.id,ids[0]);
 const active=(await db.query('SELECT id FROM pms_app.cleaning_orders WHERE reservation_id=$1 AND completed_at IS NULL',[pending])).rows[0];assert.notEqual(active.id,pending);
 assert.equal((await fetch(oldOrigin+'/api/saas/v1/ready')).status,503);
 for(const [route,body]of inputs){const prior=await snap(db),r=await a.post(route,body);assert.deepEqual([r.status,r.data.code],[503,'DATABASE_WRITE_VERSION_MISMATCH'],route);assert.deepEqual(await snap(db),prior,route+' left business state');}
 const oldCatalogBefore=await snap(db),c=await a.catalog('room.maintenance',{roomId:rooms[10],locked:true,revision:1});assert.deepEqual([c.status,c.data.code],[503,'DATABASE_WRITE_VERSION_MISMATCH']);assert.deepEqual(await snap(db),oldCatalogBefore);
 const newOrigin=await f.open(),b=await f.client(newOrigin,f.S);assert.equal((await fetch(newOrigin+'/api/saas/v1/ready')).status,200);
 const stable=await snap(db);for(const h of history){
  assert.deepEqual(ok(await b.get('operations/'+h.key,{command:h.command})),{status:'completed',result:h.receipt},h.command);
  assert.deepEqual(ok(await b.post(h.route,h.body,h.key)),h.receipt,h.command+' replay');}
 assert.deepEqual(await snap(db),stable);ok(await b.post('cleaning-orders/'+active.id+'/confirm',{}));
 const released=ok(await b.post('maintenance/'+oldMaintenance.id+'/release',{}));assert.equal(released.released,true);
 const flags=(await db.query("select relrowsecurity,relforcerowsecurity,has_table_privilege('pms_web_runtime',oid,'DELETE') as can_delete from pg_class where oid='pms_app.room_faults'::regclass")).rows[0];assert.deepEqual(flags,{relrowsecurity:true,relforcerowsecurity:true,can_delete:false});
 await artifact('B03-upgrade.json',{old:'0016',new:'0017',fenced:[...inputs.map(x=>x[0]),'me/catalog:room.maintenance'],pastReceipts:history.map(x=>({operationId:x.key,command:x.command})),originalPayment:pastEntry.id,historicalConfirmIdPreserved:true,inFlightFirstTaskRekeyed:true,roomFaults:flags});
});
