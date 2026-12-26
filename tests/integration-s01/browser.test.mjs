import assert from 'node:assert/strict';
import test from 'node:test';
import {chromium} from 'playwright';
import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {makeFixture,day,ok} from '../integration-2b1/helpers.mjs';
import {withOperator,platformUser,clerkPass,platformName,platformPass,sub,call} from './platform-fixture.mjs';
import {openHotelBook} from './hotel-evidence.mjs';

const evidence=process.env.PMS_S01_EVIDENCE_DIR;
async function photo(page,label){
 if(evidence){await mkdir(evidence,{recursive:true});await page.screenshot({path:join(evidence,label+'.png'),animations:'disabled',fullPage:true});}
}
async function visible(page,locator,label){await locator.waitFor({state:'visible'});assert.equal(await locator.isVisible(),true,label);}
async function fits(page){const v=await page.evaluate(()=>[document.documentElement.scrollWidth,document.documentElement.clientWidth]);assert.ok(v[0]<=v[1]+1,'unexpected global horizontal overflow '+v);}
async function platformLogin(page){
 const form=page.getByRole('form',{name:'平台运营登录'});
 await form.getByLabel('运营账号').fill(platformName);await form.getByLabel('密码').fill(platformPass);
 await form.getByRole('button',{name:'登录平台'}).click();
 await page.getByRole('region',{name:'客户清单'}).waitFor();
}
async function hotelLogin(page,origin){
 await page.goto(origin);const form=page.getByRole('form',{name:'员工登录'});
 await form.getByLabel('账号',{exact:true}).fill('linked-clerk');await form.getByLabel('密码',{exact:true}).fill(clerkPass);
 await form.getByRole('button',{name:'登录',exact:true}).click();
 const select=page.getByRole('button',{name:'synthetic',exact:true});
 // One authorized property is allowed to be selected automatically.
 await page.getByText('当前账号：linked-clerk',{exact:true}).waitFor();
 if(await select.count() && await select.first().isVisible())await select.first().click();
 await page.getByTestId('c09-workbench').waitFor();
}
test('S01 Chromium workbench and independent platform at 1440,1024,390; visible renew, restore sales, no platform amount or guest view',{timeout:180000},async t=>{
 const f=await makeFixture(t,{transport:'http'});await f.upgrade('0026');
 const first=await f.open(),second=await f.open();
 const desk=await f.client(second,f.S);await openHotelBook(f,desk);
 const browser=await chromium.launch({executablePath:process.env.PMS_C01_CHROMIUM_BINARY||undefined});t.after(()=>browser.close());
 await withOperator(f.root,async op=>{
  const p=await platformUser(f,op,first,second);
  const key=f.S.tenantId;
  // Same valid account has only a service/usage view and no assigned store, regular employee retains desk work.
  let state=ok(await p.a.get(sub(key)));
  ok(await call(p.a,key,{action:'restrict',reference:'SYN-UI-RESTRICT',expectedVersion:state.version}));
  const staffContext=await browser.newContext(),staff=await staffContext.newPage();
  await hotelLogin(staff,second);
  const service=staff.getByRole('region',{name:'本店服务状态'});
  await visible(staff,service.getByText('新增销售受限',{exact:false}),'restricted employee status');
  assert.match(await service.innerText(),/不能新增订单或房晚（含续住）/);
  assert.match(await service.innerText(),/原有效预订履约、退房、退款、交班、导出和核账仍按原岗位权限办理/);
  for(const width of [1440,1024,390]){
   await staff.setViewportSize({width,height:900});await fits(staff);await photo(staff,'s01-staff-restricted-'+width);
  }
  const portalContext=await browser.newContext(),portal=await portalContext.newPage();
  await portal.goto(first+'/#/platform');await platformLogin(portal);
  const list=portal.getByRole('region',{name:'客户清单'});
  // Same-name fixture customers must remain distinguishable by service status
  // and stable detail ID, not by guessing the first display name.
  const candidates=list.getByRole('button',{name:/synthetic/});
  assert.equal(await candidates.count(),2);
  await list.getByRole('button',{name:/synthetic.*限制新销售/}).click();
  const detail=portal.getByRole('region',{name:'客户服务详情'});
  await detail.getByText('客户编号：'+key,{exact:true}).waitFor();
  assert.doesNotMatch(await portal.locator('body').innerText(),/12150|12050|住客姓名|客账|订单号|交班实收/);
  for(const width of [1440,1024,390]){
   await portal.setViewportSize({width,height:900});await fits(portal);await photo(portal,'s01-platform-'+width);
  }
  const ref='SYN-BROWSER-RENEW',beijing=new Date(Date.now()+30*86400000+8*3600000).toISOString().slice(0,16);
  await detail.getByLabel('办理事项').selectOption('renew');await detail.getByLabel('服务有效至（北京时间）').fill(beijing);await detail.getByLabel('凭证编号').fill(ref);
  await detail.getByRole('button',{name:'核对变更'}).click();
  const confirm=detail.getByRole('region',{name:'确认订阅变更'});
  await confirm.getByText('凭证编号：'+ref,{exact:true}).waitFor();
  const oldVersion=ok(await p.a.get(sub(key))).version;
  const response=portal.waitForResponse(r=>r.request().method()==='POST'&&r.url().endsWith('/commands'));
  await confirm.getByRole('button',{name:'确认办理'}).click();
  const r=await response;assert.equal(r.status(),200);
  const result=await r.json();assert.equal(result.version,oldVersion+1);
  const item=detail.getByRole('region',{name:'订阅审计'}).locator('li').filter({hasText:ref});
  await item.waitFor();assert.equal(await item.count(),1);assert.ok((await item.innerText()).includes(p.actor));
  await staff.getByRole('button',{name:'刷新服务状态'}).click();await service.getByText('可办理新增销售',{exact:false}).waitFor();
  await photo(staff,'s01-staff-restored-390');
  state=ok(await p.b.get(sub(key)));assert.equal(state.ledger.filter(x=>x.reference===ref).length,1);
  assert.equal(state.status,'active');
  await staffContext.close();await portalContext.close();
  t.diagnostic('Chromium '+browser.version()+'; 1440/1024/390; platform operated real API on another instance; renewal reflected selected hotel; screenshots contain only synthetic data.');
 });
});
