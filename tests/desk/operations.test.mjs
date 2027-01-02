import test from 'node:test';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';
import {clerkPass} from '../integration-s01/platform-fixture.mjs';
import {day,next,last,makeFixture,hotel,ok,check,rp,audit} from '../integration-2b1/helpers.mjs';

const entry=fileURLToPath(new URL('../../dist/desk/server/apps/api/src/main.js',import.meta.url));
const labels=['合成甲一店','合成甲二店','合成乙一店'];
const button=(p,name)=>p.getByRole('button',{name,exact:true});
const click=(p,name)=>button(p,name).click();
const field=(p,name)=>p.getByLabel(name,{exact:true});
const tid=(p,id)=>p.getByTestId(id);
const card=(p,no)=>p.locator('[data-room="'+no+'"]');
const dateOnDesk=(p,d)=>p.locator('.top strong').filter({hasText:d}).waitFor();

async function post(p,suffix,trigger){
  const [response]=await Promise.all([
    p.waitForResponse(r=>r.request().method()==='POST'&&new URL(r.url()).pathname.endsWith(suffix)),
    typeof trigger==='string'?click(p,trigger):trigger.click()
  ]);
  assert.ok(response.ok(),suffix+' status '+response.status());
  return response.status()===204?null:response.json();
}

async function setup(t){
  const f=await makeFixture(t,{transport:'http'});
  await f.upgrade('0030');
  const [first,second]=await Promise.all([f.open(entry),f.open(entry)]);
  const stores=[f.S,f.T,f.U];
  for(const [i,s] of stores.entries()){
    await f.root.query('UPDATE pms_app.properties SET display_name=$1 WHERE tenant_id=$2 AND id=$3',
      [labels[i],s.tenantId,s.propertyId]);
  }
  const browser=await chromium.launch({executablePath:process.env.PMS_C01_CHROMIUM_BINARY||undefined});
  const errors=[];
  t.after(async()=>{await browser.close();assert.deepEqual(errors,[]);});
  async function login(i=0,account='linked-fixture',role=/店长/){
    const p=await browser.newPage({viewport:{width:1440,height:900}});
    p.setDefaultTimeout(15000);
    p.on('pageerror',e=>errors.push(e.name));
    p.on('dialog',d=>d.accept());
    await p.goto(account==='linked-fixture'?first:second);
    await p.locator('input[name=account]').fill(account);
    await p.locator('input[name=password]').fill(clerkPass);
    await click(p,'登录');
    await p.locator('.property').filter({hasText:labels[i]}).getByRole('button',{name:role}).click();
    await p.locator('.top').filter({hasText:labels[i]}).waitFor();
    return p;
  }
  t.diagnostic('PostgreSQL '+(await f.root.query('SHOW server_version')).rows[0].server_version+
    ' / Chromium '+browser.version()+' / two desk API processes');
  return {...f,second,login,clients:await Promise.all(stores.map(s=>f.client(second,s)))};
}

async function configure(p){
  await field(p,'首个营业日').fill(day);
  await post(p,'/business-day/initialize','确认启用');
  await dateOnDesk(p,day);
  await click(p,'门店管理');
  for(const [kind,code,name] of [['楼层','F1','一楼'],['房型','T1','合成大床房']]){
    await p.getByRole('button',{name:new RegExp('^'+kind+' ·')}).click();
    await p.getByLabel(/本店编码/).fill(code);
    await field(p,'显示名称').fill(name);
    await post(p,'/me/catalog','保存'+kind);
    await p.getByText(kind+'已建档',{exact:false}).waitFor();
  }
  await p.getByRole('button',{name:/^房间 ·/}).click();
  for(const no of ['101','102']){
    await field(p,'实体房号').fill(no);
    await p.getByLabel(/所属楼层/).selectOption({index:1});
    await p.getByLabel(/所属房型/).selectOption({index:1});
    await post(p,'/me/catalog','保存房间');
    await p.getByText('房间已建档：'+no).waitFor();
  }
  await click(p,'房价设置');
  const rates=tid(p,'b01-daily-rate-range');
  await field(rates,'起日').fill(day);
  await field(rates,'止日').fill('2027-04-13');
  await field(rates,'门市价（元）').fill('120.50');
  await post(p,'/daily-rates/range','确认覆盖门市价');
}

