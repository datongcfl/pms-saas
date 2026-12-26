import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {full,ok} from './fixture.mjs';
import {DAY,NIGHT2,DEPARTURE,checkIn,browserDesk} from '../integration-b02/helpers.mjs';
import {begin,preview,hand,PASS} from '../integration-b05/fixture.mjs';
import {ledgerSnapshot,reconcile} from '../integration-c10/finance-ledger.mjs';
import {makeFixture,hotel,day,last} from '../integration-2b1/helpers.mjs';

// Unlike the sealed C10/0014 tests, full(t) explicitly migrates to 0023
// before either API starts. The original ledger calculator remains unchanged.
const path=(id,action)=>`reservations/${id}/${action}`;
const board=client=>client.get('workbench',{role:'frontdesk',days:1}).then(ok);
const account=(client,id)=>client.get(path(id,'account'),{role:'frontdesk'}).then(ok);
const amounts=s=>s.byMethod.map(x=>[x.method,x.netCents,x.count]).sort((a,b)=>a[0].localeCompare(b[0]));

test('0023 latest schema: two tenants, three stores, two nights, real receipts, handover and clean room; recovered payment once',{timeout:240000},async t=>{
  const f=await full(t);
  assert.deepEqual((await f.root.query('SELECT version FROM pms_meta.schema_migrations ORDER BY version')).rows.map(x=>x.version),Array.from({length:23},(_,i)=>String(i+1).padStart(4,'0')));
  const checks={}; const finished=[];
  for(const [index,s] of f.stores.entries()){
    const desk=await f.client(s.api,s.scope,s.desk);
    const secondDesk=await f.client(s.api===f.firstApi?f.secondApi:f.firstApi,s.scope,s.desk);
    const admin=s.admin;
    const cashFloat=500+index;
    const opened=await begin(admin,cashFloat,'admin');
    const opening=await preview(admin,'admin');
    assert.equal(opening.shiftId,opened.shiftId);
    assert.equal(opening.summary.count,0);
    const order=ok(await desk.post('reservations',{role:'frontdesk',kind:'overnight',begin:DAY,end:DEPARTURE,channel:'FIXTURE',channelOrderNo:'LATEST-0023-'+index,roomId:s.room,roomTypeId:s.type}));
    const id=order.id, total=s.first+s.second;
    assert.equal((await account(desk,id)).plannedCents,total);
    const checked=await checkIn(desk,id,s.room,{role:'frontdesk',depositWaived:false,depositCents:s.cash,depositMethod:'cash',roomPaymentCents:s.alipay-1,roomPaymentMethod:'alipay'});
    assert.equal(checked.id,id);
    assert.equal((await board(secondDesk)).rooms.find(x=>x.id===s.room).status,'occupied');
    const key=randomUUID(), body={role:'frontdesk',category:'room_payment',method:'alipay',cents:1};
    const lost=await desk.lose(path(id,'folio'));
    await assert.rejects(()=>desk.post(path(id,'folio'),body,key));
    assert.ok([200,201].includes(lost()),'the server committed before the browser lost its response');
    const receipt=ok(await secondDesk.get('operations/'+key,{role:'frontdesk',command:'folio.post'}));
    assert.equal(receipt.status,'completed');
    assert.deepEqual(ok(await secondDesk.post(path(id,'folio'),body,key)),receipt.result);
    const scoped=[s.scope.tenantId,s.scope.propertyId,id];
    const folio=async()=> (await f.root.query('SELECT id,category,method,cents::text FROM pms_app.folio_entries WHERE (tenant_id,property_id,reservation_id)=($1,$2,$3) ORDER BY id',scoped)).rows;
    const posted=await folio();
    assert.equal(posted.length,3);
    assert.equal(posted.reduce((sum,e)=>sum+BigInt(e.cents),0n),BigInt(total));
    assert.deepEqual((await f.root.query("SELECT (SELECT count(*)::int FROM pms_app.operations WHERE tenant_id=$1 AND property_id=$2 AND operation_id=$3 AND command='folio.post') operations,(SELECT count(*)::int FROM pms_app.audit_events WHERE tenant_id=$1 AND property_id=$2 AND operation_id=$3 AND command='folio.post') audits",[...scoped.slice(0,2),key])).rows,[{operations:1,audits:1}]);
    for(const [day,next,cents] of [[DAY,NIGHT2,s.first],[NIGHT2,DEPARTURE,s.second]]){
      const q=ok(await admin.get('night-audit/preview',{role:'admin'}));
      assert.equal(q.ready,true);assert.equal(q.businessDay,day);
      const done=ok(await admin.post('night-audit/run',{role:'admin',businessDay:day,previewVersion:q.previewVersion}));
      assert.equal(done.businessDay,next);assert.equal(done.postedCents,cents);
    }
    const quote=ok(await secondDesk.get(path(id,'checkout-preview'),{role:'frontdesk'}));
    assert.equal(quote.balanceCents,0);assert.equal(quote.missingNights,false);
    const checkout=ok(await secondDesk.post(path(id,'check-out'),{role:'frontdesk',quoteVersion:quote.quoteVersion}));
    assert.equal(checkout.depositAppliedCents,s.cash);assert.equal(checkout.externalCents,total);
    const closed=await account(desk,id);
    assert.deepEqual([closed.postedBalanceCents,closed.stayDepositHeldCents,closed.externalCents,closed.status],[0,0,total,'checked_out']);
    assert.deepEqual(await folio(),posted,'checkout and deposit application cannot fabricate another receipt');
    const dirty=await board(secondDesk);
    assert.equal(dirty.businessDay,DEPARTURE);
    assert.equal(dirty.rooms.find(x=>x.id===s.room).status,'dirty');
    assert.equal(dirty.cleaningOrders.length,1);
    const task=dirty.cleaningOrders[0];assert.equal(task.roomId,s.room);
    // The real API returns the stable cleaning task ID, not the reservation ID.
    const cleaned=ok(await admin.post('cleaning-orders/'+task.id+'/confirm',{role:'admin'}));
    assert.equal(cleaned.roomId,s.room);
    const cleanBoard=await board(secondDesk);
    assert.equal(cleanBoard.rooms.find(x=>x.id===s.room).status,'available');
    assert.deepEqual(cleanBoard.cleaningOrders,[]);
    const actual=await preview(admin,'admin');
    assert.deepEqual([actual.summary.receivedCents,actual.summary.refundedCents,actual.summary.netCents,actual.summary.cashNetCents,actual.summary.count],[total,0,total,s.cash,3]);
    assert.deepEqual(amounts(actual.summary),[['alipay',s.alipay,2],['cash',s.cash,1]]);
    const close=ok(await admin.post('shifts/handover',hand(actual,s.deskId,PASS,cashFloat+s.cash,'admin',{nextOpeningCashCents:100})));
    assert.deepEqual([close.expectedCashCents,close.countedCashCents,close.varianceCents,close.netCents],[cashFloat+s.cash,cashFloat+s.cash,0,total]);
    const archived=ok(await admin.get('shifts/'+close.shiftId,{role:'admin'}));
    assert.equal(archived.netCents,total);
    assert.deepEqual(archived.lines.map(x=>x.folioId).sort(),posted.map(x=>x.id).sort());
    assert.ok(archived.lines.every(x=>x.reservationId===id));
    const next=await preview(secondDesk,'frontdesk');
    assert.deepEqual([next.ownerId,next.openingCashCents,next.summary.netCents,next.summary.count],[s.deskId,100,0,0]);
    const {page,context}=await browserDesk(f,s);
    try {const card=page.getByTestId('c09-room-101');await card.waitFor();assert.equal(await card.getAttribute('data-kind'),'clean');}
    finally{await context.close();}
    checks[id]={receivable:total,roomCollected:s.alipay,stayCollected:s.cash,externalNet:total,depositApplied:s.cash,stayHeld:0,balance:0,refunds:0};
    finished.push({id,s,total,shiftId:close.shiftId,entries:posted,taskId:task.id});
  }
  const raw=await ledgerSnapshot(f.root),calculated=reconcile(raw,checks);
  assert.equal(calculated.orders.length,3);
  assert.equal(calculated.orders.reduce((sum,x)=>sum+x.externalNet,0),78231);
  assert.equal(calculated.orders.reduce((sum,x)=>sum+x.depositApplied,0),29000);
  for(const {s,id,entries,shiftId,taskId} of finished){
    const scope=[s.scope.tenantId,s.scope.propertyId];
    assert.deepEqual((await f.root.query('SELECT folio_id FROM pms_app.shift_receipt_allocations WHERE (tenant_id,property_id,shift_id)=($1,$2,$3) ORDER BY folio_id',[...scope,shiftId])).rows.map(x=>x.folio_id),entries.map(x=>x.id).sort());
    assert.equal((await f.root.query('SELECT count(*)::int n FROM pms_app.shift_receipt_allocations WHERE (tenant_id,property_id)=($1,$2)',scope)).rows[0].n,3);
    assert.deepEqual((await f.root.query('SELECT id,reservation_id,completed_at IS NOT NULL completed FROM pms_app.cleaning_orders WHERE (tenant_id,property_id)=($1,$2)',scope)).rows,[{id:taskId,reservation_id:id,completed:true}]);
  }
  // A genuine one-cent change in the independent journal must fail control.
  const altered=structuredClone(raw);const payment=altered.folio_entries.find(x=>x.category==='room_payment'&&x.method==='alipay');
  payment.cents=String(BigInt(payment.cents)+1n);
  assert.throws(()=>reconcile(altered,checks),assert.AssertionError);
  t.diagnostic('0023: 3 stores × 2 audited nights, 3 recovered payment operations, 9 external folio entries, 78231 external cents, 29000 deposit application cents, three unique handovers and cleanings. Synthetic only.');
});

