import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { DAY, artifact, choose, eventual, ok, screenshot, seed, signIn } from './fixture.mjs';

const button=(page,name)=>page.getByRole('button',{name,exact:true});
const board=s=>'/properties/'+s.scope.propertyId+'/workbench';

test('C10 A01: official enrollment, two tenants/three stores, role boundaries and historical attribution after revocation', {timeout:100000}, async t=>{
  const f=await seed(t,{bootstrapEvidence:'C10-A01-bootstrap.json'});
  const [one,two,other]=f.stores;
  const account='c10-a01-shared';
  const actor=await f.employee(account,[[one,'admin'],[two,'frontdesk']]);
  const a=await f.client(f.firstApi,one.scope,account);
  const b=await f.client(f.secondApi,two.scope,account);
  const c=await f.client(f.secondApi,other.scope,other.desk);
  const identity=ok(await a.call('/me/properties'));
  assert.deepEqual(identity.properties.map(s=>[s.display_name,s.roles]).sort(),[[one.label,['admin']],[two.label,['frontdesk']]].sort());
  const selection=async (client,target)=>client.call('/me/properties/select',{
    tenantId:target.scope.tenantId,propertyId:target.scope.propertyId,
  });
  const standardDenial=r=>[r.status,r.data.code];
  assert.deepEqual(standardDenial(await selection(a,other)),[404,'STORE_NOT_AVAILABLE']);
  const unknown={scope:{tenantId:other.scope.tenantId,propertyId:randomUUID()}};
  assert.deepEqual(standardDenial(await selection(a,unknown)),[404,'STORE_NOT_AVAILABLE']);
  for(const store of [one,two]) assert.deepEqual(standardDenial(await selection(c,store)),[404,'STORE_NOT_AVAILABLE']);

  await one.makeRoom('A88');await two.makeRoom('B88');await other.makeRoom('C88');
  const ownA=await one.book();
  const ownB=await two.book();
  const ownC=await other.book();
  const hiddenCases=[];
  const attempt=async(client,id)=>{
    const scoped = 'reservations/'+id;
    const read = await client.get(scoped+'/account');
    const operationId=randomUUID();
    const write=await client.post(scoped+'/folio',{category:'booking_deposit',cents:100,method:'cash'},operationId);
    assert.equal((await f.root.query('SELECT 1 FROM pms_app.operations WHERE operation_id=$1',[operationId])).rowCount,0);
    assert.equal((await f.root.query('SELECT 1 FROM pms_app.audit_events WHERE operation_id=$1',[operationId])).rowCount,0);
    return {read:standardDenial(read),write:standardDenial(write)};
  };
  for(const [legit,hidden,tag] of [[a,ownB,'甲一→甲二，未切店对象不可见'],[a,ownC,'甲→乙'],[c,ownA,'乙→甲']]) {
    const missing=await attempt(legit,randomUUID());
    assert.deepEqual(await attempt(legit,hidden),missing);
    assert.deepEqual(missing,{read:[404,'RESERVATION_NOT_FOUND'],write:[409,'FOLIO_CONFLICT']});
    hiddenCases.push({tag,...missing,sideEffects:0});
  }
  const crossPaths=[];
  for(const [legit,hidden,reservation] of [[a,two,ownB],[a,other,ownC],[c,one,ownA]]) {
    const target=board(hidden)+'?selectionVersion='+legit.selectionVersion;
    const read=standardDenial(await legit.call(target));
    const operationId=randomUUID();
    // A documented command carrying the caller's actual selected session, not
    // a forged or modified identity. An unselected path must have no effects.
    const write=standardDenial(await legit.call('/properties/'+hidden.scope.propertyId+'/reservations/'+reservation+'/folio',{
      selectionVersion:legit.selectionVersion,category:'booking_deposit',cents:100,method:'cash',
    },operationId));
    assert.deepEqual(read,[409,'STORE_SELECTION_CHANGED']);
    assert.deepEqual(write,read);
    assert.equal((await f.root.query('SELECT 1 FROM pms_app.operations WHERE operation_id=$1',[operationId])).rowCount,0);
    crossPaths.push({read,write,receipts:0});
  }
  assert.equal(ok(await b.get('reservations/'+ownB+'/account')).bookingDepositHeldCents,0);
  const lock=await b.post('reservations/'+ownB+'/night-price',{stayDate:DAY,cents:0});
  assert.deepEqual(standardDenial(lock),[403,'STORE_ROLE_REQUIRED']);

  ok(await b.post('reservations/'+ownB+'/check-in',{
    roomId:two.room,revision:1,depositWaived:true,depositCents:0,depositMethod:null,
    roomPaymentCents:0,roomPaymentMethod:null,quotedCents:two.first+two.second,
  }));
  const grantOp=randomUUID();
  ok(await two.admin.post('cleaning-confirm-permissions/'+actor,{enabled:true},grantOp));
  const grantAudit=(await f.root.query('SELECT command,actor_id,property_id FROM pms_app.audit_events WHERE operation_id=$1',[grantOp])).rows;
  assert.deepEqual(grantAudit,[{command:'cleaning.permission',actor_id:two.scope.userId,property_id:two.scope.propertyId}]);
  const entryOp=randomUUID();
  ok(await b.post('reservations/'+ownB+'/folio',{category:'room_payment',cents:18800,method:'cash'},entryOp));
  const catalog=()=>f.root.query(`
    SELECT operation_id,command,actor_id,tenant_id,property_id FROM pms_app.audit_events
     WHERE operation_id=$1`,[entryOp]).then(q=>q.rows);
  const charge=()=>f.root.query(`
    SELECT actor_id,tenant_id,property_id,category,cents::int,room_id,room_type_id
      FROM pms_app.folio_entries WHERE reservation_id=$1`,[ownB]).then(q=>q.rows);
  const before={audit:await catalog(),entries:await charge()};
  assert.equal(before.audit.length,1);
  assert.equal(before.audit[0].command,'folio.post');
  assert.deepEqual(before.entries,[{actor_id:actor,tenant_id:two.scope.tenantId,property_id:two.scope.propertyId,
    category:'room_payment',cents:18800,room_id:two.room,room_type_id:two.type}]);
  const [manager,desk] = await Promise.all([f.browser.newPage(),f.browser.newPage()]);
  try {
    await signIn(manager,f.firstApi,two.owner);await choose(manager,two,'店长');
    await signIn(desk,f.secondApi,account);await choose(desk,two,'前台');
    assert.equal(await button(desk,'夜审 / 日核对').count(),0);
    assert.equal(await button(desk,'确认补锁').count(),0);
    await screenshot(desk,'C10-A01-frontdesk');
    await button(manager,'停用 '+account).click();
    await button(manager,'启用 '+account).waitFor();
    assert.deepEqual(standardDenial(await b.post('reservations/'+ownB+'/folio',{category:'room_payment',cents:100,method:'cash'})),[403,'STORE_ROLE_REQUIRED']);
    await desk.reload();
    await desk.getByText('当前账号：'+account,{exact:true}).waitFor();
    assert.equal(await button(desk,two.label).count(),0);
    assert.equal(await button(desk,one.label).count(),1);
    assert.equal(await button(desk,other.label).count(),0);
    assert.deepEqual({audit:await catalog(),entries:await charge()},before,
      'employee revocation must not rewrite historical financial scope, actor or audit');
    assert.equal(ok(await two.admin.get('reservations/'+ownB+'/account')).externalCents,18800);
    await screenshot(manager,'C10-A01-employee-disabled');
  } finally {await desk.close();await manager.close();}
  const managerApi=await f.client(f.secondApi,two.scope,two.manager);
  ok(await two.admin.post('reservations/'+ownB+'/folio',{category:'room_payment',cents:two.first+two.second-18800,method:'cash'}));
  for(let night=0;night<2;++night) {
    const preview=ok(await managerApi.get('night-audit/preview'));
    ok(await managerApi.post('night-audit/run',preview));
  }
  const checkout=ok(await two.admin.get('reservations/'+ownB+'/checkout-preview'));
  ok(await two.admin.post('reservations/'+ownB+'/check-out',{quoteVersion:checkout.quoteVersion}));
  const stableFolio=ok(await two.admin.get('reservations/'+ownB+'/folio'));
  const rooms=(await two.admin.call('/me/catalog?selectionVersion='+two.admin.selectionVersion)).data.rooms;
  const physicalRoom=rooms.find(r=>r.id===two.room);
  const renamed=ok(await two.admin.catalog('room.rename',{roomId:two.room,revision:physicalRoom.revision,roomNo:'旧101'}));
  const disabled=ok(await two.admin.catalog('room.enabled',{roomId:two.room,revision:renamed.revision,enabled:false}));
  assert.deepEqual(ok(await two.admin.get('reservations/'+ownB+'/folio')),stableFolio);
  assert.ok(stableFolio.entries.every(e=>e.room_id===two.room&&e.room_type_id===two.type));

  // Repeat sealed C07's controlled catalog metadata change, but on a genuinely
  // completed stay established entirely through the business endpoints above.
  // No formal room-type rename endpoint exists in 0014; never imply that this
  // maintenance-only fixture operation was performed by a hotel web role.
  const typeView=async()=>ok(await two.admin.call('/me/catalog?selectionVersion='+two.admin.selectionVersion))
    .roomTypes.find(type=>type.id===two.type);
  const originalType=await typeView();
  assert.equal(originalType.display_name,'标准房');
  const historics=async()=>({
    entries:(await f.root.query(`SELECT to_jsonb(e) AS row FROM pms_app.folio_entries e
      WHERE (e.tenant_id,e.property_id,e.reservation_id)=($1,$2,$3) ORDER BY e.id`,
      [two.scope.tenantId,two.scope.propertyId,ownB])).rows,
    audit:await catalog(),
  });
  const ledgerBeforeTypeRename=await historics();
  const displayName='标准房（合成改名）';
  const changeTypeName=(name)=>f.root.query(
    'UPDATE pms_app.room_types SET display_name=$4 WHERE (tenant_id,property_id,id)=($1,$2,$3)',
    [two.scope.tenantId,two.scope.propertyId,two.type,name],
  );
  let renamedType, ledgerAfterTypeRename;
  try {
    assert.equal((await changeTypeName(displayName)).rowCount,1,'only the synthetic type metadata row may change');
    renamedType=await typeView();
    assert.deepEqual(renamedType,{...originalType,display_name:displayName});
    assert.deepEqual(ok(await two.admin.get('reservations/'+ownB+'/folio')),stableFolio);
    ledgerAfterTypeRename=await historics();
    assert.deepEqual(ledgerAfterTypeRename,ledgerBeforeTypeRename,
      'type-label changes must not rewrite original financial rows, actor or audit');
  } finally {
    assert.equal((await changeTypeName(originalType.display_name)).rowCount,1);
  }
  assert.deepEqual(await typeView(),originalType);
  await eventual(async()=>+(await f.root.query('SELECT count(*) n FROM pms_app.outbox WHERE attempts>0')).rows[0].n>0,
    'the independent worker did not consume any assigned synthetic event');
  await artifact('C10-A01-identity.json',{
    scopedRoles:identity.properties.map(s=>[s.display_name,s.roles]),
    externalSelection:[404,'STORE_NOT_AVAILABLE'], hiddenCases,crossPaths,
    deskNightPrice:[403,'STORE_ROLE_REQUIRED'], deskNightPriceControlPresent:false,
    afterRevocation:{retainedHistory:true,oldStoreWrite:[403,'STORE_ROLE_REQUIRED'],otherAssignedStoreVisible:true},
    originalFinancialEvidence:before,
    cleaningPermissionAudit:grantAudit, managerOfficialNightAudit:true,
    postCheckoutCatalogHistory:{officialRoomRename:true,officialRoomDisable:true,disabledRevision:disabled.revision,unchangedFolio:true},
    workerHandledEventQueue:true,
    originalC07TypeRename:{
      isolation:'已走正式开通、建房型、入住、夜审和结账后，仅在临时库受控改房型显示名称；0014 无正式改名入口。',
      before:originalType, after:renamedType, restored:true, officialCatalogResponse:true,
      officialHistoricalFolioUnchanged:true, beforeRows:ledgerBeforeTypeRename, afterRows:ledgerAfterTypeRename,
    },
    notVerified:['未验正式房型改名 UI（0014 无此入口）；不是员工改名测试。没有改用 SQL 构造账号、房型或历史账单。'],
  });
});

