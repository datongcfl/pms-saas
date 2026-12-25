import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {makeFixture,hotel,day,next} from '../integration-2b1/helpers.mjs';
import {ok,operating,artifact,audit,checkIn,snapshot,noWrite,BASE} from './fixture.mjs';
test('real 0019 writer + archived day upgraded in place: original cash and receipts survive; absent historical room metadata is not guessed',{timeout:135000},async t=>{
 const f=await makeFixture(t);
 // On a real pre-B01 archive the total was present, but the nightly/hourly split
 // did not exist. Emit the archive with that schema rather than rewriting an old JSON value.
 await f.upgrade('0014');const as14=await f.client(await f.open(),f.T);
 ok(await as14.post('business-day/initialize',{businessDay:day}));const h14=await hotel(as14),room14=await h14.room(),id14=await h14.book(room14);
 await checkIn(as14,id14,room14);await audit(as14);
 await f.upgrade('0019');
 const old=process.env.PMS_B06_OLD_API_ENTRYPOINT;assert.ok(old,'B06 needs separately built pinned 0019 API');
 const a=await f.client(await f.open(old),f.S);ok(await a.post('business-day/initialize',{businessDay:day}));const h=await hotel(a),room=await h.room(),id=await h.book(room);
 await checkIn(a,id,room);const key=randomUUID(),line={category:'room_payment',method:'cash',cents:433},path='reservations/'+id+'/folio',paid=ok(await a.post(path,line,key));
 await audit(a);const before=await snapshot(f.root);await f.upgrade('0020');const after=await snapshot(f.root);for(const name of Object.keys(before))assert.deepEqual(after[name],before[name],'upgrade changed existing '+name);
 await noWrite(f.root,()=>a.post(path,{...line,cents:1}),503,'DATABASE_WRITE_VERSION_MISMATCH');
 const oldShift=ok(await a.get('shifts/preview',{role:'admin'}));await noWrite(f.root,()=>a.post('shifts/open',{role:'admin',openingCashCents:0,version:oldShift.version}),503,'DATABASE_WRITE_VERSION_MISMATCH');
 const b=await f.client(await f.open(),f.S);assert.deepEqual(ok(await b.get('operations/'+key,{command:'folio.post'})),{status:'completed',result:paid});assert.deepEqual(ok(await b.post(path,line,key)),paid);assert.deepEqual(await snapshot(f.root),after);
 const g=ok(await operating(b,day)),hist=g.stores[0].days[0];assert.equal(hist.status,'legacy_unknown');assert.equal(hist.metrics,null);assert.equal(hist.archivedRoomRevenueCents,12050);assert.equal(hist.archivedTotalPostedCents,12050);assert.equal(g.totals,null);assert.equal(g.complete,false);
 const oldSource=await f.client(await f.open(),f.T),oldDay=ok(await operating(oldSource,day)).stores[0].days[0];
 assert.equal(oldDay.status,'legacy_unknown');assert.equal(oldDay.archivedTotalPostedCents,12050);assert.equal(oldDay.archivedRoomRevenueCents,null);assert.equal(oldDay.metrics,null);
 await audit(b);const nextReport=ok(await operating(b,next));assert.deepEqual([nextReport.complete,nextReport.totals.soldRoomNights,nextReport.totals.roomRevenueCents],[true,1,12050]);
 await artifact('B06-upgrade',{base:BASE,source:'0019',target:'0020',oldTables:Object.keys(before).length,archiveBeforeNightlySplit:oldDay,archivedPreUpgrade:g,archivedPostUpgrade:nextReport,unchangedReceipt:true,replayIsWriteFree:true});
});
