import assert from 'node:assert/strict';
import test from 'node:test';
import {seed,ok,browserDesk,artifact,screenshot,rp,checkIn,account,rows,eventual} from './helpers.mjs';

test('B02 real browser lost response retains original command across reload and queries it without a second move or cleaning task',{timeout:120000},async t=>{
 const f=await seed(t,{bootstrapEvidence:false}),[s]=f.stores,a=s.admin,target=await s.makeRoom('102'),id=await s.book();await checkIn(a,id,s.room);
 const {context,page}=await browserDesk(f,s);let operationId=null,committedStatus=null,requests=0;
 try{
  await page.getByTestId('c09-room-101').click();await page.getByTestId('b02-move-open').click();const form=page.getByTestId('b02-stay-change');await form.getByLabel('换房目标房号',{exact:true}).selectOption(target);await form.getByTestId('b02-preview').click();await form.getByTestId('b02-identity-confirm').check();await form.getByTestId('b02-change-confirm').check();
  await page.route('**/'+rp(id,'move'),async route=>{requests++;operationId=route.request().headers()['idempotency-key'];const r=await route.fetch();committedStatus=r.status();assert.equal(committedStatus,200);await route.abort();},{times:1});
  await form.getByTestId('b02-change-submit').click();await page.getByTestId('c09-pending').waitFor();await eventual(()=>committedStatus===200,'move was not committed before response interruption');assert.match(operationId,/^[a-f0-9-]{36}$/);assert.equal(committedStatus,200);
  await screenshot(page,'B02-lost-response-pending');
  await page.reload();const pending=page.getByTestId('c09-pending');await pending.waitFor();assert.ok((await pending.innerText()).includes(operationId),'reload retained the original ID');assert.equal((await account(a,id)).roomId,target);
  const originals=await rows(f.root,'cleaning_orders',id);assert.equal(originals.length,1);assert.equal(originals[0].room_id,s.room);
  assert.deepEqual(ok(await a.get('operations/'+operationId,{command:'b02.move'})),{status:'unknown'},'another employee must not read this private operation receipt');const desk=await f.client(f.secondApi,s.scope,s.desk);const receipt=ok(await desk.get('operations/'+operationId,{command:'b02.move'}));assert.equal(receipt.status,'completed');assert.equal(receipt.result.roomId,target);
  const [lookup]=await Promise.all([page.waitForResponse(r=>r.request().method()==='GET'&&new URL(r.url()).pathname.endsWith('/operations/'+operationId)),pending.getByRole('button',{name:'查原操作号',exact:true}).click()]);assert.equal(lookup.status(),200);await page.getByText('已查回原操作成功回执。',{exact:true}).waitFor();assert.equal(await page.getByTestId('c09-pending').count(),0);
  assert.equal(requests,1);assert.deepEqual(await rows(f.root,'cleaning_orders',id),originals);const count=(await f.root.query("SELECT count(*)::int n FROM pms_app.operations WHERE operation_id=$1 AND command='b02.move'",[operationId])).rows[0].n;assert.equal(count,1);
  await screenshot(page,'B02-lost-response-recovered');await artifact('B02-lost-response-browser.json',{operationId,committedStatus,requests,receipt,cleaningTasks:originals,originalIdRecovered:true});
 }finally{await page.unrouteAll({behavior:'wait'});await context.close();}
});