async function staff(p,f){
  await click(p,'员工权限');
  const row=p.locator('li').filter({hasText:'linked-clerk'});
  await post(p,'/cleaning-confirm-permissions/'+f.clerk,button(row,'授权清扫确认'));
  await p.getByLabel('邀请账号').fill('desk-synthetic-manager');
  await p.getByLabel('邀请岗位').selectOption('manager');
  const invitation=await post(p,'/me/staff/invite','生成邀请码');
  const join=await p.context().browser().newPage();
  await join.goto(f.second);
  await click(join,'接受邀请');
  await join.locator('input[name=code]').fill(invitation.code);
  await join.locator('input[name=password]').fill(clerkPass);
  await post(join,'/auth/invitations/claim','接受邀请');
  await join.close();
  return f.login(0,'desk-synthetic-manager',/值班经理/);
}

async function openShift(p){
  await click(p,'交接班');
  await tid(p,'b05-opening-cash').fill('0');
  await post(p,'/shifts/open',tid(p,'b05-open-submit'));
  await tid(p,'b05-counted').waitFor();
}

async function book(p,no,leave){
  await click(p,'今日房态');
  await card(p,no).click();
  if(leave)await field(p,'离店日期').fill(leave);
  const r=await post(p,'/reservations','确认预订');
  assert.ok(r.id);
  await p.getByRole('heading',{name:'订单办理 / '+no,exact:true}).waitFor();
  await button(p,'原单办理入住').waitFor();
  return r.id;
}

async function checkIn(p,id,amount){
  await click(p,'原单办理入住');
  const form=tid(p,'c09-check-in');
  if(amount){
    await form.getByRole('textbox',{name:'入住押金',exact:true}).fill('100');
    assert.equal(await field(form,'入住押金').inputValue(),'100');
    await field(form,'押金渠道').selectOption('cash');
    await field(form,'房款').fill(amount);
    await field(form,'房款渠道').selectOption('cash');
  }else await form.getByLabel('免押金入住').check();
  await post(p,'/reservations/'+id+'/check-in','确认入住');
  await button(p,'退房预览').waitFor();
}

async function change(p,action){
  await tid(p,'b02-'+action+'-open').click();
  if(action==='move')await field(p,'换房目标房号').selectOption({label:'102 房'});
  else await field(p,'新离店日期').fill(last);
  await tid(p,'b02-preview').click();
  await tid(p,'b02-identity-confirm').check();
  await tid(p,'b02-change-confirm').check();
  await Promise.all([
    p.waitForResponse(r=>r.request().method()==='GET'&&new URL(r.url()).pathname.endsWith('/workbench')),
    post(p,'/'+action,tid(p,'b02-change-submit'))
  ]);
  if(action==='move')await p.getByRole('heading',{name:/订单办理.*102/}).waitFor();
}

async function recoverAndRefund(p,a,id){
  await click(p,'客账收退款');
  const form=tid(p,'c09-folio');
  await field(form,'支付渠道').selectOption('cash');
  await field(form,'金额（元）').fill('125.50');
  // Commit on the server, drop only the reply that the desk would have seen.
  const pattern='**/reservations/'+id+'/folio';
  const writes=[];
  await p.route(pattern,async route=>{
    if(route.request().method()!=='POST')return route.continue();
    const res=await route.fetch();
    writes.push(res.status());
    await route.abort();
  });
  await click(p,'确认收款');
  const pending=tid(p.getByRole('dialog'),'c09-pending');
  await pending.waitFor();
  assert.ok(await button(form,'确认收款').isDisabled());
  await click(pending,'查原操作号');
  await p.getByRole('dialog').waitFor({state:'hidden'});
  assert.deepEqual(writes,[200]);
  await p.unroute(pattern);
  const entries=()=>a.get('reservations/'+id+'/folio').then(ok).then(r=>r.entries);
  const original=(await entries()).filter(e=>Number(e.cents)===12550);
  assert.equal(original.length,1);
  await card(p,102).click();
  await click(p,'客账收退款');
  await click(form,'原路退款');
  await field(form,'原流水').selectOption(original[0].id);
  await field(form,'金额（元）').fill('125.51');
  assert.ok(await button(form,'确认原路退款').isDisabled());
  await field(form,'金额（元）').fill('5');
  await post(p,'/folio','确认原路退款');
  assert.equal((await entries()).filter(e=>Number(e.cents)===-500).length,1);
  await click(p,'关闭');
}

