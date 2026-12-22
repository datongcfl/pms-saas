import assert from 'node:assert/strict';
import test from 'node:test';
import { browserDesk, DAY, NIGHT2, DEPARTURE, NEXT, artifact, screenshot, matches, seed, signIn, choose, ok } from './fixture.mjs';

const widths = [1440,1024,390];
const orderPath = (id,end) => '/reservations/'+id+'/'+end;
const button = (node,name) => node.getByRole('button',{name,exact:true});
async function moneyField(form,label,value) { await form.getByLabel(label,{exact:true}).fill((value/100).toFixed(2)); }
async function waitPost(page,path,invoke) {
  const [r]=await Promise.all([page.waitForResponse(r=>matches(r,'POST',path)),invoke()]);
  return r;
}
async function auditInParallel(f, stores, originDay, nextDay) {

  // Independently authenticated owner tabs perform the actual UI night audit
  // via API instance 2; desk check-ins use their assigned API instances.
  await Promise.all(stores.map(async (s,i)=>{
    const page=await f.browser.newPage();page.setDefaultTimeout(10000);
    const account=i===2?'qa-owner-b':'qa-owner-a';
    try {
      await signIn(page,f.secondApi,account);await choose(page,s,'店长');
      await page.getByTestId('c09-room-101').waitFor();
      assert.match(await page.getByTestId('c09-day').innerText(),new RegExp(originDay));
      const [preview] = await Promise.all([
        page.waitForResponse(r=>matches(r,'GET','/night-audit/preview')),
        button(page,'夜审 / 日核对').click(),
      ]);
      assert.equal(preview.status(),200);
      assert.equal((await preview.json()).businessDay,originDay);
      const audit=page.getByTestId('c09-audit');
      await audit.getByLabel('确认核对当日账目并日结',{exact:true}).check();
      const result=await waitPost(page,'/night-audit/run',()=>button(audit,'确认执行夜审').click());
      assert.equal(result.status(),200,await result.text());
      assert.equal((await result.json()).businessDay,nextDay);
    } finally {await page.close();}
  }));
}
async function validateOriginalLedger(f,s,id) {
  const args=[s.scope.tenantId,s.scope.propertyId,id];
  const {rows:row}=await f.root.query(`SELECT category,method,cents::int,business_day::text,
    (original_id IS NULL) original FROM pms_app.folio_entries
    WHERE (tenant_id,property_id,reservation_id)=($1,$2,$3) ORDER BY category`,args);
  assert.deepEqual(row,[
    {category:'room_payment',method:'alipay',cents:s.alipay,business_day:DAY,original:true},
    {category:'stay_deposit',method:'cash',cents:s.cash,business_day:DAY,original:true},
  ]);
  const {rows:posted}=await f.root.query(`SELECT stay_date::text,cents::int FROM pms_app.nightly_postings
    WHERE (tenant_id,property_id,reservation_id)=($1,$2,$3) ORDER BY stay_date`,args);
  assert.deepEqual(posted,[{stay_date:DAY,cents:s.first},{stay_date:NIGHT2,cents:s.second}]);
  const {rows:[settled]}=await f.root.query(`SELECT business_day::text,deposit_applied_cents::int FROM pms_app.stay_settlements
    WHERE (tenant_id,property_id,reservation_id)=($1,$2,$3)`,args);
  assert.deepEqual(settled,{business_day:DEPARTURE,deposit_applied_cents:s.cash});
  assert.deepEqual((await f.root.query(`SELECT assigned_room_id,status FROM pms_app.reservations
    WHERE (tenant_id,property_id,id)=($1,$2,$3)`,args)).rows,[{assigned_room_id:s.room,status:'checked_out'}]);
  assert.deepEqual((await f.root.query(`SELECT room_id,completed_at FROM pms_app.cleaning_orders
    WHERE (tenant_id,property_id,reservation_id)=($1,$2,$3)`,args)).rows,[{room_id:s.room,completed_at:null}]);
  const acct=ok(await s.admin.get(orderPath(id,'account').slice(1)));
  assert.equal(acct.stayDepositHeldCents,0);
  assert.equal(acct.postedBalanceCents,0);
  return {store:s.label,reservation:id,room:s.room,rows:row,posted,settled,postedBalance:acct.postedBalanceCents,depositHeld:acct.stayDepositHeldCents};
}