test('a normal 0022 booking works before upgrade, is fenced after 0023, and works through the current API',{timeout:120000},async t=>{
 const oldEntry=process.env.PMS_B08_OLD_API_ENTRYPOINT;
 assert.ok(oldEntry,'fixed compiled 0022 API required');
 const f=await makeFixture(t);await f.upgrade('0022');
 const oldOrigin=await f.open(oldEntry),oldAdmin=await f.client(oldOrigin,f.S);
 ok(await oldAdmin.post('business-day/initialize',{businessDay:day}));
 const h=await hotel(oldAdmin),one=await h.room(),two=await h.room();
 const prior=await h.book(one);
 await f.upgrade('0023');
 const request={role:'admin',kind:'overnight',begin:day,end:last,channel:'FIXTURE',channelOrderNo:'LATEST-OLD-WRITER',roomId:two,roomTypeId:h.type};
 const key=randomUUID(),scope=[f.S.tenantId,f.S.propertyId];
 const bookingRows=async()=>(await f.root.query('SELECT id,held_room_id,status FROM pms_app.reservations WHERE (tenant_id,property_id)=($1,$2) ORDER BY id',scope)).rows;
 const before=await bookingRows();assert.equal(before.length,1);assert.equal(before[0].id,prior);
 const rejected=await oldAdmin.post('reservations',request,key);
 assert.equal(rejected.status,503,JSON.stringify(rejected.data));assert.equal(rejected.data.code,'DATABASE_WRITE_VERSION_MISMATCH');
 assert.deepEqual(await bookingRows(),before);
 assert.equal((await f.root.query('SELECT count(*)::int n FROM pms_app.operations WHERE (tenant_id,property_id)=($1,$2) AND operation_id=$3',[...scope,key])).rows[0].n,0);
 const current=await f.client(await f.open(),f.S);
 const result=ok(await current.post('reservations',request,key));
 const after=await bookingRows();assert.equal(after.length,2);assert.ok(after.some(r=>r.id===result.id&&r.held_room_id===two&&r.status==='confirmed'));assert.ok(after.some(r=>r.id===prior));
 assert.deepEqual(ok(await current.post('reservations',request,key)),result);
 assert.deepEqual(await bookingRows(),after);
});