const workday=async a=>ok(await a.get('workbench',{role:'admin',days:1})).businessDay;
async function approvals(p,manager,a){
  const list=async()=>ok(await a.get('approvals',{role:'admin'})).approvals;
  for(const decision of ['reject','approve']){
    await click(p,'夜审');
    await tid(p,'b07-request-audit').click();
    await post(p,'/approvals',tid(p,'b07-confirm-request'));
    const pending=(await list()).filter(x=>x.status==='pending');
    assert.equal(pending.length,1);
    const [{id,previewVersion}]=pending;
    await click(p,'业务审批');
    await tid(p,'b07-approval-'+id).waitFor();
    assert.equal(await tid(p,'b07-approve-'+id).count(),0);
    assert.equal((await a.post('approvals/'+id+'/approve',{role:'admin',previewVersion})).status,403);
    assert.equal(await workday(a),day);
    await click(manager,'业务审批');
    await tid(manager,'b07-'+decision+'-'+id).click();
    await post(manager,'/approvals/'+id+'/'+decision,tid(manager,'b07-confirm-decision'));
    assert.equal((await list()).find(x=>x.id===id).status,decision==='approve'?'approved':'rejected');
    assert.equal(await workday(a),decision==='approve'?next:day);
    await click(manager,'今日房态');
  }
}

async function closeDay(p,to){
  await click(p,'夜审');
  await p.getByLabel('确认核对当日账目并日结').check();
  await post(p,'/night-audit/run','确认执行夜审');
  await dateOnDesk(p,to);
}

async function checkout(p,no,id){
  await click(p,'今日房态');
  await card(p,no).click();
  await click(p,'退房预览');
  const form=tid(p,'c09-checkout');
  await form.getByLabel('确认本次收退已核对，退房后房间转待清扫').check();
  await post(p,'/reservations/'+id+'/check-out',button(form,'确认退房'));
  await click(p,'关闭');
}

async function reconcile(f,i,id,deposit=10000){
  const a=f.clients[i],s=[f.S,f.T,f.U][i];
  const account=ok(await a.get('reservations/'+id+'/account'));
  assert.deepEqual([account.status,account.stayDepositHeldCents,account.postedBalanceCents,account.externalCents,
    account.depositAppliedCents],['checked_out',0,0,24100,deposit]);
  const select=async sql=>(await f.root.query(sql+' WHERE tenant_id=$1 AND property_id=$2 AND reservation_id=$3',
    [s.tenantId,s.propertyId,id])).rows;
  const nights=await select('SELECT stay_date::text,cents::int FROM pms_app.nightly_postings');
  assert.deepEqual(nights.sort((x,y)=>x.stay_date.localeCompare(y.stay_date)),[day,next].map(stay_date=>({stay_date,cents:12050})));
  assert.deepEqual(await select('SELECT business_day::text,deposit_applied_cents::int FROM pms_app.stay_settlements'),
    [{business_day:last,deposit_applied_cents:deposit}]);
  const cash=await select('SELECT sum(cents) FILTER (WHERE method IS NOT NULL)::int AS net FROM pms_app.folio_entries');
  assert.deepEqual(cash,[{net:24100}]);
}

async function report(p,a,propertyId,orders=1){
  await click(p,'经营报表');
  await tid(p,'b06-from').fill(day);
  await tid(p,'b06-to').fill(next);
  await tid(p,'b06-query').click();
  await tid(p,'b06-total').filter({hasText:'¥'+(241*orders).toFixed(2)}).waitFor();
  const data=ok(await a.get('reports/operating',{role:'admin',from:day,to:next}));
  assert.equal(data.complete,true);
  assert.deepEqual(data.stores.map(s=>s.propertyId),[propertyId]);
  assert.equal(data.totals.roomRevenueCents,24100*orders);
  assert.equal(data.totals.soldRoomNights,2*orders);
  assert.deepEqual(data.stores[0].days.map(d=>[d.businessDay,d.archivedRoomRevenueCents]),
    [[day,12050*orders],[next,12050*orders]]);
}

async function handover(f,p){
  const [a]=f.clients;
  const preview=ok(await a.get('shifts/preview',{role:'admin'}));
  const {receivedCents,refundedCents,netCents,cashNetCents,count}=preview.summary;
  assert.deepEqual([receivedCents,refundedCents,netCents,cashNetCents,count],[24600,500,24100,24100,4]);
  await click(p,'交接班');
  await tid(p,'b05-counted').fill('241');
  await tid(p,'b05-successor').selectOption(f.clerk);
  await tid(p,'b05-next-opening').fill('0');
  await tid(p,'b05-password').fill(clerkPass);
  await tid(p,'b05-confirm-reviewed').check();
  await post(p,'/shifts/handover',tid(p,'b05-handover'));
  const clerk=await f.client(f.second,f.S,'linked-clerk');
  const incoming=ok(await clerk.get('shifts/preview',{role:'frontdesk'}));
  assert.deepEqual([incoming.ownerId,incoming.businessDay,incoming.summary.netCents],[f.clerk,last,0]);
  const history=ok(await a.get('shifts/history',{role:'admin'})).items;
  assert.equal(history.length,1);
  const [item]=history;
  assert.deepEqual([item.shiftId,item.ownerId,item.successorId,item.netCents,item.varianceCents],
    [preview.shiftId,f.actor,f.clerk,24100,0]);
}

