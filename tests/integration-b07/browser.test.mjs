import test from 'node:test';
import assert from 'node:assert/strict';
import {full,ok,photo,signIn,choose,eventual,request,artifact,DAY} from './fixture.mjs';
test('real Chromium 1440/1024/390: same-shop live approval queue, explicit rejection, role separation and no money/date change',{timeout:180000},async t=>{
 const f=await full(t),[s]=f.stores;
 const manager=await f.client(f.secondApi,s.scope,s.manager);
 const widths=[1440,1024,390];for(const width of widths){
  const ctx=await f.browser.newContext({viewport:{width,height:850}}),page=await ctx.newPage();page.setDefaultTimeout(11000);
  try{await signIn(page,f.firstApi,s.owner);await choose(page,s,'店长');await page.getByTestId('b07-approvals-open').click();
   const panel=page.getByTestId('b07-approvals-panel');await panel.waitFor();
   await eventual(async()=>await page.getByTestId('b07-connection').innerText()==='已连接','steady notification connection');
   const r=await request(manager,'manager',{kind:'night-audit'});const row=panel.getByTestId('b07-approval-'+r.id);await row.waitFor();
   assert.match(await row.innerText(),/待|申请/);await row.getByTestId('b07-reject-'+r.id).click();
   await row.getByTestId('b07-confirm-decision').waitFor();await photo(page,'admin',width);
   const clicked=await Promise.all([page.waitForResponse(x=>x.request().method()==='POST'&&new URL(x.url()).pathname.endsWith('/'+r.id+'/reject')),row.getByTestId('b07-confirm-decision').click()]);
   assert.equal(clicked[0].status(),200);await eventual(async()=>/已拒绝/.test(await row.innerText()),'latest decision not shown');assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true,'unexpected horizontal scroll');
  }finally{await ctx.close();}
 }
 const hk='b07-room-staff';await f.employee(hk,[[s,'housekeeping']]);const x=await f.browser.newContext({viewport:{width:390,height:850}}),p=await x.newPage();
 try{await signIn(p,f.secondApi,hk);await choose(p,s,'客房');await eventual(async()=>(await p.getByTestId('b07-connection').innerText())==='已连接','room staff live');
  assert.equal(await p.getByTestId('b07-approvals-open').count(),0);assert.equal(await p.getByText('审批记录',{exact:true}).count(),0);await photo(p,'housekeeping',390);
 }finally{await x.close();}
 const state=ok(await s.admin.get('night-audit/preview'));assert.equal(state.businessDay,DAY);assert.equal(state.postedCents,0);
 await artifact('B07-UI',{widths,realChromium:f.browser.version(),threeRejected:3,untouchedNightAudit:true,housekeepingShowsApproval:false});
});
