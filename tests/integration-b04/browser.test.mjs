import test from 'node:test';
import assert from 'node:assert/strict';
import {seed,charge,uri,signIn,choose,matches,ok,DAY,audit,checkIn,screenshot,artifact} from './fixture.mjs';

test('C09 real browser: record vs receive, admin-only adjustment reasons, three widths, housekeeping cannot read or render a charge',{timeout:180000},async t=>{
 const f=await seed(t),s=f.stores[0],id=await s.book();await checkIn(s.admin,id,s.room);
 const cleaner='b04-browser-clean';await f.employee(cleaner,[[s,'housekeeping']]);
 const enroll=[['frontdesk',s.desk,'前台'],['manager',s.manager,'值班经理'],['admin',s.owner,'店长'],['housekeeping',cleaner,'客房']];
 let first;const captures=[];
 for(const [role,person,title] of enroll){
  const cx=await f.browser.newContext({viewport:{width:1440,height:950}}),page=await cx.newPage(),errors=[],feeRequests=[];
  page.setDefaultTimeout(10000);page.on('pageerror',err=>errors.push(err.message));
  page.on('request',rq=>{if(rq.url().includes('/misc-charges'))feeRequests.push(rq.method());});
  try{
   await signIn(page,s.api,person);await choose(page,s,title);await page.getByTestId('c09-room-101').click();
   const open=page.getByTestId('b04-misc-open');
   if(role==='housekeeping'){
    assert.equal(await open.count(),0);assert.doesNotMatch(await page.getByTestId('c09-workbench').innerText(),/合成毛巾|合成矿泉水|¥|￥/);
    assert.deepEqual(feeRequests,[]);
   }else{
    await open.click();await page.getByTestId('b04-net').waitFor();
    if(role==='frontdesk'){
     await page.getByTestId('b04-label').fill('合成毛巾');await page.getByTestId('b04-amount').fill('30.00');
     const [res]=await Promise.all([page.waitForResponse(r=>matches(r,'POST','/'+uri(id))),page.getByTestId('b04-charge').click()]);
     assert.equal(res.status(),200,await res.text());first=(await res.json()).id;await page.getByTestId('b04-entry-'+first).waitFor();
    }else await page.getByTestId('b04-entry-'+first).waitFor();
    const trigger=page.getByTestId('b04-adjust-'+first);
    if(role==='admin'){
     await trigger.click();const submit=page.getByTestId('b04-adjust-submit');assert.equal(await submit.isDisabled(),true);
     await page.getByTestId('b04-adjust-reason').selectOption('DUPLICATE');assert.equal(await submit.isEnabled(),true);
     const [r]=await Promise.all([page.waitForResponse(res=>matches(res,'POST','/'+uri(id)+'/'+first+'/void')),submit.click()]);
     assert.equal(r.status(),200,await r.text());await page.getByTestId('b04-entry-'+(await r.json()).id).waitFor();
    }else assert.equal(await trigger.count(),0);
   }
   for(const width of [1440,1024,390]){
    await page.setViewportSize({width,height:900});assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1),false,role+' overflows at '+width);
    if(role!=='housekeeping'){assert.ok(await page.getByTestId('b04-net').isVisible());const input=page.getByTestId('b04-label');await input.click({trial:true});}
    await screenshot(page,'B04-ui-'+role+'-'+width);captures.push({role,width});
   }
   assert.deepEqual(errors,[]);
  }finally{await cx.close();}
 }
 assert.equal(ok(await s.admin.get(uri(id),{role:'admin'})).netCents,0);
 const archivedCharge=ok(await s.admin.post(uri(id),charge(DAY,3000,'合成矿泉水')));await audit(s.admin);
 const cx=await f.browser.newContext({viewport:{width:390,height:844}}),page=await cx.newPage();
 try{await signIn(page,s.api,s.owner);await choose(page,s,'店长');await page.getByTestId('c09-room-101').click();await page.getByTestId('b04-misc-open').click();
 await page.getByTestId('b04-adjust-'+archivedCharge.id).click();const amt=page.getByTestId('b04-adjust-amount'),button=page.getByTestId('b04-adjust-submit');
 await amt.fill('30.01');await page.getByTestId('b04-adjust-reason').selectOption('AMOUNT_CORRECTION');assert.equal(await button.isDisabled(),true);
 await amt.fill('12.00');const [result]=await Promise.all([page.waitForResponse(r=>matches(r,'POST','/'+uri(id)+'/'+archivedCharge.id+'/reduce')),button.click()]);assert.equal(result.status(),200,await result.text());assert.equal((await result.json()).cents,-1200);
 }finally{await cx.close();}
 assert.equal(ok(await s.admin.get(uri(id),{role:'admin'})).netCents,1800);
 await artifact('B04-browser.json',{captures,normalRoles:4,privateFeesRequestedByHousekeeping:0,actualCharge:3000,actualVoid:-3000,actualNextDayAdjustment:-1200,noUnexpectedWrites:true});
});
