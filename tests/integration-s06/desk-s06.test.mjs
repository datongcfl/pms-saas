// Real desk build (dist/desk/server/apps/api/src/main.js) S06 verification on disposable PG17.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';
import {makeFixture,day,last,hotel,ok} from '../integration-2b1/helpers.mjs';
import {clerkPass} from '../integration-s01/platform-fixture.mjs';
import {checkCurrentSchema,fillHistory} from './capacity-history.mjs';

const deskEntry=fileURLToPath(new URL('../../dist/desk/server/apps/api/src/main.js',import.meta.url));
const statusPath='/store-maintenance';
const matches=(r,m,path)=>r.request().method()===m&&new URL(r.url()).pathname.endsWith(path);
const rnd=n=>Math.round(n*100)/100;
const datePlus=(base,n)=>new Date(Date.parse(base+'T00:00:00Z')+n*86400000).toISOString().slice(0,10);
function pct(values,q){
 if(!values.length)return null;
 const sorted=[...values].sort((a,b)=>a-b);
 return rnd(sorted[Math.min(sorted.length-1,Math.ceil(sorted.length*q)-1)]);
}

async function openDeskCluster(t,extraEnv={}){
 const saved={};
 for(const [k,v] of Object.entries(extraEnv)){
  saved[k]=process.env[k];
  if(v===undefined)delete process.env[k];else process.env[k]=v;
 }
 try{
  const f=await makeFixture(t,{transport:'http'});
  await f.upgrade('0031');
  const [first,second]=await Promise.all([f.open(deskEntry),f.open(deskEntry)]);
  const [a,b,sibling,foreign,desk]=await Promise.all([
   f.client(first,f.S),f.client(second,f.S),f.client(second,f.T),f.client(first,f.U),f.client(first,f.S,'linked-clerk')
  ]);
  return {...f,first,second,a,b,sibling,foreign,desk};
 }finally{
  for(const [k,v] of Object.entries(saved)){
   if(v===undefined)delete process.env[k];else process.env[k]=v;
  }
 }
}

async function loginDesk(browser,origin,account,store,rolePattern){
 const context=await browser.newContext({viewport:{width:1440,height:900}});
 const page=await context.newPage();
 page.setDefaultTimeout(16000);
 await page.goto(origin);
 const form=page.getByRole('form',{name:'员工登录'});
 await form.getByLabel('账号',{exact:true}).fill(account);
 await form.getByLabel('密码',{exact:true}).fill(clerkPass);
 await form.getByRole('button',{name:'登录',exact:true}).click();
 await page.locator('.property').filter({hasText:store}).getByRole('button',{name:rolePattern}).click();
 return {context,page};
}

const state=(page,enabled)=>page.locator(`[data-testid="s06-maintenance"][data-state="${enabled?'active':'normal'}"]`).waitFor();
const panel=page=>page.getByTestId('s06-maintenance');
const changeBtn=page=>page.getByTestId('s06-maintenance-change');
const confirmBtn=page=>page.getByTestId('s06-maintenance-confirm');
const storedAttempts=page=>page.evaluate(()=>Object.keys(sessionStorage).filter(k=>k.startsWith('pms.s06.maintenance.pending.v1:')).map(k=>JSON.parse(sessionStorage.getItem(k))));

async function assertNoOverflow(page,label){
 for(const width of [1440,1024,390]){
  await page.setViewportSize({width,height:900});
  await panel(page).waitFor();
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=document.documentElement.clientWidth+1),`horizontal overflow ${label} at ${width}`);
 }
 await page.setViewportSize({width:1440,height:900});
}

async function pickStoreRole(page,currentStore,targetStore,rolePattern){
 await page.locator('.top button').filter({hasText:currentStore}).click();
 await page.locator('.property').filter({hasText:targetStore}).getByRole('button',{name:rolePattern}).click();
}

