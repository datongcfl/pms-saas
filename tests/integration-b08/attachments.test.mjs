import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import test from 'node:test';
import {full,upload,rawGetFile,ok,eventual,PNG} from './fixture.mjs';

const digest=value=>createHash('sha256').update(value).digest('hex');

test('B08 feedback, per-store attachments, permissions, short-lived tickets and revocation',{timeout:180000},async t=>{
  const f=await full(t),s=f.stores[0],other=f.stores[1],unrelated=f.stores[2];
  const desk=await f.client(s.api,s.scope,s.desk),manager=await f.client(s.api,s.scope,s.manager);
  const otherDesk=await f.client(other.api,other.scope,other.desk);
  const a=await upload(desk,'frontdesk','同名截图.png'),b=await upload(otherDesk,'frontdesk','同名截图.png');
  assert.notEqual(a.id,b.id);
  assert.equal(a.sha256,digest(Buffer.from(PNG,'base64')));
  const stored=(await f.root.query('SELECT id,tenant_id,property_id,object_key,sha256,purpose FROM pms_app.attachments WHERE id=ANY($1::uuid[])',[[a.id,b.id]])).rows;
  for(const row of stored){
    assert.equal(row.object_key,row.tenant_id+'/'+row.property_id+'/'+row.id);
    assert.equal(row.purpose,'feedback_screenshot');
  }
  assert.notEqual(stored.find(x=>x.id===a.id).object_key,stored.find(x=>x.id===b.id).object_key);
  assert.equal((await desk.post('attachments',{role:'frontdesk',originalName:'伪造.png',mimeType:'image/png',dataBase64:'aGVsbG8='})).status,422);
  const listed=ok(await desk.get('attachments',{role:'frontdesk'})).items.map(x=>x.id);
  assert.ok(listed.includes(a.id));assert.ok(!listed.includes(b.id));
  assert.equal((await manager.get('attachments',{role:'manager'})).data.items.some(x=>x.id===a.id),false,'unlinked attachment is uploader-only');

  const c=await upload(desk,'frontdesk','second.png');
  const body={role:'frontdesk',description:'扫码按钮没有响应（合成验收）',pageName:'前台工作台',relatedRef:'SYN-ORDER-B08',lastError:'synthetic demo failure',appVersion:'b08-test',attachmentIds:[a.id,c.id]};
  const operation=randomUUID();
  const made=await desk.post('feedback',body,operation);assert.equal(made.status,201);
  const feedbackId=made.data.feedbackId;assert.equal(made.data.status,'pending');
  const replay=await desk.post('feedback',body,operation);assert.equal(replay.status,201);assert.deepEqual(replay.data,made.data);
  assert.equal((await f.root.query('SELECT count(*)::int n FROM pms_app.feedback_reports')).rows[0].n,1,'same operation does not create a second feedback');
  const receipt=await desk.get('operations/'+operation,{command:'feedback.create',role:'frontdesk'});
  assert.equal(receipt.status,200,JSON.stringify(receipt.data));assert.equal(receipt.data.status,'completed');assert.deepEqual(receipt.data.result,made.data);
  assert.equal((await desk.get('operations/'+operation,{command:'feedback.create'})).status,403,'receipt lookup requires an explicit allowed working role');
  const mine=ok(await desk.get('feedback',{role:'frontdesk'}));
  const found=mine.items.find(x=>x.id===feedbackId);assert.ok(found);assert.equal(found.attachments.length,2);
  assert.deepEqual(found.attachments.map(x=>x.id).sort(),[a.id,c.id].sort());
  assert.equal(Boolean(mine.items.some(x=>x.id===feedbackId)),true);
  assert.equal(ok(await manager.get('feedback',{role:'manager'})).items.some(x=>x.id===feedbackId),false,'manager cannot read another employee feedback');
  assert.equal(ok(await otherDesk.get('feedback',{role:'frontdesk'})).items.length,0,'same-named file or another store feedback is invisible');
  assert.equal(ok(await f.stores[2].admin.get('feedback',{role:'admin'})).items.length,0);
  const adminList=ok(await s.admin.get('feedback',{role:'admin'}));
  assert.ok(adminList.items.some(x=>x.id===feedbackId));
  assert.equal(ok(await manager.get('attachments',{role:'manager'})).items.length,0,'linked screenshot still not manager-readable');
  assert.ok(ok(await s.admin.get('attachments',{role:'admin'})).items.some(x=>x.id===a.id));
  assert.equal((await manager.post('feedback/'+feedbackId+'/status',{role:'manager',status:'in_progress',adminNote:'不应成功'})).status,403);
  const updateKey=randomUUID();
  const changed=ok(await s.admin.post('feedback/'+feedbackId+'/status',{role:'admin',status:'in_progress',adminNote:'已收到，正在处理'},updateKey));
  assert.equal(changed.status,'in_progress');
  const after=ok(await desk.get('feedback',{role:'frontdesk'})).items.find(x=>x.id===feedbackId);
  assert.equal(after.status,'in_progress');assert.equal(after.adminNote,'已收到，正在处理');
  const updateReceipt=await s.admin.get('operations/'+updateKey,{command:'feedback.update',role:'admin'});
  assert.equal(updateReceipt.status,200);assert.equal(updateReceipt.data.status,'completed');
  const opText=(await f.root.query("SELECT input::text AS x FROM pms_app.operations WHERE command IN ('feedback.create','feedback.update')")).rows.map(x=>x.x).join('\n');
  for(const marker of ['扫码按钮没有响应','synthetic demo failure','SYN-ORDER-B08','已收到，正在处理']) assert.equal(opText.includes(marker),false,'operations.input must not persist raw text: '+marker);
  assert.ok(opText.includes('descriptionDigest'));assert.ok(opText.includes('adminNoteDigest'));
  const sideText=(await f.root.query("SELECT coalesce((SELECT string_agg(to_jsonb(e)::text,'' ORDER BY id) FROM pms_app.audit_events e),'')||coalesce((SELECT string_agg(to_jsonb(o)::text,'' ORDER BY id) FROM pms_app.outbox o),'') AS x")).rows[0].x;
  assert.equal(sideText.includes('扫码按钮没有响应'),false);assert.equal(sideText.includes('synthetic demo failure'),false);

  const ticket=ok(await desk.post('attachments/'+a.id+'/download-tickets',{role:'frontdesk'}));
  assert.ok(ticket.expiresAt);assert.ok(ticket.ticket.length>=40);
  const first=await rawGetFile(desk,a.id,ticket.ticket,'frontdesk');assert.equal(first.status,200);
  assert.deepEqual(first.bytes,Array.from(Buffer.from(PNG,'base64')));assert.match(first.headers['content-type'],/^image\/png/);
  assert.equal((await rawGetFile(desk,a.id,ticket.ticket,'frontdesk')).status,403,'one-time ticket cannot be claimed twice');
  assert.equal((await rawGetFile(desk,b.id,ticket.ticket,'frontdesk')).status,403);
  assert.equal((await otherDesk.post('attachments/'+a.id+'/download-tickets',{role:'frontdesk'})).status,404,'other store cannot generate a ticket for this attachment');

  const expired=ok(await desk.post('attachments/'+a.id+'/download-tickets',{role:'frontdesk'}));
  const hash=createHash('sha256').update(expired.ticket).digest();
  await f.root.query("UPDATE pms_app.attachment_tickets SET expires_at=clock_timestamp()-interval '1 second' WHERE ticket_hash=$1",[hash]);
  assert.equal((await rawGetFile(desk,a.id,expired.ticket,'frontdesk')).status,403,'expired ticket cannot be claimed');
  assert.equal((await desk.get('attachments',{role:'frontdesk'})).status,200);

  const revocable=ok(await desk.post('attachments/'+a.id+'/download-tickets',{role:'frontdesk'}));
  assert.equal((await s.admin.call('/me/staff/access',{user:s.deskId,enabled:false,selectionVersion:s.admin.selectionVersion})).status,204);
  const disabled=await rawGetFile(desk,a.id,revocable.ticket,'frontdesk');assert.notEqual(disabled.status,200,'disabled account cannot claim its old ticket');
  assert.equal((await s.admin.call('/me/staff/access',{user:s.deskId,enabled:true,selectionVersion:s.admin.selectionVersion})).status,204);
  const deskAgain=await f.client(s.api,s.scope,s.desk);
  const old=await rawGetFile(deskAgain,a.id,revocable.ticket,'frontdesk');assert.equal(old.status,403,'re-enabling does not revive a ticket issued before revocation');
  const fresh=ok(await deskAgain.post('attachments/'+a.id+'/download-tickets',{role:'frontdesk'}));
  assert.equal((await rawGetFile(deskAgain,a.id,fresh.ticket,'frontdesk')).status,200);
  assert.equal((await f.root.query("SELECT count(*)::int n FROM pms_app.attachments WHERE content IS NOT NULL")).rows[0].n,3);
  const beforeLogout=ok(await deskAgain.post('attachments/'+a.id+'/download-tickets',{role:'frontdesk'}));
  const logoutStatus=await deskAgain.page.evaluate(async()=>{const r=await fetch('/api/saas/v1/auth/logout',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});return r.status;});
  assert.equal(logoutStatus,204);
  const deskAfterLogout=await f.client(s.api,s.scope,s.desk);
  assert.equal(deskAfterLogout.selectionVersion,deskAgain.selectionVersion,'same account re-logs in with the same selection version');
  assert.equal((await rawGetFile(deskAfterLogout,a.id,beforeLogout.ticket,'frontdesk')).status,403,'logout invalidates a ticket bound to the old login session');
  const afterLogoutTicket=ok(await deskAfterLogout.post('attachments/'+a.id+'/download-tickets',{role:'frontdesk'}));
  assert.equal((await rawGetFile(deskAfterLogout,a.id,afterLogoutTicket.ticket,'frontdesk')).status,200);
});
