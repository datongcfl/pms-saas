import test from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';
import {clerkPass} from '../integration-s01/platform-fixture.mjs';
import {makeFixture} from '../integration-2b1/helpers.mjs';

const button=(page,name)=>page.getByRole('button',{name,exact:true});
async function signIn(page,account='linked-clerk'){
  await page.locator('input[name=account]').fill(account);
  await page.locator('input[name=password]').fill(clerkPass);
  await button(page,'登录').click();
  await page.getByRole('heading',{name:'选择门店与岗位'}).waitFor();
}

async function setup(t){
  const f=await makeFixture(t,{transport:'http'});
  await f.upgrade('0030');
  const entry=fileURLToPath(new URL('../../dist/desk/server/apps/api/src/main.js',import.meta.url));
  const [origin,second]=await Promise.all([f.open(entry),f.open(entry)]);
  const browser=await chromium.launch({executablePath:process.env.PMS_C01_CHROMIUM_BINARY||undefined});
  t.after(()=>browser.close());
  const context=await browser.newContext({viewport:{width:390,height:844}});
  context.setDefaultTimeout(12000);
  const page=await context.newPage();
  await page.goto(origin);
  await signIn(page);
  return {f,origin,second,browser,context,page};
}

test('existing employees claim a second property, new employees set their password, spent invites stay invalid', {timeout:90000},async t=>{
  const {f,page,second,browser}=await setup(t);
  const admin=await browser.newContext();
  const post=async(path,data,status)=>{
    const response=await admin.request.post(second+'/api/saas/v1'+path,{data,headers:{Origin:second}});
    assert.equal(response.status(),status);
    if(status!==204)return response.json();
  };
  await f.root.query('UPDATE pms_app.properties SET display_name=$1 WHERE tenant_id=$2 AND id=$3',
    ['合成乙店',f.T.tenantId,f.T.propertyId]);
  await post('/auth/login',{account:'linked-fixture',password:clerkPass},204);
  const {selectionVersion}=await post('/me/properties/select',f.T,200);
  const invite=account=>post('/me/staff/invite',{account,role:'housekeeping',selectionVersion},201);
  const {code}=await invite('linked-clerk');
  assert.equal(await page.locator('.property').count(),1);
  const claim=async()=>{
    await page.getByText('领取员工邀请',{exact:true}).click();
    const form=page.getByRole('form',{name:'领取员工邀请'});
    assert.equal(await form.locator('input[type=password]').count(),0);
    await form.getByLabel('邀请码').fill(code);
    await button(form,'领取邀请').click();
  };
  await claim();
  const target=page.locator('.property').filter({hasText:'合成乙店'});
  await target.getByRole('button',{name:/客房/}).waitFor();
  assert.equal(await page.locator('.property').count(),2);
  assert.equal(await target.getByRole('button').count(),1);
  await claim();
  await page.getByText('邀请码已过期、已使用或已撤销。',{exact:true}).waitFor();
  await button(page,'退出账号').click();
  await signIn(page);
  await target.getByRole('button',{name:/客房/}).waitFor();
  await button(page,'退出账号').click();
  const next=await invite('desk-recruit');
  await button(page,'接受邀请').click();
  await page.locator('input[name=code]').fill(next.code);
  await page.locator('input[name=password]').fill(clerkPass);
  await button(page,'接受邀请').click();
  await signIn(page,'desk-recruit');
  await target.getByRole('button',{name:/客房/}).waitFor();
  assert.equal(await page.locator('.property').count(),1);
});

test('failed logout locks peers until explicit sign-in, unavailable shared markers never resume the previous session', {timeout:90000},async t=>{
  const {page,context,origin}=await setup(t);
  const peer=await context.newPage();
  await peer.goto(origin);
  await peer.locator('.property').waitFor();
  for (const tab of [page,peer]) {
    await tab.evaluate(()=>{
      sessionStorage.setItem('pms.b08.feedback.pending.v1:synthetic-peer',JSON.stringify({description:'合成换班反馈'}));
      sessionStorage.setItem('unrelated','preserve');
      localStorage.setItem('pms.c09.pending.v1.synthetic-scope','synthetic-operation');
    });
  }
  await page.route('**/auth/logout',route=>route.abort());
  await button(page,'退出账号').click();
  await button(page,'重新确认退出').waitFor();
  await button(peer,'重新认证').waitFor();
  for (const tab of [page,peer]) {
    assert.equal(await tab.locator('.property').count(),0);
    assert.deepEqual(await tab.evaluate(()=>[
      sessionStorage.getItem('pms.b08.feedback.pending.v1:synthetic-peer'),
      sessionStorage.getItem('unrelated'),
      localStorage.getItem('pms.c09.pending.v1.synthetic-scope')
    ]),[null,'preserve','synthetic-operation']);
  }
  await peer.reload();
  await button(peer,'重新认证').click();
  assert.equal(await peer.locator('.property').count(),0);
  assert.equal(await button(peer,'接受邀请').count(),0);
  await signIn(peer,'linked-fixture');
  for (const tab of [page,peer]) {
    await tab.getByText(/当前账号\s*linked-fixture/).waitFor();
    assert.equal(await tab.locator('.property').count(),3);
    assert.equal(await tab.getByText(/linked-clerk/).count(),0);
  }
  const blocked=await context.newPage();
  await blocked.addInitScript(()=>{
    Object.defineProperty(window,'localStorage',{get(){throw new DOMException('Storage unavailable');}});
    Object.defineProperty(document,'cookie',{get(){return '';},set(){}});
  });
  let reads=0;
  blocked.on('request',request=>{if(request.url().endsWith('/me/properties'))reads++;});
  await blocked.goto(origin);
  await button(blocked,'重新认证').waitFor();
  assert.equal(reads,0);
  assert.equal(await blocked.locator('.property').count(),0);
  await button(blocked,'重新认证').click();
  await signIn(blocked);
  assert.ok(reads>0);
});
