import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {app,setup,keypair,tools,admin,grants,approvals,seed,roomState,assignBody,approve,revoke,deny,ok} from './fixture.mjs';
import {hotel,day,next} from '../integration-2b1/helpers.mjs';
import {waitPast} from '../integration-s02/fixture.mjs';
const max={timeout:180000};
test('two customers, three properties: app reads minimum local room projection, not other grants/approvals; read-only never assigns',max,async t=>{
 const f=await setup(t),s=await seed(f),ro=await keypair(f.a,'只读合成',['list_rooms']);
 const one=app(f.first,f.S,ro.credential),two=app(f.second,f.S,ro.credential);
 ok(await f.a.post('reservations',{kind:'overnight',begin:'2027-04-11',end:'2027-04-12',channel:'SYN',roomId:s.room2,roomTypeId:s.type}));
 const read=ok(await one.cmd('list_rooms',{}));assert.equal(read.items.find(r=>r.roomId===s.room2)?.state,'available','future reservation must not change current physical status');
 assert.deepEqual(new Set(read.items.map(x=>x.roomId)),new Set([s.roomId,s.room2]));assert.equal(read.nextBefore,null);
 for(const row of read.items){assert.deepEqual(Object.keys(row).sort(),['roomId','roomNo','roomTypeId','state'].sort());assert.equal(row.roomTypeId,s.type);}
 assert.deepEqual(ok(await two.cmd('list_rooms',{})),read);
 for(const dst of [f.T,f.U]){
  deny(await app(f.first,dst,ro.credential).cmd('list_rooms',{}));
 }
 const prior=await roomState(f,s.reservationId);
 deny(await one.cmd('assign_room',assignBody(s),randomUUID()));
 assert.deepEqual(await roomState(f,s.reservationId),prior);
 const inventory=(await f.a.get(grants,admin)).data.items;assert.ok(inventory.some(x=>x.grantId===ro.grantId));
 for(const row of inventory)for(const field of ['credential','credentialHash','token','tokenHash'])assert.equal(field in row,false);
 assert.deepEqual(ok(await f.sibling.get(grants,admin)).items,[]);assert.deepEqual(ok(await f.foreign.get(grants,admin)).items,[]);
 assert.deepEqual(ok(await f.a.get(approvals,admin)).items,[]);
 assert.equal((await f.desk.get(grants,{role:'frontdesk'})).status,403);
 assert.equal((await f.desk.get(approvals,{role:'frontdesk'})).status,403);
 ok(await revoke(f.a,ro.grantId));deny(await two.cmd('list_rooms',{}));
});
test('owner-approved reservation command: pending is not execution, same-app receipt survives response loss, different app cannot read/execute, revoke wins over old operation',max,async t=>{
 const f=await setup(t),s=await seed(f),q=assignBody(s);
 const a=await keypair(f.a,'合成分配甲'),b=await keypair(f.a,'合成分配乙'),c1=app(f.first,f.S,a.credential),c2=app(f.second,f.S,a.credential),other=app(f.second,f.S,b.credential);
 const key=randomUUID(),before=await roomState(f,s.reservationId),pending=ok(await c1.cmd('assign_room',q,key)),aid=pending.approvalId;
 assert.equal(pending.status,'pending');assert.equal(pending.operationId,key);assert.deepEqual(ok(await c2.cmd('assign_room',q,key)),pending);
 deny(await c2.cmd('assign_room',{...q,roomId:s.room2},key),409,'OPERATION_CONFLICT');
 deny(await c1.exec(aid,key),409,'INTEGRATION_APPROVAL_REQUIRED');
 deny(await other.get(aid));deny(await other.exec(aid,key));
 assert.deepEqual(await roomState(f,s.reservationId),before);
 const approvalKey=randomUUID(),accepted=ok(await approve(f.b,aid,approvalKey));assert.equal(accepted.approvalId,aid);
 assert.equal(ok(await c2.get(aid)).status,'approved');assert.deepEqual(await roomState(f,s.reservationId),before);
 await c1.exec(aid,key,true);
 const recovered=ok(await c2.exec(aid,key));assert.equal(recovered.status,'executed');
 assert.deepEqual(recovered.result,{id:q.reservationId,revision:q.revision+1,assignedRoomId:q.roomId});
 for(const x of await Promise.all(Array.from({length:6},(_,i)=>(i%2?c1:c2).exec(aid,key))))assert.deepEqual(ok(x),recovered);
 assert.deepEqual(await roomState(f,q.reservationId),{room:q.roomId,revision:q.revision+1});
 // Approval, business command receipt, required hotel audit and durable outbox must
 // all belong to the same request, employee and property. Replays must not add rows.
 const chain=await f.root.query(`SELECT o.command,o.result, count(*)::int AS n
  FROM pms_integration.requests r JOIN pms_app.operations o
    ON (o.tenant_id,o.property_id,o.operation_id,o.actor_id)=(r.tenant_id,r.property_id,r.business_op,r.approved_by)
  JOIN pms_app.audit_events a ON (a.tenant_id,a.property_id,a.actor_id,a.command,a.operation_id)=(o.tenant_id,o.property_id,o.actor_id,o.command,o.operation_id)
  JOIN pms_app.outbox e ON (e.tenant_id,e.property_id,e.audit_id)=(a.tenant_id,a.property_id,a.id)
  WHERE r.id=$1 AND r.operation_id=$2 AND r.grant_id=$3 AND r.property_id=$4 GROUP BY o.command,o.result`,[aid,key,a.grantId,f.S.propertyId]);
 assert.equal(chain.rows.length,1);assert.equal(chain.rows[0].n,1);assert.equal(chain.rows[0].command,'inventory.assign');
 const actions=(await f.root.query("SELECT event,count(*)::int AS n FROM pms_integration.audit WHERE request_id=$1 AND event IN ('requested','approved','executed') GROUP BY event ORDER BY event",[aid])).rows;
 assert.deepEqual(actions,[{event:'approved',n:1},{event:'executed',n:1},{event:'requested',n:1}]);
 // Same actual approving employee, two real assignments: attribution in BOTH
 // core records must distinguish the app execution from the ordinary hotel route.
 const emp=ok(await f.a.post('reservations',{kind:'overnight',begin:day,end:next,channel:'SYN',roomTypeId:s.type})),empKey=randomUUID();
 ok(await f.a.post('reservations/'+emp.id+'/assign',{roomId:s.room2,revision:emp.revision},empKey));
 const external={caller_kind:'application',application_grant_id:a.grantId,application_approval_id:aid,application_operation_id:key,approved_by:f.actor};
 const employee={caller_kind:'employee',application_grant_id:null,application_approval_id:null,application_operation_id:null,approved_by:null};
 for(const table of ['operations','audit_events']){
  const fields='caller_kind,application_grant_id,application_approval_id,application_operation_id,approved_by';
  const rows=await f.root.query('SELECT '+fields+' FROM pms_app.'+table+" WHERE tenant_id=$1 AND property_id=$2 AND command='inventory.assign' AND (application_approval_id=$3 OR operation_id=$4) ORDER BY caller_kind",[f.S.tenantId,f.S.propertyId,aid,empKey]);
  assert.deepEqual(rows.rows,[external,employee],table+' must identify who executed the command, not just who approved');
 }
 const detail=ok(await c1.get(aid));assert.deepEqual(detail.result,recovered.result);deny(await other.get(aid));
 ok(await revoke(f.a,a.grantId));deny(await approve(f.b,aid,approvalKey));deny(await c1.get(aid));deny(await c2.exec(aid,key));
 assert.deepEqual(await roomState(f,q.reservationId),{room:q.roomId,revision:q.revision+1});
});
test('expiry and revocation after submission prevent pending approval/execution without changing reservation',max,async t=>{
 const f=await setup(t),s=await seed(f),q=assignBody(s),before=await roomState(f,q.reservationId);
 for(const mode of ['revoke','expiry']){
  const g=await keypair(f.a,mode,tools,Date.now()+(mode==='expiry'?4200:600000)),client=app(f.first,f.S,g.credential),key=randomUUID();
  const pending=ok(await client.cmd('assign_room',q,key));
  if(mode==='revoke')ok(await revoke(f.b,g.grantId));else await waitPast(f.root,g.body.expiresAt);
  deny(await client.get(pending.approvalId));deny(await client.cmd('assign_room',q,key));deny(await client.exec(pending.approvalId,key));
  const refused=await approve(f.a,pending.approvalId);assert.equal(refused.status,403);assert.deepEqual(await roomState(f,q.reservationId),before);
 }
});


