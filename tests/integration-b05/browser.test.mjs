import test from 'node:test';
import assert from 'node:assert/strict';
import {full,photo,ok,signIn,choose,eventual,preview,history,artifact,PASS,matches} from './fixture.mjs';

test('operable shift UI in 1440/1024/390, real successor signs, cashier cannot see another owner’s detail; committed lost open response reconciled by original operation number without duplicate',{timeout:180000},async t=>{
 const f=await full(t),s=f.stores[0],clean='b05-ui-clean';
 await f.employee(clean,[[s,'housekeeping']]);
 const captures=[],byRole=[['frontdesk',s.desk,'前台'],['manager',s.manager,'值班经理'],['admin',s.owner,'店长'],['housekeeping',clean,'客房']];
 for(const [role,user,title] of byRole){
  const context=await f.browser.newContext({viewport:{width:1440,height:950}}),p=await context.newPage(),writes=[],checks=[],errors=[];
  p.setDefaultTimeout(10000);p.on('pageerror',e=>errors.push(e.message));p.on('request',r=>{
   const u=new URL(r.url());if(r.method()==='POST'&&u.pathname.endsWith('/shifts/open'))writes.push(r.headers()['idempotency-key']);
   if(r.method()==='GET'&&u.pathname.includes('/operations/'))checks.push(u.pathname.split('/').at(-1));
  });
  try{
   await signIn(p,s.api,user);await choose(p,s,title);const trigger=p.getByTestId('b05-open');
   if(role!=='housekeeping'){
    await trigger.click();await p.getByTestId('b05-shift').waitFor();
    if(role==='frontdesk'){
     let committed=false;await p.getByTestId('b05-opening-cash').fill('12.34');
     await p.route('**/shifts/open',async route=>{try{committed=(await route.fetch()).ok();}finally{await route.abort();}},{times:1});
     await p.getByTestId('b05-open-submit').click();const pending=p.getByTestId('c09-pending');await pending.waitFor();
     await eventual(()=>committed,'open was not committed before loss');assert.equal(writes.length,1);
     await p.reload();await pending.getByRole('button',{name:'查原操作号'}).click();await p.getByText('已查回原操作成功回执。',{exact:true}).waitFor();
     assert.deepEqual(checks,[writes[0]]);assert.equal(writes.length,1);
     await trigger.click();await p.getByTestId('b05-counted').waitFor();
     await p.getByTestId('b05-counted').fill('12.34');await p.getByTestId('b05-successor').selectOption(s.managerId);
     await p.getByTestId('b05-next-opening').fill('0');await p.getByTestId('b05-password').fill(PASS);
     await p.getByTestId('b05-confirm-reviewed').check();
     const [r]=await Promise.all([p.waitForResponse(r=>matches(r,'POST','/shifts/handover')),p.getByTestId('b05-handover').click()]);
     assert.ok([200,201].includes(r.status()),'handover returned '+r.status());await eventual(async()=>(await history(s.admin)).items.length===1,'no history from actual UI');
    }
   }else{assert.equal(await trigger.count(),0);assert.equal(await p.getByTestId('b05-shift').count(),0);}
   for(const width of [1440,1024,390]){
    await p.setViewportSize({width,height:875});assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1),false,role+' horizontal overflow at '+width);
    if(role!=='housekeeping'){assert.ok(await p.getByTestId('b05-shift').isVisible());await p.getByTestId('b05-refresh').click({trial:true});}else assert.doesNotMatch(await p.getByTestId('c09-workbench').innerText(),/实点现金|备用金|班次实收|12\.34/);
    await photo(p,role,width);captures.push({role,width});
   }
   assert.deepEqual(errors,[]);
  }finally{await context.close();}
 }
 assert.equal((await preview(await f.client(f.secondApi,s.scope,s.manager),'manager')).ownerId,s.managerId);
 await artifact('B05-ui.json',{captures,committedResponseDeliberatelyDropped:true,lookedUpOriginalOperationOnly:true,syntheticPasswordNeverCaptured:true});
});

