import assert from 'node:assert/strict';
import test from 'node:test';
import {full,eventual,ok} from '../integration-b08/fixture.mjs';
import {signIn,choose,checkIn} from '../integration-b02/helpers.mjs';

const kpiId='c10-owner-kpi';
const metrics=async(page)=>page.getByTestId(kpiId).locator('.c09-kpi-value strong').allTextContents();
async function expectMetrics(page,expected,label){
  await eventual(async()=>JSON.stringify(await metrics(page))===JSON.stringify(expected),label);
  assert.deepEqual(await metrics(page),expected);
}

// Exactly one authorized, already successful GET is held beyond a legitimate
// scope change, as in the existing 2B-2 session matrix. The old body is real.
async function holdOldOverview(page){
  await page.addInitScript(()=>{
    const original=window.fetch.bind(window);let trap=null;
    window.kpiArm=path=>{
      let release;const gate=new Promise(r=>{release=r;});
      trap={path,gate,release,took:false,captured:false};
    };
    window.kpiCaptured=()=>trap?.captured===true;
    window.kpiRelease=()=>trap?.release();
    window.fetch=async(input,init)=>{
      const url=new URL(typeof input==='string'?input:input.url,location.href),local=trap;
      if(local&&!local.took&&url.pathname.endsWith(local.path)){
        local.took=true;
        const response=await original(input,{...init,signal:undefined});
        local.captured=response.ok;
        await local.gate;
        return response;
      }
      return original(input,init);
    };
  });
}
async function releaseAndInspect(page,expected){
  return page.evaluate(async expected=>{
    let leaked=false;
    const inspect=()=>{
      const panel=document.querySelector('[data-testid="c10-owner-kpi"]');
      const values=[...panel?.querySelectorAll('.c09-kpi-value strong')??[]].map(e=>e.textContent);
      if(JSON.stringify(values)!==JSON.stringify(expected))leaked=true;
    };
    const observer=new MutationObserver(inspect);
    observer.observe(document.body,{childList:true,subtree:true,characterData:true});
    window.kpiRelease();
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
    inspect();observer.disconnect();
    return leaked;
  },expected);
}

test('B10 owner/manager counts follow real external-desk check-in and checkout; stale store/role reads never replace current KPI',{timeout:300000},async t=>{
  const f=await full(t),[one,two]=f.stores;
  await two.makeRoom('202');await two.makeRoom('203');
  const name='b10-kpi-dual';
  await f.employee(name,[[one,'manager'],[one,'frontdesk'],[two,'manager']]);
  const clerk=await f.client(f.firstApi,one.scope,one.desk);
  const page=await f.browser.newPage({viewport:{width:1440,height:900}});
  const requests=[];
  page.on('request',r=>{
    const url=new URL(r.url());if(url.pathname.endsWith('/shifts/overview'))requests.push({path:url.pathname,role:url.searchParams.get('role'),summary:url.searchParams.get('summary')});
  });
  try{
    await holdOldOverview(page);
    // Fail only summary reads until the error is visible, including a possible
    // initial realtime refresh; room state remains real and counts unknown.
    const summaryFailure='**/shifts/overview?**';
    await page.route(summaryFailure,route=>route.fulfill({status:503,contentType:'application/json',body:'{"code":"REQUEST_TIMEOUT"}'}));
    await signIn(page,f.secondApi,name);await choose(page,one,'前台');
    await page.getByLabel('切换岗位').selectOption('manager');
    await page.getByText(one.label+' · 值班经理',{exact:true}).waitFor();
    await page.getByTestId(kpiId).getByRole('alert').waitFor();
    assert.deepEqual(await metrics(page),['0 / 1','1 / 0','—','—','—']);
    await eventual(async()=>await page.getByTestId('b07-connection').innerText()==='已连接','owner SSE not live');
    await page.unroute(summaryFailure);
    await page.getByTestId(kpiId).getByRole('button',{name:'重试'}).click();
    await expectMetrics(page,['0 / 1','1 / 0','0','0','0'],'initial real KPI');
    await eventual(async()=>await page.getByTestId('b07-connection').innerText()==='已连接','owner SSE not live');
    const reservation=ok(await clerk.post('reservations',{kind:'overnight',begin:one.day,end:'2027-04-12',channel:'FIXTURE',roomId:one.room,roomTypeId:one.type})).id;
    await checkIn(clerk,reservation,one.room);
    await expectMetrics(page,['1 / 1','0 / 0','1','0','1'],'live owner KPI did not follow desk check-in');
    const quote=ok(await clerk.get('reservations/'+reservation+'/checkout-preview',{role:'frontdesk'}));
    ok(await clerk.post('reservations/'+reservation+'/check-out',{role:'frontdesk',quoteVersion:quote.quoteVersion,earlyCheckoutFeeCents:0}));
    await expectMetrics(page,['0 / 1','0 / 1','1','1','0'],'live owner KPI did not follow desk checkout');
    assert.ok(requests.length>=3);
    assert.ok(requests.every(r=>r.summary==='1'&&r.role==='manager'),'owner must use bounded count-only endpoint');

    await page.evaluate(path=>window.kpiArm(path),'/properties/'+one.scope.propertyId+'/shifts/overview');
    await one.makeRoom('102');
    await eventual(()=>page.evaluate(()=>window.kpiCaptured()),'old successful summary not captured');
    await choose(page,two,'值班经理');
    const other=['0 / 3','3 / 0','0','0','0'];
    await expectMetrics(page,other,'second store counts');
    assert.equal(await releaseAndInspect(page,other),false,'late first store overview changed current KPI');

    await choose(page,one,'前台');
    await page.getByLabel('切换岗位').selectOption('manager');
    await page.getByText(one.label+' · 值班经理',{exact:true}).waitFor();
    await expectMetrics(page,['0 / 2','1 / 1','1','1','0'],'return to first store counts');
    await eventual(async()=>await page.getByTestId('b07-connection').innerText()==='已连接','role-switch SSE not live');
    await page.evaluate(path=>window.kpiArm(path),'/properties/'+one.scope.propertyId+'/shifts/overview');
    await one.makeRoom('103');
    await eventual(()=>page.evaluate(()=>window.kpiCaptured()),'old manager summary not captured');
    await page.getByLabel('切换岗位').selectOption('frontdesk');
    await page.getByText(one.label+' · 前台',{exact:true}).waitFor();
    assert.equal(await page.getByTestId(kpiId).count(),0);
    assert.equal(await releaseAndInspect(page,[]),false,'old manager overview leaked after changing role');
    assert.ok(requests.every(r=>r.role==='manager'),'frontdesk must not issue owner summary requests');
  }finally{
    await page.evaluate(()=>window.kpiRelease?.()).catch(()=>{});
    await page.close();
    await clerk.page.close();
  }
});
