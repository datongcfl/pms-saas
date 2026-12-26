import assert from 'node:assert/strict';
import test from 'node:test';
import {chromium} from 'playwright';
import {randomUUID} from 'node:crypto';
import {hashPassword} from '../../dist/server/packages/identity/src/secrets.js';
import {clerkPass} from '../integration-s01/platform-fixture.mjs';
import {day} from '../integration-2b1/helpers.mjs';
import {setup,ok,enabled,deferred} from './fixture.mjs';

async function browserPage(t,f){
 const browser=await chromium.launch({executablePath:process.env.PMS_C01_CHROMIUM_BINARY||undefined});
 t.after(()=>browser.close());
 const page=await browser.newPage();
 await page.goto(f.first);
 const form=page.getByRole('form',{name:'员工登录'});
 await form.getByLabel('账号',{exact:true}).fill('linked-fixture');
 await form.getByLabel('密码',{exact:true}).fill(clerkPass);
 await form.getByRole('button',{name:'登录',exact:true}).click();
 await page.getByRole('button',{name:'模型合成甲店',exact:true}).click();
 return page;
}
async function prepare(f){
 for(const [i,label] of [[f.S,'模型合成甲店'],[f.T,'模型合成乙店'],[f.U,'模型合成丙店']])
  await f.root.query('UPDATE pms_app.properties SET display_name=$1 WHERE tenant_id=$2 AND id=$3',[label,i.tenantId,i.propertyId]);
 ok(await f.a.post('business-day/initialize',{businessDay:day}));
 ok(await f.sibling.post('business-day/initialize',{businessDay:day}));
}
test('S04 workbench: late actual response cannot follow store/role/session transition; disabled model leaves ordinary front desk available',{timeout:140000},async t=>{
 const f=await setup(t);await prepare(f);
 ok(await f.a.post('ai/config',enabled()));
 await f.root.query("INSERT INTO pms_app.property_roles VALUES ($1,$2,$3,'housekeeping')",[f.S.tenantId,f.S.propertyId,f.actor]);
 const page=await browserPage(t,f),errors=[];page.on('pageerror',e=>errors.push(e.message));
 const region=page.getByRole('region',{name:'本店模型治理'});
 await page.getByTestId('s04-open').click();
 await region.getByText('模型已启用',{exact:true}).waitFor();
 // Delay a real server response in the browser transport, not an invented API result.
 const hold=deferred(),received=deferred(),returned=deferred();
 t.after(()=>hold.resolve());
 await page.route('**/ai/ask',async route=>{
  try{const response=await route.fetch();received.resolve(response.status());await hold.promise;await route.fulfill({response});}
  catch{received.resolve(-1);}finally{returned.resolve();}
 },{times:1});
 await region.getByRole('button',{name:'提交模拟任务'}).click();
 assert.equal(await received.promise,200,'real synthetic model request completed');
 await page.getByRole('button',{name:'模型合成乙店',exact:true}).click();
 await page.getByTestId('s04-open').click();
 await region.getByText('模型已关闭',{exact:true}).waitFor();
 hold.resolve();await returned.promise;
 assert.equal(await region.getByRole('region',{name:'模拟任务结果'}).count(),0);
 assert.equal(await region.getByRole('button',{name:'提交模拟任务'}).isDisabled(),true);
 assert.equal(await page.getByTestId('c10-checkin-primary').isVisible(),true);
 await page.getByRole('button',{name:'模型合成甲店',exact:true}).click();
 await page.getByTestId('s04-open').click();
 await region.getByText('模型已启用',{exact:true}).waitFor();
 await region.getByRole('button',{name:'提交模拟任务'}).click();
 await region.getByRole('region',{name:'模拟任务结果'}).waitFor();
 await page.getByRole('combobox',{name:'切换岗位'}).selectOption('housekeeping');
 await region.waitFor({state:'detached'});
 assert.equal(await page.getByTestId('s04-open').count(),0);
 await page.getByRole('combobox',{name:'切换岗位'}).selectOption('admin');
 await page.getByTestId('s04-open').click();
 await region.getByText('模型已启用',{exact:true}).waitFor();
 assert.equal(await region.getByRole('region',{name:'模拟任务结果'}).count(),0);
 await page.getByRole('button',{name:'退出登录',exact:true}).click();
 await page.getByRole('form',{name:'员工登录'}).waitFor();
 assert.equal(await page.getByTestId('s04-open').count(),0);
 assert.deepEqual(errors,[]);
});
test('S04 actual workbench without a local model does not promise model success or block ordinary operations',{timeout:110000},async t=>{
 const f=await setup(t,{model:false});await prepare(f);
 const page=await browserPage(t,f);
 await page.getByTestId('s04-open').click();
 const region=page.getByRole('region',{name:'本店模型治理'});
 await region.getByText('模型已关闭',{exact:true}).waitFor();
 assert.equal(await region.getByRole('button',{name:'提交模拟任务'}).isDisabled(),true);
 assert.equal(await page.getByTestId('c10-checkin-primary').isVisible(),true);
 assert.equal(f.frames.length,0);
});