async function cleanAndReopen(f,id){
  const p=await f.login(0,'linked-clerk',/前台/);
  assert.equal(await button(p,'夜审').count(),0);
  const tasks=async()=>ok(await f.clients[0].get('workbench',{role:'admin',days:1})).cleaningOrders;
  const before=await tasks();
  assert.equal(before.length,2); // One room move and one checkout.
  for(const no of [101,102]){
    await card(p,no).click();
    await post(p,'/confirm','确认清扫完成');
    await button(p,'确认清扫完成').waitFor({state:'hidden'});
    await click(p,'关闭');
  }
  assert.equal((await tasks()).length,0);
  const follow=await book(p,102);
  assert.notEqual(follow,id);
  await checkIn(p,follow);
  assert.equal(ok(await f.clients[0].get('reservations/'+follow+'/account')).status,'checked_in');
}

test('desk 0030 | staff, three properties, actual nights, ledger and cash handover',{timeout:180000},async t=>{
  const f=await setup(t);
  const [a,b,c]=f.clients;
  const p=await f.login();
  await configure(p);
  const manager=await staff(p,f);
  await openShift(p);
  const id=await book(p,101);
  await checkIn(p,id,'20.50');
  await change(p,'move');
  await change(p,'extend');
  await recoverAndRefund(p,a,id);
  for(const client of [b,c])ok(await client.post('business-day/initialize',{businessDay:day}));
  await approvals(p,manager,a);
  assert.deepEqual(await Promise.all([b,c].map(workday)),[day,day]);
  await p.reload();
  await dateOnDesk(p,next);
  await closeDay(p,last);
  await checkout(p,102,id);
  await reconcile(f,0,id);
  await report(p,a,f.S.propertyId);
  await handover(f,p);
  await cleanAndReopen(f,id);
  for(const [i,client,property] of [[1,b,f.T],[2,c,f.U]]){
    const h=await hotel(client);
    await h.room();
    const other=await f.login(i);
    await dateOnDesk(other,day);
    const order=await book(other,101,last);
    await checkIn(other,order,'141');
    await click(other,'关闭');
    await closeDay(other,next);
    await closeDay(other,last);
    await checkout(other,101,order);
    await reconcile(f,i,order);
    await report(other,client,property.propertyId);
    assert.ok([403,404].includes((await client.get('reservations/'+id+'/account')).status));
    assert.equal(ok(await client.get('shifts/history',{role:'admin'})).items.length,0);
  }
  assert.deepEqual((await f.root.query(
    'SELECT property_id,business_day::text,posted_cents::int FROM pms_app.day_audits ORDER BY property_id,business_day')).rows,
    [f.S,f.T,f.U].map(s=>s.propertyId).sort().flatMap(property_id=>[day,next].map(business_day=>({property_id,business_day,posted_cents:12050}))));
});

async function groupPanel(p,no){
  await p.reload();
  await card(p,no).click();
  await click(p,'联房办理');
  const form=tid(p,'c09-group-folio');
  await form.getByLabel(no+' 房分摊（元）',{exact:true}).waitFor();
  return form;
}

async function batchCheckout(p,path,numbers){
  await groupPanel(p,numbers[0]);
  for(const no of numbers)await p.getByRole('checkbox',{name:no+' 房',exact:true}).check();
  await click(p,'合并退房预览');
  const form=tid(p,'c09-group-checkout');
  await form.getByLabel('确认本次收退已核对，退房后房间转待清扫').check();
  await post(p,'/'+path+'/checkout',button(form,'确认本批退房'));
}