test('desk S06 maintenance: two real desk APIs, lost toggle replay after reload, 403 concealment, receipt recovery, role/store/logout cleanup and 3 widths',{timeout:180000},async t=>{
 const f=await openDeskCluster(t);
 await checkCurrentSchema(f);
 for(const [scope,client,name] of [[f.S,f.a,'合成维护甲店'],[f.T,f.sibling,'合成维护乙店'],[f.U,f.foreign,'合成维护丙店']]){
  await f.root.query('UPDATE pms_app.properties SET display_name=$1 WHERE tenant_id=$2 AND id=$3',[name,scope.tenantId,scope.propertyId]);
  ok(await client.post('business-day/initialize',{businessDay:day}));
 }
 const h=await hotel(f.a);
 await h.room();
 await h.room();
 const browser=await chromium.launch({executablePath:process.env.PMS_C01_CHROMIUM_BINARY||undefined});
 t.after(()=>browser.close());
 const owner=await loginDesk(browser,f.first,'linked-fixture','合成维护甲店',/店长/);
 const clerk=await loginDesk(browser,f.second,'linked-clerk','合成维护甲店',/前台/);
 const a=owner.page,b=clerk.page,errors=[];
 for(const page of [a,b])page.on('pageerror',e=>errors.push(e.name));
 try{
  await state(a,false);
  await state(b,false);
  assert.equal(await changeBtn(b).count(),0);

  // Obtain a real committed reservation whose reply is aborted before reaching desk.
  let original,bookStatus;
  await b.route('**/reservations',async route=>{
   if(route.request().method()!=='POST')return route.continue();
   original=route.request().headers()['idempotency-key'];
   const real=await route.fetch();
   bookStatus=real.status();
   await route.abort();
  },{times:1});
  await b.locator('[data-room="101"]').click();
  await b.locator('.booking .quote strong').waitFor();
  await b.getByRole('button',{name:'确认预订',exact:true}).click();
  await b.locator('.booking [role=status]').filter({hasText:'结果未确认，请按原操作号核对，不要重复办理。'}).waitFor();
  assert.ok([200,201].includes(bookStatus));
  assert.match(original,/^[a-f0-9-]{36}$/i);
  await b.reload();
  const pending=b.getByTestId('c09-pending');
  await pending.waitFor();
  assert.ok((await pending.innerText()).includes(original));

  // Admin 2-step cancel then lost-response toggle on real desk build.
  let mutations=0;
  a.on('request',r=>{if(r.method()==='POST'&&new URL(r.url()).pathname.endsWith(statusPath))mutations++;});
  await changeBtn(a).click();
  await confirmBtn(a).waitFor();
  assert.equal(mutations,0,'first click must not mutate state');
  await a.getByRole('region',{name:'确认维护状态变更'}).getByRole('button',{name:'返回',exact:true}).click();
  assert.equal(mutations,0);

  let toggleId,toggleStatus,toggleBody;
  await a.route('**/store-maintenance',async route=>{
   if(route.request().method()!=='POST')return route.continue();
   toggleBody=route.request().postDataJSON();
   assert.equal(toggleBody.role,'admin');
   assert.equal(toggleBody.confirmed,true);
   assert.equal(toggleBody.enabled,true);
   assert.equal(toggleBody.expectedVersion,0);
   toggleId=route.request().headers()['idempotency-key'];
   toggleStatus=(await route.fetch()).status();
   await route.abort();
  },{times:1});
  await changeBtn(a).click();
  await confirmBtn(a).click();
  const retry=panel(a).getByRole('button',{name:'以原操作号核对维护变更'});
  await panel(a).getByText('结果未确认。请以原操作号核对；不要重复变更。',{exact:true}).waitFor();
  assert.equal(toggleStatus,200);
  assert.deepEqual(await storedAttempts(a),[{id:toggleId,enabled:true,expectedVersion:0}]);

  // Reload retains pending ID without re-submitting; single-role account re-enters Work directly.
  await a.reload();
  await state(a,true);
  await retry.waitFor();
  assert.equal(mutations,1,'reload must not auto-POST maintenance change');
  assert.equal(await changeBtn(a).count(),0);
  assert.ok((await panel(a).innerText()).includes(toggleId));
  assert.deepEqual(await storedAttempts(a),[{id:toggleId,enabled:true,expectedVersion:0}]);

  // Temporary 403 conceals controls and ID while preserving minimal sessionStorage record.
  await a.route('**/store-maintenance?**',route=>route.fulfill({status:403,contentType:'application/json',body:JSON.stringify({code:'STORE_ADMIN_REQUIRED'})}),{times:1});
  await panel(a).getByRole('button',{name:'刷新维护状态'}).click();
  await a.locator('[data-testid="s06-maintenance"][data-state="unknown"]').waitFor();
  assert.equal(await retry.count(),0);
  assert.equal(await changeBtn(a).count(),0);
  assert.ok(!(await panel(a).innerText()).includes(toggleId));
  assert.deepEqual(await storedAttempts(a),[{id:toggleId,enabled:true,expectedVersion:0}]);

  await panel(a).getByRole('button',{name:'刷新维护状态'}).click();
  await state(a,true);
  await retry.waitFor();
  const replay=a.waitForResponse(r=>matches(r,'POST',statusPath));
  await retry.click();
  const replayed=await replay;
  assert.equal(replayed.status(),200);
  assert.equal(replayed.request().headers()['idempotency-key'],toggleId);
  assert.deepEqual(replayed.request().postDataJSON(),toggleBody);
  await state(a,true);
  await retry.waitFor({state:'detached'});
  await state(b,true);
  assert.deepEqual(await storedAttempts(a),[]);
  assert.equal(mutations,2);
  assert.deepEqual(ok(await f.a.get('store-maintenance',{role:'admin'})),{enabled:true,version:1});
  assert.deepEqual(ok(await f.sibling.get('store-maintenance',{role:'admin'})),{enabled:false,version:0});
  assert.deepEqual(ok(await f.foreign.get('store-maintenance',{role:'admin'})),{enabled:false,version:0});

  // Old business receipt recovers while new booking is blocked by maintenance.
  const readReceipt=b.waitForResponse(r=>matches(r,'GET','/operations/'+original));
  await pending.getByRole('button',{name:'查原操作号'}).click();
  assert.equal((await (await readReceipt).json()).status,'completed');
  await b.getByText('已查回原操作成功回执。',{exact:true}).waitFor();

  await b.locator('[data-room="102"]').click();
  await b.locator('.booking .quote strong').waitFor();
  const blockedPromise=b.waitForResponse(r=>matches(r,'POST','/reservations'));
  await b.getByRole('button',{name:'确认预订',exact:true}).click();
  const blocked=await blockedPromise;
  assert.equal(blocked.status(),409);
  assert.equal((await blocked.json()).code,'STORE_MAINTENANCE_ACTIVE');
  await b.locator('.booking [role=status]').filter({hasText:/本店维护中，新增营业写入已暂停/}).waitFor();
  await b.getByRole('button',{name:'关闭',exact:true}).click();
  await b.locator('[data-room="101"]').waitFor();
  assert.equal(await changeBtn(b).count(),0);

  await assertNoOverflow(b,'desk-frontdesk');
  await assertNoOverflow(a,'desk-admin');

  // Grant manager & housekeeping, reload so desk picker loads the newly granted roles.
  await f.root.query("INSERT INTO pms_app.property_roles VALUES ($1,$2,$3,'housekeeping'),($1,$2,$3,'manager')",[f.S.tenantId,f.S.propertyId,f.actor]);
  await a.reload();
  await a.locator('.property').filter({hasText:'合成维护甲店'}).getByRole('button',{name:/值班经理/}).click();
  await state(a,true);
  assert.equal(await changeBtn(a).count(),0);
  assert.equal(await confirmBtn(a).count(),0);
  assert.equal(await panel(a).getByText(/当前状态版本/).count(),0);

  await pickStoreRole(a,'合成维护甲店','合成维护甲店',/客房/);
  await state(a,true);
  assert.equal(await changeBtn(a).count(),0);
  assert.equal(await confirmBtn(a).count(),0);
  assert.doesNotMatch(await a.locator('body').innerText(),/¥|订单号|待退款|差额|在押|待核对/);
  await assertNoOverflow(a,'desk-housekeeping');

  // Hold an authentic old-store response while switching to the sibling store.
  await pickStoreRole(a,'合成维护甲店','合成维护甲店',/店长/);
  await state(a,true);
  let arrived,release,finished;
  const arrival=new Promise(r=>{arrived=r;}),gate=new Promise(r=>{release=r;}),delivery=new Promise(r=>{finished=r;});
  await a.route('**/properties/'+f.S.propertyId+'/store-maintenance?**',async route=>{
   try{
    const real=await route.fetch();
    arrived(await real.json());
    await gate;
    try{await route.fulfill({response:real});}catch(e){if(!/abort|closed|cancel|Target/i.test(e.message))throw e;}
   }finally{finished();}
  },{times:1});
  try{
   await panel(a).getByRole('button',{name:'刷新维护状态'}).click();
   assert.equal((await arrival).enabled,true);
   await pickStoreRole(a,'合成维护甲店','合成维护乙店',/店长/);
   await state(a,false);
   release();
   await delivery;
   await state(a,false);
   assert.equal(await changeBtn(a).innerText(),'开始本店维护模式');
  }finally{release();}

  // Re-enter target store, disable maintenance, and verify frontdesk sale succeeds.
  await pickStoreRole(a,'合成维护乙店','合成维护甲店',/店长/);
  await state(a,true);
  await changeBtn(a).click();
  await confirmBtn(a).click();
  await state(a,false);
  await state(b,false);
  assert.deepEqual(ok(await f.a.get('store-maintenance',{role:'admin'})),{enabled:false,version:2});

  await b.locator('[data-room="102"]').click();
  await b.locator('.booking .quote strong').waitFor();
  const acceptedPromise=b.waitForResponse(r=>matches(r,'POST','/reservations'));
  await b.getByRole('button',{name:'确认预订',exact:true}).click();
  assert.ok([200,201].includes((await acceptedPromise).status()));
  await b.getByRole('heading',{name:/订单办理.*102/}).waitFor();

  // Verify lost-response pending attempt cleanup on role switch, store switch and logout.
  async function loseToggle(enabled,expectedVersion){
   let id,http;
   await a.route('**/store-maintenance',async route=>{
    assert.equal(route.request().method(),'POST');
    id=route.request().headers()['idempotency-key'];
    const body=route.request().postDataJSON();
    assert.equal(body.enabled,enabled);
    assert.equal(body.expectedVersion,expectedVersion);
    http=(await route.fetch()).status();
    await route.abort();
   },{times:1});
   await changeBtn(a).click();
   await confirmBtn(a).click();
   await panel(a).getByText('结果未确认。请以原操作号核对；不要重复变更。',{exact:true}).waitFor();
   assert.equal(http,200);
   assert.deepEqual(await storedAttempts(a),[{id,enabled,expectedVersion}]);
   return id;
  }

  const roleOld=await loseToggle(true,2);
  await pickStoreRole(a,'合成维护甲店','合成维护甲店',/值班经理/);
  await state(a,true);
  assert.deepEqual(await storedAttempts(a),[]);
  assert.equal(await retry.count(),0);
  assert.ok(!(await panel(a).innerText()).includes(roleOld));
  await pickStoreRole(a,'合成维护甲店','合成维护甲店',/店长/);
  await state(a,true);
  assert.equal(await retry.count(),0);
  assert.ok(!(await panel(a).innerText()).includes(roleOld));

  const storeOld=await loseToggle(false,3);
  await pickStoreRole(a,'合成维护甲店','合成维护乙店',/店长/);
  await state(a,false);
  assert.deepEqual(await storedAttempts(a),[]);
  assert.equal(await retry.count(),0);
  assert.ok(!(await panel(a).innerText()).includes(storeOld));
  await pickStoreRole(a,'合成维护乙店','合成维护甲店',/店长/);
  await state(a,false);
  assert.equal(await retry.count(),0);
  assert.ok(!(await panel(a).innerText()).includes(storeOld));

  const logoutOld=await loseToggle(true,4);
  await a.getByRole('button',{name:'退出',exact:true}).click();
  await a.getByRole('form',{name:'员工登录'}).waitFor();
  assert.deepEqual(await storedAttempts(a),[]);
  assert.equal(await panel(a).count(),0);
  const relogin=a.getByRole('form',{name:'员工登录'});
  await relogin.getByLabel('账号',{exact:true}).fill('linked-fixture');
  await relogin.getByLabel('密码',{exact:true}).fill(clerkPass);
  await relogin.getByRole('button',{name:'登录',exact:true}).click();
  await a.locator('.property').filter({hasText:'合成维护甲店'}).getByRole('button',{name:/店长/}).click();
  await state(a,true);
  assert.equal(await retry.count(),0);
  assert.ok(!(await panel(a).innerText()).includes(logoutOld));
  assert.deepEqual(await storedAttempts(a),[]);

  assert.deepEqual(errors,[]);
  t.diagnostic(`desk S06 maintenance passed on Chromium ${browser.version()} with 2 desk APIs, 3 stores, 4 roles, 3 widths, lost-response reload, 403 concealment, receipt recovery and scope cleanup`);
 }finally{
  await owner.context.close();
  await clerk.context.close();
 }
});

