import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {seed,ok,stopWorker,noWrite,injected,browserDesk,signIn,choose,eventual} from '../integration-b02/helpers.mjs';
import {nodeProcess,migrations} from '../helpers/process.mjs';
// The real API commits with its real operation ID; hold only the browser-facing response.
// The request is never fabricated or replayed by the fixture.
async function withHeldPost(page,pattern,command,submit,whileHeld){
 let release,resolveCapture,rejectCapture,timer;
 const gate=new Promise(resolve=>{release=resolve;});
 const captured=new Promise((resolve,reject)=>{resolveCapture=resolve;rejectCapture=reject;});
 const handler=async route=>{
  if(route.request().method()!=='POST')return route.continue();
  try{
   const response=await route.fetch();
   resolveCapture({response,op:route.request().headers()['idempotency-key'],body:route.request().postDataJSON()});
   await gate;await route.fulfill({response});
  }catch(e){rejectCapture(e);throw e;}
 };
 await page.route(pattern,handler);
 try{
  await submit();
  const {response,op,body}=await Promise.race([captured,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('invoice POST was not captured')),8000);})]);
  assert.equal(response.status(),200);
  assert.match(op,/^[0-9a-f-]{36}$/i);
  const pending=await page.evaluate(op=>Object.keys(localStorage).filter(k=>k.startsWith('pms.c09.pending.v1.')).map(k=>JSON.parse(localStorage.getItem(k))).find(v=>v.id===op),op);
  assert.deepEqual(pending,{id:op,command},'the original operation ID must remain recoverable while response is held');
  await whileHeld({op,body});
 }finally{clearTimeout(timer);release();await page.unroute(pattern,handler);}
}