test('2B-2 C09: 3 stores on real browser and real PostgreSQL; scoped drawer and exact two-night original ledgers', {timeout:150000}, async t => {
  const f=await seed(t);
  const setup = await Promise.all(f.stores.map(async (store,i)=>{
    const id=await store.book();
    const incoming=await store.book(store.room,DEPARTURE,NEXT);
    const {page}=await browserDesk(f,store,{width:widths[i],height:900});
    const root=page.getByTestId('c09-workbench');
    await root.getByTestId('c09-room-101').waitFor();
    for(const name of ['c09-store','c09-day','c09-role','c09-connection','c09-search']){
      assert.ok(await root.getByTestId(name).isVisible(),name+' at width '+widths[i]);
    }
    assert.match(await root.getByTestId('c09-store').innerText(),new RegExp(store.label));
    assert.match(await root.getByTestId('c09-day').innerText(),/2027[-/.]0?4[-/.]10/);
    assert.match(await root.getByTestId('c09-role').innerText(),/前台/);
    for(const control of [root.getByTestId('c09-search'),root.getByRole('button',{name:/^待办/}),
      root.getByTestId('c09-store'),root.getByTestId('c09-day')]) {
      assert.ok(await control.evaluate(node=>{
        const box=node.getBoundingClientRect(), top=document.elementFromPoint(box.x+box.width/2,box.y+box.height/2);
        return box.width>0&&box.height>0&&box.left>=0&&box.right<=innerWidth&&!!top&&node.contains(top);
      }), 'head control is not hidden or covered at '+widths[i]+'px');
    }
    for (const name of ['large','compact','normal']) await root.getByTestId('c09-density-'+name).click();
    await button(root,'远期排房').click();
    for(const days of [7,30]) {
      await root.getByTestId('c09-calendar-'+days).click();
      const calendar=root.getByLabel(days+'天排房表',{exact:true});
      await calendar.getByRole('rowheader',{name:'101',exact:true}).waitFor();
      assert.equal(await calendar.getByRole('columnheader').count(),days+1);
    }
    await screenshot(page,'C09-'+widths[i]+'-calendar');
    const today=button(root,'今日房态');
    await today.click();
    await root.getByTestId('c09-search').fill('101');
    await root.getByTestId('c09-room-101').waitFor();
    await screenshot(page,'C09-'+widths[i]+'-room-card');
    await root.getByTestId('c09-room-101').click();
    return {store,id,incoming,page};
  }));
  await Promise.all(setup.map(async ({store,id,page})=>{
    await button(page,'原单办理入住').click();
    const form=page.getByTestId('c09-check-in');
    await moneyField(form,'入住押金',store.cash);
    await moneyField(form,'房款',store.alipay);
    await form.getByLabel('押金渠道',{exact:true}).selectOption('cash');
    await form.getByLabel('房款渠道',{exact:true}).selectOption('alipay');
    assert.equal((await f.root.query('SELECT count(*)::int n FROM pms_app.folio_entries WHERE reservation_id=$1',[id])).rows[0].n,0,
      'selecting payment methods never records receipt before confirmation');
    const r=await waitPost(page,orderPath(id,'check-in'),()=>button(form,'确认入住').click());
    assert.equal(r.status(),200,await r.text());
    await screenshot(page,'C09-'+store.label+'-checkin-receipt');
  }));
  // Verify the same scoped original receipt can be printed; do not send it
  // to a physical printer or count printing as another financial operation.
  const first=setup[0];
  await first.page.reload();
  await first.page.getByTestId('c09-room-101').click();
  await button(first.page,'打印与凭证').click();
  const receipt=first.page.getByRole('dialog');
  await receipt.getByRole('heading',{name:'客账流水凭证'}).waitFor();
  const printed=await receipt.innerText();
  for(const mark of [first.store.label,first.id,'房款 · 支付宝','入住押金 · 现金','¥141.00','¥100.00']) assert.ok(printed.includes(mark),mark);
  assert.doesNotMatch(printed,/合成甲二店|合成乙一店/);
  await first.page.evaluate(()=>{window.qaPrinted=0;window.print=()=>{window.qaPrinted++;};});
  await button(receipt,'打印本单').click();
  assert.equal(await first.page.evaluate(()=>window.qaPrinted),1);
  assert.equal((await f.root.query('SELECT count(*)::int n FROM pms_app.folio_entries WHERE reservation_id=$1',[first.id])).rows[0].n,2);
  await screenshot(first.page,'C09-scoped-print-receipt');
  await auditInParallel(f,f.stores,DAY,NIGHT2);
  await auditInParallel(f,f.stores,NIGHT2,DEPARTURE);
  const ledger=await Promise.all(setup.map(async ({store,id,page})=>{
    await page.reload();
    await page.getByTestId('c09-room-101').click();
    await button(page,'退房预览').click();
    const checkout=page.getByTestId('c09-checkout');
    await checkout.getByLabel('确认本次收退已核对，退房后房间转待清扫',{exact:true}).check();
    const r=await waitPost(page,orderPath(id,'check-out'),()=>button(checkout,'确认退房').click());
    assert.equal(r.status(),200,await r.text());
    await page.reload();
    await page.getByRole('button',{name:/^待办/}).click();
    await page.getByRole('dialog').getByTestId('c09-task-'+id).waitFor();
    return validateOriginalLedger(f,store,id);
  }));
  assert.equal(ledger.flatMap(x=>x.rows).reduce((sum,e)=>sum+e.cents,0),78231);
  assert.equal(ledger.reduce((sum,x)=>sum+x.settled.deposit_applied_cents,0),29000);

  const owner=await f.browser.newPage();
  await signIn(owner,f.firstApi,'qa-owner-a');await choose(owner,f.stores[0],'店长');
  const summary=owner.getByTestId('c09-owner-summary');
  await button(owner,'门店汇总').click();
  await summary.getByText(f.stores[1].label,{exact:true}).waitFor();
  const combined=await summary.innerText();
  assert.match(combined,/合成甲一店/);
  assert.match(combined,/合成甲二店/);
  assert.doesNotMatch(combined,/合成乙一店/);
  await screenshot(owner,'C09-owner-read-only');
  await artifact('c09-three-store-ledger.json',ledger);
  await Promise.all(setup.map(async ({store,id,page})=>{
    const cleaner='qa-clean-'+id.slice(0,8);
    const user=await f.employee(cleaner,[[store,'housekeeping']]);
    ok(await store.admin.post('cleaning-confirm-permissions/'+user,{enabled:true}));
    const p=await f.browser.newPage({viewport:page.viewportSize()});
    await signIn(p,store.api,cleaner);await choose(p,store,'客房');
    await p.reload();
    await p.getByRole('button',{name:/^待办/}).click();
    await p.getByRole('dialog').getByTestId('c09-task-'+id).click();
    await screenshot(p,'C09-'+store.label+'-cleaning-after-refresh');
    const r=await waitPost(p,'/cleaning-orders/'+id+'/confirm',()=>p.getByTestId('c09-clean-'+id).click());
    assert.equal(r.status(),200,await r.text());
    await page.reload();await page.getByTestId('c09-room-101').click();
    await button(page,'原单办理入住').click();
    const form=page.getByTestId('c09-check-in');
    await form.getByLabel('免押金入住',{exact:true}).check();
    assert.equal((await waitPost(page,orderPath(setup.find(x=>x.id===id).incoming,'check-in'),()=>button(form,'确认入住').click())).status(),200);
  }));
});

