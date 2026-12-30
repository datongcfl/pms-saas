import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {seed,ok,stopWorker,noWrite,injected,browserDesk,signIn,choose,eventual} from '../integration-b02/helpers.mjs';
import {nodeProcess,migrations} from '../helpers/process.mjs';
// The real API commits with its real operation ID; hold only the browser-facing response.
// The request is never fabricated or replayed by the fixture.
async function withHeldPost(page,pattern,command,submit,whileHeld,{dropResponse=false}={}){
 let release,resolveCapture,timer,posts=0;
 const gate=new Promise(resolve=>{release=resolve;});
 const captured=new Promise(resolve=>{resolveCapture=resolve;});
 const handlers=[],errors=[];
 const handler=route=>{
  // Complete every invocation before removing interception. Playwright's
  // default unroute() does not wait for an active asynchronous callback.
  const operation=(async()=>{
   try{
    if(route.request().method()!=='POST'){await route.continue();return;}
    assert.equal(++posts,1,'expected exactly one browser POST');
    const response=await route.fetch();
    resolveCapture({response,op:route.request().headers()['idempotency-key'],body:route.request().postDataJSON()});
    await gate;
    if(dropResponse)await route.abort();else await route.fulfill({response});
   }catch(error){
    // Forward errors to the owning test, rather than throw an unhandled
    // rejection from Playwright's event callback. Finish the route if possible.
    errors.push(error);resolveCapture({error});
    try{await route.abort();}catch(cleanup){errors.push(cleanup);}
   }
  })();
  handlers.push(operation);return operation;
 };
 await page.route(pattern,handler);
 try{
  await submit();
  const {response,op,body,error}=await Promise.race([captured,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('invoice POST was not captured')),8000);})]);
  if(error)throw error;
  assert.equal(response.status(),200);
  assert.match(op,/^[0-9a-f-]{36}$/i);
  const pending=await page.evaluate(op=>Object.keys(localStorage).filter(k=>k.startsWith('pms.c09.pending.v1.')).map(k=>JSON.parse(localStorage.getItem(k))).find(v=>v.id===op),op);
  assert.deepEqual(pending,{id:op,command},'the original operation ID must remain recoverable while response is held');
  await whileHeld({op,body,response});
 }catch(error){errors.push(error);}
 finally{
  clearTimeout(timer);release();
  let finished=0;
  for(;finished<handlers.length;finished++)await handlers[finished];
  try{await page.unroute(pattern,handler);}catch(error){errors.push(error);}
  for(;finished<handlers.length;finished++)await handlers[finished];
 }
 const failures=[...new Set(errors)];
 if(failures.length===1)throw failures[0];
 if(failures.length>1)throw new AggregateError(failures,'invoice browser operation or interception cleanup failed');
}

// Deterministic fixture-only counterexample: unregistering the route before
// its deferred browser completion resolves would invalidate the interception.
// Also prove errors reach node:test, not the browser event emitter.
test('invoice fixture waits for route completion before removal and propagates errors',async()=>{
 for(const mode of ['fulfill','drop','failure']){
  const command='invoice.correct',op='00000000-0000-4000-8000-000000000001';
  let registered,routeFinished=false,removed=false,fetches=0,aborts=0,fulfilled=0;
  const expected=new Error('synthetic route response failure');
  const page={
   route:async(_pattern,handler)=>{registered=handler;},
   unroute:async(_pattern,handler)=>{assert.equal(handler,registered);assert.equal(routeFinished,true,'route removed before response was finished');removed=true;},
   evaluate:async()=>({id:op,command}),
  };
  const finish=async()=>{await new Promise(setImmediate);assert.equal(removed,false,'interception removed while handling response');routeFinished=true;};
  const route={
   request:()=>({method:()=> 'POST',headers:()=>({'idempotency-key':op}),postDataJSON:()=>({reason:'synthetic'})}),
   fetch:async()=>{fetches++;return {status:()=>200};},
   fulfill:async()=>{fulfilled++;if(mode==='failure'){await new Promise(setImmediate);throw expected;}await finish();},
   abort:async()=>{aborts++;await finish();},
  };
  const run=withHeldPost(page,'**/invoice-note/correct',command,async()=>{void registered(route);},
   async({op:captured})=>{assert.equal(captured,op);assert.equal(routeFinished,false);},{dropResponse:mode==='drop'});
  if(mode==='failure')await assert.rejects(run,{message:expected.message});else await run;
  assert.equal(fetches,1);assert.equal(fulfilled,mode==='drop'?0:1);assert.equal(aborts,mode==='fulfill'?0:1);assert.equal(removed,true);
 }
});

