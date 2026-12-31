import test from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';
import {clerkPass} from '../integration-s01/platform-fixture.mjs';
import {day,next,last,hotel,makeFixture,ok,check,quote,rp,audit} from '../integration-2b1/helpers.mjs';
import {uri,charge,adjust} from '../integration-b04/fixture.mjs';

// Only terminal volume is inserted directly, in makeFixture's disposable
// loopback database. Rooms, real stays, ledger and refunds go through the API.
async function cancellations(f,h,room){
  await f.root.query('BEGIN');
  try{
    await f.root.query(`SELECT set_config('pms.reservation_write_version','0008',true),
      set_config('pms.pricing_write_version','0009',true),set_config('pms.b01_write_version','0015',true),
      set_config('pms.b02_write_version','0016',true),set_config('pms.recovery_write_version','0030',true)`);
    await f.root.query(`INSERT INTO pms_app.reservations(
        tenant_id,property_id,id,room_type_id,held_room_id,assigned_room_id,begin_at,end_at,blocked_until,
        kind,channel,channel_order_no,status)
      SELECT $1,$2,gen_random_uuid(),$3,$4,$4,TIMESTAMPTZ '2026-03-01 04:00:00+00',
        TIMESTAMPTZ '2026-03-02 04:00:00+00',TIMESTAMPTZ '2026-03-02 04:00:00+00',
        'overnight','FIXTURE','LOOK-HIST-'||lpad(i::text,5,'0'),'cancelled' FROM generate_series(1,10000) n(i)`,
      [f.S.tenantId,f.S.propertyId,h.type,room]);
    await f.root.query('COMMIT');
  }catch(error){await f.root.query('ROLLBACK');throw error;}
  await f.root.query('ANALYZE pms_app.reservations');
  return (await f.root.query(`SELECT id,channel_order_no FROM pms_app.reservations
      WHERE (tenant_id,property_id)=($1,$2) AND status='cancelled' ORDER BY id`,[f.S.tenantId,f.S.propertyId])).rows;
}

async function seed(f,a){
  ok(await a.post('business-day/initialize',{businessDay:day}));
  const h=await hotel(a),room=await h.room();
  const stay=async(roomId,begin,end,channelOrderNo,paid=0)=>{
    const id=ok(await a.post('reservations',{kind:'overnight',roomTypeId:h.type,roomId,begin,end,channel:'FIXTURE',channelOrderNo})).id;
    ok(await a.post(rp(id)+'check-in',check(roomId,{quotedCents:12050,depositWaived:true,
      roomPaymentCents:paid,roomPaymentMethod:paid?'cash':null})));
    return id;
  };
  const closed=await stay(room,day,next,'LOOK-REFUND',15050);
  const original=ok(await a.post(uri(closed),charge(day,3000)));
  await audit(a);
  ok(await a.post(rp(closed)+'check-out',{quoteVersion:await quote(a,closed)}));
  assert.equal(ok(await a.post(uri(closed)+'/'+original.id+'/reduce',adjust(next,1201))).pendingRefundCents,1201);
  const active=[];
  for(let i=0;i<100;i++){
    const no='LOOK-STAY-'+String(i).padStart(3,'0');
    active.push({id:await stay(await h.room(),next,last,no),no});
  }
  active.sort((x,y)=>x.id<y.id?-1:1);
  const spare=ok(await a.catalog('room_type.create',{code:'SPARE',displayName:'独立房型'})).id;
  ok(await a.catalog('room.create',{roomNo:'保留房甲',roomTypeId:spare,floorId:h.floor}));
  const begin='2027-06-01',end='2027-06-02';
  ok(await a.post('daily-rates',{roomTypeId:spare,date:begin,cents:12050,revision:null}));
  const future=ok(await a.post('reservations',{kind:'overnight',roomTypeId:spare,begin,end,channel:'FIXTURE',channelOrderNo:'LOOK-FUTURE'})).id;
  const history=await cancellations(f,h,room);
  return {closed,active,future,history};
}