test('desk S06 A11 browser: 100 rooms and 10k terminal orders, no unsolicited history/order lookup, 10 cross-instance rate updates',{timeout:240000},async t=>{
 const dir=await mkdtemp(join(tmpdir(),'pms-desk-s06-a11-')),file=join(dir,'counts');
 await writeFile(file,'');
 t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:4}));
 const f=await openDeskCluster(t,{
  NODE_OPTIONS:[process.env.NODE_OPTIONS,'--import='+new URL('./capacity-probe.mjs',import.meta.url).href].filter(Boolean).join(' '),
  PMS_S06_COUNTER:file,
 });
 await checkCurrentSchema(f);
 const label='A11 合成前台';
 await f.root.query('UPDATE pms_app.properties SET display_name=$1 WHERE tenant_id=$2 AND id=$3',[label,f.S.tenantId,f.S.propertyId]);
 ok(await f.a.post('business-day/initialize',{businessDay:day}));
 const h=await hotel(f.a),rooms=[];
 for(let i=0;i<100;i++)rooms.push(await h.room());
 const order=await h.book(rooms[0]);
 const browser=await chromium.launch({executablePath:process.env.PMS_C01_CHROMIUM_BINARY||undefined});
 t.after(()=>browser.close());
 const session=await loginDesk(browser,f.first,'linked-fixture',label,/店长/);
 const page=session.page;
 try{
  const boardPath='/api/saas/v1/properties/'+f.S.propertyId+'/workbench';
  const errors=[],unsolicited=[];
  page.on('pageerror',e=>errors.push(e.name));
  page.on('request',r=>{
   const path=new URL(r.url()).pathname;
   if(/\/(history|shifts\/orders|shifts\/unsettled)$/.test(path))unsolicited.push(path);
  });
  const card=page.locator('[data-room="102"]');
  await card.waitFor();
  const live=page.locator('.live:not(.connecting,.retrying)');
  await live.waitFor();
  async function cold(){
   const start=performance.now();
   const [res]=await Promise.all([
    page.waitForResponse(r=>new URL(r.url()).pathname===boardPath&&r.status()===200),
    page.reload({waitUntil:'domcontentloaded'}),
   ]);
   await card.waitFor();
   const ms=rnd(performance.now()-start),raw=await res.body(),v=JSON.parse(raw);
   assert.equal(v.reservations.length,1);
   assert.equal(v.reservations[0].id,order);
   assert.equal(v.rooms.length,100);
   assert.doesNotMatch(raw.toString(),/S06-HIST-/);
   const row=JSON.parse((await readFile(file,'utf8')).trim().split('\n').at(-1));
   assert.ok(row.calls>0);
   await live.waitFor();
   return {firstCardMs:ms,bytes:raw.length,queries:row.calls};
  }
  const zero=[],loaded=[],changes=[];
  for(let i=0;i<3;i++)zero.push(await cold());
  await fillHistory(f.root,{scope:f.S,h,rooms});
  await f.root.query('ANALYZE pms_app.reservations');
  for(let i=0;i<3;i++)loaded.push(await cold());
  for(let i=0;i<10;i++){
   const stateBoard=ok(await f.b.get('workbench',{role:'admin',days:1}));
   const rate=stateBoard.rates.find(r=>r.room_type_id===h.type&&r.stay_date===day);
   const cents=13100+i;
   const target=(cents/100).toFixed(2).replace(/\.00$/,'');
   const start=performance.now();
   const [res]=await Promise.all([
    page.waitForResponse(async r=>new URL(r.url()).pathname===boardPath&&r.status()===200&&(await r.json()).rates?.some(x=>x.room_type_id===h.type&&x.stay_date===day&&Number(x.cents)===cents)),
    f.b.post('daily-rates',{roomTypeId:h.type,date:day,cents,revision:rate.revision}).then(ok),
   ]);
   await card.getByText('¥'+target,{exact:true}).waitFor();
   const v=await res.json();
   assert.notEqual(v.version,stateBoard.version);
   changes.push(rnd(performance.now()-start));
  }
  assert.ok(loaded.every(x=>x.queries<=Math.max(...zero.map(z=>z.queries))&&x.bytes<=Math.max(...zero.map(z=>z.bytes))+128));
  assert.equal(unsolicited.length,0);
  assert.deepEqual(errors,[]);
  t.diagnostic(`desk A11 Chromium ${browser.version()}: zero p95=${pct(zero.map(x=>x.firstCardMs),.95)}ms loaded p95=${pct(loaded.map(x=>x.firstCardMs),.95)}ms queries=${loaded.map(x=>x.queries).join('/')} bytes=${loaded[0].bytes} ratePush p95=${pct(changes,.95)}ms unsolicited=0`);
 }finally{
  await session.context.close();
 }
});

