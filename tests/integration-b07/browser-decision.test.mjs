// Real workstation actions, ported from the front-end author's acceptance probe.
import test from 'node:test';
import assert from 'node:assert/strict';
import {full,DAY,NIGHT2,choose,signIn,eventual,ok,artifact} from './fixture.mjs';
import {DEPARTURE} from '../integration-b02/helpers.mjs';
test('two real reception desks submit and approve both kinds; interrupted successful approval uses original operation and authorized payment limits', {timeout:180000},async t=>{
  const f=await full(t),[a]=f.stores,errors=[],visits=[],contexts=[],trace=[];
  async function person(origin,name,title){
    const ctx=await f.browser.newContext({viewport:{width:1440,height:920}});contexts.push(ctx);
    const p=await ctx.newPage();p.on('pageerror',e=>errors.push(e.message));p.setDefaultTimeout(12000);
    p.on('request',r=>visits.push([name,r.method(),new URL(r.url()).pathname]));
    const stage=url=>{const p=new URL(url).pathname;return p.endsWith('/approvals')?'approval-list':p.endsWith('/approve')?'approval-decision':p.endsWith('/realtime/tickets')?'live-ticket':p.endsWith('/realtime/stream')?'live-stream':p.endsWith('/workbench')?'board':null;};
    p.on('response',r=>{const kind=stage(r.url());if(kind)trace.push({actor:name,kind,method:r.request().method(),status:r.status()});});
    p.on('requestfailed',r=>{const kind=stage(r.url());if(kind)trace.push({actor:name,kind,method:r.method(),failed:true});});
    await signIn(p,origin,name);await choose(p,a,title);await eventual(async()=>await p.getByTestId('b07-connection').innerText()==='已连接','SSE not live');return p;
  }
  try{
  const requester=await person(f.firstApi,a.manager,'值班经理'),judge=await person(f.secondApi,a.owner,'店长');
  const appId=await (async()=>{
    await judge.getByTestId('b07-approvals-open').click();await judge.getByText('暂无申请。',{exact:true}).waitFor();
    await requester.getByRole('button',{name:'夜审 / 日核对'}).click();await requester.getByTestId('b07-request-audit').click();
    const [result]=await Promise.all([requester.waitForResponse(r=>r.request().method()==='POST'&&r.url().endsWith('/approvals')),requester.getByTestId('b07-confirm-request').click()]);
    const bundle=await result.json();assert.ok([200,201].includes(result.status()),JSON.stringify(bundle));
    await requester.getByTestId('b07-feedback').getByText(/申请已提交，尚未执行业务/).waitFor();
    assert.match(await requester.getByTestId('c09-day').textContent(),new RegExp(DAY));
    const rec=ok(await a.admin.get('approvals',{role:'admin'})).approvals;assert.equal(rec.length,1);return rec[0].id;
  })();
  const row=judge.getByTestId('b07-approval-'+appId);await row.waitFor();assert.match(await row.innerText(),/待审批/);
  await requester.getByRole('button',{name:'关闭操作',exact:true}).click();
  await requester.getByTestId('b07-approvals-open').click();await requester.getByTestId('b07-approval-'+appId).waitFor();
  assert.equal(await requester.getByTestId('b07-approve-'+appId).count(),0);
  let opId;let posted;
  await judge.route('**/approvals/'+appId+'/approve',async route=>{opId=route.request().headers()['idempotency-key'];posted=(await route.fetch()).status();await route.abort();},{times:1});
  await judge.getByTestId('b07-approve-'+appId).click();await judge.getByTestId('b07-confirm-decision').click();
  await judge.getByTestId('c09-pending').waitFor();await eventual(()=>posted===200,'submission not committed');
  await judge.getByRole('button',{name:'查原操作号'}).click();await judge.getByText('已查回原操作成功回执。',{exact:true}).waitFor();
  await eventual(async()=> (await requester.getByTestId('b07-approval-'+appId).innerText()).includes('已批准并执行'),'requester missed other API decision');
  await eventual(async()=>(await judge.getByTestId('c09-day').textContent()).includes(NIGHT2),'approved audit did not refresh board');
  assert.equal(visits.filter(v=>v[1]==='POST'&&v[2].endsWith('/'+appId+'/approve')).length,1);
  assert.ok(visits.some(v=>v[2].endsWith('/operations/'+opId)));
  assert.equal(visits.filter(v=>v[2].endsWith('/history')).length,0);
  await judge.getByRole('button',{name:'关闭操作',exact:true}).click();
  await judge.context().setOffline(true);await judge.getByTestId('b07-connection').getByText('离线',{exact:true}).waitFor();
  await judge.context().setOffline(false);await judge.getByTestId('b07-connection').getByText('已连接',{exact:true}).waitFor();
  // Independent actor requests an above-limit price change from the actual room.
  const rid=await a.book(a.room,NIGHT2,DEPARTURE,'B07-01');const clerk=await person(f.firstApi,a.desk,'前台');
  // Open the reviewer list before the new application exists. Its new row
  // must arrive on actual SSE refresh, not an initial read ahead of the event.
  await judge.getByTestId('b07-approvals-open').click();
  await eventual(async()=> (await judge.getByTestId('b07-approval-'+appId).innerText()).includes('已批准并执行'),'reviewer initial approvals list not settled');
  await clerk.getByTestId('c09-room-101').click();await clerk.getByTestId('b01-price-adjust-open').click();
  await clerk.getByLabel('差额（元）').fill('0.01');assert.equal(await clerk.getByRole('button',{name:'确认改价',exact:true}).isEnabled(),false);
  await clerk.getByTestId('b07-request-price').click();await clerk.getByTestId('b07-confirm-request').click();
  await clerk.getByTestId('b07-feedback').getByText(/申请已提交/).waitFor();
  clerk.once('dialog',async dlg=>{await dlg.accept();});
  await clerk.getByRole('button',{name:'关闭操作',exact:true}).click();await clerk.getByTestId('b07-approvals-open').click();
  const price= (ok(await a.admin.get('approvals',{role:'admin'})).approvals).find(x=>x.reservationId===rid);
  assert.ok(price);assert.equal(price.status,'pending');assert.equal(price.deltaCents,1);
  await clerk.getByTestId('b07-approval-'+price.id).waitFor();assert.equal(await clerk.getByTestId('b07-approval-'+appId).count(),0);
  let priceDecision;
  try {
    const pending=judge.getByTestId('b07-approval-'+price.id);
    await pending.waitFor();assert.match(await pending.innerText(),/待审批/);
    await judge.getByTestId('b07-approve-'+price.id).click();
    [priceDecision]=await Promise.all([
      judge.waitForResponse(r=>r.request().method()==='POST'&&new URL(r.url()).pathname.endsWith('/approvals/'+price.id+'/approve')),
      judge.getByTestId('b07-confirm-decision').click(),
    ]);
    const decisionBody=await priceDecision.json();
    assert.equal(priceDecision.status(),200,'price approval POST '+priceDecision.status()+' '+(decisionBody.code??''));
    assert.equal(decisionBody.approvalId,price.id);assert.equal(decisionBody.status,'approved');
    await eventual(async()=>(await clerk.getByTestId('b07-approval-'+price.id).innerText()).includes('已批准并执行'),'clerk did not receive own approved price');
  }catch(error) {
    const dbStatus=await f.root.query('SELECT status FROM pms_app.approvals WHERE id=$1',[price.id]).then(r=>r.rows[0]?.status??null).catch(()=>null);
    const connection=await clerk.evaluate(()=>document.querySelector('[data-testid="b07-connection"]')?.textContent??null).catch(()=>null);
    t.diagnostic('price approval path not confirmed: '+JSON.stringify({approvalId:price.id,httpStatus:priceDecision?.status()??null,dbStatus,connection,recent:trace.slice(-30)}));
    throw error;
  }
  assert.equal(ok(await a.admin.get('reservations/'+rid+'/price-adjustments',{role:'admin'})).currentTotalCents,price.beforeCents+1);

  assert.deepEqual(errors,[]);
  await artifact('B07-ui-decisions',{postedApprovalRequests:2,appliedAudit:1,appliedPriceCents:1,disconnectedDecisionRecoveredBySameId:true,noHistoryFetch:true});
  }finally{for(const c of contexts)await c.close();}
});