test('desk lookup: 10,000 cancellations, active window, 101st unsettled stay, closed credit and role/store isolation',
  {timeout:300000},async t=>{
  const f=await makeFixture(t,{transport:'http'});
  await f.upgrade('0030');
  const entry=fileURLToPath(new URL('../../dist/desk/server/apps/api/src/main.js',import.meta.url));
  const [first,second]=await Promise.all([f.open(entry),f.open(entry)]);
  const [a,other,third,desk]=await Promise.all([f.client(second,f.S),f.client(first,f.T),f.client(second,f.U),f.client(first,f.S,'linked-clerk')]);
  for(const [s,label] of [[f.S,'查单甲一'],[f.T,'查单甲二'],[f.U,'查单乙一']]){
    await f.root.query('UPDATE pms_app.properties SET display_name=$1 WHERE tenant_id=$2 AND id=$3',[label,s.tenantId,s.propertyId]);
  }
  await f.root.query("INSERT INTO pms_app.property_roles VALUES ($1,$2,$3,'housekeeping')",[f.S.tenantId,f.S.propertyId,f.actor]);
  const {closed,active,future,history}=await seed(f,a);
  const role='admin',lookup='shifts/orders',due='shifts/unsettled';
  const get=async(path,params={})=>ok(await a.get(path,{role,...params}));
  const orderSearch=async params=>(await get(lookup,params)).reservations;
  for(const [client,no] of [[other,'LOOK-OTHER'],[third,'LOOK-THIRD']]){
    ok(await client.post('business-day/initialize',{businessDay:next}));
    const h=await hotel(client),room=await h.room();
    const id=ok(await client.post('reservations',{kind:'overnight',roomTypeId:h.type,roomId:room,begin:next,end:last,channel:'FIXTURE',channelOrderNo:no})).id;
    ok(await client.post(rp(id)+'check-in',check(room,{quotedCents:12050,depositWaived:true})));
    assert.deepEqual(ok(await client.get(lookup,{role,range:'all',q:'101'})).reservations.map(x=>x.id),[id]);
    assert.deepEqual(ok(await client.get(due,{role})).unsettled.map(x=>x.reservationId),[id]);
    assert.equal(ok(await client.get(lookup,{role,range:'history'})).reservations.length,0);
  }
  for(const path of [lookup,due]){
    assert.equal((await a.get(path,{role:'housekeeping'})).status,403);
    assert.equal((await a.get(path)).status,403);
    assert.equal((await desk.get(path,{role:'admin'})).status,403);
    assert.equal((await desk.get(path,{role:'frontdesk'})).status,200);
    assert.equal((await a.get(path,{role,cursor:'invalid'})).status,422);
    assert.equal((await a.get(path,{role,q:'x'.repeat(129)})).status,422);
  }
  assert.equal((await a.get(lookup,{role,range:'history',status:'checked_in'})).status,422);
  assert.equal((await a.get(due,{role,status:'cancelled'})).status,422);

  const board=await get('workbench',{days:1});
  assert.deepEqual(board.reservations.map(x=>x.id),active.map(x=>x.id));
  assert.doesNotMatch(JSON.stringify(board),/LOOK-HIST-|LOOK-FUTURE|LOOK-REFUND/);
  assert.equal(history.length,10000);
  const loaded=[];
  let cursor;
  do{
    const page=await get(lookup,{range:'history',status:'cancelled',...(cursor?{cursor}:{})});
    assert.equal(page.reservations.length,50);
    loaded.push(...page.reservations.map(x=>x.id));
    cursor=page.nextCursor;
    assert.ok(loaded.length<=history.length);
  }while(cursor);
  assert.deepEqual(loaded,history.map(x=>x.id));
  const target=history[9999],lastStay=active[99];
  const searchStart=performance.now();
  assert.deepEqual((await orderSearch({range:'history',q:target.channel_order_no.toLowerCase()})).map(x=>x.id),[target.id]);
  t.diagnostic('Last-page channel lookup, including HTTP and role checks: '+Math.round(performance.now()-searchStart)+' ms');
  assert.deepEqual(await orderSearch({range:'history',q:'%_'}),[]);
  assert.deepEqual((await orderSearch({range:'all',q:target.id})).map(x=>x.id),[target.id]);
  assert.deepEqual(await orderSearch({range:'window',q:'LOOK-FUTURE'}),[]);
  assert.deepEqual(await orderSearch({range:'active',q:'保留房甲'}),[]);
  const pending=await orderSearch({range:'active',status:'pending'});
  assert.deepEqual(pending.map(x=>[x.id,x.room_no,x.assigned_room_id]),[[future,null,null]]);
  assert.ok(!Object.hasOwn(pending[0],'held_room_id'));
  const head=await get(lookup,{range:'window'}),tail=await get(lookup,{range:'window',cursor:head.nextCursor});
  assert.deepEqual([...head.reservations,...tail.reservations].map(x=>x.id),active.map(x=>x.id));
  assert.equal(tail.nextCursor,null);
  assert.deepEqual((await orderSearch({range:'window',q:lastStay.no})).map(x=>x.id),[lastStay.id]);

  const overview=await get('shifts/overview',{day:next}),one=await get(due),two=await get(due,{cursor:one.nextCursor});
  assert.deepEqual([overview.unsettledTruncated,overview.unsettled.length,one.activeTotal,one.pendingRefundTotal,one.unsettledTotal],[true,100,100,1,101]);
  assert.deepEqual(one.unsettled,overview.unsettled);
  assert.deepEqual([...one.unsettled,...two.unsettled].map(r=>r.reservationId),[closed,...active.map(x=>x.id)]);
  assert.deepEqual([two.nextCursor,two.unsettled[0].postedBalanceCents,two.unsettled[0].plannedBalanceCents],[null,0,12050]);
  assert.deepEqual((await get(due,{q:lastStay.no})).unsettled,two.unsettled);
  assert.deepEqual((await get(due,{status:'checked_out'})).unsettled.map(x=>[x.reservationId,x.pendingRefundCents,x.settlementClosed]),[[closed,1201,true]]);

  const browser=await chromium.launch({executablePath:process.env.PMS_C01_CHROMIUM_BINARY||undefined});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1440,height:900}});
  page.setDefaultTimeout(10000);
  const errors=[],reads=[];
  page.on('pageerror',e=>errors.push(e.name));
  page.on('request',r=>{
    const path=new URL(r.url()).pathname;
    if(/\/(shifts\/(orders|unsettled)|history|reservations)$/.test(path))reads.push(path);
  });
  const button=name=>page.getByRole('button',{name,exact:true});
  const choose=(store,role=/店长/)=>page.locator('.property').filter({hasText:store}).getByRole('button',{name:role}).click();
  const switchStore=store=>page.locator('.top button').filter({hasText:store}).click();
  const box=page.getByLabel('房号、订单号或渠道单号');
  const results=page.locator('.orderRow'),empty=page.getByTestId('lookup-empty');
  const order=id=>page.locator('[data-order="'+id+'"]'),balance=id=>page.getByTestId('b09-order-'+id);
  async function openAndClose(row,id){
    await row.click();
    await page.getByRole('dialog').locator('header.c09-op-card small').filter({hasText:id}).waitFor();
    await button('关闭').click();
    await row.waitFor();
  }
  await page.goto(first);
  await page.locator('input[name=account]').fill('linked-fixture');
  await page.locator('input[name=password]').fill(clerkPass);
  await button('登录').click();
  const overviewRoute='**/shifts/overview?**';
  await page.route(overviewRoute,async route=>{
    const response=await route.fetch();
    await route.fulfill({response,json:{...await response.json(),unsettled:[]}});
  });
  await choose('查单甲一');
  await page.locator('[data-room="102"]').waitFor();
  assert.deepEqual(reads,[],'landing does not fetch an order or history list');
  const unverified=page.getByRole('alert').filter({hasText:'账务概览未确认'});
  await unverified.waitFor();
  assert.equal(await page.locator('.room.stay').filter({hasText:'差额待核对'}).count(),100);
  await button('待退 —').click();
  assert.equal(await page.getByText('没有退房后待退款').count(),0);
  await page.unroute(overviewRoute);
  await unverified.getByRole('button',{name:'重试'}).click();
  await button('待退 1').waitFor();
  await page.locator('.queue .task').filter({hasText:'12.01'}).waitFor();
  assert.equal(await unverified.count(),0);
  const omitted=page.locator('[data-room="'+two.unsettled[0].roomNo+'"]');
  assert.match(await omitted.innerText(),/差额待核对/);
  assert.doesNotMatch(await omitted.innerText(),/¥/);
  assert.match(await page.locator('.roomArea').innerText(),/前 100 笔/);
  assert.equal(await page.locator('.room').filter({hasText:'差额待核对'}).count(),1);
  assert.deepEqual(reads,[],'the home screen must not fetch extra pages to fill in missing balances');
  await omitted.click();
  const drawer=page.getByRole('dialog');
  await drawer.locator('header.c09-op-card small').filter({hasText:lastStay.id}).waitFor();
  await drawer.locator('.c09-op-pair').filter({hasText:'合同房费'}).filter({hasText:'¥120.50'}).waitFor();
  await button('关闭').click();
  const fits=async width=>{
    await page.setViewportSize({width,height:860});
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true,'lookup width '+width);
  };
  await button('有效订单').click();
  await order(active[0].id).waitFor();
  assert.equal(await results.count(),50);
  for(const width of [390,1024,1440])await fits(width);
  await button('下一页').click();
  await order(lastStay.id).waitFor();
  await button('上一页').click();
  await order(active[0].id).waitFor();
  await box.fill(lastStay.no);
  await order(lastStay.id).waitFor();
  assert.equal(await results.count(),1);
  await box.fill('LOOK-FUTURE');
  assert.match(await empty.innerText(),/本店.*2027-04-11 至 2027-05-10/);
  await button('扩大到全部日期').click();
  await page.getByLabel('订单状态').selectOption('pending');
  assert.match(await order(future).innerText(),/待排房/);
  await openAndClose(order(future),future);
  assert.equal(await box.inputValue(),'LOOK-FUTURE');
  assert.equal(await page.getByLabel('订单状态').inputValue(),'pending');

  await button('历史订单').click();
  await page.getByLabel('订单状态').selectOption('cancelled');
  await order(history[0].id).waitFor();
  await button('下一页').click();
  await order(history[50].id).waitFor();
  await box.fill(target.channel_order_no);
  await order(target.id).waitFor();
  assert.equal(await results.count(),1);
  assert.equal(await button('上一页').isEnabled(),false);
  await fits(390);
  await openAndClose(order(target.id),target.id);
  await fits(1440);
  await box.fill('查无此单');
  assert.match(await empty.innerText(),/本店.*全部日期.*历史订单.*已取消/);

  // Simulate loss of the detail list and cursor while the real API totals
  // still report 101 items. A failed read must never become an empty store.
  await page.route('**/shifts/unsettled?**',async route=>{
    const response=await route.fetch(),data=await response.json();
    assert.equal(data.unsettledTotal,101);
    assert.equal(data.unsettled.length,100);
    await route.fulfill({response,json:{...data,unsettled:[],nextCursor:null}});
  },{times:1});
  await button('未结与待退').click();
  const warning=page.getByTestId('b09-frontdesk').getByRole('alert');
  assert.match(await warning.innerText(),/请重新查询/);
  assert.equal(await empty.count(),0);
  assert.equal(await results.count(),0);
  assert.equal(await button('下一页').isEnabled(),false);
  await warning.getByRole('button',{name:'重试'}).click();
  await balance(closed).waitFor();
  assert.equal(await warning.count(),0);
  assert.equal(await results.count(),100);
  for(const width of [390,1024,1440])await fits(width);
  assert.match(await balance(closed).innerText(),/待退款 ¥12\.01/);
  await button('下一页').click();
  await balance(lastStay.id).waitFor();
  assert.equal(await results.count(),1);
  assert.match(await balance(lastStay.id).innerText(),/全程预计差额 ¥120\.50/);
  await openAndClose(balance(lastStay.id),lastStay.id);
  assert.equal(await button('上一页').isEnabled(),true);
  await button('上一页').click();
  await balance(closed).waitFor();
  await box.fill(lastStay.id);
  await balance(lastStay.id).waitFor();
  assert.equal(await results.count(),1);
  await button('清除条件').click();
  await button('已退房待退款 1 单').click();
  await balance(closed).waitFor();
  assert.equal(await results.count(),1);
  await openAndClose(balance(closed),closed);
  await box.fill('查无此单');
  assert.match(await empty.innerText(),/本店.*全部日期.*已退房待退款/);
  await button('清除条件').click();
  await balance(closed).waitFor();

  // Delay an authorized, real response until another store has opened the
  // same panel. Neither the previous query nor a previous-store row survives.
  const oldRead=Promise.withResolvers(),release=Promise.withResolvers(),sent=Promise.withResolvers();
  await page.route('**/shifts/unsettled?**',async route=>{
    const url=new URL(route.request().url());
    if(url.searchParams.get('q')!==lastStay.no)return route.continue();
    const response=await route.fetch();
    oldRead.resolve(await response.json());
    await release.promise;
    await route.fulfill({response});
    sent.resolve();
  });
  await box.fill(lastStay.no);
  const old=await oldRead.promise;
  assert.deepEqual(old.unsettled.map(x=>x.reservationId),[lastStay.id]);
  await switchStore('查单甲一');
  await choose('查单甲二');
  await button('未结与待退').click();
  await results.filter({hasText:'LOOK-OTHER'}).waitFor();
  release.resolve();
  await sent.promise;
  assert.equal(await box.inputValue(),'');
  assert.equal(await results.count(),1);
  assert.doesNotMatch(await page.locator('body').innerText(),/LOOK-STAY-|LOOK-REFUND|LOOK-HIST-/);
  await switchStore('查单甲二');
  const beforeClean=reads.length;
  await choose('查单甲一',/客房/);
  await page.locator('[data-room="102"]').waitFor();
  assert.equal(reads.length,beforeClean);
  assert.equal(await box.count(),0);
  for(const label of ['有效订单','历史订单','未结与待退'])assert.equal(await button(label).count(),0);
  assert.doesNotMatch(await page.locator('body').innerText(),/LOOK-|¥|订单号|待退款|差额|在押|待核对/);
  assert.deepEqual(errors,[]);
  t.diagnostic('Chromium '+browser.version()+' / two desk API processes / PostgreSQL '+(await f.root.query('SHOW server_version')).rows[0].server_version+
    ' / 200 pages, 10000 distinct cancellations / 100 active + 1 closed refund');
});