// The second cleaning order fails after the first one has actually been attempted.
// Exercise the same command through the second API without poisoning the desk's pending receipt.
async function interruptBatch(f,path,ids){
  const a=f.clients[0],q=f.root;
  const state=async()=>({
    group:ok(await a.get(path)),
    accounts:await Promise.all(ids.map(id=>a.get('reservations/'+id+'/account').then(ok))),
    cleaning:(await q.query('SELECT room_id FROM pms_app.cleaning_orders ORDER BY room_id')).rows,
    settlements:(await q.query('SELECT reservation_id FROM pms_app.stay_settlements ORDER BY reservation_id')).rows
  });
  const before=await state();
  const {quoteVersion}=ok(await a.get(path+'/checkout-preview',{reservationIds:ids.join(',')}));
  await q.query("CREATE SEQUENCE pms_app.desk_counter; GRANT USAGE ON SEQUENCE pms_app.desk_counter TO pms_web_runtime; "+
    "CREATE FUNCTION pms_app.desk_interrupt() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN "+
    "IF nextval('pms_app.desk_counter')=2 THEN RAISE EXCEPTION 'synthetic second cleaning'; END IF;RETURN NEW;END$$; "+
    "CREATE TRIGGER desk_interrupt BEFORE INSERT ON pms_app.cleaning_orders FOR EACH ROW EXECUTE FUNCTION pms_app.desk_interrupt()");
  try{
    const result=await a.post(path+'/checkout',{quoteVersion,reservationIds:ids,refunds:[],earlyCheckoutFees:[]});
    assert.equal(result.status,503);
    assert.equal(Number((await q.query('SELECT last_value FROM pms_app.desk_counter')).rows[0].last_value),2);
    assert.deepEqual(await state(),before);
  }finally{
    await q.query('DROP TRIGGER desk_interrupt ON pms_app.cleaning_orders; DROP FUNCTION pms_app.desk_interrupt(); DROP SEQUENCE pms_app.desk_counter');
  }
}

test('desk 0030 | linked split, partial refund, payer first, rollback and one batch checkout',{timeout:180000},async t=>{
  const f=await setup(t);
  const [a]=f.clients;
  ok(await a.post('business-day/initialize',{businessDay:day}));
  const h=await hotel(a),numbers=[101,102,103],ids=[];
  for(const no of numbers)await h.room();
  const p=await f.login();
  await openShift(p);
  for(const no of numbers){
    const id=await book(p,no,last);
    ids.push(id);
    await checkIn(p,id,no===101?'20.50':null);
    await click(p,'关闭');
  }
  await card(p,101).click();
  await click(p,'联房办理');
  await field(p,'选择联房订单').selectOption(ids);
  await field(p,'主付房').selectOption(ids[0]);
  const {id:groupId}=await post(p,'/linked-groups','确认建立联房组');
  const path='linked-groups/'+groupId;
  const group=()=>a.get(path).then(ok);
  let form=await groupPanel(p,101);
  const split=async values=>{
    for(const [i,no] of numbers.entries())await field(form,no+' 房分摊（元）').fill(values[i]);
  };
  await field(form,'联房支付渠道').selectOption('alipay');
  await field(form,'实收总额（元）').fill('607.50');
  await split(['125.49','241','241']);
  assert.ok(await button(form,'确认联房收款').isDisabled());
  await field(form,'101 房分摊（元）').fill('125.50');
  const {id:payment}=await post(p,'/'+path+'/folio',button(form,'确认联房收款'));
  const allocated=(await group()).transactions.find(tx=>tx.id===payment).allocations;
  assert.deepEqual(ids.map(id=>Number(allocated.find(row=>row.reservationId===id).cents)),[12550,24100,24100]);
  form=await groupPanel(p,101);
  await click(form,'联房原路退款');
  await field(form,'联房原交易').selectOption(payment);
  await field(form,'原路退款总额（元）').fill('125.51');
  await split(['125.51','0','0']);
  assert.ok(await button(form,'确认联房原路退款').isDisabled());
  await field(form,'原路退款总额（元）').fill('5');
  await split(['5','0','0']);
  const {id:refund}=await post(p,'/'+path+'/folio',button(form,'确认联房原路退款'));
  const reversal=(await group()).transactions.find(tx=>tx.id===refund);
  assert.equal(reversal.originalTransactionId,payment);
  assert.deepEqual(reversal.allocations.map(x=>[x.reservationId,Number(x.cents)]),[[ids[0],-500]]);
  await click(p,'关闭');
  await closeDay(p,next);
  await closeDay(p,last);
  const siblings=()=>Promise.all(ids.slice(1).map(id=>a.get('reservations/'+id+'/account').then(ok)));
  const unchanged=await siblings();
  await batchCheckout(p,path,[101]);
  assert.deepEqual(await siblings(),unchanged);
  await reconcile(f,0,ids[0]);
  await interruptBatch(f,path,ids.slice(1));
  await batchCheckout(p,path,[102,103]);
  for(const id of ids.slice(1))await reconcile(f,0,id,0);
  assert.equal((await group()).group.payer_reservation_id,ids[0]);
  assert.deepEqual(ok(await a.get('workbench',{role:'admin',days:1})).cleaningOrders.map(r=>r.roomNo).sort(),['101','102','103']);
  const {summary}=ok(await a.get('shifts/preview',{role:'admin'}));
  assert.deepEqual([summary.receivedCents,summary.refundedCents,summary.netCents,summary.cashNetCents],
    [72800,500,72300,12050]);
  await click(p,'关闭');
  await report(p,a,f.S.propertyId,3);
});

