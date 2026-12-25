import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {makeFixture,hotel,day} from '../integration-2b1/helpers.mjs';
import {preview,begin} from '../integration-b05/fixture.mjs';
import {checkout,confirmUri} from '../integration-b03/fixture.mjs';
import {charge,uri} from '../integration-b04/fixture.mjs';
import {operating} from '../integration-b06/fixture.mjs';
import {preview as changePreview,changes} from '../integration-b02/helpers.mjs';
import {ok,checkIn,audit,snapshot,noWrite,account,artifact} from './fixture.mjs';
test('0020 in-flight cash/shift + old writer; 0021 official B01-B06 operations retain day, folio, room and cash reconciliation',async t=>{
 const f=await makeFixture(t);await f.upgrade('0020');const old=process.env.PMS_B07_OLD_API_ENTRYPOINT;assert.ok(old,'compiled fixed 0020 required');
 const a=await f.client(await f.open(old),f.S);
 ok(await a.post('business-day/initialize',{businessDay:day}));const h=await hotel(a);
 const room=await h.room(),spare=await h.room(),id=await h.book(room);await checkIn(a,id,room);
 const key=randomUUID(),line={category:'room_payment',method:'cash',cents:433},path='reservations/'+id+'/folio',paid=ok(await a.post(path,line,key));
 const before=await snapshot(f.root);await f.upgrade('0021');const after=await snapshot(f.root);
 for(const name of Object.keys(before))assert.deepEqual(after[name],before[name],'existing 0020 '+name+' changed');
 assert.equal(after.b07_events.length,0,'no notification invented for historical writes');
 const b=await f.client(await f.open(),f.S);assert.deepEqual(ok(await a.get('operations/'+key,{command:'folio.post'})),{status:'completed',result:paid});assert.deepEqual(ok(await a.post(path,line,key)),paid);assert.deepEqual(ok(await b.get('operations/'+key,{command:'folio.post'})),{status:'completed',result:paid});assert.deepEqual(ok(await b.post(path,line,key)),paid);
 await noWrite(f.root,()=>a.post(path,{...line,cents:1}),503,'DATABASE_WRITE_VERSION_MISMATCH');
 await noWrite(f.root,()=>a.post('price-limits',{role:'frontdesk',limitCents:195,revision:null}),503,'DATABASE_WRITE_VERSION_MISMATCH');
 const shift=await preview(a);await noWrite(f.root,()=>a.post('shifts/open',{role:'admin',openingCashCents:7,version:shift.version}),503,'DATABASE_WRITE_VERSION_MISMATCH');
 assert.deepEqual(await snapshot(f.root),after,'neither read nor replay writes a new event');
 ok(await b.post('price-limits',{role:'frontdesk',limitCents:195,revision:null})); // B01
 const booking=await hThroughNew(b,h.type,spare,day,'2027-04-12');await checkIn(b,booking,spare);const q=await changePreview(b,booking,'extend',{newEnd:'2027-04-13'});
 // The old fixture supplied H10–12 room type rates including 12th; extend posts a new frozen night.
 ok(await b.post('reservations/'+booking+'/extend',changes(q,{newEnd:'2027-04-13'})));
 await checkout(b,booking);const task=ok(await b.get('workbench',{role:'admin',days:1})).cleaningOrders.find(x=>x.roomId===spare);assert.ok(task);ok(await b.post(confirmUri(task.id),{role:'admin'})); // B03
 ok(await b.post(uri(id),charge(day,83)));assert.equal((await account(b,id)).miscNetCents,83); // B04
 const opened=await begin(b,7);assert.equal(opened.expectedCashCents,440); // B05
 await audit(b);const report=ok(await operating(b,day));assert.equal(report.totals.roomRevenueCents,12050); // B06
 await artifact('B07-upgrade',{baseTables:Object.keys(before).length,oldWritesRejected:3,historicalReceiptRetained:true,roomRevenueCents:12050,miscCents:83,cashWithFloatCents:440});
});
function hThroughNew(a,roomTypeId,roomId,begin,end){return a.post('reservations',{kind:'overnight',roomTypeId,roomId,begin,end,channel:'SYNTH'}).then(ok).then(r=>r.id);}
