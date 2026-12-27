// S06 uses only disposable, loopback fixture databases and ordinary hotel UI.
import test from 'node:test';
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {setup,ok} from '../integration-s02/fixture.mjs';
import {clerkPass} from '../integration-s01/platform-fixture.mjs';
import {day,hotel} from '../integration-2b1/helpers.mjs';

const statusPath='/store-maintenance';
const matches=(r,m,path)=>r.request().method()===m&&new URL(r.url()).pathname.endsWith(path);
async function login(browser,origin,account,store){
 const context=await browser.newContext({viewport:{width:1440,height:900}}),page=await context.newPage();
 page.setDefaultTimeout(16000);
 await page.goto(origin);
 const form=page.getByRole('form',{name:'员工登录'});
 await form.getByLabel('账号',{exact:true}).fill(account);await form.getByLabel('密码',{exact:true}).fill(clerkPass);
 await form.getByRole('button',{name:'登录',exact:true}).click();
 await page.getByRole('button',{name:store,exact:true}).click();
 return {context,page};
}
async function state(page,enabled){await page.locator(`[data-testid="s06-maintenance"][data-state="${enabled?'active':'normal'}"]`).waitFor();}
const change=page=>page.getByTestId('s06-maintenance-change');
const confirm=page=>page.getByTestId('s06-maintenance-confirm');
const storedAttempts=page=>page.evaluate(()=>Object.keys(sessionStorage).filter(k=>k.startsWith('pms.s06.maintenance.pending.v1:')).map(k=>JSON.parse(sessionStorage.getItem(k))));
const panel=page=>page.getByTestId('s06-maintenance');
async function capture(page,label){
 const dir=process.env.PMS_S06_EVIDENCE_DIR;
 for(const width of [1440,1024,390]){
  await page.setViewportSize({width,height:900});await panel(page).waitFor();
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=document.documentElement.clientWidth+1),'horizontal overflow at '+width);
  if(dir){await mkdir(dir,{recursive:true});await page.screenshot({path:join(dir,`s06-maintenance-${label}-${width}.png`),fullPage:true,animations:'disabled'});}
 }
}

