import test from 'node:test';
import {spawnSync} from 'node:child_process';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import {seed,signIn,choose,ok,screenshot,eventual} from '../integration-b02/helpers.mjs';
import {nodeProcess,migrations,repo} from '../helpers/process.mjs';

test('third batch: store admin creates a floor, type and room; scoped replay, used numbers and non-admin access', {timeout:300000},async t=>{
  const f=await seed(t,{bootstrapEvidence:false,migrateBeyondB02:async({cwd,ownerUrl,root})=>{
    const result=await nodeProcess(migrations,{cwd,args:['up','0024'],env:{DATABASE_URL:ownerUrl}}).exited;
    assert.equal(result.code,0,result.stderr);
    assert.equal((await root.query('SELECT max(version) v FROM pms_meta.schema_migrations')).rows[0].v,'0024');
  }});
  const [s,other]=f.stores;
  // A newly provisioned test store has neither a business day nor seeded room inventory.
  // Provisioning is fixture setup via the existing operator, not a public workbench operation.
  const blank={owner:'catalog-blank-owner',label:'合成新门店'};
  const opened=spawnSync(process.execPath,[join(repo,'dist/server/packages/identity/src/operator.js'),'provision'],{
    cwd:repo,encoding:'utf8',input:JSON.stringify({tenantName:'合成筹备中',propertyName:blank.label,account:blank.owner,password:'synthetic-b02-employee'}),
    env:{...process.env,DATABASE_URL:'',PMS_IDENTITY_OPERATOR_URL:f.dbUrls.operator},timeout:15000
  });
  assert.equal(opened.status,0,opened.stderr);
  const fresh=await f.browser.newPage({viewport:{width:390,height:844}});await signIn(fresh,s.api,blank.owner);await choose(fresh,blank,'店长');
  await fresh.getByTestId('store-catalog-open').click();const blankEditor=fresh.getByTestId('store-catalog');
  await blankEditor.getByText('本店还没有楼层。').waitFor();
  await blankEditor.getByRole('button',{name:/^房间 ·/}).click();await blankEditor.getByText('请先创建至少一个楼层和一个房型。').waitFor();
  assert.ok(await blankEditor.getByRole('button',{name:'保存房间'}).isDisabled());
  await fresh.close();
  const page=await f.browser.newPage({viewport:{width:1440,height:900}});page.setDefaultTimeout(15000);
  await signIn(page,s.api,s.owner);await choose(page,s,'店长');
  const launch=page.getByTestId('store-catalog-open'),editor=page.getByTestId('store-catalog');
  const btn=(name)=>editor.getByRole('button',{name,exact:true});
  await launch.click();
  const select=async(kind)=>{await editor.getByRole('button',{name:new RegExp('^'+kind+' ·')}).click();};
  const floor='湖畔楼层',type='庭院套间',room='庭北-9';
  const fill=async(c,n)=>{await editor.getByLabel('本店编码').fill(c);await editor.getByLabel('显示名称').fill(n);};
  await fill('LAKE',floor);
  let original;const postRoute=async route=>{
    if(route.request().method()!=='POST')return route.continue();
    original=route.request().postDataJSON().operationId;
    const committed=await route.fetch();assert.equal(committed.status(),200);await route.abort();
  };
  await page.route('**/me/catalog',postRoute);
  await btn('保存楼层').click();
  await editor.getByText('未拿到可确认的回执。保留原操作号，请勿重新建档。').waitFor();
  await page.unroute('**/me/catalog',postRoute);
  // Browser reload clears unsubmitted details. Only the operation ID, action and digest survive.
  await page.reload();await launch.click();await editor.getByText(original,{exact:true}).waitFor();
  await fill('DIFFERENT',floor);let attempts=0;
  const count=route=>{if(route.request().method()==='POST'){assert.equal(route.request().postDataJSON().operationId,original);attempts++;}return route.continue();};
  await page.route('**/me/catalog',count);await btn('按原操作号核对').click();
  await editor.getByText('有未决建档，请填写原来提交的内容，按原号核对。').waitFor();
  assert.equal(attempts,0);
  await fill('lake',floor);await btn('按原操作号核对').click();
  await editor.getByText('楼层已建档：'+floor).waitFor();
  assert.equal(attempts,1);await page.unroute('**/me/catalog',count);
  assert.equal((await f.root.query('select count(*)::int n from pms_app.operations where operation_id=$1',[original])).rows[0].n,1);
  assert.equal((await f.root.query('select count(*)::int n from pms_app.audit_events where operation_id=$1',[original])).rows[0].n,1);
  const tasks=[{width:1440,kind:'楼层'},{width:1024,kind:'房型'},{width:390,kind:'房间'}];
  for(const {width,kind} of tasks){
    await page.setViewportSize({width,height:900});await select(kind);
    if(kind==='楼层'){await fill('LAKE','另一名称');assert.ok(await btn('保存楼层').isDisabled());await fill('','');}
    if(kind==='房型'){
      await fill('COURT',type);
      let releasePost,markCommitted;
      const committed=new Promise(r=>{markCommitted=r;}),released=new Promise(r=>{releasePost=r;});
      const holdResponse=async route=>{const response=await route.fetch();markCommitted();await released;await route.fulfill({response});};
      await page.route('**/me/catalog',holdResponse);
      try {
        await btn('保存房型').click();await committed;
        assert.ok(await editor.getByLabel('本店编码').isDisabled(),'code cannot be edited during submitted operation');
        assert.ok(await editor.getByLabel('显示名称').isDisabled(),'name cannot be edited during submitted operation');
        assert.equal(await editor.getByLabel('本店编码').inputValue(),'COURT');
        assert.equal(await editor.getByLabel('显示名称').inputValue(),type);
        assert.ok(await btn('按原操作号核对').isDisabled(),'cannot resubmit while waiting for receipt');
      }finally{releasePost();await page.unrouteAll({behavior:'wait'});}
      await editor.getByText('房型已建档：'+type).waitFor();
      await editor.getByLabel('本店编码').fill('NEW');
      await editor.getByLabel('显示名称').fill('下一笔草稿');
      assert.equal(await editor.getByLabel('本店编码').inputValue(),'NEW');
      assert.equal(await editor.getByLabel('显示名称').inputValue(),'下一笔草稿');
      await fill('','');
    }
    if(kind==='房间'){
      await editor.getByLabel('实体房号').fill(room);
      assert.ok(await btn('保存房间').isDisabled(),'no default assignment');
      await editor.getByLabel('所属楼层').selectOption({label:floor+'（LAKE）'});
      await editor.getByLabel('所属房型').selectOption({label:type+'（COURT）'});
      let releasePost,markCommitted;
      const committed=new Promise(r=>{markCommitted=r;}),released=new Promise(r=>{releasePost=r;});
      const holdResponse=async route=>{const response=await route.fetch();markCommitted();await released;await route.fulfill({response});};
      await page.route('**/me/catalog',holdResponse);
      try{
        const chosenFloor=await editor.getByLabel('所属楼层').inputValue();
        const chosenType=await editor.getByLabel('所属房型').inputValue();
        await btn('保存房间').click();await committed;
        assert.ok(await editor.getByLabel('实体房号').isDisabled());
        assert.ok(await editor.getByLabel('所属楼层').isDisabled());
        assert.ok(await editor.getByLabel('所属房型').isDisabled());
        assert.equal(await editor.getByLabel('实体房号').inputValue(),room);
        assert.equal(await editor.getByLabel('所属楼层').inputValue(),chosenFloor);
        assert.equal(await editor.getByLabel('所属房型').inputValue(),chosenType);
      }finally{releasePost();await page.unrouteAll({behavior:'wait'});}
      await editor.getByText('房间已建档：'+room).waitFor();
      await editor.getByText(room+' · '+floor+' / '+type+' · 启用').waitFor();
    }
    await screenshot(page,'third-batch-catalog-'+width);
    assert.ok(await page.locator('dialog[open]').evaluate(n=>n.scrollWidth<=n.clientWidth+2),'dialog overflow at '+width);
  }
  const scopeId=s.scope.propertyId;
  const c=ok(await s.admin.call('/me/catalog?role=admin&selectionVersion='+s.admin.selectionVersion));
  const created=c.rooms.find(x=>x.room_no===room);
  assert.equal(c.property.id,scopeId);assert.equal(c.floors.find(x=>x.id===created.floor_id).code,'LAKE');
  ok(await s.admin.catalog('room.enabled',{roomId:created.id,revision:created.revision,enabled:false}));
  await btn('刷新本店档案').click();await editor.getByText(room+' · '+floor+' / '+type+' · 停用').waitFor();
  await editor.getByLabel('实体房号').fill(room);await editor.getByText('本店已有该房号；停用也保留原房号。').waitFor();
  assert.equal(await btn('保存房间').isDisabled(),true);
  page.on('dialog',d=>void d.accept());
  await page.getByRole('dialog').getByRole('button',{name:other.label,exact:true}).click();await launch.click();
  await editor.getByText(other.label,{exact:true}).waitFor();await editor.getByRole('heading',{name:'已建楼层'}).waitFor();
  assert.ok(!(await editor.innerText()).includes(floor));assert.equal(await editor.getByLabel('显示名称').inputValue(),'');
  await fill('LAKE','另一店楼层');await btn('保存楼层').click();await editor.getByText('楼层已建档：另一店楼层').waitFor();
  const desk=await f.browser.newPage();
  await signIn(desk,s.api,s.desk);await choose(desk,s,'前台');
  assert.equal(await desk.getByTestId('store-catalog-open').count(),0);
  const employee=await f.client(s.api,s.scope,s.desk);
  assert.equal((await employee.call('/me/catalog?role=frontdesk&selectionVersion='+employee.selectionVersion)).status,403);
  assert.equal((await employee.catalog('floor.create',{role:'frontdesk',code:'NORIGHT',displayName:'不应写入'})).status,403);
  assert.equal((await f.root.query("select count(*)::int n from pms_app.floors where code='NORIGHT'")).rows[0].n,0);
  const dual='catalog-admin-desk';await f.employee(dual,[[s,'frontdesk'],[s,'admin']]);
  const mixed=await f.browser.newPage();
  await signIn(mixed,s.api,dual);await mixed.getByRole('button',{name:s.label,exact:true}).click();await mixed.getByTestId('c09-workbench').waitFor();
  await mixed.getByLabel('切换岗位').selectOption('admin');await mixed.getByTestId('store-catalog-open').click();
  const mixedEditor=mixed.getByTestId('store-catalog');await mixedEditor.getByText(floor+' · LAKE').waitFor();
  // Hold a completed read until after a real role switch; the old result must not remount the editor.
  let release,signalRead;
  const responseReady=new Promise(r=>{signalRead=r;}),released=new Promise(r=>{release=r;});
  const delayed=async route=>{const response=await route.fetch();signalRead();await released;await route.fulfill({response}).catch(()=>{});};
  await mixed.route('**/me/catalog?**',delayed);
  try{
    await mixedEditor.getByRole('button',{name:'刷新本店档案'}).click();await responseReady;
    await mixed.getByRole('dialog').getByLabel('切换岗位').selectOption('frontdesk');
    await eventual(async()=>await mixed.getByTestId('c09-role').innerText()==='前台','delayed catalog read must not block switching working role');
    release();await mixed.unrouteAll({behavior:'wait'});
    assert.equal(await mixed.getByTestId('store-catalog').count(),0);
    assert.equal(await mixed.getByTestId('store-catalog-open').count(),0);
    assert.equal(await mixed.getByText(floor+' · LAKE',{exact:true}).count(),0);
  }finally{release();await mixed.close();}
  await page.close();await desk.close();
});