test('desk A06 | overdue cards, unsettled list and checkout keep the deposit and both differences distinct',
  {timeout:120000},async t=>{
  const f=await setup(t),a=f.clients[0];
  ok(await a.post('business-day/initialize',{businessDay:day}));
  const h=await hotel(a);
  // The first guest paid part of the original two nights. The other two
  // covered both nights, but the last guest still has an unapplied deposit.
  const stays=[];
  for(const [no,paid,held,planned,posted,due] of [
    [101,18500,0,5600,17650,17650],
    [102,24100,0,0,12050,12050],
    [103,14100,10000,0,22050,12050]
  ]){
    const room=await h.room(),id=await h.book(room);
    ok(await a.post(rp(id)+'check-in',check(room,{roomPaymentCents:paid,roomPaymentMethod:'cash',
      depositCents:held,depositMethod:held?'cash':null,depositWaived:!held})));
    stays.push({no,id,planned,posted,due});
  }
  await audit(a);
  await audit(a);
  for(const {id} of stays)ok(await a.post(rp(id)+'night-price',{stayDate:last,cents:12050}));
  await audit(a);
  for(const {id,planned,posted,due} of stays){
    const account=ok(await a.get(rp(id)+'account'));
    const preview=ok(await a.get(rp(id)+'checkout-preview'));
    assert.deepEqual([account.chargedCents,account.plannedBalanceCents,account.postedBalanceCents,preview.balanceCents],
      [36150,planned,posted,due]);
  }

  const p=await f.login(0,'linked-clerk',/前台/);
  await button(p,'待退 0').waitFor();
  const amount=n=>'¥'+(n/100).toFixed(2);
  const texts=await Promise.all(stays.map(({no})=>card(p,no).textContent()));
  assert.deepEqual(texts.map((text,i)=>[
    text.includes('逾期未退'),text.includes('已发生差额 '+amount(stays[i].posted)),
    text.includes('全程预计差额 '+amount(stays[i].planned))
  ]),stays.map(()=>[true,true,true]),JSON.stringify(texts));
  for(const width of [390,1024,1440]){
    await p.setViewportSize({width,height:860});
    assert.equal(await p.locator('[data-room]').evaluateAll(rooms=>rooms.length===3&&rooms.every(r=>
      r.scrollWidth<=r.clientWidth&&r.scrollHeight<=r.clientHeight&&r.getBoundingClientRect().right<=innerWidth)),true);
  }
  for(const {no,posted,due} of stays){
    await card(p,no).click();
    await p.locator('.drawerBody .quote').filter({hasText:amount(posted)}).waitFor();
    await click(p,'退房预览');
    const line=tid(p,'c09-checkout').locator('.c09-op-pair').filter({hasText:'结账仍待补 / 待退'});
    assert.ok((await line.innerText()).includes(amount(due)+' / ¥0.00'));
    await click(p,'关闭');
  }
  await click(p,'未结与待退');
  for(const {id,planned,posted} of stays){
    const text=await tid(p,'b09-order-'+id).textContent();
    assert.ok(text.includes('已发生差额 '+amount(posted))&&text.includes('全程预计差额 '+amount(planned)));
  }
  await click(p,'房务中心');
  assert.doesNotMatch(await p.locator('.roomArea').innerText(),/差额|在押|¥|待核对/);
});

