import assert from 'node:assert/strict';
import test from 'node:test';
import {chromium} from 'playwright';
import {openHotelBook} from '../integration-s01/hotel-evidence.mjs';
import {withOperator} from '../integration-s01/platform-fixture.mjs';
import {newSupport,supportPassword,setup,allow,grants,ok} from './fixture.mjs';

test('S02 Chromium: stalled authorization recheck hides an already displayed diagnostic and delayed success cannot revive it',{timeout:150000},async t=>{
 const f=await setup(t);await openHotelBook(f,f.a);
 const browser=await chromium.launch({executablePath:process.env.PMS_C01_CHROMIUM_BINARY||undefined});t.after(()=>browser.close());
 await withOperator(f.root,async op=>{
  const support=await newSupport(op,f.first,f.second);
  ok(await f.a.post(grants,allow(support.id)));
  const context=await browser.newContext(),page=await context.newPage();
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  const path='**/api/saas/v1/platform/support/grants';
  let release;const gate=new Promise(resolve=>{release=resolve;});
  let captured;const fetched=new Promise(resolve=>{captured=resolve;});
  try{
   await page.goto(f.second+'/#/support');
   const form=page.getByRole('form',{name:'客服登录'});
   await form.getByLabel('账号',{exact:true}).fill(support.account);
   await form.getByLabel('密码',{exact:true}).fill(supportPassword);
   await form.getByRole('button',{name:'登录客服台'}).click();
   const read=page.getByTestId('s02-read-diagnostic'),result=page.getByRole('region',{name:'脱敏运行诊断'});
   await read.click();await result.getByText(/房间数量：1/).waitFor();
   assert.equal(await result.isVisible(),true);
   const started=performance.now();
   // Delay only real, successful same-origin authorization-list responses;
   // no injected permission, forged API data or modified database authority.
   await page.route(path,async route=>{
    const response=await route.fetch();
    captured(response.status());
    await gate;
    await route.fulfill({response});
   });
   let timer;
   try{assert.equal(await Promise.race([fetched,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('no real recheck captured')),5000);})]),200);}
   finally{clearTimeout(timer);}
   // A normal transport timeout is longer than our presentation deadline.
   // The actual DOM must drop the result while the HTTP response is still held.
   await result.waitFor({state:'hidden',timeout:6000});
   assert.ok(performance.now()-started<6000,'diagnostic must disappear within the short check window, not the network timeout');
   assert.equal(await result.count(),0);
   release();await page.unrouteAll({behavior:'wait'});
   // A fresh list can make the grant operable again, but cannot revive an
   // old diagnostic. Only another genuinely authorized read may display it.
   await read.waitFor({state:'visible',timeout:15000});
   assert.equal(await result.count(),0);
   await read.click();await result.getByText(/房间数量：1/).waitFor();
   assert.deepEqual(errors,[]);
   t.diagnostic('Real Chromium '+browser.version()+'; held genuine 200 authorization responses; DOM cleared before HTTP timeout, fresh active grant did not revive previous diagnostic.');
  }finally{release();await page.unrouteAll({behavior:'wait'});await context.close();}
 });
});
