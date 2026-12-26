import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {makeFixture,hotel,day} from '../integration-2b1/helpers.mjs';
import {ok,snapshot,noWrite,injected} from '../integration-b02/helpers.mjs';
test('live 0024 upgrade: keep original orders and receipts, fence old writes, never invent invoice state', {timeout:180000},async t=>{
 const old=process.env.PMS_INVOICE_0024_API;assert.ok(old,'set PMS_INVOICE_0024_API to the compiled, pinned 0024 main API');
 const f=await makeFixture(t,{transport:'http'});await f.upgrade('0024');
 const oldClient=await f.client(await f.open(old),f.S);
 const op=randomUUID(),body={businessDay:day},previous=ok(await oldClient.post('business-day/initialize',body,op));
 const h=await hotel(oldClient),id=await h.book(await h.room()),freeRoom=await h.room(),before=await snapshot(f.root);
 await f.upgrade('0025');
 assert.deepEqual(await snapshot(f.root),{...before,order_invoice_notes:[],invoice_correction_grants:[]},'historical rows must remain byte-equivalent; no invented records');
 assert.deepEqual(ok(await oldClient.post('business-day/initialize',body,op)),previous);
 await noWrite(f.root,()=>oldClient.post('business-day/initialize',body),503,'DATABASE_WRITE_VERSION_MISMATCH');
 await noWrite(f.root,()=>oldClient.catalog('floor.create',{code:'F2',displayName:'合成二楼'}),503,'DATABASE_WRITE_VERSION_MISMATCH');
 await noWrite(f.root,()=>oldClient.post('reservations',{kind:'overnight',begin:day,end:'2027-04-12',channel:'FIXTURE',roomTypeId:h.type,roomId:freeRoom}),503,'DATABASE_WRITE_VERSION_MISMATCH');
 await noWrite(f.root,()=>oldClient.post('daily-rates',{roomTypeId:h.type,date:'2027-04-13',cents:18000,revision:null}),503,'DATABASE_WRITE_VERSION_MISMATCH');
 await f.verifyWorker();
 const current=await f.client(await f.open(),f.S);
 assert.deepEqual(ok(await current.get('reservations/'+id+'/invoice-note',{role:'admin'})),{revision:0,status:null});
 assert.deepEqual(ok(await current.get('operations/'+op,{command:'day.initialize',role:'admin'})),{status:'completed',result:previous});
 const res=ok(await current.post('reservations/'+id+'/invoice-note',{role:'admin',revision:0,title:'',taxNumber:'',note:'',status:'not_issued'}));
 assert.equal(res.revision,1);assert.equal(res.actorId,f.actor);
 const second=await f.client(await f.open(),f.S,'linked-clerk');
 const path='reservations/'+id+'/invoice-note',b={role:'frontdesk',revision:1,title:'测试抬头',taxNumber:'SIMULATED-Q8',note:'示例',status:'issued'},key=randomUUID();
 await noWrite(f.root,()=>second.post(path,{...b,title:['unexpected']}),422,'INVALID_INVOICE_RECORD');
 const faultKey=randomUUID();await injected(f.root,faultKey,()=>second.post(path,b,faultKey));
 await noWrite(f.root,()=>second.post(path,{...b,revision:0}),409,'INVOICE_RECORD_CHANGED');
 const beforeMarks=await snapshot(f.root);
 const outcomes=await Promise.all([second.post(path,b,key),current.post(path,{...b,role:'admin'})]);
 assert.deepEqual(outcomes.map(x=>x.status).sort(),[200,409]);
 const winner=outcomes[0].status===200?second:current,wr=winner===second?'frontdesk':'admin';
 const rows=(await f.root.query("SELECT actor_id,operation_id,result FROM pms_app.operations WHERE command='invoice.record' AND result->>'revision'='2'")).rows;
 assert.equal(rows.length,1);const receipt=rows[0];
 assert.equal(receipt.actor_id,winner===second?f.clerk:f.actor);
 assert.deepEqual(ok(await winner.post(path,{...b,role:wr},receipt.operation_id)),receipt.result);
 assert.deepEqual(ok(await winner.get('operations/'+receipt.operation_id,{command:'invoice.record',role:wr})),{status:'completed',result:receipt.result});
 await noWrite(f.root,()=>winner.post(path,{...b,role:wr,note:'different'},receipt.operation_id),409,'OPERATION_CONFLICT');
 const afterMarks=await snapshot(f.root);
 for(const name of Object.keys(beforeMarks)){
    if(!['order_invoice_notes','operations','audit_events','outbox','b07_event_heads','b07_events'].includes(name))
      assert.deepEqual(afterMarks[name],beforeMarks[name],name+' changed on marker write');
 }
 for(const name of ['operations','audit_events','outbox','b07_events']) for(const secret of [b.title,b.taxNumber,b.note]){
   assert.ok(!afterMarks[name].some(row=>row.includes(secret)),name+' retained raw invoice field');
 }
 for(const name of ['operations','audit_events','outbox','b07_events','order_invoice_notes']) assert.equal(afterMarks[name].length,beforeMarks[name].length+1,name);
 const actual=ok(await second.get(path,{role:'frontdesk'}));assert.equal(actual.revision,2);assert.equal(actual.status,'issued');
 const otherStore=await f.client(await f.open(),f.T);
 await noWrite(f.root,()=>otherStore.post(path,{...b,role:'admin'}),404);
 await noWrite(f.root,()=>second.post(path,{...b,revision:2,status:'not_issued'}),409,'INVOICE_ALREADY_RECORDED');
 const otherTenant=await f.client(await f.open(),f.U);
 assert.equal((await otherTenant.get(path,{role:'admin'})).status,404);
 await noWrite(f.root,()=>otherTenant.post(path,{...b,role:'admin'}),404);
 // Same staff with two legitimate posts: the active housekeeping view is not a desk view.
 await f.root.query("INSERT INTO pms_app.property_roles(tenant_id,property_id,user_id,role) VALUES ($1,$2,$3,'housekeeping')",[f.S.tenantId,f.S.propertyId,f.clerk]);
 const dual=await f.client(await f.open(),f.S,'linked-clerk');
 assert.equal((await dual.get(path,{role:'housekeeping'})).status,403);
 await noWrite(f.root,()=>dual.post(path,{...b,role:'housekeeping'}),403);
 assert.equal((await dual.get(path,{})).status,403);
 const grantPath='invoice-correction-permissions/'+f.clerk,correction=path+'/correct';
 const grant={role:'admin',enabled:true},fix={role:'frontdesk',revision:2,reason:'合成误标说明不得进入流水'};
 assert.equal(ok(await dual.get(path,{role:'frontdesk'})).canCorrect,false);
 await noWrite(f.root,()=>dual.post(correction,fix),403,'INVOICE_CORRECTION_PERMISSION_REQUIRED');
 await noWrite(f.root,()=>dual.post(grantPath,{role:'frontdesk',enabled:true}),403);
 await noWrite(f.root,()=>otherStore.post(grantPath,grant),404);
 await noWrite(f.root,()=>otherTenant.post(grantPath,grant),404);
 const failedGrant=randomUUID();await injected(f.root,failedGrant,()=>current.post(grantPath,grant,failedGrant));
 const grantOp=randomUUID();
 assert.deepEqual(ok(await current.post(grantPath,grant,grantOp)),{userId:f.clerk,enabled:true});
 assert.deepEqual(ok(await current.get('invoice-correction-permissions',{role:'admin'})),[{userId:f.clerk,enabled:true}]);
 assert.equal(ok(await dual.get(path,{role:'frontdesk'})).canCorrect,true);
 await noWrite(f.root,()=>dual.post(correction,{...fix,role:'housekeeping'}),403);
 await noWrite(f.root,()=>dual.post(correction,{...fix,reason:'   '}),422,'INVALID_INVOICE_RECORD');
 await noWrite(f.root,()=>dual.post(correction,{...fix,revision:1}),409,'INVOICE_RECORD_CHANGED');
 const failedCorrection=randomUUID();await injected(f.root,failedCorrection,()=>dual.post(correction,fix,failedCorrection));
 const beforeFix=await snapshot(f.root);
 const fixOp=randomUUID(),result=ok(await dual.post(correction,fix,fixOp));
 assert.equal(result.actorId,f.clerk);assert.equal(result.revision,3);
 assert.deepEqual(ok(await dual.post(correction,fix,fixOp)),result);
 assert.deepEqual(ok(await dual.get('operations/'+fixOp,{command:'invoice.correct',role:'frontdesk'})),{status:'completed',result});
 await noWrite(f.root,()=>dual.post(correction,{...fix,reason:'changed'},fixOp),409,'OPERATION_CONFLICT');
 await noWrite(f.root,()=>dual.post(correction,{...fix,revision:3}),409,'INVOICE_NOT_ISSUED');
 const revised=ok(await dual.get(path,{role:'frontdesk'}));
 assert.equal(revised.status,'not_issued');assert.equal(revised.correctionReason,fix.reason);assert.equal(revised.title,b.title);assert.deepEqual(revised.history.map(h=>[h.revision,h.status,h.action]),[[3,'not_issued','correct'],[2,'issued','record'],[1,'not_issued','record']]);
 const afterFix=await snapshot(f.root);
 for(const name of Object.keys(beforeFix))if(!['order_invoice_notes','operations','audit_events','outbox','b07_event_heads','b07_events'].includes(name))assert.deepEqual(afterFix[name],beforeFix[name],name+' changed on correction');
 for(const name of ['operations','audit_events','outbox','b07_events']) assert.ok(!afterFix[name].some(row=>row.includes(fix.reason)),name+' leaked correction reason');
 const revisions=(await f.root.query('SELECT revision,status,action,actor_id,correction_reason,operation_id FROM pms_app.order_invoice_notes WHERE reservation_id=$1 ORDER BY revision',[id])).rows;
 assert.deepEqual(revisions.map(r=>[r.revision,r.status,r.action]),[[1,'not_issued','record'],[2,'issued','record'],[3,'not_issued','correct']]);
 assert.equal(revisions[2].correction_reason,fix.reason);assert.equal(revisions[2].actor_id,f.clerk);assert.equal(revisions[2].operation_id,fixOp);
 ok(await current.post(grantPath,{...grant,enabled:false}));
 // Stale grant replay cannot reauthorize. Neither a different active role nor an already cached form confers correction permission.
 assert.deepEqual(ok(await current.post(grantPath,grant,grantOp)),{userId:f.clerk,enabled:true});
 assert.deepEqual(ok(await current.get('invoice-correction-permissions',{role:'admin'})),[{userId:f.clerk,enabled:false}]);
 await noWrite(f.root,()=>dual.post(correction,fix,fixOp),403,'INVOICE_CORRECTION_PERMISSION_REQUIRED');
 assert.deepEqual(ok(await dual.get('operations/'+fixOp,{command:'invoice.correct',role:'frontdesk'})),{status:'completed',result});
 assert.equal((await dual.get('operations/'+fixOp,{command:'invoice.correct',role:'housekeeping'})).status,403);
 ok(await current.post(path,{...b,role:'admin',revision:3}));
 await noWrite(f.root,()=>dual.post(correction,{...fix,revision:4}),403,'INVOICE_CORRECTION_PERMISSION_REQUIRED');
 const fix2={role:'frontdesk',revision:4,reason:'再次核对'},adminFix={...fix2,role:'admin'};
 ok(await current.post(grantPath,grant));
 const corrections=await Promise.all([dual.post(correction,fix2),current.post(correction,adminFix)]);
 assert.deepEqual(corrections.map(x=>x.status).sort(),[200,409]);
 assert.equal(ok(await current.get(path,{role:'admin'})).revision,5);
 // Deliberately abandon the HTTP response body after headers from the real API, then revoke before recovering the actor's original ID.
 ok(await current.post(path,{...b,role:'admin',revision:5}));
 const lost=randomUUID(),lostBody={...fix,revision:6,reason:'未读响应体后原号恢复'};
 await dual.postWithoutBody(correction,lostBody,lost);
 ok(await current.post(grantPath,{...grant,enabled:false}));
 const recoveryBefore=await snapshot(f.root);
 const recovered=ok(await dual.get('operations/'+lost,{command:'invoice.correct',role:'frontdesk'}));
 assert.deepEqual(recovered,{status:'completed',result:{reservationId:id,revision:7,status:'not_issued',actorId:f.clerk}});
 assert.deepEqual(ok(await current.get('operations/'+lost,{command:'invoice.correct',role:'admin'})),{status:'unknown'});
 assert.deepEqual(ok(await otherStore.get('operations/'+lost,{command:'invoice.correct',role:'admin'})),{status:'unknown'});
 assert.deepEqual(ok(await otherTenant.get('operations/'+lost,{command:'invoice.correct',role:'admin'})),{status:'unknown'});
 assert.deepEqual(await snapshot(f.root),recoveryBefore,'receipt-only recovery cannot update any row');
 await noWrite(f.root,()=>dual.post(correction,lostBody,lost),403,'INVOICE_CORRECTION_PERMISSION_REQUIRED');
 ok(await current.post(grantPath,grant));
 // Revocation of store access invalidates existing grants, including subsequent reactivation.
 assert.equal((await current.changeAccess(f.clerk,false)).status,204);
 assert.ok([401,403,409].includes((await dual.get('operations/'+lost,{command:'invoice.correct',role:'frontdesk'})).status),'disabled store user cannot recover receipt');
 assert.equal((await current.changeAccess(f.clerk,true)).status,204);
 const refreshed=await f.client(await f.open(),f.S,'linked-clerk');
 ok(await current.post(path,{...b,role:'admin',revision:7}));
 assert.equal(ok(await refreshed.get(path,{role:'frontdesk'})).canCorrect,false);
 await noWrite(f.root,()=>refreshed.post(correction,{...fix,revision:8}),403,'INVOICE_CORRECTION_PERMISSION_REQUIRED');
 ok(await current.post(correction,{...fix,role:'admin',revision:8}));
 // Actual same-store revoke and correction race. The permission lock linearizes both outcomes.
 ok(await current.post(path,{...b,role:'admin',revision:9}));
 ok(await current.post(grantPath,grant));
 const raceOp=randomUUID(),raceBody={...fix,revision:10,reason:'并发撤权合成理由'};
 const [revokeRace,correctRace]=await Promise.all([current.post(grantPath,{...grant,enabled:false}),refreshed.post(correction,raceBody,raceOp)]);
 assert.equal(revokeRace.status,200);
 assert.ok([200,403].includes(correctRace.status),JSON.stringify(correctRace));
 if(correctRace.status===200){
  assert.equal(ok(await current.get(path,{role:'admin'})).revision,11);
  assert.equal(ok(await refreshed.get('operations/'+raceOp,{command:'invoice.correct',role:'frontdesk'})).status,'completed');
 }else{
  assert.equal(correctRace.data.code,'INVOICE_CORRECTION_PERMISSION_REQUIRED');
  assert.equal(ok(await current.get(path,{role:'admin'})).revision,10);
  assert.deepEqual(ok(await refreshed.get('operations/'+raceOp,{command:'invoice.correct',role:'frontdesk'})),{status:'unknown'});
 }
 await noWrite(f.root,()=>refreshed.post(correction,raceBody,raceOp),403,'INVOICE_CORRECTION_PERMISSION_REQUIRED');
 // Pure housekeeping target cannot be granted invoice privileges even by an administrator.
 await f.root.query("DELETE FROM pms_app.property_roles WHERE (tenant_id,property_id,user_id)=($1,$2,$3) AND role='frontdesk'",[f.S.tenantId,f.S.propertyId,f.clerk]);
 await noWrite(f.root,()=>current.post(grantPath,grant),404,'INVOICE_EMPLOYEE_NOT_FOUND');
 const cleaner=await f.client(await f.open(),f.S,'linked-clerk');
 assert.equal((await cleaner.get(path,{role:'housekeeping'})).status,403);
 assert.equal((await cleaner.get('operations/'+lost,{command:'invoice.correct',role:'housekeeping'})).status,403);
 assert.deepEqual((await snapshot(f.root)).folio_entries,before.folio_entries);
 t.diagnostic('专用授权、撤权、旧授权重放、访问版本变化、双API并发更正仅一笔、完整回滚及原标记保留通过；更正理由仅受限记录。');
 t.diagnostic('0024 archived rows and old receipt unchanged; old writer 503; current dual API: only one issued revision, idempotent replay, failed audit full rollback, cross-store and active housekeeping read/write denied, raw text absent from audit, event, and receipt.');


});
