import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {full,upload,rawGetFile,ok,eventual} from './fixture.mjs';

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
});
