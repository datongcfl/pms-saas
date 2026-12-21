import assert from 'node:assert/strict';
import test from 'node:test';
import { browserDesk, artifact, eventual, matches, ok, seed, screenshot } from './fixture.mjs';

const button=(p,n)=>p.getByRole('button',{name:n,exact:true});
const cbox=(node,name)=>node.getByRole('checkbox',{name,exact:true});
const field=(node,name)=>node.getByLabel(name,{exact:true});
const groupPost=(r,g,action)=>matches(r,'POST','/linked-groups/'+g+'/'+action);
async function confirmCheckout(form){await cbox(form,'确认本次收退已核对，退房后房间转待清扫').check();}
async function checkIn(s, id, room, deposit=0){
  return ok(await s.admin.post('reservations/'+id+'/check-in',{roomId:room,revision:1,quotedCents:s.first+s.second,
    depositCents:deposit,depositMethod:deposit?'cash':null,roomPaymentCents:0,roomPaymentMethod:null,depositWaived:!deposit}));
}
test('2B-2 linked checkout: oversize fully valid drafts never auto-send, manually confirmed batch isolated', {timeout:150000},async t=>{
  const f=await seed(t), store=f.stores[0];
  const rooms=[{no:'101',id:store.room}];
  for(let i=1;i<28;i++){const no=String(101+i);rooms.push({no,id:await store.makeRoom(no)});}
  for(const x of rooms){x.order=await store.book(x.id);await checkIn(store,x.order,x.id,100);}
  const group=ok(await store.admin.post('linked-groups',{payerReservationId:rooms[0].order,reservationIds:rooms.map(x=>x.order)}));
  const {context,page}=await browserDesk(f,store);
  try {
    await page.getByTestId('c09-room-101').click();
    await button(page,'联房办理').click();
    const posts=[], previews=[];
    page.on('request',r=>{
      const path=new URL(r.url()).pathname;
      if(path.endsWith('/linked-groups/'+group.id+'/checkout')&&r.method()==='POST') {
        posts.push({id:r.headers()['idempotency-key'],body:r.postDataJSON()});
      }
      if(path.endsWith('/linked-groups/'+group.id+'/checkout-preview')&&r.method()==='GET') previews.push(r.url());
    });
    for(const x of rooms)await cbox(page,x.no+' 房').check();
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
    await screenshot(page,'C09-batch-oversize');
    // Discard the rejected preview and manually narrow scope: a fresh preview
    // and separate operation ID for this reduced subset only.
    page.on('dialog',d=>void d.accept());
    for(const x of rooms.slice(1))await cbox(page,x.no+' 房').uncheck();
    await button(page,'合并退房预览').click();
    form=page.getByTestId('c09-group-checkout');await form.waitFor();
    await field(form,'提前退房违约金（元，可填 0）').fill('0');
    await selected().check();await form.getByLabel(/^退款金额（元）/).fill('1');
    await confirmCheckout(form);
    await form.getByText(/每批独立提交生效/).scrollIntoViewIfNeeded();
    await screenshot(page,'C09-batch-manual-confirm');
    const [result]=await Promise.all([page.waitForResponse(r=>groupPost(r,group.id,'checkout')),button(form,'确认本批退房').click()]);
    assert.equal(result.status(),200,await result.text());
    assert.equal(posts.length,1);
    assert.equal(previews.length,2);
    assert.deepEqual(posts[0].body.reservationIds,[rooms[0].order]);
    const ledger=await f.root.query(`SELECT r.id,r.status,COALESCE((SELECT sum(e.cents)::int FROM pms_app.folio_entries e
      WHERE e.reservation_id=r.id),0) held FROM pms_app.reservations r WHERE r.id=ANY($1::uuid[])`,[rooms.map(x=>x.order)]);
    assert.equal(ledger.rows.find(r=>r.id===rooms[0].order).status,'checked_out');
    assert.equal(ledger.rows.find(r=>r.id===rooms[0].order).held,0);
    assert.equal(ledger.rows.filter(r=>r.status==='checked_in'&&r.held===100).length,27);
    const cleaning=(await f.root.query('SELECT reservation_id FROM pms_app.cleaning_orders WHERE property_id=$1',[store.scope.propertyId])).rows;
    assert.deepEqual(cleaning,[{reservation_id:rooms[0].order}]);
    await artifact('c09-group-limit.json',{firstPreview:'28 rooms and 28 positive original refunds; blocked before any POST',previews,posts,cleaning,ledger:ledger.rows});
  }finally{await context.close();}
});

test('2B-2 linked folio: due-proportion cents stable, all-zero explicit equal, invalid small draft is not oversize', {timeout:110000},async t=>{
  const f=await seed(t), s=f.stores[0];
  const room2=await s.makeRoom('102');
  const orders=[{ref:await s.book(),no:'101',room:s.room},{ref:await s.book(room2),no:'102',room:room2}];
  for(const o of orders)await checkIn(s,o.ref,o.room);
  const g=ok(await s.admin.post('linked-groups',{payerReservationId:orders[0].ref,reservationIds:orders.map(o=>o.ref)}));
  const {context,page}=await browserDesk(f,s);
  try{
    const reveal=async()=>{await page.getByTestId('c09-room-101').click();await button(page,'联房办理').click();return page.getByTestId('c09-group-folio');};
    let form=await reveal();
    const parts=()=>Promise.all(orders.map(o=>field(form,o.no+' 房分摊（元）').inputValue()));
    await field(form,'联房款项').selectOption('stay_deposit');
    await field(form,'联房支付渠道').selectOption('alipay');
    await field(form,'实收总额（元）').fill('0.03');
    assert.deepEqual(await parts(),['','']);
    assert.ok(await button(form,'确认联房收款').isDisabled());
    await button(form,'一键均分').click();
    const sorted=orders.map(o=>o.ref).sort();
    assert.deepEqual(await parts(),orders.map(o=>o.ref===sorted[0]?'0.02':'0.01'));
    await field(form,'101 房分摊（元）').fill('8.99');
    assert.ok(await button(form,'确认联房收款').isDisabled());
    assert.doesNotMatch(await form.innerText(),/超出单次/);
    await screenshot(page,'C09-group-invalid-not-size');
    // A real night audit creates positive receivables. Existing .03 draft has
    // never been submitted, so it must not affect the next calculation.
    const opening=ok(await s.admin.get('night-audit/preview'));
    ok(await s.admin.post('night-audit/run',opening));
    await page.reload();form=await reveal();
    await field(form,'联房款项').selectOption('room_payment');
    await field(form,'联房支付渠道').selectOption('alipay');
    await field(form,'实收总额（元）').fill('0.01');
    assert.deepEqual(await parts(),orders.map(o=>o.ref===sorted[0]?'0.01':'0'));
    const [recv]=await Promise.all([page.waitForResponse(r=>groupPost(r,g.id,'folio')),button(form,'确认联房收款').click()]);
    assert.equal(recv.status(),200,await recv.text());
    const transaction=await recv.json();
    const {rows}=await f.root.query('SELECT reservation_id,cents::int FROM pms_app.linked_allocations WHERE transaction_id=$1',[transaction.id]);
    assert.deepEqual(rows,[{reservation_id:sorted[0],cents:1}]);
  }finally{await context.close();}
});