// Keep each matcher installed until its response and active callbacks are
// complete. Playwright's {times:1} removes the matcher *before* executing the
// callback. With two held requests, completing either can disable interception
// while the other is still paused; it is not safe to fulfill that route later.
function holdGet(page,match){
 const waiting=Promise.withResolvers(),release=Promise.withResolvers();
 void waiting.promise.catch(()=>{});
 const handlers=[],errors=[];
 let finishing;
 const handler=route=>{
  const operation=(async()=>{
   try{
    if(finishing||route.request().method()!=='GET'){await route.continue();return;}
    // Every matching GET while paused gets its real response and waits for
    // the same gate; a second refresh cannot bypass the pending-read check.
    const response=await route.fetch();
    waiting.resolve(response);await release.promise;await route.fulfill({response});
   }catch(error){
    errors.push(error);waiting.reject(error);
    try{await route.abort();}catch(cleanup){errors.push(cleanup);}
   }
  })();handlers.push(operation);return operation;
 };
 return {
  install:()=>page.route(match,handler),
  wait:async()=>{let timer;try{return await Promise.race([waiting.promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('expected projection GET')),8000);})]);}finally{clearTimeout(timer);}},
  finish:()=>finishing??=(async()=>{
   release.resolve();
   let complete=0;
   for(;complete<handlers.length;complete++)await handlers[complete];
   try{await page.unroute(match,handler);}catch(error){errors.push(error);}
   for(;complete<handlers.length;complete++)await handlers[complete];
   const failures=[...new Set(errors)];
   if(failures.length===1)throw failures[0];
   if(failures.length>1)throw new AggregateError(failures,'projection GET or interception cleanup failed');
  })(),
 };
}

test('paired GET fixture keeps both matchers until their real responses complete',async()=>{
 const matchers=new Map(),pending=new Set(),response={status:()=>200};
 const page={
  route:async(match,handler,options)=>{assert.equal(options?.times,undefined,'one-shot matcher can disable a held route');matchers.set(match,handler);},
  unroute:async(match,handler)=>{
   assert.equal(matchers.get(match),handler);assert.equal(pending.has(match),false,'unregistered a paused response');
   matchers.delete(match);
   if(pending.size)assert.ok(matchers.size,'disabled interception with outstanding routes');
  },
 };
 const trigger=(match,{failure}={})=>{
  pending.add(match);
  return matchers.get(match)({
   request:()=>({method:()=> 'GET'}),
   fetch:async()=>response,
   fulfill:async()=>{await new Promise(setImmediate);assert.ok(matchers.has(match));if(failure)throw failure;pending.delete(match);},
   abort:async()=>{pending.delete(match);},
  });
 };
 const invoice=holdGet(page,'invoice'),order=holdGet(page,'order');
 await invoice.install();await order.install();
 const invoiceJob=trigger('invoice'),orderJob=trigger('order');
 assert.equal(await invoice.wait(),response);assert.equal(await order.wait(),response);
 await invoice.finish();await invoiceJob;
 assert.deepEqual([...pending],['order']);assert.ok(matchers.has('order'));
 await order.finish();await orderJob;
 assert.equal(pending.size,0);assert.equal(matchers.size,0);
 const broken=holdGet(page,'broken'),failure=new Error('synthetic GET completion failure');
 await broken.install();const job=trigger('broken',{failure});assert.equal(await broken.wait(),response);
 await assert.rejects(broken.finish(),{message:failure.message});await job;
 assert.equal(pending.size,0);assert.equal(matchers.size,0);
});

// Read the real browser request through route.fetch(), whose APIResponse owns
// its body independently of Chromium's Network.getResponseBody cache. The
// actual response is still delivered to the original browser request.
async function assertInitialInvoiceProjection(page,match,open,expected){
 const read=holdGet(page,match);
 await read.install();
 try{
  await open();
  const response=await read.wait();
  assert.equal(response.status(),200,'original order invoice GET status');
  assert.deepEqual(await response.json(),expected,'unrecorded original order projection');
 }finally{await read.finish();}
}

