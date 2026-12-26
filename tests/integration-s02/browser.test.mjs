import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {chromium} from 'playwright';
import {openHotelBook} from '../integration-s01/hotel-evidence.mjs';
import {clerkPass,withOperator} from '../integration-s01/platform-fixture.mjs';
import {newSupport,supportPassword,purpose,setup} from './fixture.mjs';

async function photo(page,name){
 const where=process.env.PMS_S02_EVIDENCE_DIR;if(!where)return;
 await mkdir(where,{recursive:true});await page.screenshot({path:join(where,name+'.png'),animations:'disabled',fullPage:true});
}
async function login(page,origin,account,password,portal=false){
 await page.goto(origin+(portal?'/#/support':'/'));
 const form=page.getByRole('form',{name:portal?'客服登录':'员工登录'});
 await form.getByLabel('账号',{exact:true}).fill(account);await form.getByLabel('密码',{exact:true}).fill(password);
 await form.getByRole('button',{name:portal?'登录客服台':'登录',exact:true}).click();
}
async function fit(page){const [w,v]=await page.evaluate(()=>[document.documentElement.scrollWidth,document.documentElement.clientWidth]);assert.ok(w<=v+1,'horizontal overflow '+w+'/'+v);}
test('S02 Chromium: named customer grant through actual workbench; second API support login reads only aggregate; revoke and customer audit',{timeout:150000},async t=>{
 const f=await setup(t);const book=await openHotelBook(f,f.a);
 await f.root.query('UPDATE pms_app.properties SET display_name=$1 WHERE tenant_id=$2 AND id=$3',['S02-合成一店',f.S.tenantId,f.S.propertyId]);
 const browser=await chromium.launch({executablePath:process.env.PMS_C01_CHROMIUM_BINARY||undefined});t.after(()=>browser.close());
 const errors=[];
 await withOperator(f.root,async op=>{
  const support=await newSupport(op,f.first,f.second);
  const staffCtx=await browser.newContext(),portalCtx=await browser.newContext();
  try{
   const staff=await staffCtx.newPage(),desk=await portalCtx.newPage();for(const p of [staff,desk])p.on('pageerror',e=>errors.push(e.message));
   await login(staff,f.first,'linked-fixture',clerkPass);
   await staff.getByRole('button',{name:'S02-合成一店',exact:true}).click();
   await staff.getByTestId('s02-property-open').click();
   const area=staff.getByRole('region',{name:'本店客服授权'}),logs=area.getByRole('region',{name:'本店支持记录'});
   await login(desk,f.second,support.account,supportPassword,true);
   const operator=desk.getByRole('region',{name:'客服工作台'}),svc=operator.getByRole('form',{name:'服务状态查询'});
   await svc.getByLabel('客户编号').fill(f.S.tenantId);await svc.getByRole('button',{name:'查询服务状态'}).click();
   await svc.getByText(/服务状态：/).waitFor();await operator.getByText('暂无有效授权。',{exact:true}).waitFor();
   assert.equal(await desk.getByTestId('s02-read-diagnostic').count(),0);
   assert.equal(await desk.getByTestId('c09-workbench').count(),0);
   await area.getByLabel('客服编号').fill(support.id);await area.getByRole('button',{name:'核对客服',exact:true}).click();
   await area.getByText(support.name,{exact:true}).waitFor();
   await area.getByLabel('支持用途').selectOption(purpose);
   const beijing=new Date(Date.now()+86400000+8*3600000).toISOString().slice(0,16);await area.getByLabel('截止时间（北京时间）').fill(beijing);
   assert.equal(await area.getByRole('button',{name:'核对授权',exact:true}).isEnabled(),false);
   await area.getByRole('checkbox',{name:/允许读取脱敏运行诊断/}).check();
   await area.getByRole('button',{name:'核对授权',exact:true}).click();
   const grantResponse=staff.waitForResponse(r=>r.request().method()==='POST'&&r.url().endsWith('/support/grants'));
   await area.getByRole('button',{name:'确认授权',exact:true}).click();
   const receiptResponse=await grantResponse;assert.equal(receiptResponse.status(),200);
   const receipt=await receiptResponse.json();assert.equal(receipt.propertyId,f.S.propertyId);
   await desk.getByRole('button',{name:'刷新授权',exact:true}).click();
   await desk.getByTestId('s02-read-diagnostic').click();const result=desk.getByRole('region',{name:'脱敏运行诊断'});
   await result.getByText(/房间数量：1/).waitFor();
   assert.ok(!(await desk.locator('body').innerText()).includes(book.id));
   assert.doesNotMatch(await operator.innerText(),/客账|入住押金|住客姓名|12050|12150/);
   for(const width of [1440,1024,390]){
    for(const [p,n] of [[staff,'owner'],[desk,'support']]){await p.setViewportSize({width,height:900});await fit(p);await photo(p,n+'-'+width);}
   }
   await area.getByTestId('s02-revoke').click();
   const revokeResponse=staff.waitForResponse(r=>r.request().method()==='POST'&&r.url().endsWith('/revoke'));
   await area.getByRole('button',{name:'确认撤销',exact:true}).click();assert.equal((await revokeResponse).status(),200);
   // Do not refresh or click support after customer revokes: the server denies the very
   // next read and a previously painted aggregate disappears at the next bounded poll.
   const refused=await support.one.post('/platform/support/grants/'+receipt.grantId+'/read',{action:'read_service_diagnostics',...f.S});
   assert.equal(refused.status,403);assert.equal(refused.data.code,'SUPPORT_ACCESS_DENIED');
   await operator.getByText('暂无有效授权。',{exact:true}).waitFor({timeout:8500});assert.equal(await result.count(),0);
   await area.getByRole('button',{name:'刷新授权与记录',exact:true}).click();
   const lines=logs.locator('li').filter({hasText:receipt.grantId});
   await lines.nth(3).waitFor();assert.equal(await lines.count(),4);
   assert.equal(await lines.filter({hasText:support.id}).count(),2);
   assert.equal(await lines.filter({hasText:receipt.operationId}).count(),1);
   assert.deepEqual(errors,[]);
   await photo(staff,'owner-revoked-390');await photo(desk,'support-revoked-390');
   t.diagnostic('Chromium '+browser.version()+'; dedicated operator login/real workbench, two API instances, 3 viewports. Authentication used only synthetic accounts.');
  }finally{await Promise.all([staffCtx.close(),portalCtx.close()]);}
 });
});