test('C10 A09: old valid response cannot leak across role/store boundary; failed logout locks all tabs', {timeout:85000},async t=>{
  const f=await seed(t,{bootstrapEvidence:false}),[one,two]=f.stores;
  const account='c10-a09-switch';
  await f.employee(account,[[one,'frontdesk'],[two,'housekeeping']]);
  await one.makeRoom('A88');await two.makeRoom('B88');
  const marker='C10-OLD-ORDER-A09';
  await one.book(one.room,undefined,undefined,marker);
  const context=await f.browser.newContext({viewport:{width:1440,height:900}});
  const first=await context.newPage(),peer=await context.newPage();
  [first,peer].forEach(p=>p.setDefaultTimeout(8000));
  try {
    await first.addInitScript(()=>{
      const actualFetch=window.fetch.bind(window);
      let armed;
      window.c10Hold=(path)=>{
        let resume;const waiting=new Promise(r=>{resume=r;});
        armed={path,resume,waiting,captured:false,received:false,released:false};
      };
      window.c10Captured=()=>armed?.captured===true;
      window.c10Release=()=>armed?.resume();
      window.c10Delivered=()=>armed?.released===true;
      window.fetch=async (resource,options)=>{
        const url=new URL(typeof resource==='string'?resource:resource.url,location.href);
        const lag=armed;
        if(lag&&!lag.received&&url.pathname.endsWith(lag.path)){
          lag.received=true;
          const response=await actualFetch(resource,{...options,signal:undefined});
          lag.captured=response.ok;
          await lag.waiting;
          lag.released=true;
          return response;
        }
        return actualFetch(resource,options);
      };
    });
    await signIn(first,f.firstApi,account);await choose(first,one,'前台');
    await peer.goto(f.firstApi);
    await peer.getByTestId('c09-room-A88').waitFor();
    assert.match(await first.getByTestId('c09-room-101').innerText(),new RegExp(marker));
    await first.evaluate(path=>window.c10Hold(path),board(one));
    await button(first,'远期排房').click();
    await eventual(()=>first.evaluate(()=>window.c10Captured()),'a real previous-scope response was not captured');
    await choose(first,two,'客房');
    await first.getByTestId('c09-room-B88').waitFor();
    await peer.getByTestId('c09-room-B88').waitFor();
    const observed=await first.evaluate(async value=>{
      const transient=[];
      const leak=node=>node instanceof Element && (node.matches('[data-testid="c09-room-A88"]') ||
        !!node.querySelector('[data-testid="c09-room-A88"]') || node.textContent.includes(value));
      const current=()=>leak(document.querySelector('[data-testid="c09-workbench"]'));
      const observer=new MutationObserver(records=>{
        if(current()||records.some(x=>[...x.addedNodes,...x.removedNodes].some(leak) ||
          (x.type==='characterData'&&x.target.textContent.includes(value)))) transient.push('old-content');
      });
      observer.observe(document.body,{subtree:true,childList:true,characterData:true});
      window.c10Release();
      // Flush application promise resolution, update queue and one paint.
      await new Promise(requestAnimationFrame);await new Promise(requestAnimationFrame);
      if(current()) transient.push('old-content');
      observer.disconnect();
      return {transient,delivered:window.c10Delivered()};
    },marker);
    assert.deepEqual(observed,{transient:[],delivered:true});
    assert.equal(await first.getByTestId('c09-store').innerText(),two.label);
    for(const p of [first,peer]) {
      const text=await p.getByTestId('c09-workbench').innerText();
      assert.doesNotMatch(text,/C10-OLD-ORDER-A09|门市价|门市 ¥|预收房款|应收|欠费|住客姓名|免押金入住/);
      assert.equal(await p.getByTestId('c09-room-A88').count(),0);
    }
    await screenshot(first,'C10-A09-new-role-after-old-response');

    await first.route('**/api/saas/v1/auth/logout',r=>r.abort());
    await button(first,'退出登录').click();
    for(const p of [first,peer]) await p.getByRole('heading',{name:'退出未确认，已锁屏'}).waitFor();
    await first.reload();
    const newTab=await context.newPage();await newTab.goto(f.firstApi);
    for(const p of [first,peer,newTab]) {
      await p.getByRole('heading',{name:'退出未确认，已锁屏'}).waitFor();
      assert.equal(await p.getByTestId('c09-workbench').count(),0);
      assert.equal(await p.getByText('当前账号：'+account,{exact:true}).count(),0);
    }
    await screenshot(first,'C10-A09-failed-logout-lock');
    await first.unroute('**/api/saas/v1/auth/logout');
    await button(first,'重试退出').click();
    for(const p of [first,peer,newTab]) await p.getByRole('form',{name:'员工登录'}).waitFor();
    await signIn(peer,f.firstApi,f.stores[2].desk);
    await first.getByText('当前账号：'+f.stores[2].desk,{exact:true}).waitFor();
    assert.equal(await button(first,one.label).count(),0);
    assert.equal(await button(first,two.label).count(),0);
    await artifact('C10-A09-browser-boundary.json',{
      previous:'甲一店 / 前台', next:'甲二店 / 清扫岗', oldLegitimateResponseCaptured:true,
      oldResponseDeliveredAfterSwitch:observed.delivered, transientOldContentNodes:observed.transient.length,
      roleSensitiveFieldsVisible:false, failedLogout:['first tab','peer tab','new tab','reload'],
      reauthenticatedAsDifferentTenant:true, oldStoreButtonsVisible:false,
    });
  } finally {
    await first.evaluate(()=>window.c10Release?.()).catch(()=>{});
    await context.close();
  }
});