test('initial invoice projection verifies the fetched body before delivering the response',async()=>{
 const expected={revision:0,status:null};
 for(const [status,body,pass] of [[200,expected,true],[200,{revision:1,status:'issued'},false],[503,expected,false]]){
  let handler,requestComplete=false,fetches=0,bodyReads=0,fulfills=0,removed=false;
  const response={status:()=>status,json:async()=>{
   assert.equal(requestComplete,false,'real body must be captured before browser completion');
   bodyReads++;return body;
  }};
  const page={
   route:async(_match,callback)=>{handler=callback;},
   unroute:async(_match,callback)=>{assert.equal(callback,handler);assert.equal(requestComplete,true);removed=true;},
   waitForResponse:async()=>{throw Error('browser Network.getResponseBody is unavailable');},
  };
  const open=async()=>{void handler({
   request:()=>({method:()=> 'GET'}),
   fetch:async()=>{fetches++;return response;},
   fulfill:async options=>{assert.equal(options.response,response,'browser must get the actual fetched response');fulfills++;requestComplete=true;},
  });};
  const read=assertInitialInvoiceProjection(page,'invoice',open,expected);
  if(pass)await read;else await assert.rejects(read,{name:'AssertionError'});
  assert.equal(fetches,1);assert.equal(bodyReads,status===200?1:0);assert.equal(fulfills,1);assert.ok(removed);
 }
});