test('desk 0030 | two floors, visible build, mixed follow-ups and room readability from phone to wide desktop',
  {timeout:120000},async t=>{
  const f=await setup(t),a=f.clients[0];
  ok(await a.post('business-day/initialize',{businessDay:day}));
  const h=await hotel(a),rooms=new Map(),ids=new Map();
  const second=ok(await a.catalog('floor.create',{code:'F2',displayName:'Synthetic 2'})).id;
  for(const [base,floorId] of [[200,h.floor],[300,second]]){
    for(let no=base+1;no<=base+6;no++){
      const {id}=ok(await a.catalog('room.create',{roomNo:String(no),roomTypeId:h.type,floorId}));
      rooms.set(no,id);
    }
  }
  for(const no of [202,205,206,302,303]){
    const room=rooms.get(no),id=await h.book(room,day,no===303?next:last);
    ids.set(no,id);
    ok(await a.post(rp(id)+'check-in',check(room,{quotedCents:no===303?12050:24100,depositWaived:true})));
  }
  await audit(a);
  ids.set(201,await h.book(rooms.get(201),next,last));

  const p=await f.login(0,'linked-clerk',/前台/);
  await p.setViewportSize({width:2560,height:1280});
  await dateOnDesk(p,next);
  const queue=p.locator('.queue');
  await button(queue,'待退 0').waitFor();
  await card(p,303).filter({hasText:'今日预离'}).waitFor();
  assert.equal(await p.locator('.room.stay').count(),5);
  assert.match(await p.locator('.shell > nav').innerText(),/[a-f0-9]{7,12}|local|本地开发/i);
  const metrics=await p.evaluate(()=>{
    const box=selector=>document.querySelector(selector).getBoundingClientRect();
    const board=box('.boardWrap'),nav=box('.shell > nav');
    const rooms=Array.from(document.querySelectorAll('.room'));
    const font=(room,selector)=>parseFloat(getComputedStyle(room.querySelector(selector)).fontSize);
    return {left:board.left-nav.right,right:innerWidth-board.right,queue:box('.queue').width,
      minHeight:Math.min(...rooms.map(r=>r.getBoundingClientRect().height)),
      minFont:Math.min(...rooms.flatMap(r=>[font(r,'small'),font(r,'.info')]))};
  });
  t.diagnostic('2560 wide board '+JSON.stringify(metrics));
  for(const gap of [metrics.left,metrics.right])assert.ok(gap>=0&&gap<=96,'board gutter '+gap);
  assert.ok(metrics.queue>=300,'follow-up width '+metrics.queue);
  assert.ok(metrics.minHeight>=140,'room height '+metrics.minHeight);
  assert.ok(metrics.minFont>=14,'room details font '+metrics.minFont);

  const followUps=async(arrival,departure)=>{
    assert.equal(await queue.locator('.task').filter({hasText:'201'}).isVisible(),arrival);
    assert.equal(await queue.locator('.task').filter({hasText:'303'}).isVisible(),departure);
  };
  await followUps(true,true);
  await click(queue,'预抵 1');
  await followUps(true,false);
  await click(queue,'预离 1');
  await followUps(false,true);
  await click(queue,'全部跟进');
  await followUps(true,true);
  for(const no of [201,303]){
    await queue.locator('.task').filter({hasText:String(no)}).click();
    await p.getByRole('dialog').locator('header.c09-op-card small').filter({hasText:ids.get(no)}).waitFor();
    await click(p,'关闭');
  }

  for(const [width,height] of [[2560,1280],[1440,900],[1024,768],[390,844]]){
    await p.setViewportSize({width,height});
    assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true,'board width '+width);
    assert.equal(await p.locator('.room').evaluateAll(rooms=>rooms.length===12&&rooms.every(r=>{
      const rect=r.getBoundingClientRect();
      return rect.width>0&&rect.left>=0&&rect.right<=innerWidth&&r.scrollWidth<=r.clientWidth;
    })),true,'twelve rooms fit at '+width);
  }

  // Only 100 rows fit in the overview. Exercise the overflow link with a
  // synthetic response, then follow it through to the actual paginated list.
  await p.route('**/shifts/overview?**',async route=>{
    const response=await route.fetch(),snap=await response.json();
    const unsettled=Array.from({length:100},(_,i)=>({...snap.unsettled[0],
      reservationId:crypto.randomUUID(),roomNo:String(501+i),status:'checked_out',settlementClosed:true,
      postedBalanceCents:null,plannedBalanceCents:null,pendingRefundCents:1200}));
    await route.fulfill({response,json:{...snap,unsettled,unsettledTruncated:true,
      pendingRefundTotal:101,unsettledTotal:snap.activeTotal+101}});
  });
  await click(p,'刷新');
  await button(queue,'待退 101').waitFor();
  assert.equal(await queue.getByText('查看全部100笔待退').count(),0);
  await click(queue,'去「未结与待退」查看全部101笔待退');
  await tid(p,'b09-frontdesk').waitFor();
});

