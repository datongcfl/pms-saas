import test from 'node:test';
import assert from 'node:assert/strict';
import {full,eventual,artifact,request} from './fixture.mjs';

// The B07 contract requires an independent Worker in the integration environment.
// Other B07 cases stop the shared worker so their full-table noWrite snapshots
// stay deterministic; this case keeps the same real worker alive through a B07
// approval request and observes a transactional outbox attempt. The product
// Worker deliberately has no registered handler for this notification (C04):
// retry/quarantine is NOT successful delivery. Browser SSE delivery is tested
// separately in events.test.mjs against the committed event ID.
test('B07 independent worker stays alive during an approval request, attempts its outbox event without acknowledging delivery, and leaves the pending approval untouched',{timeout:180000},async t=>{
 const f=await full(t,{keepWorker:true});
 const [s]=f.stores;
 assert.equal(f.worker.child.exitCode,null,'independent worker must be running after seed');
 assert.equal(f.worker.child.signalCode,null,'independent worker must not have been signal-terminated');
 const desk=await f.client(f.firstApi,s.scope,s.desk),reservation=await s.book();
 const r=await request(desk,'frontdesk',{kind:'price-adjust',reservationId:reservation,deltaCents:5});
 const event=async()=>(await f.root.query(
  `SELECT e.event_id,o.status,o.attempts::int,o.last_error,
           (SELECT count(*)::int FROM pms_app.job_receipts r
            WHERE (r.tenant_id,r.property_id,r.event_id)=(o.tenant_id,o.property_id,o.id)) receipts,
           (SELECT count(*)::int FROM pms_app.job_failures j
            WHERE (j.tenant_id,j.property_id,j.event_id)=(o.tenant_id,o.property_id,o.id)
              AND j.reason='HANDLER_UNAVAILABLE') failures
    FROM pms_app.b07_events e
   JOIN pms_app.outbox o ON (o.tenant_id,o.property_id,o.id)=(e.tenant_id,e.property_id,e.event_id)
   WHERE e.approval_id=$1`,[r.id])).rows;
 assert.equal((await event()).length,1,'approval.requested must have one transactional notification');
 await eventual(async()=>(await event())[0]?.attempts>0,'independent worker made no recorded B07 outbox attempt');
 const attempted=(await event())[0];
 assert.ok(attempted.attempts>=1&&attempted.attempts<=5);
 assert.equal(attempted.status,attempted.attempts===5?'failed':'pending','unhandled events must retry or quarantine, not acknowledge delivery');
 assert.equal(attempted.last_error,'HANDLER_UNAVAILABLE');
 assert.equal(attempted.failures,attempted.attempts,'each failed attempt must leave its durable C04 failure record');
 assert.equal(attempted.receipts,0,'unhandled events must not acquire a successful job receipt');
 assert.equal(f.worker.child.exitCode,null,'independent worker must remain alive after the attempt');
 assert.equal(f.worker.child.signalCode,null,'independent worker must not have been signal-terminated');
 const approval=(await f.root.query('select status from pms_app.approvals where id=$1',[r.id])).rows[0];
 assert.equal(approval.status,'pending','worker attempts cannot change the pending approval');
 await artifact('B07-worker',{pid:f.worker.child.pid,aliveAfterAttempt:true,outbox:attempted,approvalStatus:approval.status});
 // One controlled transport failure is not a recreation of the old Windows
 // incident. Confirm that the original error stays a failure and diagnostics
 // distinguish it from an exited API.
 const probe=await f.browser.newPage();
 try {
   await probe.route(f.firstApi+'/',route=>route.abort('failed'),{times:1});
   await assert.rejects(f.navigate(probe,f.firstApi),error=>{
     assert.match(error.message,/page.goto/);const e=error.navigationEvidence;
     assert.ok(e,'failure diagnosis missing');assert.equal(e.apiKnown,true);assert.equal(e.pid,f.firstApiPid);
     assert.equal(e.exitCode,null);assert.equal(e.signalCode,null);assert.equal(e.afterProbe.exitCode,null);assert.equal(e.afterProbe.signalCode,null);
     assert.equal(e.http.status,200);assert.equal(e.http.contentType,'text/html');assert.equal(e.browserConnected,true);assert.equal(e.pageClosed,false);
     return true;
   });
 }finally{await probe.close();}
 assert.equal((await f.root.query('SELECT status FROM pms_app.approvals WHERE id=$1',[r.id])).rows[0].status,'pending');
});