async function assertStableInvoiceLabel(page,label,role='textbox'){
 const control=page.getByLabel(label,{exact:true});
 assert.equal(await page.getByRole(role,{name:label,exact:true}).count(),1,'unique accessible control: '+label);
 // Native label keeps the visible caption; explicit accessible name must
 // identify the field independently of filled textarea/selected option text.
 assert.deepEqual(await control.evaluate(el=>({aria:el.getAttribute('aria-label'),
  captions:Array.from(el.labels??[],l=>Array.from(l.childNodes).filter(n=>n.nodeType===Node.TEXT_NODE).map(n=>n.textContent).join('').trim())})),{aria:label,captions:[label]});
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
  await assertInitialInvoiceProjection(page,url=>url.pathname===ownProjection,
   ()=>page.getByRole('button',{name:'开票记录',exact:true}).click(),unrecorded);
  await page.getByRole('region',{name:'原单开票记录'}).getByText('尚未记录，不能据此判断是否已开票。',{exact:true}).waitFor();
 }catch(e){t.diagnostic('Initial invoice browser error classes: '+(pageErrors.join(',')||'none'));throw e;}
 assert.deepEqual(pageErrors,[],'no error rendering original-order invoice component');
 await page.getByLabel('发票抬头',{exact:true}).fill('合成 UI 抬头');await page.getByLabel('税号',{exact:true}).fill('UI-TEST-TAX');await page.getByLabel('开票备注',{exact:true}).fill('合成 UI 备注');await page.getByLabel('开票状态',{exact:true}).selectOption('issued');
 let recordOp;
 await withHeldPost(page,'**/invoice-note','invoice.record',()=>page.getByRole('button',{name:'保存人工记录'}).click(),async({op,body})=>{
  recordOp=op;assert.equal(body.title,'合成 UI 抬头');assert.equal(body.taxNumber,'UI-TEST-TAX');assert.equal(body.note,'合成 UI 备注');assert.equal(body.status,'issued');
  for(const [label,value] of [['发票抬头','合成 UI 抬头'],['税号','UI-TEST-TAX'],['开票备注','合成 UI 备注'],['开票状态','issued']]){
    await assertStableInvoiceLabel(page,label,label==='开票状态'?'combobox':'textbox');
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
 // A current-scope projection notification may arrive while an authorized
 // employee types. Hold the verified real GET, not the decision or the POST.
 // Never disable/blur the local draft; never submit before validation returns.
 await page.bringToFront();
 await page.locator('section[aria-label="原单办理"][aria-busy="false"]').waitFor();
 await page.getByRole('region',{name:'原单开票记录'}).getByText('正在核对开票记录…',{exact:true}).waitFor({state:'hidden'});
 await correctionReason.fill('合成浏览器');
 await correctionReason.focus();
 assert.equal(await correctionReason.evaluate(e=>document.activeElement===e),true,'precondition: focused invoice draft');
 const originalDraft=await correctionReason.elementHandle();
 // This notification independently reloads both the invoice and original-order
 // projections. Hold both, to catch an inert ancestor around an editable input.
 const scopeKey=[s.deskId,s.scope.tenantId,s.scope.propertyId].join('.');
 const invoiceRead=holdGet(page,url=>url.pathname===ownProjection);
 const orderRead=holdGet(page,url=>url.pathname===ownProjection.replace(/\/invoice-note$/,''));
 await invoiceRead.install();await orderRead.install();
 try{
  await page.evaluate(detail=>window.dispatchEvent(new CustomEvent('pms:c09:committed',{detail})),scopeKey);
  const [held,orderHeld]=await Promise.all([invoiceRead.wait(),orderRead.wait()]);
  assert.equal(held.status(),200);assert.equal((await held.json()).canCorrect,true);assert.equal(orderHeld.status(),200);
  const region=page.locator('section[aria-label="原单开票记录"]');
  await region.getByText('正在核对开票记录…',{exact:true}).waitFor();
  const currentDraft=await correctionReason.elementHandle();
  assert.equal(await originalDraft.evaluate((e,current)=>e===current,currentDraft),true,'background check must keep same draft node');
  assert.equal(await correctionReason.isEditable(),true,'background check must not disable local draft input');
  assert.equal(await correctionReason.evaluate(e=>document.activeElement===e),true,'background check must not blur the active draft');
  await correctionReason.press('End');await correctionReason.pressSequentially('X');
  assert.equal(await correctionReason.inputValue(),'合成浏览器X');
  assert.equal(await region.getByRole('button',{name:'更正为未开票'}).isDisabled(),true,'unverified correction must not submit');
  await invoiceRead.finish();
  await region.getByText('正在核对开票记录…',{exact:true}).waitFor({state:'hidden'});
  assert.equal(await page.locator('section[aria-label="原单办理"]').getAttribute('aria-busy'),'true');
  assert.equal(await region.getByRole('button',{name:'更正为未开票'}).isDisabled(),true,'unchecked original order alone still gates writes');
 }finally{await Promise.all([invoiceRead.finish(),orderRead.finish()]);}
 await correctionReason.fill('合成浏览器更正理由');page.once('dialog',d=>d.accept());
 let correctionOp;
 await withHeldPost(page,'**/invoice-note/correct','invoice.correct',()=>page.getByRole('button',{name:'更正为未开票'}).click(),async({op,body})=>{
  correctionOp=op;assert.equal(body.reason,'合成浏览器更正理由');
  await assertStableInvoiceLabel(page,'误标更正理由');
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
 await page.getByLabel('发票抬头',{exact:true}).fill('未提交的本单草稿');
 await page.getByLabel('开票状态',{exact:true}).selectOption('issued');
 const tab=await page.context().newPage();observeErrors(tab);await tab.goto(s.api);await tab.getByTestId('c09-workbench').waitFor();
 await tab.getByTestId('c09-room-101').click();await tab.getByRole('button',{name:'开票记录',exact:true}).click();
 await tab.getByLabel('误标更正理由',{exact:true}).fill('另一单独立更正');tab.once('dialog',d=>d.accept());
 const otherUpdate=page.waitForResponse(response=>response.request().method()==='GET'&&new URL(response.url()).pathname===ownProjection);
 await tab.getByRole('button',{name:'更正为未开票'}).click();await tab.getByText('已记录：未开票。').waitFor();
 await otherUpdate;
 await eventual(async()=>await page.getByRole('button',{name:'保存人工记录'}).isEnabled(),'unrelated receipt blocked this draft');
 assert.equal(await page.getByLabel('发票抬头',{exact:true}).inputValue(),'未提交的本单草稿');
 assert.equal(await page.getByLabel('开票状态',{exact:true}).inputValue(),'issued');
 await tab.close();
 // The same permission update must not clear or lock an ordinary registration draft.
 const ordinaryRevoke=page.waitForResponse(response=>response.request().method()==='GET'&&new URL(response.url()).pathname===ownProjection);
 ownerPage.once('dialog',d=>d.accept());await staffRow.getByRole('button',{name:'撤销开票更正'}).click();
 await staffRow.getByText('未授权误标更正',{exact:true}).waitFor();await ordinaryRevoke;
 await eventual(async()=>await page.getByRole('button',{name:'保存人工记录'}).isEnabled(),'correction-only grant locks ordinary entry');
 assert.equal(await page.getByLabel('发票抬头',{exact:true}).inputValue(),'未提交的本单草稿');
 ownerPage.once('dialog',d=>d.accept());await staffRow.getByRole('button',{name:'授权开票更正'}).click();
 await staffRow.getByText('已授权误标更正',{exact:true}).waitFor();
 await page.getByRole('button',{name:'保存人工记录'}).click();await page.getByText('已开票，请勿重复索票。').waitFor();
 // Real committed correction whose response is lost by Chromium, then revoke before querying the original ID.
 let lostOp;
 await withHeldPost(page,'**/invoice-note/correct','invoice.correct',async()=>{
  await page.getByLabel('误标更正理由',{exact:true}).fill('原号查回后立即显示');page.once('dialog',d=>d.accept());
  await page.getByRole('button',{name:'更正为未开票'}).click();
 },async({op,response})=>{
  lostOp=op;assert.equal(response.status(),200,'lost correction was not committed');
  await page.getByTestId('c09-pending').waitFor();
  assert.match(lostOp,/^[a-f0-9-]{36}$/);assert.match(await page.getByTestId('c09-pending').innerText(),new RegExp(lostOp));
 },{dropResponse:true});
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