test('S04 two distinct authorized admins: external shutdown automatically removes displayed and delayed results while ordinary PMS remains available',{timeout:140000},async t=>{
 const f=await setup(t);await prepare(f);
 const adminId=randomUUID(),account='s04-fixture-second-admin';
 await f.root.query('INSERT INTO pms_app.users(id,account_name) VALUES ($1,$2)',[adminId,account]);
 await f.root.query('INSERT INTO pms_identity.credentials(user_id,password_digest) VALUES ($1,$2)',[adminId,await hashPassword(clerkPass)]);
 await f.root.query('INSERT INTO pms_app.tenant_memberships(tenant_id,user_id) VALUES ($1,$2)',[f.S.tenantId,adminId]);
 await f.root.query("INSERT INTO pms_app.property_roles VALUES ($1,$2,$3,'admin')",[f.S.tenantId,f.S.propertyId,adminId]);
 await f.root.query('INSERT INTO pms_identity.property_access(tenant_id,property_id,user_id) VALUES ($1,$2,$3)',[f.S.tenantId,f.S.propertyId,adminId]);
 const second=await f.client(f.second,f.S,account);
 const toggle=async enabled=>{
  const current=ok(await second.get('ai/config',{role:'admin'}));
  return ok(await second.post('ai/config',{role:'admin',enabled,endpointId:enabled?'local-synthetic':null,dailyLimit:10,expectedVersion:current.version}));
 };
 await toggle(true);
 const page=await browserPage(t,f);
 const panel=page.getByRole('region',{name:'本店模型治理'}),result=panel.getByRole('region',{name:'模拟任务结果'});
 await page.getByTestId('s04-open').click();
 await panel.getByText('模型已启用',{exact:true}).waitFor();
 await panel.getByRole('button',{name:'提交模拟任务'}).click();await result.waitFor();
 await toggle(false);
 // No manual refresh: the bounded automatic validity check must hide old output.
 await panel.getByText('模型已关闭',{exact:true}).waitFor({timeout:9000});
 await result.waitFor({state:'detached'});
 assert.equal(await panel.getByRole('button',{name:'提交模拟任务'}).isDisabled(),true);
 assert.equal(await page.getByTestId('c10-checkin-primary').isVisible(),true);
 await toggle(true);await panel.getByText('模型已启用',{exact:true}).waitFor({timeout:9000});
 assert.equal(await result.count(),0);
 const hold=deferred(),received=deferred(),returned=deferred();t.after(()=>hold.resolve());
 await page.route('**/ai/ask',async route=>{
  try{const response=await route.fetch();received.resolve(response.status());await hold.promise;await route.fulfill({response});}
  catch{received.resolve(-1);}finally{returned.resolve();}
 },{times:1});
 await panel.getByRole('button',{name:'提交模拟任务'}).click();
 assert.equal(await received.promise,200);
 await toggle(false);
 await panel.getByText('模型已关闭',{exact:true}).waitFor({timeout:9000});
 hold.resolve();await returned.promise;
 await toggle(true);await panel.getByText('模型已启用',{exact:true}).waitFor({timeout:9000});
 assert.equal(await result.count(),0);
 assert.equal(await page.getByTestId('c10-checkin-primary').isVisible(),true);
 // A failed read is not proof of continuing authority. Simulate only an
 // ordinary interrupted projection response while the real API is still up.
 await panel.getByRole('button',{name:'提交模拟任务'}).click();await result.waitFor();
 await page.route('**/ai/config?*',route=>route.abort(),{times:1});
 await panel.getByRole('alert').waitFor({timeout:9000});
 await result.waitFor({state:'detached'});
 assert.equal(await page.getByTestId('c10-checkin-primary').isVisible(),true);
 await panel.getByText('模型已启用',{exact:true}).waitFor({timeout:9000});
 assert.equal(await result.count(),0);
});