test('manual invoice: original order, roles, two APIs, idempotence, privacy and no financial writes', {timeout:240000},async t=>{
 const f=await seed(t,{bootstrapEvidence:false,migrateBeyondB02:async({cwd,ownerUrl})=>{
  for(const target of ['0024','0025']){const m=await nodeProcess(migrations,{cwd,args:['up',target],env:{DATABASE_URL:ownerUrl}}).exited;assert.equal(m.code,0,m.stderr);}
 }});await stopWorker(f);
 const [s,second,other]=f.stores,order=await s.book(),path='reservations/'+order+'/invoice-note';
 const desk=await f.client(f.secondApi,s.scope,s.desk),admin=s.admin;
 const unrecorded={revision:0,status:null};assert.deepEqual(ok(await desk.get(path,{role:'frontdesk'})),unrecorded);
 const body={role:'frontdesk',revision:0,status:'not_issued',title:'合成资料-XQ-845',taxNumber:'TEST-TAX-845',note:'合成人工记录-N45'};
 const view=()=>desk.get(path,{role:'frontdesk'}).then(ok);
 const money=()=>f.root.query('SELECT to_jsonb(x) row FROM pms_app.folio_entries x WHERE reservation_id=$1',[order]).then(x=>x.rows);
 const origMoney=await money();
 for(const otherStore of [second,other]){assert.equal((await otherStore.admin.get(path,{role:'admin'})).status,404);await noWrite(f.root,()=>otherStore.admin.post(path,{...body,role:'admin'}),404);}
 const hk='test_hk_'+randomUUID().slice(0,8),hkId=await f.employee(hk,[[s,'housekeeping']]);
 await noWrite(f.root,()=>admin.post('invoice-correction-permissions/'+hkId,{role:'admin',enabled:true}),404,'INVOICE_EMPLOYEE_NOT_FOUND');
 const hkClient=await f.client(f.firstApi,s.scope,hk);
 assert.equal((await hkClient.get(path,{role:'housekeeping'})).status,403);await noWrite(f.root,()=>hkClient.post(path,{...body,role:'housekeeping'}),403);
 const op=randomUUID(),res=ok(await desk.post(path,body,op));
 assert.equal(res.actorId,s.deskId);assert.equal(res.revision,1);
 const same=await f.client(f.firstApi,s.scope,s.desk);
 assert.deepEqual(ok(await same.post(path,body,op)),res);
 await noWrite(f.root,()=>same.post(path,{...body,note:'another'},op),409,'OPERATION_CONFLICT');
 assert.deepEqual(ok(await same.get('operations/'+op,{role:'frontdesk',command:'invoice.record'})),{status:'completed',result:res});
 await noWrite(f.root,()=>admin.post(path,{...body,role:'admin'}),409,'INVOICE_RECORD_CHANGED');
 const failOp=randomUUID();await injected(f.root,failOp,()=>desk.post(path,{...body,revision:1,status:'issued'},failOp));
 const contested=await Promise.all([desk.post(path,{...body,revision:1,status:'issued'}),admin.post(path,{...body,role:'admin',revision:1,status:'issued'})]);
 assert.deepEqual(contested.map(x=>x.status).sort(),[200,409]);
 const record=await view();assert.equal(record.status,'issued');assert.equal(record.revision,2);assert.equal(record.taxNumber,body.taxNumber);
 await noWrite(f.root,()=>desk.post(path,{...body,revision:2}),409,'INVOICE_ALREADY_RECORDED');
 assert.deepEqual(await money(),origMoney);assert.equal((await f.root.query('SELECT count(*) FROM pms_app.order_invoice_notes WHERE reservation_id=$1',[order])).rows[0].count,'2');
 const privacyDump=[];for(const tbl of ['audit_events','operations','outbox']){
  privacyDump.push(...(await f.root.query('SELECT to_jsonb(r)::text AS json FROM pms_app.'+tbl+' r')).rows.map(x=>x.json));
 }
 for(const val of [body.taxNumber,body.title,body.note])assert.ok(!privacyDump.some(s=>s.includes(val)), 'sensitive field in metadata');
 const secondOrder=await s.book(await s.makeRoom('102'));
 const {page}=await browserDesk(f,s,{width:390,height:844});
 // R1's production JSX bundle threw at component render before its first GET.
 // Distinguish rendering failure, wrong-order navigation and a failed API read.
 // Record error class only; never put invoice text, account IDs or URLs in TAP.
 const pageErrors=[];const observeErrors=p=>p.on('pageerror',e=>pageErrors.push(e.name));
 observeErrors(page);
 const ownProjection='/api/saas/v1/properties/'+s.scope.propertyId+'/reservations/'+secondOrder+'/invoice-note';
 await page.getByTestId('c09-room-102').click();
 await page.getByText('订单号 '+secondOrder,{exact:true}).waitFor();
 try{
  const [initialRead]=await Promise.all([
   page.waitForResponse(response=>response.request().method()==='GET'&&new URL(response.url()).pathname===ownProjection),
   page.getByRole('button',{name:'开票记录',exact:true}).click(),
  ]);
  assert.equal(initialRead.status(),200,'original order invoice GET status');
  assert.deepEqual(await initialRead.json(),unrecorded,'unrecorded original order projection');
  await page.getByRole('region',{name:'原单开票记录'}).getByText('尚未记录，不能据此判断是否已开票。',{exact:true}).waitFor();
 }catch(e){t.diagnostic('Initial invoice browser error classes: '+(pageErrors.join(',')||'none'));throw e;}
 assert.deepEqual(pageErrors,[],'no error rendering original-order invoice component');
 await page.getByLabel('发票抬头').fill('合成 UI 抬头');await page.getByLabel('税号').fill('UI-TEST-TAX');await page.getByLabel('开票备注').fill('合成 UI 备注');await page.getByLabel('开票状态').selectOption('issued');
 let recordOp;
 await withHeldPost(page,'**/invoice-note','invoice.record',()=>page.getByRole('button',{name:'保存人工记录'}).click(),async({op,body})=>{
  recordOp=op;assert.equal(body.title,'合成 UI 抬头');assert.equal(body.taxNumber,'UI-TEST-TAX');assert.equal(body.note,'合成 UI 备注');assert.equal(body.status,'issued');
  for(const [label,value] of [['发票抬头','合成 UI 抬头'],['税号','UI-TEST-TAX'],['开票备注','合成 UI 备注'],['开票状态','issued']]){
    const field=page.getByLabel(label,{exact:true});assert.equal(await field.isDisabled(),true,label+' must not allow new edits while saving');
    assert.equal(await field.inputValue(),value);
  }
  assert.equal(await page.getByRole('button',{name:'保存人工记录'}).isDisabled(),true);
  assert.equal((await f.root.query('SELECT count(*)::int AS n FROM pms_app.order_invoice_notes WHERE reservation_id=$1 AND operation_id=$2',[secondOrder,op])).rows[0].n,1);
 });
 await page.getByText('已开票，请勿重复索票。').waitFor();
 assert.equal(ok(await desk.get('operations/'+recordOp,{role:'frontdesk',command:'invoice.record'})).result.revision,1);
 assert.equal(ok(await admin.get('reservations/'+secondOrder+'/invoice-note',{role:'admin'})).title,'合成 UI 抬头');
 assert.ok(!(await page.evaluate(()=>JSON.stringify(localStorage))).includes('合成 UI 抬头'));
 await page.reload();await page.getByTestId('c09-room-102').click();await page.getByRole('button',{name:'开票记录',exact:true}).click();await page.getByText('已开票，请勿重复索票。').waitFor();
 assert.equal(await page.getByRole('button',{name:'更正为未开票'}).count(),0);
 // An actual browser desk with dedicated grant can correct only this marker.
 const ownerContext=await f.browser.newContext({viewport:{width:1024,height:768}}),ownerPage=await ownerContext.newPage();
 observeErrors(ownerPage);
 await signIn(ownerPage,s.api,s.owner);await choose(ownerPage,s,'店长');
 const staffRow=ownerPage.getByRole('region',{name:'本店员工'}).getByRole('listitem').filter({hasText:s.desk});
 ownerPage.once('dialog',d=>d.accept());
 await withHeldPost(ownerPage,'**/invoice-correction-permissions/'+s.deskId,'invoice.permission',()=>staffRow.getByRole('button',{name:'授权开票更正'}).click(),async()=>{
  assert.equal(await staffRow.getByRole('button',{name:'授权开票更正'}).isDisabled(),true);
  assert.equal(await staffRow.getByRole('button',{name:'撤销开票更正'}).isDisabled(),true);
 });
 await staffRow.getByText('已授权误标更正',{exact:true}).waitFor();
 await page.reload();await page.getByTestId('c09-room-102').click();await page.getByRole('button',{name:'开票记录',exact:true}).click();
 // Revoke from another employee while this order keeps the same revision and has an unsubmitted correction reason.
 const correctionReason=page.getByLabel('误标更正理由',{exact:true});
 await correctionReason.fill('撤权前尚未提交的理由');
 const priorCorrection=ok(await desk.get('reservations/'+secondOrder+'/invoice-note',{role:'frontdesk'}));
 assert.equal(priorCorrection.canCorrect,true);
 ownerPage.once('dialog',d=>d.accept());await staffRow.getByRole('button',{name:'撤销开票更正'}).click();
 await staffRow.getByText('未授权误标更正',{exact:true}).waitFor();
 await page.getByText('本店开票误标更正权限已撤销；当前理由已保留供复制，请重新核对。',{exact:true}).waitFor();
 const withoutPermission=ok(await desk.get('reservations/'+secondOrder+'/invoice-note',{role:'frontdesk'}));
 assert.equal(withoutPermission.revision,priorCorrection.revision);assert.equal(withoutPermission.canCorrect,false);
 assert.equal(await correctionReason.inputValue(),'撤权前尚未提交的理由');
 assert.equal(await correctionReason.isEnabled(),true,'revoked reason remains available for text selection/copy');
 assert.equal(await correctionReason.isEditable(),false);
 assert.equal(await page.getByRole('button',{name:'更正为未开票'}).isDisabled(),true);
 // Explicit reconfirmation refreshes within the same drawer; do not silently throw away the reason on re-grant.
 ownerPage.once('dialog',d=>d.accept());await staffRow.getByRole('button',{name:'授权开票更正'}).click();
 await staffRow.getByText('已授权误标更正',{exact:true}).waitFor();
 assert.equal(await correctionReason.inputValue(),'撤权前尚未提交的理由');
 page.once('dialog',d=>d.accept());await page.getByRole('button',{name:'重读最新开票记录',exact:true}).click();
 await eventual(async()=>await correctionReason.isEditable(),'explicit reread did not refresh the grant');
 assert.equal(await correctionReason.inputValue(),'','the confirmed discard only resets this editor');
 await correctionReason.fill('合成浏览器更正理由');page.once('dialog',d=>d.accept());
 let correctionOp;
 await withHeldPost(page,'**/invoice-note/correct','invoice.correct',()=>page.getByRole('button',{name:'更正为未开票'}).click(),async({op,body})=>{
  correctionOp=op;assert.equal(body.reason,'合成浏览器更正理由');
  const reason=page.getByLabel('误标更正理由',{exact:true});assert.equal(await reason.isDisabled(),true);
  assert.equal(await reason.inputValue(),'合成浏览器更正理由');
  assert.equal(await page.getByRole('button',{name:'更正为未开票'}).isDisabled(),true);
  assert.equal((await f.root.query('SELECT count(*)::int AS n FROM pms_app.order_invoice_notes WHERE reservation_id=$1 AND operation_id=$2',[secondOrder,op])).rows[0].n,1);
 });
 await page.getByText('已记录：未开票。').waitFor();
 assert.equal(ok(await desk.get('operations/'+correctionOp,{role:'frontdesk',command:'invoice.correct'})).result.revision,2);
 assert.equal(ok(await admin.get('reservations/'+secondOrder+'/invoice-note',{role:'admin'})).correctionReason,'合成浏览器更正理由');
 assert.ok(!(await page.evaluate(()=>JSON.stringify(localStorage))).includes('合成浏览器更正理由'));
 // Same signed-in employee, another browser tab, another order: its confirmed operation must not clear locally unsubmitted data.
 await page.getByLabel('发票抬头').fill('未提交的本单草稿');
 await page.getByLabel('开票状态').selectOption('issued');
 const tab=await page.context().newPage();observeErrors(tab);await tab.goto(s.api);await tab.getByTestId('c09-workbench').waitFor();
 await tab.getByTestId('c09-room-101').click();await tab.getByRole('button',{name:'开票记录',exact:true}).click();
 await tab.getByLabel('误标更正理由').fill('另一单独立更正');tab.once('dialog',d=>d.accept());
 const otherUpdate=page.waitForResponse(response=>response.request().method()==='GET'&&new URL(response.url()).pathname===ownProjection);
 await tab.getByRole('button',{name:'更正为未开票'}).click();await tab.getByText('已记录：未开票。').waitFor();
 await otherUpdate;
 await eventual(async()=>await page.getByRole('button',{name:'保存人工记录'}).isEnabled(),'unrelated receipt blocked this draft');
 assert.equal(await page.getByLabel('发票抬头').inputValue(),'未提交的本单草稿');
 assert.equal(await page.getByLabel('开票状态').inputValue(),'issued');
 await tab.close();
 // The same permission update must not clear or lock an ordinary registration draft.
 const ordinaryRevoke=page.waitForResponse(response=>response.request().method()==='GET'&&new URL(response.url()).pathname===ownProjection);
 ownerPage.once('dialog',d=>d.accept());await staffRow.getByRole('button',{name:'撤销开票更正'}).click();
 await staffRow.getByText('未授权误标更正',{exact:true}).waitFor();await ordinaryRevoke;
 await eventual(async()=>await page.getByRole('button',{name:'保存人工记录'}).isEnabled(),'correction-only grant locks ordinary entry');
 assert.equal(await page.getByLabel('发票抬头').inputValue(),'未提交的本单草稿');
 ownerPage.once('dialog',d=>d.accept());await staffRow.getByRole('button',{name:'授权开票更正'}).click();
 await staffRow.getByText('已授权误标更正',{exact:true}).waitFor();
 await page.getByRole('button',{name:'保存人工记录'}).click();await page.getByText('已开票，请勿重复索票。').waitFor();
 // Real committed correction whose response is lost by Chromium, then revoke before querying the original ID.
 let lostStatus,lostOp;
 const lostPattern='**/invoice-note/correct';
 await page.route(lostPattern,async route=>{
  try{lostOp=route.request().headers()['idempotency-key'];lostStatus=(await route.fetch()).status();}
  finally{await route.abort();}
 });
 await page.getByLabel('误标更正理由').fill('原号查回后立即显示');page.once('dialog',d=>d.accept());
 await page.getByRole('button',{name:'更正为未开票'}).click();
 await page.getByTestId('c09-pending').waitFor();await eventual(()=>lostStatus===200,'lost correction was not committed');
 assert.match(lostOp,/^[a-f0-9-]{36}$/);assert.match(await page.getByTestId('c09-pending').innerText(),new RegExp(lostOp));
 await page.unroute(lostPattern);
 await page.getByText('结果未确认，请按原操作号核对，不要重复办理。',{exact:true}).waitFor();
 ownerPage.once('dialog',d=>d.accept());await staffRow.getByRole('button',{name:'撤销开票更正'}).click();
 await staffRow.getByText('未授权误标更正',{exact:true}).waitFor();
 await page.getByRole('button',{name:'查原操作号',exact:true}).click();
 await page.getByText('已查回原操作成功回执。',{exact:true}).waitFor();
 await page.getByText('已记录：未开票。',{exact:true}).waitFor(); // no closing/reopening or forced reload
 assert.equal(await page.getByRole('button',{name:'更正为未开票'}).count(),0);
 assert.equal(ok(await desk.get('operations/'+lostOp,{role:'frontdesk',command:'invoice.correct'})).result.revision,4);
 assert.equal((await f.root.query('SELECT count(*)::int AS n FROM pms_app.order_invoice_notes WHERE reservation_id=$1 AND operation_id=$2',[secondOrder,lostOp])).rows[0].n,1);
 assert.deepEqual(pageErrors,[],'invoice workflow must not throw in any participating browser page');
 await ownerContext.close();
});
