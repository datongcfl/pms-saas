import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {chromium} from 'playwright';
import {makeFixture,hotel,day} from '../integration-2b1/helpers.mjs';
import {ok,checkIn,account,reservation,snapshot,noWrite,rp,eventual,matches,preview as changePreview,changes} from '../integration-b02/helpers.mjs';
import {begin,preview,seal} from '../integration-b05/fixture.mjs';

const cardPay={category:'room_payment',method:'card',cents:14100};
const allocate=(ids,parts,method='card',extra={})=>({category:'room_payment',method,cents:parts.reduce((a,b)=>a+b,0),allocations:parts.map((cents,i)=>({reservationId:ids[i],cents})).filter(x=>x.cents>0),...extra});
const receipts=async(a,id)=>ok(await a.get(rp(id,'folio'))).entries;

test('0023 historical card rows, check-in/group/folio receipts and original refunds survive 0024 unchanged',{timeout:240000},async t=>{
 const oldEntry=process.env.PMS_PAYMENT_OLD_API_ENTRYPOINT;assert.ok(oldEntry,'fixed compiled 0023 API entrypoint required');
 const f=await makeFixture(t);await f.upgrade('0023');const db=f.root,version=async()=>(await db.query('select max(version) v from pms_meta.schema_migrations')).rows[0].v;
 assert.equal(await version(),'0023');
 const oldOrigin=await f.open(oldEntry),a=await f.client(oldOrigin,f.S);
 ok(await a.post('business-day/initialize',{businessDay:day}));const h=await hotel(a),one=await h.room(),two=await h.room(),three=await h.room();
 const ids=[await h.book(one),await h.book(two)],pending=await h.book(three);
 const wb=ok(await a.get('workbench',{role:'admin',days:1}));assert.equal(wb.paymentMethodsV2,undefined);
 await begin(a,500);
 const ciKey=randomUUID(),checkBody={roomId:one,revision:1,quotedCents:24100,depositWaived:false,depositCents:10000,depositMethod:'card',roomPaymentCents:0,roomPaymentMethod:null};
 const ci=ok(await a.post(rp(ids[0],'check-in'),checkBody,ciKey));await checkIn(a,ids[1],two);
 const key=randomUUID(),path=rp(ids[0],'folio'),paid=ok(await a.post(path,cardPay,key));
 const group=ok(await a.post('linked-groups',{reservationIds:ids,payerReservationId:ids[0]})).id,gPath='linked-groups/'+group+'/folio';
 const gKey=randomUUID(),gBody=allocate(ids,[1200,1000]),gPaid=ok(await a.post(gPath,gBody,gKey));
 const deposit=(await receipts(a,ids[0])).find(x=>x.category==='stay_deposit'&&x.method==='card');assert.ok(deposit);
 assert.deepEqual((await preview(a)).summary.byMethod.map(x=>[x.method,x.netCents,x.count]),[['card',26300,4]]);
 for(const method of ['pos_card','bank_transfer']){
   await noWrite(db,()=>a.post(path,{...cardPay,cents:1,method}),422);
   await noWrite(db,()=>a.post(gPath,allocate(ids,[1,1],method)),422);
 }
 const oldOther=await f.client(oldOrigin,f.T);ok(await oldOther.post('business-day/initialize',{businessDay:day}));
 const oldHotel=await hotel(oldOther),legacyBookings=[];
 for(const [mode,amount] of [['convert',1000],['cancel',1100],['no_show',1200]]){
   const room=await oldHotel.room(),id=await oldHotel.book(room);
   const receipt=ok(await oldOther.post(rp(id,'folio'),{category:'booking_deposit',method:'card',cents:amount}));
   legacyBookings.push({mode,amount,room,id,originalId:receipt.id});
 }
 const oldArchive=await f.client(oldOrigin,f.U);ok(await oldArchive.post('business-day/initialize',{businessDay:day}));
 const archiveHotel=await hotel(oldArchive),archiveRoom=await archiveHotel.room(),archiveId=await archiveHotel.book(archiveRoom);
 await begin(oldArchive,500);await checkIn(oldArchive,archiveId,archiveRoom);
 ok(await oldArchive.post(rp(archiveId,'folio'),{category:'room_payment',method:'card',cents:1300}));
 ok(await oldArchive.post('night-audit/run',ok(await oldArchive.get('night-audit/preview'))));
 const archiveClose=ok(await oldArchive.post('shifts/seal',seal(await preview(oldArchive),500,'admin')));
 assert.equal(archiveClose.cashNetCents,0);assert.equal(archiveClose.netCents,1300);
 const before=await snapshot(db);assert.ok(before.folio_entries.length===8&&before.linked_transactions.length===1);
 assert.ok(before.day_audits.length>0&&before.shift_closures.length>0,'real nonempty historical night and shift archives');
 await f.upgrade('0024');assert.equal(await version(),'0024');assert.deepEqual(await snapshot(db),before,'0024 must preserve historical card rows and all existing business records exactly');
 await noWrite(db,()=>a.post(path,{...cardPay,cents:1}),503,'DATABASE_WRITE_VERSION_MISMATCH');
 assert.deepEqual(ok(await a.post(path,cardPay,key)),paid,'resident old API can recover its exact completed receipt');
 assert.deepEqual(await snapshot(db),before);
 const currentOrigin=await f.open(),b=await f.client(currentOrigin,f.S);
 assert.equal(ok(await b.get('workbench',{role:'admin',days:1})).paymentMethodsV2,true);
 for(const [op,route,body,command,result] of [[ciKey,rp(ids[0],'check-in'),checkBody,'folio.check_in',ci],[key,path,cardPay,'folio.post',paid],[gKey,gPath,gBody,'linked.post',gPaid]]){
   assert.deepEqual(ok(await b.get('operations/'+op,{command})),{status:'completed',result});
   assert.deepEqual(ok(await b.post(route,body,op)),result);
 }
 assert.deepEqual(await snapshot(db),before,'historical replay must not append or rewrite any business row');
 await noWrite(db,()=>b.post(path,{...cardPay,cents:1}),422,'INVALID_METHOD');
 await noWrite(db,()=>b.post(gPath,allocate(ids,[1,1])),422,'INVALID_METHOD');
 await noWrite(db,()=>b.post(rp(pending,'check-in'),{...checkBody,roomId:three}),422,'INVALID_METHOD');
 const br=await chromium.launch({executablePath:process.env.PMS_C01_CHROMIUM_BINARY||undefined});
 try{
   const page=await br.newPage({viewport:{width:1024,height:800}});await page.goto(currentOrigin);
   const sameOrigin=(route,payload)=>page.evaluate(async([r,p])=>(await fetch('/api/saas/v1'+r,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(p)})).status,[route,payload]);
   assert.equal(await sameOrigin('/auth/login',{account:'linked-fixture',password:'synthetic-2a-employee'}),204);
   assert.equal(await sameOrigin('/me/properties/select',f.S),200);await page.reload();
   await page.getByTestId('c09-room-101').click();await page.getByRole('button',{name:'客账收退款',exact:true}).click();
   const form=page.getByTestId('c09-folio');await form.waitFor();
   assert.equal(await form.getByLabel('支付渠道').locator('option[value="card"]').count(),0);
   await form.getByRole('button',{name:'原路退款',exact:true}).click();
   const original=form.getByLabel('原流水');await original.selectOption(paid.id);
   assert.match(await original.locator('option:checked').innerText(),/银行卡（历史未细分）/);
   await form.getByLabel('金额（元）').fill('10.00');
   await eventual(()=>form.getByRole('button',{name:'确认原路退款'}).isEnabled(),'historical refund is ready');
   const [r]=await Promise.all([page.waitForResponse(x=>matches(x,'POST','/'+path)),form.getByRole('button',{name:'确认原路退款'}).click()]);
   assert.ok([200,201].includes(r.status()));const result=await r.json();
   const refund=(await receipts(b,ids[0])).find(x=>x.id===result.id);
   assert.deepEqual([refund.method,Number(refund.cents),refund.original_id],['card',-1000,paid.id]);
 }finally{await br.close();}
 const dr=ok(await b.post(path,{category:'stay_deposit',method:'card',cents:500,originalId:deposit.id}));
 const depositRefund=(await receipts(b,ids[0])).find(x=>x.id===dr.id);
 assert.deepEqual([depositRefund.method,Number(depositRefund.cents),depositRefund.original_id],['card',-500,deposit.id]);
 const gr=ok(await b.post(gPath,allocate(ids,[100,200],'card',{originalTransactionId:gPaid.id})));assert.equal(gr.cents,-300);
 const detail=ok(await b.get('linked-groups/'+group));const tx=detail.transactions.find(x=>x.id===gr.id);
 assert.deepEqual([tx.method,Number(tx.cents),tx.originalTransactionId],['card',-300,gPaid.id]);
 assert.deepEqual(tx.allocations.map(x=>[x.reservationId,Number(x.cents)]).sort(),[[ids[0],-100],[ids[1],-200]].sort());
 const summary=(await preview(b)).summary;assert.deepEqual([summary.receivedCents,summary.refundedCents,summary.netCents,summary.cashNetCents,summary.count],[26300,1800,24500,0,8]);
 assert.deepEqual(summary.byMethod.map(x=>[x.method,x.netCents]),[['card',24500]]);
 const other=await f.client(currentOrigin,f.T);
 for(const {mode,amount,room,id,originalId} of legacyBookings){
   if(mode==='convert'){
     const converted=await checkIn(other,id,room,{depositWaived:false});assert.equal(converted.transferredDepositCents,amount);
     const rows=await receipts(other,id);assert.equal(rows.filter(x=>x.method!==null).length,1,'legacy deposit transfer is internal, not new card collection');
     assert.equal((await account(other,id)).stayDepositHeldCents,amount);
     const q=ok(await other.get(rp(id,'checkout-preview')));
     ok(await other.post(rp(id,'check-out'),{quoteVersion:q.quoteVersion,earlyCheckoutFeeCents:0,refunds:[{category:'stay_deposit',method:'card',originalId,cents:amount}]}));
   }else{
     const q=await changePreview(other,id,mode);
     ok(await other.post(rp(id,mode==='no_show'?'no-show':mode),changes(q,{refunds:[{originalId,method:'card',cents:amount}],forfeitedCents:0})));
   }
   const acct=await account(other,id);assert.deepEqual([acct.externalCents,acct.bookingDepositHeldCents,acct.stayDepositHeldCents,acct.postedBalanceCents,acct.status],[0,0,0,0,mode==='convert'?'checked_out':mode==='cancel'?'cancelled':'no_show']);
   assert.ok((await receipts(other,id)).some(x=>x.original_id===originalId&&x.method==='card'&&Number(x.cents)===-amount));
 }
 const after=await snapshot(db);
 for(const name of ['folio_entries','linked_transactions','linked_allocations','operations','audit_events','outbox','shift_receipt_allocations','day_audits','shift_closures'])for(const row of before[name])assert.ok(after[name].includes(row),'original row rewritten: '+name);
 t.diagnostic('0023 -> 0024, 26300 historical card cents, 1800 original-channel refund, original order/group/folio receipts identical, no cash impact');
});