test('late old-store preview and unsubmitted cash draft disappear on switch to another property / housekeeping role',{timeout:145000},async t=>{
 const f=await full(t),[s,other]=f.stores,name='b05-dual-ui';
 await f.employee(name,[[s,'frontdesk'],[other,'housekeeping']]);const ctx=await f.browser.newContext(),p=await ctx.newPage();p.setDefaultTimeout(11000);
 try{
  await signIn(p,s.api,name);await choose(p,s);await p.getByTestId('b05-open').click();
  await p.getByTestId('b05-opening-cash').fill('914.17');
  let unlock,captured=false;const gate=new Promise(r=>unlock=r);
  await p.route('**/shifts/preview?*',async route=>{const response=await route.fetch();captured=response.ok();await gate;try{await route.fulfill({response});}catch{/* navigation may already have cancelled delivery */}},{times:1});
  await p.getByTestId('b05-refresh').click();await eventual(()=>captured,'no genuine old preview');
  p.on('dialog',d=>d.accept());
  await p.getByRole('dialog').getByRole('button',{name:other.label,exact:true}).click();
  await p.getByText(other.label+' · 客房',{exact:true}).waitFor();unlock();
  await p.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
  assert.equal(await p.getByTestId('b05-open').count(),0);assert.equal(await p.getByTestId('b05-shift').count(),0);
  assert.doesNotMatch(await p.getByTestId('c09-workbench').innerText(),/914\.17|备用金|实点现金/);
  await choose(p,s);await p.getByTestId('b05-open').click();assert.notEqual(await p.getByTestId('b05-opening-cash').inputValue(),'914.17');
 }finally{await ctx.close();}
});

test('before opening, staff can distinguish the cash already in the till from new float; after opening channel and cash totals match both independent control sheets',{timeout:180000},async t=>{
 const f=await full(t),s=f.stores[0],a=s.admin,b=await f.client(f.secondApi,s.scope,s.owner);
 const {disable,begin,seal,checkIn,rp,noWrite}=await import('./fixture.mjs');
 await disable(a,s,s.managerId);await disable(a,s,s.deskId);
 const id=await s.book();await checkIn(a,id,s.room);await begin(a);ok(await a.post('shifts/seal',seal(await preview(a))));
 const c=await f.browser.newContext(),p=await c.newPage();p.setDefaultTimeout(12000);const actual=[];
 try{
  await signIn(p,s.api,s.owner);await choose(p,s,'店长');await p.getByTestId('b05-open').click();
  for(const added of [0,1700]){
   const old=await preview(a),money=(method,cents,originalId)=>b.post(rp(id,'folio'),{category:'room_payment',method,cents,...(originalId?{originalId}:{})}).then(ok);
   const cash=await money('cash',10000);await money('cash',2000,cash.id);await money('wechat',4000);
   await noWrite(f.root,()=>a.post('shifts/open',{role:'admin',version:old.version,openingCashCents:added}),409,'SHIFT_PREVIEW_STALE');
   const fresh=await preview(b),g=fresh.pendingSummary;
   assert.deepEqual([g.count,g.receivedCents,g.refundedCents,g.cashNetCents,g.netCents],[3,14000,2000,8000,12000]);
   assert.deepEqual(Object.fromEntries(g.byMethod.filter(x=>x.count>0).map(x=>[x.method,[x.receivedCents,x.refundedCents,x.netCents]])),{cash:[10000,2000,8000],wechat:[4000,0,4000]});
   await p.getByTestId('b05-refresh').click();await p.getByTestId('b05-gap-summary').waitFor();
   assert.match(await p.getByTestId('b05-gap-cash').innerText(),/80\.00/);assert.match(await p.getByTestId('b05-gap-summary').innerText(),/微信/);
   await p.getByTestId('b05-opening-cash').fill(String(added/100));assert.ok((await p.getByTestId('b05-opening-expected').innerText()).includes(((8000+added)/100).toFixed(2)));
   const [r]=await Promise.all([p.waitForResponse(r=>matches(r,'POST','/shifts/open')),p.getByTestId('b05-open-submit').click()]);
   assert.ok([200,201].includes(r.status()));const opened=await preview(b);
   assert.deepEqual([opened.openingCashCents,opened.summary.cashNetCents,opened.summary.netCents,opened.summary.count],[added,8000,12000,3]);
   assert.equal(opened.pendingSummary,null);
   await p.getByTestId('b05-counted').fill(((8000+added)/100).toFixed(2));await p.getByTestId('b05-confirm-reviewed').check();
   const [r2]=await Promise.all([p.waitForResponse(r=>matches(r,'POST','/shifts/seal')),p.getByTestId('b05-seal').click()]);
   assert.ok([200,201].includes(r2.status()));const record=(await history(a)).items.find(x=>x.shiftId===opened.shiftId);
   assert.deepEqual([record.expectedCashCents,record.countedCashCents,record.varianceCents],[8000+added,8000+added,0]);
   await p.getByTestId('b05-opening-cash').waitFor();actual.push({addedFloatCents:added,cash:record.expectedCashCents,netReceiptsCents:record.netCents});
  }
 }finally{await c.close();}
 await artifact('B05-pending-cash.json',{control:{cashCollected:10000,cashRefunded:2000,wechat:4000},runs:actual});
});
