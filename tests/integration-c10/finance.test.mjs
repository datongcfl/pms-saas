import assert from 'node:assert/strict';
import test from 'node:test';
import { ledgerSnapshot, ledgerCsv, reconcile } from './finance-ledger.mjs';
import { browserDesk, DAY, NIGHT2, DEPARTURE, NEXT, artifact, screenshot, matches, seed, signIn, choose, ok } from './fixture.mjs';

const widths = [1440,1024,390];
const orderPath = (id,end) => '/reservations/'+id+'/'+end;
const button = (node,name) => node.getByRole('button',{name,exact:true});
async function moneyField(form,label,value) { await form.getByLabel(label,{exact:true}).fill((value/100).toFixed(2)); }
async function waitPost(page,path,invoke) {
  const [r]=await Promise.all([page.waitForResponse(r=>matches(r,'POST',path)),invoke()]);
  return r;
}
// Preserve the early user click (right after page.reload), while collecting
// the same page's first scoped workbench GET before the navigation begins.
// These are independent checks of committed task, actual read and visible UI.
async function cleaningAfterReload(t,page,store,id,role,stage) {
  const proof={stage,role,store:store.label,reservationId:id,reads:[]};
  const matchesBoard=r=>{
    const url=new URL(r.url());
    return r.request().method()==='GET'&&url.pathname.endsWith('/properties/'+store.scope.propertyId+'/workbench')
      &&url.searchParams.get('role')===role&&url.searchParams.get('days')==='1';
  };
  let navigated=false;
  const navigation=frame=>{if(frame===page.mainFrame())navigated=true;};
  const record=r=>{if(matchesBoard(r))proof.reads.push({status:r.status(),afterReload:navigated});};
  page.on('framenavigated',navigation);page.on('response',record);
  try {
    const actualRead=page.waitForResponse(r=>navigated&&matchesBoard(r)).then(async response=>{
      assert.equal(response.status(),200,'reloaded workbench read failed');
      const board=await response.json();
      proof.projection={tenantId:board.tenantId,propertyId:board.propertyId,businessDay:board.businessDay,role:board.role,
        room:board.rooms?.find(r=>r.id===store.room)?.status,tasks:board.cleaningOrders?.map(r=>({id:r.id,roomId:r.roomId}))};
      assert.equal(board.tenantId,store.scope.tenantId);assert.equal(board.propertyId,store.scope.propertyId);
      assert.equal(board.role,role);assert.equal(board.businessDay,DEPARTURE);
      assert.equal(proof.projection.room,'dirty');
      // C10 deliberately runs migration 0014; its cleaning task ID is the
      // reservation ID. Do not replace with a synthetic lookup or another order.
      assert.deepEqual(proof.projection.tasks,[{id,roomId:store.room}]);
    });
    const actualTask=(async()=>{
      await page.reload();await page.getByRole('button',{name:/^待办/}).click();
      const task=page.getByRole('dialog').getByTestId('c09-task-'+id);
      // Keep the same original visible-task wait and its starting point.
      await task.waitFor();
      proof.rendered=await task.innerText();
      assert.match(proof.rendered,/101.*待清扫/);
      return task;
    })();
    const [readResult,taskResult]=await Promise.allSettled([actualRead,actualTask]);
    if(readResult.status==='rejected')throw readResult.reason;
    if(taskResult.status==='rejected')throw taskResult.reason;
    return taskResult.value;
  } catch(error) {
    proof.error=error instanceof Error?error.message:String(error);
    try {
      proof.ui=await page.evaluate(()=>({
        store:document.querySelector('[data-testid=c09-store]')?.textContent,
        day:document.querySelector('[data-testid=c09-day]')?.textContent,
        role:document.querySelector('[data-testid=c09-role]')?.textContent,
        connection:document.querySelector('[data-testid=c09-connection]')?.textContent,
        dialogs:Array.from(document.querySelectorAll('dialog'),d=>({open:d.open,title:d.querySelector('h2')?.textContent,
          taskIds:Array.from(d.querySelectorAll('[data-testid^=c09-task-]'),n=>n.getAttribute('data-testid'))})),
      }));
      await screenshot(page,'C10-A03-'+store.label+'-'+stage+'-failure');
    } catch(captureError) {proof.captureError=String(captureError);}
    t.diagnostic('C10 cleaning transition failure: '+JSON.stringify(proof));
    throw error;
  } finally {
    page.off('framenavigated',navigation);page.off('response',record);
    await artifact('C10-A03-'+store.label+'-'+stage+'-cleaning-transition.json',proof);
  }
}
async function auditInParallel(f, stores, originDay, nextDay) {

  // Independently authenticated owner tabs perform the actual UI night audit
  // via API instance 2; desk check-ins use their assigned API instances.
  await Promise.all(stores.map(async (s,i)=>{
    const page=await f.browser.newPage();page.setDefaultTimeout(10000);
    const account=s.owner;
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

test('A03: three independently provisioned stores complete two audited nights; archived order print, cleaning and independent journal', {timeout:150000}, async t => {
  const f=await seed(t,{bootstrapEvidence:'C10-A03-bootstrap.json'});
  const setup = await Promise.all(f.stores.map(async (store,i)=>{
    const id=await store.book(store.room,DAY,DEPARTURE,'C10-TWO-NIGHT-'+i);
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
    await screenshot(page,'C10-A03-'+store.label+'-checkin-receipt');
  }));
  const first=setup[0];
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
    const persisted=(await f.root.query('SELECT room_id,completed_at FROM pms_app.cleaning_orders WHERE (tenant_id,property_id,reservation_id)=($1,$2,$3)',
      [store.scope.tenantId,store.scope.propertyId,id])).rows;
    assert.deepEqual(persisted,[{room_id:store.room,completed_at:null}],'successful checkout must keep exactly one pending cleaning task');
    await cleaningAfterReload(t,page,store,id,'frontdesk','checkout');
    return validateOriginalLedger(f,store,id);
  }));
  assert.equal(ledger.flatMap(x=>x.rows).reduce((sum,e)=>sum+e.cents,0),78231);
  assert.equal(ledger.reduce((sum,x)=>sum+x.settled.deposit_applied_cents,0),29000);

  const owner=await f.browser.newPage();
  await signIn(owner,f.firstApi,first.store.owner);await choose(owner,f.stores[0],'店长');
  const summary=owner.getByTestId('c09-owner-summary');
  await button(owner,'门店汇总').click();
  await summary.getByText(f.stores[1].label,{exact:true}).waitFor();
  const combined=await summary.innerText();
  assert.match(combined,/甲一店/);
  assert.match(combined,/甲二店/);
  assert.doesNotMatch(combined,/乙一店/);
  for(const name of [f.stores[0].label,f.stores[1].label]){
    const tile=summary.locator('section').filter({has:owner.getByRole('heading',{name,exact:true})});
    assert.match(await tile.innerText(),/营业日 2027-04-12/);
    assert.match(await tile.innerText(),/房间 1 · 在住 0 · 待扫 1/);
    assert.match(await tile.innerText(),/净实收 ¥0.00/);
  }
  assert.equal(await summary.getByRole('button').count(),0);
  await screenshot(owner,'C10-A03-owner-read-only');
  const view=first.page;
  await view.reload();
  await button(view,'历史订单').click();
  await view.locator('button[title="'+first.id+'"]').click();
  await button(view,'打印与凭证').click();
  const receipt=view.getByRole('dialog');
  await receipt.getByRole('heading',{name:'客账流水凭证'}).waitFor();
  const printed=await receipt.innerText();
  for(const mark of [first.store.label,first.id,'房款 · 支付宝','入住押金 · 现金','¥141.00','¥100.00','¥241.00']) assert.ok(printed.includes(mark),mark);
  assert.doesNotMatch(printed,/甲二店|乙一店/);
  await view.evaluate(()=>{window.syntheticPrintCount=0;window.print=()=>{window.syntheticPrintCount++;};});
  await button(receipt,'打印本单').click();
  assert.equal(await view.evaluate(()=>window.syntheticPrintCount),1);
  await screenshot(view,'C10-A03-history-print');
  const checks=Object.fromEntries(setup.map(({store,id})=>[id,{
    receivable:store.first+store.second,roomCollected:store.alipay,stayCollected:store.cash,
    externalNet:store.first+store.second,depositApplied:store.cash,stayHeld:0,balance:0,refunds:0,
  }]));
  const raw=await ledgerSnapshot(f.root);
  const computed=reconcile(raw,checks);
  await artifact('C10-A03-original-journal.json',{raw,checks,stores:f.stores.map(s=>({name:s.label,...s.scope}))});
  await artifact('C10-A03-recomputed.json',computed);
  await artifact('C10-A03-store-days.csv',ledgerCsv(computed.daily));
  await Promise.all(setup.map(async ({store,id,page})=>{
    const p=await f.browser.newPage({viewport:page.viewportSize()});
    await signIn(p,store.api,store.owner);await choose(p,store,'店长');
    const task=await cleaningAfterReload(t,p,store,id,'admin','owner');
    await task.click();
    await screenshot(p,'C10-A03-'+store.label+'-cleaning-after-refresh');
    const r=await waitPost(p,'/cleaning-orders/'+id+'/confirm',()=>p.getByTestId('c09-clean-'+id).click());
    assert.equal(r.status(),200,await r.text());
    await p.close();
    await page.reload();await page.getByTestId('c09-room-101').click();
    await button(page,'原单办理入住').click();
    const form=page.getByTestId('c09-check-in');
    await form.getByLabel('免押金入住',{exact:true}).check();
    assert.equal((await waitPost(page,orderPath(setup.find(x=>x.id===id).incoming,'check-in'),()=>button(form,'确认入住').click())).status(),200);
  }));
});


const rp=id=>'reservations/'+id+'/';
const account=(s,id)=>s.admin.get(rp(id)+'account').then(ok);
const getEntries=(s,id)=>s.admin.get(rp(id)+'folio').then(ok).then(x=>x.entries);
const auditOnce=async s=>ok(await s.admin.post('night-audit/run',ok(await s.admin.get('night-audit/preview'))));
const checkIn=(s,id,room,quote,deposit=0,paid=0,waived=deposit===0)=>s.admin.post(rp(id)+'check-in',{
 roomId:room,revision:1,quotedCents:quote,depositCents:deposit,depositMethod:deposit?'cash':null,
 roomPaymentCents:paid,roomPaymentMethod:paid?'alipay':null,depositWaived:waived
}).then(ok);
async function currentRoom(s,page,roomNo='101') {
 await page.reload();await page.getByTestId('c09-room-'+roomNo).click();
 const drawer=page.getByRole('dialog');await drawer.getByRole('heading',{name:'冻结价与客账'}).waitFor();return drawer;
}
async function prepareCheckout(form) {
 await form.getByLabel('确认本次收退已核对，退房后房间转待清扫',{exact:true}).check();
}
async function uiRefund(form,ref,cents) {
 await form.getByRole('checkbox',{name:new RegExp(ref.slice(0,8)+'$')}).check();
 await moneyField(form,'退款金额（元） '+ref.slice(0,8),cents);
}
async function pay(s,id,category,cents,method,originalId) {
 return ok(await s.admin.post(rp(id)+'folio',{cents,category,method,...(originalId?{originalId}:{})}));
}
async function printHistory(page,id,name,wanted) {
 await page.reload();await button(page,'历史订单').click();
 await page.locator('button[title="'+id+'"]').click();
 await button(page,'打印与凭证').click();
 const dialog=page.getByRole('dialog');await dialog.getByRole('heading',{name:'客账流水凭证'}).waitFor();
 const text=await dialog.innerText();
 for(const mark of wanted) assert.ok(text.includes(mark),'print must contain '+mark);
 await screenshot(page,name);return text;
}

test('A03 joint-room ledger: largest remainder, zero due, payer first, batch original refunds and archived print', {timeout:125000},async t=>{
 const f=await seed(t,{bootstrapEvidence:'C10-A03-linked-bootstrap.json'}),s=f.stores[0];
 const total=s.first+s.second;
 const rooms=[{no:'101',room:s.room},{no:'102',room:await s.makeRoom('102')},{no:'103',room:await s.makeRoom('103')}];
 for(const o of rooms){
   o.id=await s.book(o.room,DAY,DEPARTURE,'C10-GROUP-'+o.no);
   o.upfront=o.no==='101'?4100:0;
   await checkIn(s,o.id,o.room,total,0,o.upfront);
 }
 // Zero-room-payment balance is not patched before doing the actual UI
 // split; all collection and reconciliation use normal employee commands.
 const {page}=await browserDesk(f,s);
 await currentRoom(s,page);await button(page,'联房办理').click();
 await page.getByLabel('选择联房订单',{exact:true}).selectOption(rooms.map(o=>o.id));
 await page.getByLabel('主付房',{exact:true}).selectOption(rooms[0].id);
 const created=await waitPost(page,'/linked-groups',()=>button(page,'确认建立联房组').click());
 assert.equal(created.status(),200,await created.text());
 const gid=(await created.json()).id,gp='linked-groups/'+gid;
 const reveal=async (no='101')=>{await currentRoom(s,page,no);await button(page,'联房办理').click();const form=page.getByTestId('c09-group-folio');await form.waitFor();return form;};
 let form=await reveal();
 const parts=()=>Promise.all(rooms.map(o=>form.getByLabel(o.no+' 房分摊（元）',{exact:true}).inputValue()));
 await form.getByLabel('联房支付渠道',{exact:true}).selectOption('alipay');
 await moneyField(form,'实收总额（元）',3*total-4100+1);
 const low=rooms.slice(1).map(o=>o.id).sort()[0], expected=rooms.map(o=>total-o.upfront+(o.id===low?1:0));
 assert.deepEqual((await parts()).map(x=>Math.round(Number(x)*100)),expected);
 const payment=await waitPost(page,'/'+gp+'/folio',()=>button(form,'确认联房收款').click());
 assert.equal(payment.status(),200,await payment.text());const original=(await payment.json()).id;
 form=await reveal();
 await form.getByLabel('联房支付渠道',{exact:true}).selectOption('cash');
 await moneyField(form,'实收总额（元）',1);
 assert.deepEqual(await parts(),['','','']);assert.ok(await button(form,'确认联房收款').isDisabled());
 await button(form,'一键均分').click();assert.deepEqual((await parts()).map(x=>Math.round(Number(x)*100)),rooms.map(o=>o.id===rooms.map(item=>item.id).sort()[0]?1:0));
 // Seed traceable deposit from one linked payment (equal is here an
 // explicit human choice; a negative movement must point to its allocation).
 const deposits=ok(await s.admin.post(gp+'/folio',{category:'stay_deposit',method:'cash',cents:3000,
   allocations:rooms.map(o=>({reservationId:o.id,cents:1000}))})).id;
 const group=ok(await s.admin.get(gp));
 const roomPayments=group.transactions.find(tx=>tx.id===original).allocations;
 const roomDeposits=group.transactions.find(tx=>tx.id===deposits).allocations;
 await auditOnce(s);await auditOnce(s);
 const uiCheckout=async batch=>{
   await reveal(batch[0].no);
   for(const o of batch)await page.getByRole('checkbox',{name:o.no+' 房',exact:true}).check();
   await button(page,'合并退房预览').click();
   const checkout=page.getByTestId('c09-group-checkout');await checkout.waitFor();
   for(const o of batch){
     await uiRefund(checkout,roomDeposits.find(x=>x.reservationId===o.id).entryId,1000);
     if(o.id===low)await uiRefund(checkout,roomPayments.find(x=>x.reservationId===o.id).entryId,1);
   }
   await prepareCheckout(checkout);
   await screenshot(page,'C10-A03-linked-'+batch.map(o=>o.no).join('-'));
   const done=await waitPost(page,'/'+gp+'/checkout',()=>button(checkout,'确认本批退房').click());
   assert.equal(done.status(),200,await done.text());
 };
 const survivingBefore=await Promise.all(rooms.slice(1).map(async o=>[await account(s,o.id),await getEntries(s,o.id)]));
 await uiCheckout(rooms.slice(0,1));
 assert.deepEqual(await Promise.all(rooms.slice(1).map(async o=>[await account(s,o.id),await getEntries(s,o.id)])),survivingBefore);
 await uiCheckout(rooms.slice(1));
 const final=ok(await s.admin.get(gp));
 assert.equal(final.group.payer_reservation_id,rooms[0].id);
 assert.ok(final.members.every(x=>x.status==='checked_out'));
 for(const tx of final.transactions.filter(x=>x.originalTransactionId)){
   const i=final.transactions.findIndex(x=>x.id===tx.originalTransactionId),j=final.transactions.indexOf(tx);
   assert.ok(i>=0&&i<j,'original linked receipt must precede refund');
 }
 const raw=await ledgerSnapshot(f.root),checks=Object.fromEntries(rooms.map(o=>[o.id,{balance:0,stayHeld:0,receivable:total,
   roomCollected:total+(o.id===low?1:0),stayCollected:1000,refunds:1000+(o.id===low?1:0),externalNet:total}]));
 const computed=reconcile(raw,checks);
 assert.equal(computed.groups.find(g=>g.id===gid).externalNet,total*3);
 await artifact('C10-A03-linked-journal.json',{raw,checks,stores:f.stores.map(s=>({name:s.label,...s.scope}))});
 await artifact('C10-A03-linked-recomputed.json',computed);
 await artifact('C10-A03-linked-store-days.csv',ledgerCsv(computed.daily));
 const printed=await printHistory(page,low,'C10-A03-linked-history-refund',['¥241.00','¥241.01','−¥0.01','¥10.00','−¥10.00']);
 assert.ok(printed.indexOf('¥241.01')<printed.indexOf('−¥0.01'),'post-close print must show original room payment before its refund');
 await page.close();
});

test('A06/A07: overdue due parity, explicit zero and fee early checkouts, deposit movement, one-cent negative control', {timeout:125000}, async t=>{
 const f=await seed(t,{bootstrapEvidence:'C10-A06-A07-bootstrap.json'}), [s,d,z]=f.stores;
 const overdue=await s.book(), next=await s.book(s.room,DEPARTURE,NEXT,'C10-ADJACENT');
 const lateRoom=await s.makeRoom('102'),late=await s.book(lateRoom);
 const zeroRoom=await s.makeRoom('103'),zero=await s.book(zeroRoom,DAY,NIGHT2);
 await checkIn(s,overdue,s.room,24100,0,18500);
 await checkIn(s,late,lateRoom,24100,0,18500);
 await checkIn(s,zero,zeroRoom,12050,0,12050);
 const firstView=await browserDesk(f,s);
 const owner=await f.browser.newPage();await signIn(owner,f.secondApi,s.owner);await choose(owner,s,'店长');
 const auditOpen=async()=>{await owner.reload();await owner.getByTestId('c09-room-101').waitFor();await button(owner,'夜审 / 日核对').click();return owner.getByTestId('c09-audit');};
 await auditOnce(s);
 const zeroOriginal=ok(await s.admin.get('night-audit/preview'));
 assert.equal(zeroOriginal.ready,false);assert.deepEqual(zeroOriginal.missingPrices.map(x=>x.reservationId),[zero]);
 const panel=await auditOpen();await panel.getByRole('heading',{name:'103 房 · '+NIGHT2,exact:true}).waitFor();
 assert.equal(await button(panel,'确认执行夜审').count(),0);
 await moneyField(panel,'补锁价格（元）',0);
 await panel.getByRole('checkbox',{name:/确认仅补锁本营业日/}).check();
 const zeroReply=await waitPost(owner,'/'+rp(zero)+'night-price',()=>button(panel,'确认补锁').click());
 assert.equal(zeroReply.status(),200,await zeroReply.text());assert.equal((await zeroReply.json()).cents,0);
 const zeroAccepted=ok(await s.admin.get('night-audit/preview'));
 assert.equal(zeroAccepted.ready,true);assert.equal(zeroAccepted.count,3);assert.equal(zeroAccepted.postedCents,24100);
 await auditOnce(s);
 const due5600=await account(s,late),quote5600=ok(await s.admin.get(rp(late)+'checkout-preview'));
 assert.equal(quote5600.balanceCents,5600);
 assert.deepEqual([due5600.chargedCents,due5600.roomPaymentCents,due5600.postedBalanceCents],[24100,18500,5600]);
 let drawer=await currentRoom(s,firstView.page,'102');
 await drawer.getByText('¥56.00 / ¥0.00',{exact:true}).waitFor();
 await screenshot(firstView.page,'C10-A06-balance-5600');
 const before=ok(await s.admin.get('night-audit/preview'));
 assert.equal(before.ready,false);
 assert.deepEqual(before.missingPrices.map(x=>x.reservationId).sort(),[overdue,late,zero].sort());
 const successor=ok(await s.admin.get('reservations/'+next));
 assert.equal((await s.admin.post(rp(overdue)+'night-price',{stayDate:DEPARTURE,cents:12050})).status,409);
 assert.deepEqual(ok(await s.admin.get('reservations/'+next)),successor);
 await pay(s,overdue,'room_payment',5600,'alipay');
 async function closeDue(id){
   const {quoteVersion}=ok(await s.admin.get(rp(id)+'checkout-preview'));
   ok(await s.admin.post(rp(id)+'check-out',{quoteVersion}));
 }
 await closeDue(overdue);await closeDue(zero);
 const lateDates=ok(await s.admin.get('reservations/'+late));
 assert.equal(ok(await s.admin.post(rp(late)+'night-price',{stayDate:DEPARTURE,cents:12050})).cents,12050);
 assert.deepEqual(ok(await s.admin.get('reservations/'+late)),lateDates);
 assert.deepEqual(ok(await s.admin.get('reservations/'+next)),successor);
 await auditOnce(s);
 const due17650=await account(s,late),quote17650=ok(await s.admin.get(rp(late)+'checkout-preview'));
 assert.equal(quote17650.balanceCents,17650);
 assert.deepEqual([due17650.chargedCents,due17650.roomPaymentCents,due17650.postedBalanceCents],[36150,18500,17650]);
 drawer=await currentRoom(s,firstView.page,'102');
 await drawer.getByText('¥176.50 / ¥0.00',{exact:true}).waitFor();
 await screenshot(firstView.page,'C10-A06-balance-17650');
 await artifact('C10-A06-overdue.json',{due5600,due17650,quote5600:{balanceCents:quote5600.balanceCents,businessDay:quote5600.businessDay},quote17650:{balanceCents:quote17650.balanceCents,businessDay:quote17650.businessDay},missingPrice:before,successorPreserved:true,lockWithoutSilentExtension:true,zeroAccepted});
 await pay(s,late,'room_payment',17650,'alipay');await closeDue(late);
 await owner.close();
 t.diagnostic('B01 未启动：钟点房缓冲、钟点转全天；B02 未开放：正式改期。');
 const early=await z.book();
 const inEarly=await checkIn(z,early,z.room,z.first+z.second,0,2000);
 assert.equal(inEarly.depositWaived,true);
 const prepaid=(await getEntries(z,early))[0];
 const frozen=ok(await z.admin.get(rp(early)+'nightly-prices'));
 const earlyUI=await browserDesk(f,z);
 await currentRoom(z,earlyUI.page);await button(earlyUI.page,'退房预览').click();
 const form=earlyUI.page.getByTestId('c09-checkout');await form.waitFor();
 await moneyField(form,'提前退房违约金（元，可填 0）',0);
 assert.ok(await button(form,'确认退房').isDisabled(),'prepayment cannot vanish at zero-night checkout');
 // Fail the normal checkout's last cleaning insert in this disposable
 // database. This deterministic sink failure must undo the earlier refund,
 // current status, settlement and future inventory changes together.
 const earlyQuote=ok(await z.admin.get(rp(early)+'checkout-preview'));
 const rollbackBefore=await ledgerSnapshot(f.root);
 try {
   await f.root.query(`CREATE FUNCTION pms_app.c10_finance_clean_sink() RETURNS trigger LANGUAGE plpgsql AS $$
     BEGIN RAISE EXCEPTION 'C10 synthetic unavailable cleaning sink'; END $$;
     CREATE TRIGGER c10_finance_clean_sink BEFORE INSERT ON pms_app.cleaning_orders
     FOR EACH ROW EXECUTE FUNCTION pms_app.c10_finance_clean_sink()`);
   const broken=await z.admin.post(rp(early)+'check-out',{quoteVersion:earlyQuote.quoteVersion,earlyCheckoutFeeCents:0,
     refunds:[{category:'room_payment',originalId:prepaid.id,cents:2000,method:'alipay'}]});
   assert.ok([500,503].includes(broken.status),JSON.stringify(broken));
   const rollbackAfter=await ledgerSnapshot(f.root);
   assert.deepEqual(rollbackAfter,rollbackBefore);
   await artifact('C10-A03-zero-night-rollback.json',{status:broken.status,before:rollbackBefore,after:rollbackAfter});
 } finally {
   await f.root.query('DROP TRIGGER IF EXISTS c10_finance_clean_sink ON pms_app.cleaning_orders; DROP FUNCTION IF EXISTS pms_app.c10_finance_clean_sink()');
 }
 await uiRefund(form,prepaid.id,2000);
 await prepareCheckout(form);
 const cancelledFuture=await waitPost(earlyUI.page,'/'+rp(early)+'check-out',()=>button(form,'确认退房').click());
 assert.equal(cancelledFuture.status(),200,await cancelledFuture.text());
 assert.deepEqual(ok(await z.admin.get(rp(early)+'nightly-prices')),frozen);
 ok(await z.admin.post('cleaning-orders/'+early+'/confirm',{}));
 const replacement=await z.book();
 const waived=await checkIn(z,replacement,z.room,z.first+z.second,0,700);
 assert.equal(waived.depositWaived,true);
 const roomPaid=(await getEntries(z,replacement))[0];
 const feePreview=ok(await z.admin.get(rp(replacement)+'checkout-preview'));
 const quoteVersion=feePreview.quoteVersion;
 ok(await z.admin.post(rp(replacement)+'check-out',{quoteVersion,earlyCheckoutFeeCents:500,
   refunds:[{category:'room_payment',cents:200,originalId:roomPaid.id,method:'alipay'}]}));
 const deposit=await d.book(),original=await pay(d,deposit,'booking_deposit',10000,'cash');
 assert.equal((await checkIn(d,deposit,d.room,d.first+d.second,0,0,false)).transferredDepositCents,10000);
 const movements=[(await account(d,deposit)).stayDepositHeldCents];
 await pay(d,deposit,'stay_deposit',1500,'cash');
 movements.push((await account(d,deposit)).stayDepositHeldCents);
 await pay(d,deposit,'stay_deposit',500,'cash',original.id);
 movements.push((await account(d,deposit)).stayDepositHeldCents);
 assert.deepEqual(movements,[10000,11500,11000]);
 const raw=await ledgerSnapshot(f.root);
 const checks={
   [early]:{receivable:0,externalNet:0,roomCollected:2000,refunds:2000,balance:0,stayHeld:0},
   [replacement]:{receivable:500,earlyFee:500,roomCollected:700,refunds:200,externalNet:500,balance:0},
   [deposit]:{bookingCollected:10000,stayCollected:1500,refunds:500,externalNet:11000,stayHeld:11000,bookingHeld:0},
   [overdue]:{receivable:24100,roomCollected:24100,balance:0},
   [late]:{receivable:36150,roomCollected:36150,balance:0},
   [zero]:{receivable:12050,roomCollected:12050,balance:0}
 };
 const computed=reconcile(raw,checks);
 const corrupted=structuredClone(raw);
 const debit=corrupted.folio_entries.find(x=>x.reservation_id===deposit&&x.category==='stay_deposit'&&x.method==='cash'&&Number(x.cents)>0);
 debit.cents=String(Number(debit.cents)+1);
 let rejected;
 try {reconcile(corrupted,checks);} catch(e){rejected={error:e.message,actual:e.actual,expected:e.expected};}
 assert.deepEqual([rejected?.actual,rejected?.expected],[1501,1500],'intentionally altered synthetic ledger must fail the independent control');
 await artifact('C10-A06-A07-journal.json',{raw,checks,stores:f.stores.map(s=>({name:s.label,...s.scope}))});
 await artifact('C10-A06-A07-recomputed.json',computed);
 await artifact('C10-A07-negative-one-cent.json',{mutation:{order:deposit,category:'stay_deposit',from:1500,to:1501},rejected});
});

const checkBox=(view,name)=>view.getByRole('checkbox',{name,exact:true});
const groupPost=(r,g,action)=>matches(r,'POST','/linked-groups/'+g+'/'+action);
test('A03 linked checkout: oversize fully valid drafts never auto-send, manually confirmed batch isolated', {timeout:150000},async t=>{
  const f=await seed(t,{bootstrapEvidence:'C10-A03-batch-bootstrap.json'}), store=f.stores[0];
  const rooms=[{no:'101',id:store.room}];
  for(let i=1;i<28;i++){const no=String(101+i);rooms.push({no,id:await store.makeRoom(no)});}
  for(const x of rooms){x.order=await store.book(x.id);await checkIn(store,x.order,x.id,store.first+store.second,100);}
  const group=ok(await store.admin.post('linked-groups',{payerReservationId:rooms[0].order,reservationIds:rooms.map(x=>x.order)}));
  const {context,page}=await browserDesk(f,store);
  try {
    await page.getByTestId('c09-room-101').click();
    await button(page,'联房办理').click();
    const posts=[], previews=[];
    page.on('request',r=>{
      const path=new URL(r.url()).pathname;
      if(path.endsWith('/linked-groups/'+group.id+'/checkout')&&r.method()==='POST') {
        posts.push({id:r.headers()['idempotency-key'],reservationIds:r.postDataJSON().reservationIds});
      }
      if(path.endsWith('/linked-groups/'+group.id+'/checkout-preview')&&r.method()==='GET') previews.push((new URL(r.url()).searchParams.get('reservationIds')??'').split(','));
    });
    for(const x of rooms)await checkBox(page,x.no+' 房').check();
    await button(page,'合并退房预览').click();
    let form=page.getByTestId('c09-group-checkout');
    await form.waitFor();
    for(const input of await form.getByLabel('提前退房违约金（元，可填 0）',{exact:true}).all()) await input.fill('0');
    assert.equal(await form.getByLabel('提前退房违约金（元，可填 0）',{exact:true}).count(),rooms.length);
    const selected=()=>form.getByRole('checkbox',{name:/^原路退入住押金/});
    for(const cb of await selected().all())await cb.check();
    const refunds=await form.getByLabel(/^退款金额（元）/).all();
    assert.equal(refunds.length,rooms.length);
    for(const input of refunds) await input.fill('1');
    assert.match(await form.innerText(),/超出单次退房上限/);
    assert.match(await form.innerText(),/每批独立提交生效；前一批退房成功后不会随下一批失败回滚。/);
    assert.ok(await button(form,'确认本批退房').isDisabled());
    assert.deepEqual(posts,[]);
    await form.getByRole('alert').filter({hasText:'超出单次退房上限'}).scrollIntoViewIfNeeded();
    await screenshot(page,'C10-A03-batch-oversize');
    // Discard the rejected preview and manually narrow scope: a fresh preview
    // and separate operation ID for this reduced subset only.
    page.on('dialog',d=>void d.accept());
    for(const x of rooms.slice(1))await checkBox(page,x.no+' 房').uncheck();
    await button(page,'合并退房预览').click();
    form=page.getByTestId('c09-group-checkout');await form.waitFor();
    await form.getByLabel('提前退房违约金（元，可填 0）').fill('0');
    await selected().check();await form.getByLabel(/^退款金额（元）/).fill('1');
    await prepareCheckout(form);
    await form.getByText(/每批独立提交生效/).scrollIntoViewIfNeeded();
    await screenshot(page,'C10-A03-batch-manual-confirm');
    const [result]=await Promise.all([page.waitForResponse(r=>groupPost(r,group.id,'checkout')),button(form,'确认本批退房').click()]);
    assert.equal(result.status(),200,await result.text());
    assert.equal(posts.length,1);
    assert.equal(previews.length,2);
    assert.deepEqual(posts[0].reservationIds,[rooms[0].order]);
    const ledger=await f.root.query(`SELECT r.id,r.status,COALESCE((SELECT sum(e.cents)::int FROM pms_app.folio_entries e
      WHERE e.reservation_id=r.id),0) held FROM pms_app.reservations r WHERE r.id=ANY($1::uuid[])`,[rooms.map(x=>x.order)]);
    assert.equal(ledger.rows.find(r=>r.id===rooms[0].order).status,'checked_out');
    assert.equal(ledger.rows.find(r=>r.id===rooms[0].order).held,0);
    assert.equal(ledger.rows.filter(r=>r.status==='checked_in'&&r.held===100).length,27);
    const cleaning=(await f.root.query('SELECT reservation_id FROM pms_app.cleaning_orders WHERE property_id=$1',[store.scope.propertyId])).rows;
    assert.deepEqual(cleaning,[{reservation_id:rooms[0].order}]);
    await artifact('C10-A03-group-limit.json',{firstPreview:'28 rooms and 28 positive original refunds; blocked before any POST',previews,posts,cleaning,ledger:ledger.rows});
  }finally{await context.close();}
});

