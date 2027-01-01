import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';
import {clerkPass} from '../integration-s01/platform-fixture.mjs';
import {day, makeFixture, ok} from '../integration-2b1/helpers.mjs';

test('desk feedback identifies the source page and build, replays the original version after an interrupted response', {timeout:90000}, async t=>{
  const f=await makeFixture(t,{transport:'http'});
  await f.upgrade('0030');
  const entry=fileURLToPath(new URL('../../dist/desk/server/apps/api/src/main.js',import.meta.url));
  const [first,second]=await Promise.all([f.open(entry),f.open(entry)]);
  const a=await f.client(second,f.S);
  await f.root.query('UPDATE pms_app.properties SET display_name=$1 WHERE tenant_id=$2 AND id=$3',
    ['合成反馈甲店',f.S.tenantId,f.S.propertyId]);
  ok(await a.post('business-day/initialize',{businessDay:day}));
  const browser=await chromium.launch({executablePath:process.env.PMS_C01_CHROMIUM_BINARY||undefined});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:390,height:844}});
  page.setDefaultTimeout(12000);
  const button=name=>page.getByRole('button',{name,exact:true});
  await page.goto(first+'/#/platform');
  await page.getByRole('form',{name:'平台运营登录'}).waitFor();
  assert.equal(await button('登录').count(),0);
  await page.goto(first+'/#/support');
  await page.getByRole('form',{name:'客服登录'}).waitFor();
  await page.goto(first+'/');
  const loginVersion=page.locator('.loginFoot .buildLabel');
  await loginVersion.waitFor();
  const loginBuild=await loginVersion.getAttribute('title');
  await page.locator('input[name=account]').fill('linked-fixture');
  await page.locator('input[name=password]').fill(clerkPass);
  await button('登录').click();
  await page.locator('.property').filter({hasText:'合成反馈甲店'}).getByRole('button',{name:/店长/}).click();
  await button('排房日历').click();
  await page.locator('.calendar').waitFor();
  await button('问题反馈').click();
  const panel=page.getByTestId('b08-feedback');
  const build=await panel.getByTestId('feedback-version').innerText();
  assert.match(build,/^desk@[\w.-]+\+(?:[a-f0-9]{12}~?|local)$/);
  assert.ok(build.length<=30);
  assert.equal(loginBuild,build);
  for(const [width,height] of [[390,844],[1024,768],[1366,768],[2560,1280]]){
    await page.setViewportSize({width,height});
    const current=page.locator('.shell .buildLabel:visible');
    assert.equal(await current.count(),1);
    assert.equal(await current.getAttribute('title'),build);
    assert.equal(await current.locator('code').innerText(),build.split('+')[1]);
    const box=await current.boundingBox();
    assert.ok(box&&box.y>=0&&box.y+box.height<=height&&box.x>=0&&box.x+box.width<=width,'build in viewport '+width);
  }
  await page.setViewportSize({width:390,height:844});
  assert.equal(await panel.getByLabel('所在页面').inputValue(),'排房日历');
  const copies=[];
  await page.route('**/properties/*/feedback*',async route=>{
    const request=route.request();
    if(request.method()==='POST'){
      copies.push(request.postDataJSON());
      if(copies.length===1){await route.fetch(); await route.abort(); return;}
    }
    await route.continue();
  });
  await panel.getByLabel('问题描述').fill('合成日历反馈');
  await panel.getByTestId('b08-feedback-submit').click();
  await panel.getByTestId('b08-feedback-notice').waitFor();
  const pendingKey=await page.evaluate(()=>Object.keys(sessionStorage).find(k=>k.startsWith('pms.b08.feedback.pending.v1:')));
  assert.ok(pendingKey);
  await button('今日房态').click();
  await button('问题反馈').click();
  const retry=panel.getByTestId('b08-feedback-retry');
  await retry.click();
  await panel.getByText('合成日历反馈',{exact:true}).waitFor();
  assert.equal(copies.length,2);
  assert.equal(copies[0].appVersion,build);
  assert.deepEqual(copies[0],copies[1]);
  const list=ok(await a.get('feedback',{role:'admin'}));
  assert.equal(list.items.length,1);
  assert.equal(list.items[0].appVersion,build);
  assert.equal(list.items[0].pageName,'排房日历');

  // Simulate a record saved by a previous build and one created before version snapshots.
  for(const version of ['desk@0.1.0-dev+123456789abc',undefined]){
    const pending={op:randomUUID(),description:'旧版合成反馈',pageName:'房务中心',
      relatedRef:'',lastError:'',attachmentIds:[],appVersion:version};
    await button('今日房态').click();
    await page.evaluate(([key,record])=>sessionStorage.setItem(key,JSON.stringify(record)),[pendingKey,pending]);
    await button('问题反馈').click();
    await retry.click();
    await panel.getByTestId('b08-feedback-notice').filter({hasText:'反馈已提交'}).waitFor();
    assert.equal(copies.at(-1).appVersion,version??'web-b09');
  }
});
