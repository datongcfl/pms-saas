import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {full,upload,rawGetFile,ok,eventual} from './fixture.mjs';
import {worker as workerPath} from '../helpers/process.mjs';
import {gracefulWorker} from '../integration-b02/worker-process.mjs';

test('B08 admin deletion request is consumed by the independent worker and attachment bytes disappear',{timeout:180000},async t=>{
  const f=await full(t,{keepWorker:true}),s=f.stores[0];
  const desk=await f.client(s.api,s.scope,s.desk),admin=s.admin;
  const att=await upload(desk,'frontdesk','待删除截图.png');
  const made=ok(await desk.post('feedback',{role:'frontdesk',description:'待删除的合成反馈',pageName:'前台工作台',appVersion:'b08-test',attachmentIds:[att.id]},randomUUID()));
  const feedbackId=made.feedbackId;
  assert.equal((await desk.post('attachments/'+att.id+'/deletion-requests',{role:'frontdesk'})).status,403,'only admin may request deletion');
  const ticket=ok(await desk.post('attachments/'+att.id+'/download-tickets',{role:'frontdesk'}));
  const job=ok(await admin.post('attachments/'+att.id+'/deletion-requests',{role:'admin'}));
  assert.equal(job.status,'pending');assert.match(job.jobId,/^[0-9a-f-]{36}$/);
  await eventual(async()=>{
    const r=await f.root.query('SELECT status,attempts,completed_at FROM pms_app.attachment_deletion_jobs WHERE id=$1',[job.jobId]);
    return r.rows[0]?.status==='done'&&r.rows[0]?.completed_at!==null;
  },'worker did not finish B08 deletion job',15000);
  const row=(await f.root.query('SELECT content,deleted_at FROM pms_app.attachments WHERE id=$1',[att.id])).rows[0];
  assert.equal(row.content,null);assert.ok(row.deleted_at);
  const after=ok(await admin.get('feedback',{role:'admin'})).items.find(x=>x.id===feedbackId);
  assert.equal(after.attachments[0].deletedAt!==null,true);
  assert.equal((await rawGetFile(desk,att.id,ticket.ticket,'frontdesk')).status,404,'a ticket issued before deletion cannot deliver deleted bytes');
  assert.equal((await admin.post('attachments/'+att.id+'/download-tickets',{role:'admin'})).status,404);
  assert.equal((await admin.post('attachments/'+att.id+'/deletion-requests',{role:'admin'})).status,404);
  const jobRow=(await f.root.query('SELECT attempts,last_error FROM pms_app.attachment_deletion_jobs WHERE id=$1',[job.jobId])).rows[0];
  assert.equal(jobRow.attempts,1);assert.equal(jobRow.last_error,null);
  const listed=ok(await admin.get('attachments/'+att.id+'/deletion-requests',{role:'admin'})).items;
  assert.equal(listed.length,1);assert.deepEqual([listed[0].status,listed[0].attempts,listed[0].lastError],[ 'done',1,null ]);

  // A request must not survive the requester's revocation: let the current
  // worker drain, revoke the requester through the official endpoint, then
  // start a fresh worker which rechecks the stored grant versions.
  await f.worker.stop();
  const adminTwoId=await f.employee('b08-admin-two',[[s,'admin']]);
  const adminTwo=await f.client(s.api,s.scope,'b08-admin-two');
  const ownerId=(await f.root.query('SELECT id FROM pms_app.users WHERE account_name=$1',[s.owner])).rows[0].id;
  const att2=await upload(desk,'frontdesk','待撤权删除.png');
  ok(await desk.post('feedback',{role:'frontdesk',description:'请求人被撤权后不得删除的合成反馈',pageName:'前台工作台',appVersion:'b08-test',attachmentIds:[att2.id]},randomUUID()));
  const job2=ok(await admin.post('attachments/'+att2.id+'/deletion-requests',{role:'admin'}));
  assert.equal((await adminTwo.call('/me/staff/access',{user:ownerId,enabled:false,selectionVersion:adminTwo.selectionVersion})).status,204);
  const nextWorker=gracefulWorker(workerPath,{cwd:process.cwd(),env:{DATABASE_URL:f.dbUrls.worker,PMS_WORKER_PROPERTY_SCOPES:f.stores.map(x=>x.scope.tenantId+'/'+x.scope.propertyId).join(',')}});
  let stopped=false;t.after(async()=>{if(!stopped){const r=await nextWorker.stop();assert.ok([0,null].includes(r.code));}});
  await nextWorker.waitFor('PMS_WORKER_READY');
  await eventual(async()=>{
    const r=await f.root.query('SELECT status,attempts,last_error FROM pms_app.attachment_deletion_jobs WHERE id=$1',[job2.jobId]);
    return r.rows[0]?.status==='failed';
  },'revoked requester deletion job did not stop with a stable reason',15000);
  const revoked=(await f.root.query('SELECT status,attempts,last_error FROM pms_app.attachment_deletion_jobs WHERE id=$1',[job2.jobId])).rows[0];
  assert.equal(revoked.last_error,'B08_DELETION_REQUESTER_REVOKED');assert.equal(revoked.attempts,1);
  const untouched=(await f.root.query('SELECT content IS NOT NULL AS has_content,deleted_at FROM pms_app.attachments WHERE id=$1',[att2.id])).rows[0];
  assert.equal(untouched.has_content,true);assert.equal(untouched.deleted_at,null);
  const seen=ok(await adminTwo.get('attachments/'+att2.id+'/deletion-requests',{role:'admin'})).items;
  assert.equal(seen[0].status,'failed');assert.equal(seen[0].lastError,'B08_DELETION_REQUESTER_REVOKED');
  const retried=ok(await adminTwo.post('attachments/'+att2.id+'/deletion-requests',{role:'admin'}));
  await eventual(async()=>{
    const r=await f.root.query('SELECT status FROM pms_app.attachment_deletion_jobs WHERE id=$1',[retried.jobId]);
    return r.rows[0]?.status==='done';
  },'a new administrator could not re-request the deletion',15000);
  assert.equal((await f.root.query('SELECT content FROM pms_app.attachments WHERE id=$1',[att2.id])).rows[0].content,null);
  stopped=true;const stoppedWorker=await nextWorker.stop();assert.ok([0,null].includes(stoppedWorker.code));
});
