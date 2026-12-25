import test from 'node:test';
import assert from 'node:assert/strict';
import {full,ok,audit,checkIn,DAY,photo,artifact,signIn,choose,eventual} from './fixture.mjs';
test('authorized users can open audited results at 1440/1024/390; frontdesk/housekeeping cannot see business metrics',{timeout:185000},async t=>{
 const f=await full(t),[s,two]=f.stores;
 await f.employee('synthetic-b06-ui-clean',[[s,'housekeeping']]);
 await checkIn(s.admin,await s.book(),s.room);await audit(s.admin);await audit(two.admin);
 const captures=[];
 for(const [role,name,title] of [['admin',s.owner,'店长'],['manager',s.manager,'值班经理'],['frontdesk',s.desk,'前台'],['housekeeping','synthetic-b06-ui-clean','客房']]){
  const ctx=await f.browser.newContext(),page=await ctx.newPage(),errors=[];
  page.setDefaultTimeout(9000);page.on('pageerror',e=>errors.push(e.message));try{
   await signIn(page,s.api,name);await choose(page,s,title);
   const trigger=page.getByTestId('b06-open'),allowed=role==='admin'||role==='manager';
   if(allowed){
    await trigger.click();await page.getByTestId('b06-report').waitFor();
    await page.getByTestId('b06-from').fill(DAY);await page.getByTestId('b06-to').fill(DAY);
    if(role==='admin')await page.getByTestId('b06-scope').selectOption('group');
    const path=role==='admin'?'/me/reports/operating':'/properties/'+s.scope.propertyId+'/reports/operating';
    const exactQuery=x=>{const u=new URL(x.url());return x.request().method()==='GET'&&u.pathname==='/api/saas/v1'+path&&u.searchParams.get('from')===DAY&&u.searchParams.get('to')===DAY&&u.searchParams.get('role')===role;};
    const count=role==='admin'?2:1;
    // Scope selection can auto-query. First wait for that result so the explicit
    // refresh below observes its own request, not the preceding scope change.
    await page.getByTestId('b06-result').getByText(new RegExp(count+' 家门店')).waitFor();
    const [r]=await Promise.all([page.waitForResponse(exactQuery),page.getByTestId('b06-query').click()]);
    assert.equal(r.status(),200);
    await eventual(async()=>/120\.50/.test(await page.getByTestId('b06-total').innerText()),'employee could not see the actual archived total');
    assert.match(await page.getByTestId('b06-result').innerText(),new RegExp(count+' 家门店'));
    // Chromium may discard a prior auto-query's CDP response body. Verify the
    // same immutable report via the logged-in context's own read: no CDP body
    // lifetime dependency and no different account, scope, date or write.
    const read=await ctx.request.get(r.url());
    try{assert.equal(read.status(),200);const v=await read.json();assert.equal(v.totals.roomRevenueCents,12050);assert.equal(v.stores.length,count);}
    finally{await read.dispose();}
   }else{assert.equal(await trigger.count(),0);assert.equal(await page.getByTestId('b06-report').count(),0);}
   for(const width of [1440,1024,390]){
    await page.setViewportSize({width,height:860});
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1),false,role+' overflow at '+width);
    if(allowed){await page.getByTestId('b06-query').click({trial:true});assert.ok(await page.getByTestId('b06-total').isVisible());}
    else assert.doesNotMatch(await page.getByTestId('c09-workbench').innerText(),/RevPAR|每间可售房收益|经营汇总/);
    await photo(page,role,width);captures.push([role,width]);
   }
   if(role==='admin'){
    await page.getByTestId('b06-channel-open').click();
    await page.getByTestId('b06-actual-open').click();
    const form=page.getByRole('dialog',{name:'登记平台回款'});
    for(const [field,value] of [['渠道代码','SYNTH'],['平台原单号','ORIGINAL-017'],['订单离店日',DAY],['平台回款凭据号','STMT-001'],['实际回款（元）','0.01'],['平台回款日',DAY]])await form.getByLabel(field,{exact:true}).fill(value);
    assert.equal(await form.getByRole('button',{name:'确认登记'}).isEnabled(),false);
    await form.getByRole('checkbox').check();
    const [posted]=await Promise.all([page.waitForResponse(r=>r.request().method()==='POST'&&r.url().endsWith('/reports/channel/actual')),form.getByRole('button',{name:'确认登记'}).click()]);
    assert.equal(posted.status(),200);await form.waitFor({state:'hidden'});
    const result=page.getByTestId('b06-channel').getByRole('row').filter({hasText:'ORIGINAL-017'});
    await result.waitFor();assert.match(await result.innerText(),/平台有单，本店无原单/);assert.match(await result.innerText(),/0\.01/);
   }
   assert.deepEqual(errors,[]);
  }finally{await ctx.close();}
 }
 await artifact('B06-three-widths',{captures,rolesWithMetrics:['admin','manager'],synthetic:true});
});
