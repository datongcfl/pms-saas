import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {makeFixture,hotel,day} from '../integration-2b1/helpers.mjs';
import {ok,checkIn,account,audit,snapshot} from '../integration-b02/helpers.mjs';
import {preview,begin,hand} from '../integration-b05/fixture.mjs';

test('B08 0022 live business rows and receipts survive 0023 upgrade without duplication',{timeout:180000},async t=>{
 const oldEntry=process.env.PMS_B08_OLD_API_ENTRYPOINT;
 assert.ok(oldEntry,'compiled fixed 0022 API required');
 const f=await makeFixture(t);await f.upgrade('0022');
 const db=f.root,version=async()=>(await db.query('select max(version) v from pms_meta.schema_migrations')).rows[0].v;
 assert.equal(await version(),'0022');
 const old=await f.client(await f.open(oldEntry),f.S);
 ok(await old.post('business-day/initialize',{businessDay:day}));
 const h=await hotel(old),room=await h.room(),id=await h.book(room);
 const opened=await begin(old,500);
 assert.equal(opened.state,'open');
 await checkIn(old,id,room,{depositWaived:false,depositCents:10000,depositMethod:'cash'});
 const key=randomUUID(),path='reservations/'+id+'/folio',line={category:'room_payment',method:'alipay',cents:14100};
 const paid=ok(await old.post(path,line,key));
 // One genuine night is archived; the second night is still awaiting approval.
 await audit(old);
 const reqKey=randomUUID(),fields={kind:'night-audit',role:'admin'};
 const p=ok(await old.get('approvals/preview',fields));
 assert.equal(p.businessDay,'2027-04-11');
 const requestBody={...fields,businessDay:p.businessDay,previewVersion:p.previewVersion};
 const request=ok(await old.post('approvals',requestBody,reqKey));
 assert.equal(request.status,'pending');
 const a0=await account(old,id),s0=await preview(old);
 assert.deepEqual([a0.status,a0.plannedCents,a0.chargedCents,a0.stayDepositHeldCents,a0.externalCents],['checked_in',24100,12050,10000,24100]);
 assert.deepEqual([s0.state,s0.shiftId,s0.openingCashCents,s0.summary.count,s0.summary.receivedCents,s0.summary.refundedCents,s0.summary.netCents,s0.summary.cashNetCents],['open',opened.shiftId,500,2,24100,0,24100,10000]);
 const before=await snapshot(db);
 for(const name of ['reservations','folio_entries','day_audits','nightly_postings','shift_sessions','shift_state','shift_receipt_allocations','approvals','operations','audit_events','outbox','b07_events']){
   assert.ok(before[name]?.length>0,'non-empty 0022 precondition: '+name);
 }
 assert.equal(before.shift_closures.length,0,'active shift intentionally not closed');
 const inStay=before.reservations.map(JSON.parse).find(r=>r.id===id);assert.equal(inStay?.status,'checked_in');
 const cash=before.folio_entries.map(JSON.parse).filter(r=>r.reservation_id===id).map(r=>[r.category,r.method,Number(r.cents)]).sort();
 assert.deepEqual(cash,[['room_payment','alipay',14100],['stay_deposit','cash',10000]]);
 const pending=before.approvals.map(JSON.parse).find(r=>r.id===request.approvalId);assert.equal(pending?.status,'pending');
 for(const [op,cmd] of [[key,'folio.post'],[reqKey,'approval.request']])assert.equal(before.operations.map(JSON.parse).filter(r=>r.operation_id===op&&r.command===cmd&&r.result!==null).length,1);
 await f.upgrade('0023');assert.equal(await version(),'0023');
 const after=await snapshot(db);
 for(const name of Object.keys(before))assert.deepEqual(after[name],before[name],'0023 changed existing business rows: '+name);
 const added=Object.keys(after).filter(name=>!(name in before)).sort();
 assert.deepEqual(added,['attachment_deletion_jobs','attachment_tickets','attachments','feedback_reports','report_exports']);
 for(const name of added)assert.deepEqual(after[name],[]);
 // Legitimate fresh operations on the running 0022 API must be refused
 // after upgrade. The original receipt replay is checked separately.
 assert.ok(s0.successors.some(x=>x.userId===f.clerk),'eligible same-store successor');
 const writes=[
   [path,{...line,cents:1}],
   ['approvals',requestBody],
   ['shifts/handover',hand(s0,f.clerk,'synthetic-2a-employee',10500)],
 ];
 for(const [route,body] of writes){
   const refused=await old.post(route,body,randomUUID());
   assert.equal(refused.status,503,'old version must refuse '+route);
   assert.equal(refused.data.code,'DATABASE_WRITE_VERSION_MISMATCH');
   assert.deepEqual(await snapshot(db),after,'refused '+route+' changed business rows');
 }
 const current=await f.client(await f.open(),f.S);
 const a1=await account(current,id),s1=await preview(current);
 assert.deepEqual(a1,a0,'in-house account read model changed');
 assert.deepEqual(s1,s0,'open shift read model changed');
 const approvals=ok(await current.get('approvals',{role:'admin'})).approvals;
 assert.equal(approvals.find(r=>r.id===request.approvalId)?.status,'pending');
 assert.deepEqual(ok(await current.get('operations/'+key,{command:'folio.post'})),{status:'completed',result:paid});
 assert.deepEqual(ok(await current.get('operations/'+reqKey,{command:'approval.request',role:'admin'})),{status:'completed',result:request});
 assert.deepEqual(ok(await current.post(path,line,key)),paid);
 assert.deepEqual(await snapshot(db),after,'lookup and same-number payment replay must not create any business row or change any historical row');
 t.diagnostic('0022 real business then 0023: one occupied room, two actual payments totalling 24100 cents, one archived night, open shift 500-cent float, pending approval, unchanged old rows and unchanged original receipts');
});
