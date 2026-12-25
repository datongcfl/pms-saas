import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import pg from 'pg';
import {full,upload,rawGetFile,ok} from './fixture.mjs';
import {DAY} from '../integration-b02/helpers.mjs';

test('B08 report export attachments and records follow the current report role, not uploader identity',{timeout:180000},async t=>{
  const f=await full(t),s=f.stores[0],account='b08-dual-role';
  const dualId=await f.employee(account,[[s,'manager'],[s,'frontdesk']]);
  const dual=await f.client(s.api,s.scope,account);
  const exp=ok(await dual.post('exports/operating',{role:'manager',from:DAY,to:DAY},randomUUID()));
  assert.equal(exp.kind,'operating');
  assert.ok(ok(await dual.get('attachments',{role:'manager'})).items.some(x=>x.id===exp.attachmentId));
  assert.equal(ok(await dual.get('attachments',{role:'frontdesk'})).items.some(x=>x.id===exp.attachmentId),false,'switching to frontdesk hides manager export');
  assert.equal((await dual.post('attachments/'+exp.attachmentId+'/download-tickets',{role:'frontdesk'})).status,404,'frontdesk cannot issue a ticket for an export');
  const managerTicket=ok(await dual.post('attachments/'+exp.attachmentId+'/download-tickets',{role:'manager'}));
  assert.equal((await rawGetFile(dual,exp.attachmentId,managerTicket.ticket,'frontdesk')).status,403,'a manager ticket is not valid under frontdesk role');
  assert.equal((await rawGetFile(dual,exp.attachmentId,managerTicket.ticket,'manager')).status,200);
  const unused=ok(await dual.post('attachments/'+exp.attachmentId+'/download-tickets',{role:'manager'}));

  await f.root.query("DELETE FROM pms_app.property_roles WHERE tenant_id=$1 AND property_id=$2 AND user_id=$3 AND role='manager'",[s.scope.tenantId,s.scope.propertyId,dualId]);
  await f.root.query('UPDATE pms_identity.property_access SET version=version+1 WHERE tenant_id=$1 AND property_id=$2 AND user_id=$3',[s.scope.tenantId,s.scope.propertyId,dualId]);
  const after=await f.client(s.api,s.scope,account);
  assert.equal((await after.post('exports/operating',{role:'manager',from:DAY,to:DAY})).status,403,'revoked manager cannot export');
  assert.equal(ok(await after.get('attachments',{role:'frontdesk'})).items.some(x=>x.id===exp.attachmentId),false);
  assert.equal((await after.post('attachments/'+exp.attachmentId+'/download-tickets',{role:'frontdesk'})).status,404);
  assert.equal((await rawGetFile(after,exp.attachmentId,unused.ticket,'frontdesk')).status,403,'a ticket issued before role revocation cannot be used after revocation');
  assert.ok(ok(await s.admin.get('exports',{role:'admin'})).items.some(x=>x.id===exp.exportId),'store admin still sees the export record');
  const adminTicket=ok(await s.admin.post('attachments/'+exp.attachmentId+'/download-tickets',{role:'admin'}));
  assert.equal((await rawGetFile(s.admin,exp.attachmentId,adminTicket.ticket,'admin')).status,200,'store admin can download the store export');

  // Direct SQL under pms_web_runtime: a frontdesk actor spoofing pms.active_role
  // cannot exploit the old text-only policy. Use the leftover frontdesk-only account.
  const state=(await f.root.query(`SELECT m.authorization_version AS auth,a.version AS prop
    FROM pms_app.tenant_memberships m JOIN pms_identity.property_access a
      ON (a.tenant_id,a.user_id)=(m.tenant_id,m.user_id)
    WHERE m.tenant_id=$1 AND m.user_id=$2 AND a.property_id=$3`,[s.scope.tenantId,dualId,s.scope.propertyId])).rows[0];
  assert.ok(state);
  const shot=await upload(after,'frontdesk','tamper-probe.png');
  const client=new pg.Client({connectionString:f.dbUrls.web});await client.connect();
  try {
  async function attempt(sql,params){
    await client.query('BEGIN');
    await client.query(`SELECT set_config('pms.tenant_id',$1,true),set_config('pms.property_id',$2,true),set_config('pms.actor_id',$3,true),
      set_config('pms.authorization_version',$4,true),set_config('pms.property_version',$5,true),set_config('pms.active_role','admin',true)`,
    [s.scope.tenantId,s.scope.propertyId,dualId,String(state.auth),String(state.prop)]);
    try{const r=await client.query(sql,params);await client.query('ROLLBACK');return {ok:true,rowCount:r.rowCount};}
    catch(error){await client.query('ROLLBACK');return {ok:false,code:error.code,message:error.message};}
  }
  const job=await attempt(`INSERT INTO pms_app.attachment_deletion_jobs
    (tenant_id,property_id,id,attachment_id,requested_by,authorization_version,property_version) VALUES($1,$2,$3,$4,$5,$6,$7)`,
  [s.scope.tenantId,s.scope.propertyId,randomUUID(),shot.id,dualId,state.auth,state.prop]);
  assert.equal(job.ok,false,'frontdesk spoofing active_role=admin cannot insert a deletion job');assert.equal(job.code,'42501');
  const expRow=await attempt(`INSERT INTO pms_app.report_exports
    (tenant_id,property_id,id,kind,params,attachment_id,requested_by,operation_id,authorization_version,property_version)
    VALUES($1,$2,$3,'operating','{}'::jsonb,$4,$5,$6,$7,$8)`,
  [s.scope.tenantId,s.scope.propertyId,randomUUID(),shot.id,dualId,randomUUID(),state.auth,state.prop]);
  assert.equal(expRow.ok,false,'frontdesk spoofing active_role=admin cannot insert an export record');assert.equal(expRow.code,'42501');
  const tamper=await attempt('UPDATE pms_app.attachments SET original_name=$1,sha256=$2 WHERE id=$3',['tampered.png','a'.repeat(64),shot.id]);
  assert.equal(tamper.ok,false,'attachments UPDATE is column-limited to feedback_id');assert.equal(tamper.code,'42501');
  } finally { await client.end(); }
});
