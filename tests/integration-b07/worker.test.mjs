import test from 'node:test';
import assert from 'node:assert/strict';
import {full,eventual,artifact,request} from './fixture.mjs';

// The B07 contract requires an independent Worker in the integration environment.
// Other B07 cases stop the shared worker so their full-table noWrite snapshots
// stay deterministic; this case keeps the same real worker alive through a B07
// approval request and observes its own transactional outbox consumption.
test('B07 independent worker stays alive during an approval request, consumes its outbox event, and leaves the pending approval untouched',{timeout:180000},async t=>{
 const f=await full(t,{keepWorker:true});
 const [s]=f.stores;
 assert.equal(f.worker.child.exitCode,null,'independent worker must be running after seed');
 const desk=await f.client(f.firstApi,s.scope,s.desk),reservation=await s.book();
 const r=await request(desk,'frontdesk',{kind:'price-adjust',reservationId:reservation,deltaCents:5});
 const event=async()=>(await f.root.query(
  `SELECT e.event_id,o.status,o.attempts::int FROM pms_app.b07_events e
   JOIN pms_app.outbox o ON (o.tenant_id,o.property_id,o.id)=(e.tenant_id,e.property_id,e.event_id)
   WHERE e.approval_id=$1`,[r.id])).rows;
 assert.equal((await event()).length,1,'approval.requested must have one transactional notification');
 await eventual(async()=>(await event())[0]?.attempts>0,'independent worker did not consume the B07 outbox event');
 assert.equal(f.worker.child.exitCode,null,'independent worker must remain alive after consuming');
 const approval=(await f.root.query('select status from pms_app.approvals where id=$1',[r.id])).rows[0];
 assert.equal(approval.status,'pending','worker consumption cannot change the pending approval');
 await artifact('B07-worker',{pid:f.worker.child.pid,aliveAfterConsume:true,outbox:(await event())[0],approvalStatus:approval.status});
});