test('desk S06 supplementary capacity: /shifts/orders 10k lookups and housekeeping 1/7/30-day 29-buffer batching',{timeout:180000},async t=>{
 const dir=await mkdtemp(join(tmpdir(),'pms-desk-s06-supp-')),file=join(dir,'counts');
 await writeFile(file,'');
 t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:4}));
 const f=await openDeskCluster(t,{
  NODE_OPTIONS:[process.env.NODE_OPTIONS,'--import='+new URL('./capacity-probe.mjs',import.meta.url).href].filter(Boolean).join(' '),
  PMS_S06_COUNTER:file,
  PMS_S06_COUNTER_SHIFTS:'1',
 });
 await checkCurrentSchema(f);
 const readTraces=async()=>((await readFile(file,'utf8')).split('\n').filter(Boolean).map(line=>JSON.parse(line)));
 for(const [scope,client] of [[f.S,f.a],[f.T,f.sibling],[f.U,f.foreign]]){
  ok(await client.post('business-day/initialize',{businessDay:day}));
  await f.root.query("INSERT INTO pms_app.property_roles VALUES ($1,$2,$3,'housekeeping')",[scope.tenantId,scope.propertyId,f.actor]);
 }
 const h=await hotel(f.a),rooms=[];
 for(let i=0;i<30;i++)rooms.push(await h.room());
 const activeStay=await h.book(rooms[0],day,last);
 await fillHistory(f.root,{scope:f.S,h,rooms});
 await f.root.query('ANALYZE pms_app.reservations');
 const lastCancelled=(await f.root.query(
  "SELECT id,channel_order_no FROM pms_app.reservations WHERE tenant_id=$1 AND property_id=$2 AND status='cancelled' ORDER BY id DESC LIMIT 1",
  [f.S.tenantId,f.S.propertyId]
 )).rows[0];
 assert.ok(lastCancelled);

 // /shifts/orders: last-page channel number, no-match, and room-no match across 10k terminal rows.
 const orderStats={};
 for(const [label,params,check] of [
  ['lastChannel',{role:'admin',range:'history',q:lastCancelled.channel_order_no.toLowerCase()},res=>assert.deepEqual(res.reservations.map(r=>r.id),[lastCancelled.id])],
  ['noMatch',{role:'admin',range:'history',q:'NO-SUCH-S06-ORDER'},res=>assert.deepEqual(res.reservations,[])],
  ['room101Active',{role:'admin',range:'active',q:'101'},res=>assert.deepEqual(res.reservations.map(r=>r.id),[activeStay])],
  ['room101All',{role:'admin',range:'all',q:'101'},res=>{assert.equal(res.reservations.length,50);assert.ok(res.reservations.every(r=>r.room_no==='101'));}],
 ]){
  const before=(await readTraces()).length,httpMs=[];
  for(let i=0;i<5;i++){
   const start=performance.now();
   const res=ok(await (i%2?f.b:f.a).get('shifts/orders',params));
   httpMs.push(rnd(performance.now()-start));
   check(res);
  }
  const rows=(await readTraces()).slice(before);
  assert.equal(rows.length,5);
  assert.ok(rows.every(r=>r.status===200&&r.calls>0));
  orderStats[label]=`n=5 httpP50=${pct(httpMs,.5)}ms httpP95=${pct(httpMs,.95)}ms sqlP95=${pct(rows.map(r=>r.sqlMs),.95)}ms poolWaitP95=${pct(rows.map(r=>r.poolWaitMs),.95)}ms calls=${rows.map(r=>r.calls).join('/')}`;
 }

 // Housekeeping 1/7/30-day with 29 distinct late buffers + same-room next-day non-bleed + sibling multi-day buffer.
 const rule=ok(await f.a.post('hourly-rules',{roomTypeId:h.type,baseMinutes:90,bufferMinutes:30,graceMinutes:7,cents:7200,revision:null}));
 const expected=[];
 for(let i=0;i<29;i++){
  const roomId=rooms[i+1],begin=datePlus(day,i);
  ok(await f.a.post('reservations',{kind:'hourly',roomTypeId:h.type,roomId,channel:'DIRECT',
   expectedPriceCents:7200,expectedHourlyRuleRevision:rule.revision,begin:begin+'T22:20',end:begin+'T23:50'}));
  expected.push({roomId,begin,end:datePlus(day,i+2),kind:'reserved'});
 }
 const nextDay=datePlus(day,1);
 ok(await f.a.post('reservations',{kind:'hourly',roomTypeId:h.type,roomId:rooms[1],channel:'DIRECT',
  expectedPriceCents:7200,expectedHourlyRuleRevision:rule.revision,begin:nextDay+'T02:00',end:nextDay+'T03:30'}));
 const siblingH=await hotel(f.sibling),siblingRoom=await siblingH.room();
 const siblingRule=ok(await f.sibling.post('hourly-rules',{roomTypeId:siblingH.type,baseMinutes:90,bufferMinutes:2910,graceMinutes:7,cents:7200,revision:null}));
 ok(await f.sibling.post('reservations',{kind:'hourly',roomTypeId:siblingH.type,roomId:siblingRoom,channel:'DIRECT',
  expectedPriceCents:7200,expectedHourlyRuleRevision:siblingRule.revision,begin:day+'T22:20',end:day+'T23:50'}));
 const foreignH=await hotel(f.foreign);
 await foreignH.room();

 const hkStats={},hkCalls={};
 for(const days of [1,7,30]){
  const before=(await readTraces()).length,httpMs=[];
  for(let i=0;i<3;i++){
   const start=performance.now();
   const board=ok(await (i%2?f.b:f.a).get('workbench',{role:'housekeeping',days}));
   httpMs.push(rnd(performance.now()-start));
   const raw=JSON.stringify(board);
   assert.doesNotMatch(raw,/S06-HIST-|channel_order_no|reservationId|cents|expectedPrice/);
   const windowEnd=datePlus(day,days);
   const reserved=board.blocks.filter(x=>x.kind==='reserved');
   const expectedSlice=expected.slice(0,days).map(x=>({...x,end:x.end>windowEnd?windowEnd:x.end}));
   if(days>=2)expectedSlice.push({roomId:rooms[1],begin:nextDay,end:datePlus(day,2),kind:'reserved'});
   // Check every expected anonymous block is present, and room 102's day-0 late buffer never merges past date(2).
   const sortKey=x=>`${x.roomId}|${x.begin}|${x.end}`;
   assert.deepEqual(
    reserved.filter(x=>x.roomId!==rooms[0]).sort((x,y)=>sortKey(x).localeCompare(sortKey(y))),
    expectedSlice.sort((x,y)=>sortKey(x).localeCompare(sortKey(y)))
   );
  }
  const rows=(await readTraces()).slice(before);
  assert.equal(rows.length,3);
  assert.ok(rows.every(r=>r.status===200&&r.calls>0));
  hkCalls[days]=rows.map(r=>r.calls);
  hkStats[days]=`n=3 httpP50=${pct(httpMs,.5)}ms httpP95=${pct(httpMs,.95)}ms sqlP95=${pct(rows.map(r=>r.sqlMs),.95)}ms poolWaitP95=${pct(rows.map(r=>r.poolWaitMs),.95)}ms calls=${rows.map(r=>r.calls).join('/')}`;
 }
 assert.ok(Math.max(...hkCalls[1])<Math.min(...hkCalls[7]),`expected 1-day (${hkCalls[1]}) < 7-day (${hkCalls[7]}) SQL calls`);
 assert.ok(Math.max(...hkCalls[7])<=Math.min(...hkCalls[30]),`expected 7-day (${hkCalls[7]}) <= 30-day (${hkCalls[30]}) SQL calls`);

 // Concurrent multi-store housekeeping reads verify no cross-store interference.
 const [sBoard,tBoard,uBoard]=await Promise.all([
  f.a.get('workbench',{role:'housekeeping',days:30}),
  f.sibling.get('workbench',{role:'housekeeping',days:7}),
  f.foreign.get('workbench',{role:'housekeeping',days:7}),
 ]);
 assert.equal(ok(sBoard).rooms.length,30);
 assert.deepEqual(ok(tBoard).blocks.filter(x=>x.kind==='reserved'),[{roomId:siblingRoom,begin:day,end:datePlus(day,4),kind:'reserved'}]);
 assert.deepEqual(ok(uBoard).blocks,[]);

 t.diagnostic(`supplementary shifts/orders lastChannel(${orderStats.lastChannel}) noMatch(${orderStats.noMatch}) room101Active(${orderStats.room101Active}) room101All(${orderStats.room101All}); housekeeping 1d(${hkStats[1]}) 7d(${hkStats[7]}) 30d(${hkStats[30]})`);
});
