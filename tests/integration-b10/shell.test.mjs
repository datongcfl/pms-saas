import assert from 'node:assert/strict';
import test from 'node:test';
import {full} from '../integration-b08/fixture.mjs';
import {signIn,choose} from '../integration-b02/helpers.mjs';

function collectExternal(page,origin){const found=[];page.on('request',request=>{if(!/^https?:/i.test(request.url()))return;if(new URL(request.url()).origin!==new URL(origin).origin)found.push(request.url());});return found;}

test('B10-1 warm-grey shell: 210/64 nav, 320 task rail, real owner KPI, employee hidden, zero external requests',{timeout:300000},async t=>{
  const f=await full(t),s=f.stores[0];
  const admin=await f.browser.newPage({viewport:{width:1440,height:900}});
  const adminExternal=collectExternal(admin,s.api);
  await signIn(admin,s.api,s.owner);await choose(admin,s,'店长');
  await admin.getByTestId('c09-workbench').waitFor();
  const kpi=admin.getByTestId('c10-owner-kpi');await kpi.waitFor({timeout:15000});
  await admin.waitForFunction(()=>{const el=document.querySelector('[data-testid="c10-owner-kpi"]');return !!el&&!el.textContent.includes('正在读取今日经营概览')&&[...el.querySelectorAll('.c09-kpi-value strong')].some(node=>node.textContent!=='—');});
  const kpiText=await kpi.innerText();
  for(const label of ['在住 / 总房','空净 / 空脏','今日入住','今日退房','未结清订单'])assert.ok(kpiText.includes(label),label);
  assert.equal(await admin.locator('.c09-top .c09-view-switch').getByRole('button',{name:'今日房态',exact:true}).count(),1);
  assert.equal(await admin.locator('.c09-top .c09-view-switch').getByRole('button',{name:'远期排房',exact:true}).count(),1);
  assert.equal(await admin.getByTestId('c10-checkin-primary').isVisible(),true);
  const navWidth=await admin.locator('.c09-nav').evaluate(el=>el.getBoundingClientRect().width);
  const queueWidth=await admin.locator('.c09-queue').evaluate(el=>el.getBoundingClientRect().width);
  assert.ok(Math.abs(navWidth-210)<2,'expanded nav is '+navWidth+'px');
  assert.ok(Math.abs(queueWidth-320)<2,'queue is '+queueWidth+'px');

  await admin.getByTestId('c10-nav-toggle').click();
  await admin.waitForFunction(()=>{const el=document.querySelector('.c09-nav');return el&&Math.abs(el.getBoundingClientRect().width-64)<2;});
  assert.equal(await admin.getByTestId('c10-nav-toggle').getAttribute('aria-expanded'),'false');
  await admin.getByTestId('c10-nav-toggle').click();
  await admin.waitForFunction(()=>{const el=document.querySelector('.c09-nav');return el&&Math.abs(el.getBoundingClientRect().width-210)<2;});
  await admin.getByTestId('c10-queue-toggle').click();
  await admin.waitForFunction(()=>{const el=document.querySelector('.c09-queue');return el&&Math.abs(el.getBoundingClientRect().width-56)<2;});
  assert.equal(await admin.getByTestId('c10-queue-toggle').getAttribute('aria-expanded'),'false');
  await admin.getByTestId('c10-queue-toggle').click();
  await admin.waitForFunction(()=>{const el=document.querySelector('.c09-queue');return el&&Math.abs(el.getBoundingClientRect().width-320)<2;});

  await admin.locator('.c09-top .c09-view-switch').getByRole('button',{name:'远期排房',exact:true}).click();
  await admin.getByTestId('c09-calendar-7').waitFor();
  await admin.locator('.c09-top .c09-view-switch').getByRole('button',{name:'今日房态',exact:true}).click();
  await admin.getByTestId('c09-room-101').waitFor();
  await admin.getByTestId('c10-checkin-primary').click();
  await admin.getByRole('dialog').waitFor();
  await admin.getByRole('button',{name:'关闭操作'}).click();
  await admin.getByTestId('b08-feedback-open').click();
  await admin.getByTestId('b08-feedback').waitFor({timeout:10000});
  await admin.getByRole('button',{name:'关闭操作'}).click();
  assert.deepEqual(adminExternal,[]);
  await admin.close();

  const manager=await f.browser.newPage({viewport:{width:1440,height:900}});
  await signIn(manager,s.api,s.manager);await choose(manager,s,'值班经理');
  await manager.getByTestId('c09-workbench').waitFor();
  await manager.getByTestId('c10-owner-kpi').waitFor({timeout:15000});
  await manager.waitForFunction(()=>{const el=document.querySelector('[data-testid="c10-owner-kpi"]');return !!el&&!el.textContent.includes('正在读取今日经营概览')&&[...el.querySelectorAll('.c09-kpi-value strong')].some(node=>node.textContent!=='—');});
  assert.ok((await manager.getByTestId('c10-owner-kpi').innerText()).includes('今日入住'));
  await manager.close();

  const desk=await f.browser.newPage({viewport:{width:390,height:900}});
  const deskExternal=collectExternal(desk,s.api),overview=[];
  desk.on('request',request=>{if(new URL(request.url()).pathname.endsWith('/shifts/overview'))overview.push(request.url());});
  await signIn(desk,s.api,s.desk);await choose(desk,s,'前台');
  await desk.getByTestId('c09-workbench').waitFor();
  assert.equal(await desk.getByTestId('c10-owner-kpi').count(),0);
  await desk.getByTestId('c10-checkin-primary').waitFor();
  for(const control of [desk.getByTestId('c09-search'),desk.getByRole('button',{name:/^待办/}),desk.getByTestId('c09-store'),desk.getByTestId('c09-day')]){
    assert.ok(await control.evaluate(node=>{const box=node.getBoundingClientRect(),top=document.elementFromPoint(box.x+box.width/2,box.y+box.height/2);return box.width>0&&box.height>0&&box.left>=0&&box.right<=innerWidth&&!!top&&node.contains(top);}),'head control hidden or covered at 390');
  }
  await new Promise(resolve=>setTimeout(resolve,300));
  assert.equal(overview.length,0,'front desk must not request owner overview');
  assert.deepEqual(deskExternal,[]);
  await desk.setViewportSize({width:1440,height:900});
  await desk.waitForFunction(()=>{const el=document.querySelector('.c09-nav');return el&&Math.abs(el.getBoundingClientRect().width-210)<2;});
  assert.equal(await desk.getByTestId('c10-owner-kpi').count(),0);
  await desk.close();
});