test('S04 ordinary connection loss and collapse preserve same-scope request ID with exactly one model dispatch',{timeout:140000},async t=>{
 const f=await setup(t);await prepare(f);ok(await f.a.post('ai/config',enabled()));
 const page=await browserPage(t,f),panel=page.getByRole('region',{name:'本店模型治理'});
 await page.getByTestId('s04-open').click();await panel.getByText('模型已启用',{exact:true}).waitFor();
 const hold=deferred(),committed=deferred(),dropped=deferred();t.after(()=>hold.resolve());
 let firstKey;
 await page.route('**/ai/ask',async route=>{
  try{firstKey=route.request().headers()['idempotency-key'];const response=await route.fetch();committed.resolve(response.status());await hold.promise;await route.abort();}
  catch{committed.resolve(-1);}finally{dropped.resolve();}
 },{times:1});
 const before=f.frames.length;
 await panel.getByRole('button',{name:'提交模拟任务'}).click();
 assert.equal(await committed.promise,200);assert.ok(typeof firstKey==='string');
 await page.context().setOffline(true);hold.resolve();await dropped.promise;
 const pending=panel.getByRole('region',{name:'未确认请求'});
 await pending.getByText(firstKey,{exact:false}).waitFor();
 await page.getByTestId('s04-open').click();await page.getByTestId('s04-open').click();
 await page.context().setOffline(false);
 await panel.getByText('模型已启用',{exact:true}).waitFor({timeout:12000});
 assert.equal(await panel.getByRole('button',{name:'提交模拟任务'}).isDisabled(),true);
 const replay=page.waitForRequest(r=>r.method()==='POST'&&r.url().endsWith('/ai/ask'));
 await pending.getByRole('button',{name:'以原操作号重试'}).click();
 assert.equal((await replay).headers()['idempotency-key'],firstKey);
 await panel.getByRole('region',{name:'模拟任务结果'}).waitFor();
 assert.equal(f.frames.length,before+1,'one model dispatch across same-scope lost response and replay');
 assert.equal(await pending.count(),0);
 assert.equal(await page.getByTestId('c10-checkin-primary').isVisible(),true);
});

test('S04 authorized front desk and manager use only minimal status and guidance; each role starts without previous result',{timeout:140000},async t=>{
 const f=await setup(t);await prepare(f);ok(await f.a.post('ai/config',enabled()));
 for(const role of ['frontdesk','manager','housekeeping'])await f.root.query('INSERT INTO pms_app.property_roles VALUES ($1,$2,$3,$4)',[f.S.tenantId,f.S.propertyId,f.actor,role]);
 const page=await browserPage(t,f),panel=page.getByRole('region',{name:'本店模型治理'}),result=panel.getByRole('region',{name:'模拟任务结果'});
 for(const role of ['frontdesk','manager']){
  const roles=page.getByRole('combobox',{name:'切换岗位'});
  if(await roles.inputValue()!==role)await roles.selectOption(role);
  await page.getByTestId('s04-open').click();
  await panel.getByText('模型已启用',{exact:true}).waitFor();
  assert.equal(await panel.getByRole('form',{name:'本店模型配置'}).count(),0);
  assert.equal(await panel.getByText('已配置安全引用（不提供密钥值）',{exact:true}).count(),0);
  assert.equal(await result.count(),0);
  await panel.getByRole('button',{name:'提交模拟任务'}).click();await result.waitFor();
  const dispatched=f.frames.length;
  await panel.getByRole('button',{name:'当前房态（人工查看，不发送给模型）'}).click();
  await page.getByRole('button',{name:'今日房态',exact:true}).waitFor();
  assert.equal(f.frames.length,dispatched);
 }
 await page.getByRole('combobox',{name:'切换岗位'}).selectOption('housekeeping');
 await panel.waitFor({state:'detached'});assert.equal(await page.getByTestId('s04-open').count(),0);
 await page.getByRole('combobox',{name:'切换岗位'}).selectOption('admin');
 await page.getByTestId('s04-open').click();await panel.getByRole('form',{name:'本店模型配置'}).waitFor();
 assert.equal(await result.count(),0);
});