test('desk 0030 | the visible original receipt flows to the last PDF page in all three formats',
  {timeout:150000},async t=>{
  const f=await setup(t),a=f.clients[0];
  ok(await a.post('business-day/initialize',{businessDay:day}));
  const h=await hotel(a),room=await h.room(),id=await h.book(room);
  const other=await h.book(await h.room());
  ok(await a.post(rp(id)+'check-in',check(room,{depositCents:10000,depositMethod:'cash',
    roomPaymentCents:14100,roomPaymentMethod:'bank_transfer'})));
  for(let cents=1;cents<=52;cents++)
    ok(await a.post(rp(id)+'folio',{role:'admin',category:'room_payment',method:'cash',cents}));

  const p=await f.login(0,'linked-clerk',/前台/);
  await card(p,101).click();
  await click(p,'打印与凭证');
  const slip=p.locator('.c09-op-print');
  await slip.waitFor();
  const pairs=await slip.locator('.c09-op-pair').allTextContents();
  assert.match(pairs.at(-1),/¥0\.52$/);
  assert.ok((await slip.innerText()).includes(id)&&!(await slip.innerText()).includes(other));

  const dir=await mkdtemp(join(tmpdir(),'desk-receipt-'));
  t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:3}));
  for(const [format,mm] of [['80',80],['58',58],['A4',210]]){
    await field(slip,'账单纸型').selectOption(format);
    await p.emulateMedia({media:'print'});
    await p.locator('body > [data-receipt-host] .c09-op-print').waitFor({state:'attached'});
    const layout=await slip.evaluate(el=>{
      const last=Array.from(el.querySelectorAll('.c09-op-pair')).at(-1);
      return {visible:getComputedStyle(last).visibility,width:el.getBoundingClientRect().width,
        flows:getComputedStyle(el).position==='static',board:document.querySelector('.shell').getClientRects().length,
        root:getComputedStyle(document.getElementById('root')).display,fits:el.scrollWidth<=el.clientWidth+1,
        fields:Array.from(el.querySelectorAll('label,button'),e=>getComputedStyle(e).display)};
    });
    assert.equal(layout.visible,'visible');
    assert.ok(layout.flows&&Math.abs(layout.width-mm*96/25.4)<1.5);
    assert.equal(layout.root,'none');
    assert.ok(layout.fits,'receipt content fits '+format);
    assert.equal(layout.board,0,'workbench must not occupy printable space');
    assert.deepEqual(layout.fields,['none','none']);
    await p.emulateMedia({media:null});
    await p.locator('.drawer .c09-op-print').waitFor();

    const file=join(dir,format+'.pdf'),text=join(dir,format+'.txt');
    const pdf=await p.pdf({path:file,preferCSSPageSize:true,displayHeaderFooter:false,printBackground:true});
    const pages=[...pdf.toString('latin1').matchAll(/\/MediaBox\s*\[([^\]]+)\]/g)];
    assert.ok(pages.length>1,'the long bill should span pages');
    for(const [,box] of pages){
      const [x,y,right,bottom]=box.trim().split(/\s+/).map(Number);
      assert.ok(Math.abs(right-x-mm*72/25.4)<1.2&&Math.abs(bottom-y-297*72/25.4)<1.2);
    }
    await p.locator('.drawer .c09-op-print').waitFor();
    assert.deepEqual(await slip.locator('.c09-op-pair').allTextContents(),pairs);

    // Explicit UTF-8 file output also works with the Windows runner's Xpdf.
    const r=spawnSync('pdftotext',['-layout','-enc','UTF-8',file,text],{encoding:'utf8',timeout:30000});
    if(r.error?.code==='ENOENT'&&process.env.PMS_REQUIRE_PDF_TEXT!=='1'){
      t.diagnostic(format+' PDF text extractor unavailable; verified layout only');
      continue;
    }
    assert.ifError(r.error);
    assert.equal(r.status,0,r.stderr);
    const printed=new TextDecoder('utf-8',{fatal:true}).decode(await readFile(text));
    const rows=printed.trim().split(/[\r\n\f]+/).map(s=>s.trim());
    assert.equal(rows.filter(s=>/[¥\uFFFD]\s*0\.52$/u.test(s)).length,1);
    assert.match(rows.at(-1),/[¥\uFFFD]\s*0\.52$/u);
    const compact=printed.replace(/\s/g,'');
    assert.ok(compact.includes(id)&&!compact.includes(other)&&!compact.includes('linked-clerk'));
    t.diagnostic('desk '+format+' verified '+pages.length+' PDF pages, unique last amount 0.52');
  }
});