test('ordinary front desk reassignment wins before external execution: the same stale revision is rejected and no duplicate room allocation/audit is committed',max,async t=>{
 const f=await setup(t),s=await seed(f),q=assignBody(s),g=await keypair(f.a);
 const c=app(f.second,f.S,g.credential),key=randomUUID(),p=ok(await c.cmd('assign_room',q,key));ok(await approve(f.a,p.approvalId));
 const path='reservations/'+q.reservationId+'/assign';
 ok(await f.desk.post(path,{roomId:s.room2,revision:q.revision}));
 const control=await f.desk.post(path,{roomId:q.roomId,revision:q.revision});
 assert.equal(control.status,409);assert.equal(typeof control.data.code,'string');
 const fromApplication=await c.exec(p.approvalId,key);assert.deepEqual([fromApplication.status,fromApplication.data.code],[control.status,control.data.code]);
 const frame=ok(await c.rpc('tools/call',{name:'assign_room',arguments:{phase:'execute',approvalId:p.approvalId}},232,key));
 assert.equal(frame.jsonrpc,'2.0');assert.equal(frame.id,232);assert.equal(frame.result.isError,true);
 assert.deepEqual(frame.result.content,[{type:'text',text:control.data.code}]);
 const result=ok(await c.get(p.approvalId));assert.equal(result.status,'approved');assert.equal('result' in result,false);
 const committed=(await f.root.query("SELECT count(*)::int AS n FROM pms_integration.audit WHERE request_id=$1 AND event='executed'",[p.approvalId])).rows[0].n;
 assert.equal(committed,0);assert.deepEqual(await roomState(f,q.reservationId),{room:s.room2,revision:q.revision+1});
});