test('2B-2 browser bookings at 1440/1024/390: third night blocked, two nights on original room, single-order assign', {timeout:90000},async t=>{
  const f=await seed(t);
  for(const [i,store] of f.stores.entries()) {
    const width=widths[i], alternate=await store.makeRoom('102');
    const rival=await store.book(store.room,DEPARTURE,NEXT,'QA-THIRD-NIGHT');
    const {context,page}=await browserDesk(f,store,{width,height:844});
    try {
      await page.getByTestId('c09-room-101').click();
      const booking=page.getByTestId('c09-book'), checkoutDate=booking.getByLabel('离店日期',{exact:true});
      await checkoutDate.fill(NEXT);
      await booking.getByText('所选房间有冲突',{exact:true}).waitFor();
      await booking.getByRole('button',{name:'102 房',exact:true}).waitFor();
      assert.ok(await button(booking,'确认预订').isDisabled());
      assert.match(await booking.innerText(),/未核验会员资格，不套用会员价/);
      await screenshot(page,'C09-'+width+'-third-night-conflict');
      await checkoutDate.fill(DEPARTURE);
      await booking.getByText('101 房',{exact:true}).last().waitFor();
      const [reply]=await Promise.all([page.waitForResponse(r=>matches(r,'POST','/reservations')),button(booking,'确认预订').click()]);
      assert.equal(reply.status(),201,await reply.text());
      const {id}=await reply.json();
      assert.notEqual(id,rival);
      const roomAssignment=async reserve=>(await f.root.query(
        'SELECT assigned_room_id,status,revision FROM pms_app.reservations WHERE id=$1',[reserve])).rows[0];
      assert.deepEqual(await roomAssignment(id),{assigned_room_id:store.room,status:'confirmed',revision:1});
      const originalRival=await roomAssignment(rival);
      assert.equal((await f.root.query('SELECT count(*)::int n FROM pms_app.folio_entries WHERE reservation_id=$1',[id])).rows[0].n,0);
      const open=await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth);
      assert.ok(open,'drawer and workbench must not overflow viewport');
      await page.reload();await page.getByTestId('c09-room-101').click();
      await button(page,'单笔排房').click();
      await page.getByLabel(/^目标房号/).selectOption(alternate);
      assert.deepEqual(await roomAssignment(id),{assigned_room_id:store.room,status:'confirmed',revision:1},'editing does not write before confirmation');
      const [assign]=await Promise.all([
        page.waitForResponse(r=>matches(r,'POST',orderPath(id,'assign'))),button(page,'确认本单排房').click(),
      ]);
      assert.equal(assign.status(),200,await assign.text());
      assert.deepEqual(await roomAssignment(id),{assigned_room_id:alternate,status:'confirmed',revision:2});
      assert.deepEqual(await roomAssignment(rival),originalRival,'single-order assignment does not move neighbor reservation');
    } finally {await context.close();}
  }
});
