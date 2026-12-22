import assert from 'node:assert/strict';
import test from 'node:test';
import { artifact, browserDesk, choose, eventual, matches, ok, screenshot, seed, signIn } from './fixture.mjs';

const roles = { admin:'管理',frontdesk:'前台',housekeeping:'清扫岗' };
const legacy = { admin:'店长',frontdesk:'前台',housekeeping:'客房' };
const button=(page,name)=>page.getByRole('button',{name,exact:true});
const boardPath = store => '/properties/'+store.scope.propertyId+'/workbench';
const thenBoard = (page,store,role) => page.waitForResponse(res=>matches(res,'GET',boardPath(store)) &&
  new URL(res.url()).searchParams.get('role')===role && res.ok());
async function controlLate(page){
  await page.addInitScript(() => {
    const original=window.fetch.bind(window);
    let trap=null;
    window.qaArm=(path)=>{
      let go, took=false; const gate=new Promise(r=>{go=r;});
      trap={path,gate,go,took,accepted:false};
    };
    window.qaCaptured=()=>trap?.accepted===true;
    window.qaRelease=()=>trap?.go();
    window.fetch=async (input,init)=>{
      const url=new URL(typeof input==='string'?input:input.url,location.href);
      const local=trap;
      if(local&&!local.took&&url.pathname.endsWith(local.path)){
        local.took=true;
        // Real successful old-scope response deliberately delivered after the
        // UI changes scope; this shim masks network abort only for this one read.
        const result=await original(input,{...init,signal:undefined});
        local.accepted=result.ok;
        await local.gate;
        return result;
      }
      return original(input,init);
    };
  });
}

async function noFinancialDom(page,marker) {
  const visible=await page.getByTestId('c09-workbench').innerText();
  assert.ok(!visible.includes(marker),'other identity order marker appeared');
  assert.doesNotMatch(visible,/门市价|门市 ¥|预收房款|应收|欠费|住客姓名|免押金入住/);
  assert.equal(await button(page,'夜审 / 日核对').count(),0);
  assert.equal(await button(page,'门店汇总').count(),0);
}

test('2B-2 A09 role matrix: all nine directed role pairs use real session switch and prevent stale responses', {timeout:150000}, async t=>{
  const f=await seed(t), [one,two,other]=f.stores;
  await one.makeRoom('A88');await two.makeRoom('B88');await other.makeRoom('U88');
  const marker='QA-PRIVATE-ORDER-301';
  await one.book(one.room,undefined,undefined,marker);
  const evidence=[];
  for(const [i,from] of Object.keys(roles).entries()) for(const [j,to] of Object.keys(roles).entries()){
    const account='qa-role-'+i+j;
    await f.employee(account,[[one,from],[two,to]]);
    const context=await f.browser.newContext(), page=await context.newPage();
    page.setDefaultTimeout(10000);
    try {
      await controlLate(page);await signIn(page,f.firstApi,account);
      await choose(page,one,legacy[from]);await page.getByTestId('c09-room-A88').waitFor();
      if(from!=='housekeeping') assert.match(await page.getByTestId('c09-room-101').innerText(),new RegExp(marker));
      if(from==='housekeeping') await noFinancialDom(page,marker);
      await page.evaluate(path=>window.qaArm(path),boardPath(one));
      await button(page,'远期排房').click();
      await eventual(()=>page.evaluate(()=>window.qaCaptured()),'old legitimate board not captured');
      const arrival=thenBoard(page,two,to);
      await choose(page,two,legacy[to]);
      const current=await (await arrival).json();
      await page.getByTestId('c09-room-B88').waitFor();
      const after = await page.evaluate(async marker=>{
        let leaked=false;
        const inspect=()=>{
          const workbench=document.querySelector('[data-testid="c09-workbench"]');
          if(workbench?.querySelector('[data-testid="c09-room-A88"]') || workbench?.innerText.includes(marker)) leaked=true;
        };
        const observer=new MutationObserver(inspect);
        observer.observe(document.body,{childList:true,subtree:true,characterData:true});
        window.qaRelease();
        await new Promise(requestAnimationFrame);
        await new Promise(requestAnimationFrame);
        inspect();observer.disconnect();
        return leaked;
      },marker);
      assert.equal(after,false,'stale response flashed an old room/order even transiently');
      assert.equal(await page.getByTestId('c09-store').innerText(),two.label);
      assert.match(await page.getByTestId('c09-role').innerText(),new RegExp(roles[to]));
      assert.equal(await page.getByTestId('c09-room-A88').count(),0);
      assert.equal(await page.getByTestId('c09-room-U88').count(),0);
      assert.equal(await page.getByRole('button',{name:other.label,exact:true}).count(),0);
      assert.equal(await page.getByTestId('c09-search').inputValue(),'');
      if(to==='housekeeping') {
        assert.ok(!current.reservations?.length && !current.rates?.length);
        assert.doesNotMatch(JSON.stringify(current),new RegExp(marker));
        await noFinancialDom(page,marker);
      }
      evidence.push({from,to,oldResponseCaptured:true,oldStoreVisible:false,currentRole:to});
    } finally {
      await page.evaluate(()=>window.qaRelease?.()).catch(()=>{});
      await context.close();
    }
  }
  assert.equal(evidence.length,9);
  await artifact('c09-role-matrix.json',evidence);
});