test('only the currently selected hotel administrator can authorize, revoke or approve; the approver losing employee access invalidates an approved unexecuted request',max,async t=>{
 const f=await setup(t),s=await seed(f);
 // Give the synthetic second employee valid admin and manager roles for this store.
 // Membership changes below use the official admin API, never token or session editing.
 for(const role of ['manager','admin'])await f.root.query('INSERT INTO pms_app.property_roles VALUES ($1,$2,$3,$4)',[f.S.tenantId,f.S.propertyId,f.clerk,role]);
 const multi=await f.client(f.second,f.S,'linked-clerk'),grant=await keypair(f.a);
 const q=assignBody(s),c=app(f.first,f.S,grant.credential),key=randomUUID(),p=ok(await c.cmd('assign_room',q,key));
 for(const role of ['manager','frontdesk']){
  assert.equal((await multi.get(grants,{role})).status,403);
  assert.equal((await multi.post(grants,{...grant.body,role})).status,403);
  assert.equal((await multi.post(grants+'/'+grant.grantId+'/revoke',{role})).status,403);
  assert.equal((await multi.post(approvals+'/'+p.approvalId+'/approve',{role})).status,403);
 }
 assert.equal(ok(await c.get(p.approvalId)).status,'pending');
 ok(await approve(multi,p.approvalId));assert.equal(ok(await c.get(p.approvalId)).status,'approved');
 assert.equal((await f.a.changeAccess(f.clerk,false)).status,204);
 assert.equal((await c.exec(p.approvalId,key)).status,403);
 assert.deepEqual(await roomState(f,s.reservationId),{room:null,revision:s.revision});
 const evidence=await f.root.query("SELECT approved_by,result,(SELECT count(*)::int FROM pms_integration.audit a WHERE a.request_id=r.id AND a.event='executed') AS completed FROM pms_integration.requests r WHERE id=$1",[p.approvalId]);
 assert.deepEqual(evidence.rows,[{approved_by:f.clerk,result:null,completed:0}]);
});


test('ordinary app requests reference local reservation and room only; sibling and unrelated hotel inputs leave no pending requests',max,async t=>{
 const f=await setup(t),s=await seed(f),g=await keypair(f.a),c=app(f.first,f.S,g.credential),q=assignBody(s);
 for(const dst of [f.sibling,f.foreign]){
  ok(await dst.post('business-day/initialize',{businessDay:day}));const h=await hotel(dst),room=await h.room();
  const res=ok(await dst.post('reservations',{kind:'overnight',begin:day,end:next,channel:'SYN',roomTypeId:h.type}));
  for(const fields of [{...q,roomId:room},{...q,reservationId:res.id},{roomId:room,reservationId:res.id,revision:1}]){
   const refused=await c.cmd('assign_room',fields,randomUUID());assert.equal(refused.status,403);
  }
 }
 assert.deepEqual(ok(await f.a.get(approvals,admin)).items,[]);
 assert.deepEqual(await roomState(f,q.reservationId),{room:null,revision:q.revision});
 assert.equal(ok(await c.cmd('assign_room',q,randomUUID())).status,'pending');
});