test('S06 real Chromium: explicit scoped administrator switch, lost toggle response replay, remote role status, old business receipt recovery, legal reads and no new sale; three widths and delayed old-shop reply',{timeout:180000},async t=>{
 const f=await setup(t,'0031');
 for(const [scope,client,name] of [[f.S,f.a,'合成维护甲店'],[f.T,f.sibling,'合成维护乙店'],[f.U,f.foreign,'合成维护丙店']]){
  await f.root.query('UPDATE pms_app.properties SET display_name=$1 WHERE tenant_id=$2 AND id=$3',[name,scope.tenantId,scope.propertyId]);
  ok(await client.post('business-day/initialize',{businessDay:day}));
 }
 await f.root.query("INSERT INTO pms_app.property_roles VALUES ($1,$2,$3,'housekeeping'),($1,$2,$3,'manager')",[f.S.tenantId,f.S.propertyId,f.actor]);
 const h=await hotel(f.a);await h.room();await h.room();
 const browser=await chromium.launch({executablePath:process.env.PMS_C01_CHROMIUM_BINARY||undefined});
 t.after(()=>browser.close());
 const owner=await login(browser,f.first,'linked-fixture','合成维护甲店');
 const clerk=await login(browser,f.second,'linked-clerk','合成维护甲店');
 const a=owner.page,b=clerk.page,errors=[];for(const page of [a,b])page.on('pageerror',()=>errors.push('pageerror'));
 try{
  await state(a,false);await state(b,false);assert.equal(await change(b).count(),0);
  // Obtain a genuine completed reservation with its response intentionally lost.
  let original,bookStatus;
  await b.route('**/reservations',async route=>{if(route.request().method()!=='POST')return route.continue();
   original=route.request().headers()['idempotency-key'];const real=await route.fetch();bookStatus=real.status();await route.abort();},{times:1});
  await b.getByTestId('c09-room-101').click();
  const book=b.getByTestId('c09-book');await book.getByRole('button',{name:'确认预订',exact:true}).click();
  await book.getByText('结果未确认，请按原操作号核对，不要重复办理。',{exact:true}).waitFor();
  assert.ok([200,201].includes(bookStatus));assert.match(original,/^[a-f0-9-]{36}$/i);
  await b.reload();const pending=b.getByTestId('c09-pending');await pending.waitFor();assert.ok((await pending.innerText()).includes(original));
  let mutations=0;a.on('request',r=>{if(r.method()==='POST'&&new URL(r.url()).pathname.endsWith(statusPath))mutations++;});
  await change(a).click();await confirm(a).waitFor();assert.equal(mutations,0,'clicking the first button cannot change state');
  assert.equal(ok(await f.a.get('store-maintenance',{role:'admin'})).enabled,false);
  await a.getByRole('region',{name:'确认维护状态变更'}).getByRole('button',{name:'返回',exact:true}).click();
  assert.equal(mutations,0);await change(a).click();
  let toggleId,toggleStatus,toggleBody;
  await a.route('**/store-maintenance',async route=>{if(route.request().method()!=='POST')return route.continue();
    const body=route.request().postDataJSON();toggleBody=body;assert.equal(body.role,'admin');assert.equal(body.confirmed,true);assert.equal(body.enabled,true);assert.equal(body.expectedVersion,0);
    toggleId=route.request().headers()['idempotency-key'];toggleStatus=(await route.fetch()).status();await route.abort();},{times:1});
  await confirm(a).click();const retry=panel(a).getByRole('button',{name:'以原操作号核对维护变更'});
  await panel(a).getByText('结果未确认。请以原操作号核对；不要重复变更。',{exact:true}).waitFor();
  assert.equal(toggleStatus,200);assert.match(toggleId,/^[a-f0-9-]{36}$/i);
  assert.deepEqual(await storedAttempts(a),[{id:toggleId,enabled:true,expectedVersion:0}]);
  // Full page navigation after the server committed but the reply was lost.
  // Reload must never mint a new ID or automatically execute anything.
  await a.reload();await state(a,true);await retry.waitFor();
  assert.equal(mutations,1,'reload must not submit a maintenance command');
  assert.equal(await change(a).count(),0);assert.ok((await panel(a).innerText()).includes(toggleId));
  assert.deepEqual(await storedAttempts(a),[{id:toggleId,enabled:true,expectedVersion:0}]);
  // Negative display contract: a temporary authorization rejection is not an
  // operation result. Conceal controls/ID and retain the minimal local marker.
  await a.route('**/store-maintenance?**',route=>route.fulfill({status:403,contentType:'application/json',body:JSON.stringify({code:'STORE_ADMIN_REQUIRED'})}),{times:1});
  await panel(a).getByRole('button',{name:'刷新维护状态'}).click();
  await a.locator('[data-testid="s06-maintenance"][data-state="unknown"]').waitFor();
  assert.equal(await retry.count(),0);assert.equal(await change(a).count(),0);assert.ok(!(await panel(a).innerText()).includes(toggleId));
  assert.deepEqual(await storedAttempts(a),[{id:toggleId,enabled:true,expectedVersion:0}]);
  await panel(a).getByRole('button',{name:'刷新维护状态'}).click();await state(a,true);await retry.waitFor();
  const replay=a.waitForResponse(r=>matches(r,'POST',statusPath));await retry.click();const r=await replay;
  assert.equal(r.status(),200);assert.equal(r.request().headers()['idempotency-key'],toggleId);
  assert.deepEqual(r.request().postDataJSON(),toggleBody);
  await state(a,true);await retry.waitFor({state:'detached'});await state(b,true);assert.deepEqual(await storedAttempts(a),[]);
  assert.equal(mutations,2,'one original transition and one same-ID replay');
  assert.deepEqual(ok(await f.a.get('store-maintenance',{role:'admin'})),{enabled:true,version:1});
  assert.deepEqual(ok(await f.sibling.get('store-maintenance',{role:'admin'})),{enabled:false,version:0});
  assert.deepEqual(ok(await f.foreign.get('store-maintenance',{role:'admin'})),{enabled:false,version:0});
  // The old, real business receipt is accessible in the maintenance window.
  const readReceipt=b.waitForResponse(x=>matches(x,'GET','/operations/'+original));
  await pending.getByRole('button',{name:'查原操作号'}).click();const recovered=await readReceipt;
  assert.equal((await recovered.json()).status,'completed');await b.getByText('已查回原操作成功回执。',{exact:true}).waitFor();
  await b.getByTestId('c09-room-102').click();const newBook=b.getByTestId('c09-book');
  const response=b.waitForResponse(x=>matches(x,'POST','/reservations'));await newBook.getByRole('button',{name:'确认预订',exact:true}).click();const blocked=await response;
  assert.equal(blocked.status(),409);assert.equal((await blocked.json()).code,'STORE_MAINTENANCE_ACTIVE');
  await newBook.getByText(/本店维护中，新增营业写入已暂停/).waitFor();
  await b.getByRole('button',{name:'关闭操作'}).click();await b.getByTestId('c09-room-101').waitFor();
  assert.equal(await change(b).count(),0);await capture(b,'frontdesk');
  await capture(a,'admin');
  await change(a).click();await confirm(a).waitFor();
  for(const role of ['manager','housekeeping']){
   await a.getByRole('combobox',{name:'切换岗位'}).selectOption(role);await state(a,true);
   assert.equal(await change(a).count(),0);assert.equal(await confirm(a).count(),0);
   assert.equal(await panel(a).getByText(/当前状态版本/).count(),0);
  }
  await capture(a,'housekeeping');
  await a.getByRole('combobox',{name:'切换岗位'}).selectOption('admin');await state(a,true);
  assert.equal(await confirm(a).count(),0,'role switch must clear prior confirmation');
  // Hold a genuine old-store response until the user selects a different store.
  let arrived,release,finished;
  const arrival=new Promise(resolve=>{arrived=resolve;}),gate=new Promise(resolve=>{release=resolve;}),delivery=new Promise(resolve=>{finished=resolve;});
  const old='**/properties/'+f.S.propertyId+'/store-maintenance?**';
  await a.route(old,async route=>{try{const real=await route.fetch();arrived(await real.json());await gate;
    try{await route.fulfill({response:real});}catch(e){if(!/abort|closed|cancel|Target/i.test(e.message))throw e;}
   }finally{finished();}},{times:1});
  try{
   await panel(a).getByRole('button',{name:'刷新维护状态'}).click();assert.equal((await arrival).enabled,true);
   await a.getByRole('button',{name:'合成维护乙店',exact:true}).click();await state(a,false);
   release();await delivery;await state(a,false);assert.equal(await change(a).innerText(),'开始本店维护模式');
  }finally{release();}
  await a.getByRole('button',{name:'合成维护甲店',exact:true}).click();await state(a,true);
  await change(a).click();await confirm(a).click();await state(a,false);await state(b,false);
  assert.deepEqual(ok(await f.a.get('store-maintenance',{role:'admin'})),{enabled:false,version:2});
  // Actual previously denied sale succeeds only after the gate is cleared.
  await b.getByTestId('c09-room-102').click();const resumed=b.getByTestId('c09-book');
  const accepted=b.waitForResponse(x=>matches(x,'POST','/reservations'));await resumed.getByRole('button',{name:'确认预订',exact:true}).click();assert.ok([200,201].includes((await accepted).status()));
  // A second genuine lost-response transition: switching to another current
  // role must conceal and remove the old tab-scope record, not reissue it.
  async function loseToggle(enabled,expectedVersion){
    let id,http;
    await a.route('**/store-maintenance',async route=>{
      assert.equal(route.request().method(),'POST');id=route.request().headers()['idempotency-key'];
      const body=route.request().postDataJSON();assert.equal(body.enabled,enabled);assert.equal(body.expectedVersion,expectedVersion);
      http=(await route.fetch()).status();await route.abort();
    },{times:1});
    await change(a).click();await confirm(a).click();
    await panel(a).getByText('结果未确认。请以原操作号核对；不要重复变更。',{exact:true}).waitFor();
    assert.equal(http,200);assert.deepEqual(await storedAttempts(a),[{id,enabled,expectedVersion}]);return id;
  }
  const roleOld=await loseToggle(true,2);
  await a.getByRole('combobox',{name:'切换岗位'}).selectOption('manager');await state(a,true);
  assert.deepEqual(await storedAttempts(a),[]);assert.equal(await retry.count(),0);assert.ok(!(await panel(a).innerText()).includes(roleOld));
  await a.getByRole('combobox',{name:'切换岗位'}).selectOption('admin');await state(a,true);
  assert.equal(await retry.count(),0);assert.ok(!(await panel(a).innerText()).includes(roleOld));
  // A store transition must likewise never carry the unknown ID into either
  // the new store or a later selection version of the original store.
  const storeOld=await loseToggle(false,3);
  await a.getByRole('button',{name:'合成维护乙店',exact:true}).click();await state(a,false);
  assert.deepEqual(await storedAttempts(a),[]);assert.equal(await retry.count(),0);assert.ok(!(await panel(a).innerText()).includes(storeOld));
  await a.getByRole('button',{name:'合成维护甲店',exact:true}).click();await state(a,false);
  assert.equal(await retry.count(),0);assert.ok(!(await panel(a).innerText()).includes(storeOld));
  const logoutOld=await loseToggle(true,4);
  await a.getByRole('button',{name:'退出登录',exact:true}).click();await a.getByRole('form',{name:'员工登录'}).waitFor();
  assert.deepEqual(await storedAttempts(a),[]);assert.equal(await panel(a).count(),0);
  const form=a.getByRole('form',{name:'员工登录'});await form.getByLabel('账号',{exact:true}).fill('linked-fixture');await form.getByLabel('密码',{exact:true}).fill(clerkPass);await form.getByRole('button',{name:'登录',exact:true}).click();
  await a.getByRole('button',{name:'合成维护甲店',exact:true}).click();await state(a,true);
  assert.equal(await retry.count(),0);assert.ok(!(await panel(a).innerText()).includes(logoutOld));assert.deepEqual(await storedAttempts(a),[]);
  assert.deepEqual(errors,[]);t.diagnostic('Chromium '+browser.version()+'; real two API instances; 3 scoped stores, all roles, 3 viewport widths, old receipt and same-ID toggle after reload; stale role/shop/logout record cleared');
 }finally{await owner.context.close();await clerk.context.close();}
});
