import assert from 'node:assert/strict';
import test from 'node:test';
import { browserDesk, artifact, eventual, matches, ok, seed, screenshot } from './fixture.mjs';

const button=(node,name)=>node.getByRole('button',{name,exact:true});
const folioPath=id=>'/reservations/'+id+'/folio';
const folioQuery=(db,id)=>db.query(`SELECT category,method,cents::int,original_id::text
  FROM pms_app.folio_entries WHERE reservation_id=$1 ORDER BY created_at,id`,[id]).then(x=>x.rows);
async function pickFolio(page) {
  await page.getByTestId('c09-room-101').click();
  await button(page,'客账收退款').click();
  return page.getByTestId('c09-folio');
}
async function fill(form,amount) {
  await form.getByLabel('金额（元）',{exact:true}).fill(amount);
  await form.getByLabel('支付渠道',{exact:true}).selectOption('cash');
}
test('2B-2 C09 lost committed response and unknown operation use the same original operation; never duplicate receipt', {timeout:90000},async t=>{
  const f=await seed(t), store=f.stores[0], id=await store.book();
  const {context,page}=await browserDesk(f,store);
  try {
    const path=folioPath(id), requestPattern='**'+path;
    const sent=[], looked=[];
    page.on('request',r=>{
      const p=new URL(r.url()).pathname;
      if(r.method()==='POST'&&p.endsWith(path))sent.push(r.headers()['idempotency-key']);
      if(r.method()==='GET'&&p.includes('/operations/'))looked.push(p.split('/').at(-1));
    });
    const form=await pickFolio(page);await fill(form,'10');
    let committed=false;
    await page.route(requestPattern,async route=>{
      if(route.request().method()!=='POST')return route.continue();
      try {const r=await route.fetch(); committed=r.status()===200;}
      finally{await route.abort();}
    });
    await button(form,'确认收款').click();
    const pending=page.getByTestId('c09-pending');
    await pending.waitFor();
    await eventual(()=>committed,'real first API did not commit before dropped response');
    assert.equal(sent.length,1);
    assert.match(sent[0],/^[a-f\d-]{36}$/);
    assert.match(await pending.innerText(),new RegExp(sent[0]));
    await page.unroute(requestPattern);
    const beforeReload=(await folioQuery(f.root,id));
    assert.deepEqual(beforeReload,[{category:'booking_deposit',method:'cash',cents:1000,original_id:null}]);
    await page.reload();await pending.waitFor();
    await button(pending,'查原操作号').click();
    await page.getByText('已查回原操作成功回执。',{exact:true}).waitFor();
    assert.deepEqual(looked,[sent[0]]);
    assert.equal(sent.length,1);
    assert.deepEqual(await folioQuery(f.root,id),beforeReload);
    await screenshot(page,'C09-lost-payment-recovered');

    // A new legitimate receipt interrupted before submission is genuinely unknown.
    const unknown=await pickFolio(page);await fill(unknown,'9');
    await page.route(requestPattern,route=>route.request().method()==='POST'?route.abort():route.continue());
    await button(unknown,'确认收款').click();
    await eventual(()=>sent.length===2,'expected second independent intent');
    await pending.getByText(sent[1],{exact:true}).waitFor();
    await page.unroute(requestPattern);
    await page.reload();await pending.getByText(sent[1],{exact:true}).waitFor();
    const [check]=await Promise.all([
      page.waitForResponse(r=>matches(r,'GET','/operations/'+sent[1])),
      button(pending,'查原操作号').click(),
    ]);
    assert.equal((await check.json()).status,'unknown');
    await pending.getByText(/原操作号已保留/).waitFor();
    assert.deepEqual(looked,[sent[0],sent[1]]);
    await screenshot(page,'C09-unknown-original-payment');
    const blocked=await pickFolio(page);await fill(blocked,'9');
    assert.ok(await button(blocked,'确认收款').isDisabled(),'unknown receipt must lock any new collection');
    assert.equal(sent.length,2,'looking up unknown must not automatically re-issue payment');
    assert.deepEqual(await folioQuery(f.root,id),beforeReload);
    await artifact('c09-original-operation.json',{committed,posts:sent,lookups:looked,entries:beforeReload,unknown:'verified no new operation and no writes'});
  } finally {await context.close();}
});
