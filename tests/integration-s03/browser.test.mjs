import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {chromium} from 'playwright';
import {clerkPass} from '../integration-s01/platform-fixture.mjs';
import {app,setup,seed,assignBody,roomState,ok} from './fixture.mjs';
async function photo(page,name){
 const dir=process.env.PMS_S03_EVIDENCE_DIR;if(!dir)return;
 await mkdir(dir,{recursive:true});await page.screenshot({path:join(dir,name+'.png'),fullPage:true,animations:'disabled'});
}
test('Chromium front desk application handoff: admin approves one original request, later execution only, room changes once; second property sees no old approvals; cashier has no management entry',{timeout:160000},async t=>{
 const f=await setup(t),s=await seed(f),q=assignBody(s);ok(await f.sibling.post('business-day/initialize',{businessDay:'2027-04-10'}));
 for(const [i,label] of [[f.S,'合成一店'],[f.T,'合成二店']])await f.root.query('UPDATE pms_app.properties SET display_name=$1 WHERE tenant_id=$2 AND id=$3',[label,i.tenantId,i.propertyId]);
 const browser=await chromium.launch({executablePath:process.env.PMS_C01_CHROMIUM_BINARY||undefined});t.after(()=>browser.close());
 const mgr=await browser.newPage(),cashier=await browser.newPage(),errors=[];for(const p of [mgr,cashier])p.on('pageerror',e=>errors.push(e.message));
 async function login(p,account){
  await p.goto(f.first+'/');const form=p.getByRole('form',{name:'员工登录'});
  await form.getByLabel('账号',{exact:true}).fill(account);await form.getByLabel('密码',{exact:true}).fill(clerkPass);
  await form.getByRole('button',{name:'登录',exact:true}).click();
  await p.getByRole('button',{name:'合成一店',exact:true}).click();
 }
 await mgr.bringToFront();await login(mgr,'linked-fixture');await mgr.getByTestId('s03-open').click();
 const region=mgr.getByRole('region',{name:'本店外部应用'}),form=region.getByRole('form',{name:'新建应用授权'});
 await form.getByLabel('应用名称',{exact:true}).fill('合成排房应用');
 await form.getByLabel('截止时间（北京时间）').fill(new Date(Date.now()+86400000+8*3600000).toISOString().slice(0,16));
 await form.getByRole('checkbox',{name:/读取房号、房型与房态/}).check();
 await form.getByRole('checkbox',{name:/申请排房/}).check();
 await form.getByRole('button',{name:'核对应用授权'}).click();
 const created=mgr.waitForResponse(r=>r.request().method()==='POST'&&r.url().endsWith('/integrations/grants'));
 await region.getByRole('button',{name:'确认创建授权'}).click();const responseCreate=await created;assert.equal(responseCreate.status(),200);
 const {grantId}=await responseCreate.json();const field=mgr.getByTestId('s03-credential');await field.waitFor();
 const secret=await field.textContent();assert.ok(typeof secret==='string'&&/^s03_[a-f0-9]{64}$/.test(secret),'expected one-time application credential');
 const retained=await mgr.evaluate(value=>[...Object.values(localStorage),...Object.values(sessionStorage)].some(x=>String(x).includes(value)),secret);assert.equal(retained,false);
 await region.getByRole('button',{name:'已保存，隐藏凭据'}).click();await field.waitFor({state:'detached'});
 const channel=app(f.second,f.S,secret),key=randomUUID(),pending=ok(await channel.cmd('assign_room',q,key));
 await region.getByRole('button',{name:'刷新应用记录'}).click();
 await region.getByRole('button',{name:'核对排房申请'}).click();
 const confirm=region.getByRole('region',{name:'操作确认'});
 await confirm.getByRole('button',{name:'确认批准此笔排房'}).waitFor();
 for(const width of [1440,1024,390]){
  await mgr.setViewportSize({width,height:900});const [doc,view]=await mgr.evaluate(()=>[document.documentElement.scrollWidth,document.documentElement.clientWidth]);assert.ok(doc<=view+1,'overflow '+width);
  assert.equal(await mgr.getByTestId('s03-credential').count(),0);
  assert.equal((await mgr.locator('body').innerText()).includes(secret),false,'never capture the credential in evidence');
  await photo(mgr,'approval-'+width);
 }
 const response=mgr.waitForResponse(r=>r.request().method()==='POST'&&r.url().endsWith('/integrations/approvals/'+pending.approvalId+'/approve'));
 await confirm.getByRole('button',{name:'确认批准此笔排房'}).click();assert.equal((await response).status(),200);
 assert.equal(ok(await channel.get(pending.approvalId)).status,'approved');assert.equal((await roomState(f,q.reservationId)).room,null);
 ok(await channel.exec(pending.approvalId,key));ok(await channel.exec(pending.approvalId,key));
 assert.deepEqual(await roomState(f,q.reservationId),{room:s.roomId,revision:q.revision+1});
 await region.getByRole('button',{name:'撤销',exact:true}).click();
 const revoked=mgr.waitForResponse(r=>r.request().method()==='POST'&&r.url().endsWith('/integrations/grants/'+grantId+'/revoke'));
 await region.getByRole('button',{name:'确认撤销应用授权'}).click();assert.equal((await revoked).status(),200);
 assert.equal((await channel.get(pending.approvalId)).status,403);
 await mgr.getByRole('button',{name:'合成二店',exact:true}).click();await mgr.getByTestId('s03-open').click();
 await region.getByText('本店还没有应用授权。',{exact:true}).waitFor();await region.getByText('暂无排房申请。',{exact:true}).waitFor();assert.equal(await region.getByText(pending.approvalId,{exact:false}).count(),0);assert.equal(await region.getByText('合成排房应用',{exact:false}).count(),0);
 await login(cashier,'linked-clerk');await cashier.getByTestId('c09-workbench').waitFor();assert.equal(await cashier.getByTestId('s03-open').count(),0);
 assert.deepEqual(errors,[]);t.diagnostic('Chromium '+browser.version()+'; actual workbench three widths, two API instances; synthetic accounts only. No credential is included in evidence.');
});