test('2B-2 A09 failed logout locks every tab; dirty draft is offered before store switch; offline blocks writes', {timeout:90000},async t=>{
  const f=await seed(t), [one,two]=f.stores;
  const account='qa-desk-switch';
  await f.employee(account,[[one,'frontdesk'],[two,'housekeeping']]);
  const context=await f.browser.newContext();
  try {
    const first=await context.newPage(), second=await context.newPage();
    [first,second].forEach(p=>p.setDefaultTimeout(9000));
    await signIn(first,f.firstApi,account);await choose(first,one,'前台');
    await second.goto(f.firstApi);
    await second.getByTestId('c09-room-101').waitFor();
    await first.getByTestId('c09-room-101').click();
    const book=first.getByTestId('c09-book');
    const input=book.locator('input:enabled').first();
    await input.waitFor();
    const type=await input.getAttribute('type');
    await input.fill(type==='date'?'2027-04-11':'QA-UNSAVED');
    const switchStore=first.getByRole('dialog').getByRole('button',{name:two.label,exact:true});
    await Promise.all([
      first.waitForEvent('dialog').then(async d=>{assert.match(d.message(),/未提交草稿/);await d.dismiss();}),
      switchStore.click(),
    ]);
    assert.equal(await first.getByTestId('c09-store').innerText(),one.label);
    assert.ok(await book.isVisible());
    await Promise.all([first.waitForEvent('dialog').then(d=>d.accept()),switchStore.click()]);
    await first.getByText(two.label+' · 客房',{exact:true}).waitFor();
    await second.getByText(two.label+' · 客房',{exact:true}).waitFor();
    assert.equal(await first.getByTestId('c09-book').count(),0);
    await noFinancialDom(first,'QA-UNSAVED');
    await context.setOffline(true);
    await eventual(async()=>/离线/.test(await first.getByTestId('c09-connection').innerText()),'offline indication absent');
    await screenshot(first,'C09-offline');
    assert.equal(await first.getByRole('button',{name:/新建预订/}).count(),0);
    await context.setOffline(false);
    await first.getByTestId('c09-room-101').waitFor();
    await first.route('**/api/saas/v1/auth/logout', route=>route.abort());
    await button(first,'退出登录').click();
    for(const p of [first,second]) await p.getByRole('heading',{name:'退出未确认，已锁屏'}).waitFor();
    await first.reload();
    const third=await context.newPage();await third.goto(f.firstApi);
    for(const p of [first,second,third]){
      await p.getByRole('heading',{name:'退出未确认，已锁屏'}).waitFor();
      assert.equal(await p.getByTestId('c09-workbench').count(),0);
    }
    await screenshot(first,'C09-logout-lock');
    await first.unroute('**/api/saas/v1/auth/logout');
    await button(first,'重试退出').click();
    await first.getByRole('form',{name:'员工登录'}).waitFor();
    await second.getByRole('form',{name:'员工登录'}).waitFor();
  } finally {await context.close();}
});
