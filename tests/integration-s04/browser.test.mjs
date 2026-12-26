import test from 'node:test';
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {clerkPass} from '../integration-s01/platform-fixture.mjs';
import {setup,ok} from './fixture.mjs';
test('S04 real browser admin enables local simulation, views fixed guidance, shows no old result after property change; three widths',{timeout:160000},async t=>{
 const f=await setup(t);
 for(const [c,s,name] of [[f.a,f.S,'合成模型一店'],[f.sibling,f.T,'合成模型二店']]){
  assert.equal((await c.post('business-day/initialize',{businessDay:'2027-04-10'})).status,200);
  await f.root.query('UPDATE pms_app.properties SET display_name=$1 WHERE tenant_id=$2 AND id=$3',[name,s.tenantId,s.propertyId]);
 }
 const browser=await chromium.launch({executablePath:process.env.PMS_C01_CHROMIUM_BINARY||undefined});t.after(()=>browser.close());
 const page=await browser.newPage(),errors=[];page.on('pageerror',()=>errors.push('pageerror'));
 await page.goto(f.first+'/');const login=page.getByRole('form',{name:'员工登录'});
 await login.getByLabel('账号',{exact:true}).fill('linked-fixture');await login.getByLabel('密码',{exact:true}).fill(clerkPass);
 await login.getByRole('button',{name:'登录',exact:true}).click();
 await page.getByRole('button',{name:'合成模型一店',exact:true}).click();
 await page.getByTestId('s04-open').click();
 const form=page.getByRole('form',{name:'本店模型配置'});
 await form.getByRole('checkbox',{name:'启用本地模拟模型'}).check();await form.getByLabel('每日调用额度').fill('2');
 await form.getByRole('button',{name:'核对模型配置'}).click();
 const saved=page.waitForResponse(r=>r.request().method()==='POST'&&r.url().endsWith('/ai/config'));
 await page.getByRole('button',{name:'确认保存模型配置'}).click();assert.equal((await saved).status(),200);
 const help=page.getByRole('region',{name:'模拟 AI 管家'});await help.getByLabel('模拟任务').selectOption('room_status');
 const responded=page.waitForResponse(r=>r.request().method()==='POST'&&r.url().endsWith('/ai/ask'));
 await help.getByRole('button',{name:'提交模拟任务'}).click();assert.equal((await responded).status(),200);
 const result=page.getByRole('region',{name:'模拟任务结果'});await result.getByText(/请在房态页核对房间与订单/).waitFor();
 assert.equal(f.frames.length,1);assert.equal(f.frames[0].body.action,'room_status');
 for(const width of [1440,1024,390]){
  await page.setViewportSize({width,height:900});
  const [actual,view]=await page.evaluate(()=>[document.documentElement.scrollWidth,document.documentElement.clientWidth]);assert.ok(actual<=view+1,'horizontal overflow '+width);
  const dir=process.env.PMS_S04_EVIDENCE_DIR;if(dir){await mkdir(dir,{recursive:true});await page.screenshot({path:join(dir,'s04-result-'+width+'.png'),fullPage:true,animations:'disabled'});}
 }
 await page.getByRole('button',{name:'合成模型二店',exact:true}).click();
 await page.getByTestId('s04-open').click();await page.getByText('模型已关闭',{exact:true}).waitFor();assert.equal(await result.count(),0);
 assert.deepEqual(errors,[]);t.diagnostic('Chromium '+browser.version()+'; actual local simulator and real workbench; no guest or credential in screenshots');
});
