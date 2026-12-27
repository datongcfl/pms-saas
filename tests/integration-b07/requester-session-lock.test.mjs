import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {seed,stopWorker,ok,eventual} from '../integration-b02/helpers.mjs';
import {migrations,nodeProcess,freePort} from '../helpers/process.mjs';
import {request,decide,artifact} from './fixture.mjs';

test('0024 B07 actual in-flight requester room read: fixed old API returns busy, current approves once; real exclusive session lock still refuses',{timeout:180000},async t=>{
 const oldEntry=process.env.PMS_B07_SESSION_OLD_API_ENTRYPOINT;assert.ok(oldEntry,'fixed 44e74cb 0024 API must be built');
 const f=await seed(t,{bootstrapEvidence:false,migrateBeyondB02:async({cwd,ownerUrl,root})=>{
   const m=await nodeProcess(migrations,{cwd,args:['up','0024'],env:{DATABASE_URL:ownerUrl}}).exited;
   assert.equal(m.code,0,m.stderr);assert.equal((await root.query('SELECT max(version) v FROM pms_meta.schema_migrations')).rows[0].v,'0024');
 }});await stopWorker(f);
 const [s]=f.stores,desk=await f.client(f.firstApi,s.scope,s.desk),reviewer=await f.client(f.secondApi,s.scope,s.owner);
 const port=await freePort(),origin='http://127.0.0.1:'+port;
 const oldProcess=nodeProcess(oldEntry,{cwd:process.cwd(),env:{DATABASE_URL:f.dbUrls.web,PMS_IDENTITY_DATABASE_URL:f.dbUrls.auth,PMS_HOST:'127.0.0.1',PMS_PORT:String(port),PMS_ORIGIN:origin}});
 let oldDesk;
 const amounts=(id)=>reviewer.get('reservations/'+id+'/price-adjustments',{role:'admin'}).then(ok);
 // A test-only gate on the actual authorized board read's dependency. The
 // approval path does not consult cleaning orders. No data is changed by it.
 const overlap=async(requester,r,op,expected)=>{
   let read,finished=false,decision;
   await f.root.query('BEGIN');
   try{
     await f.root.query('LOCK TABLE pms_app.cleaning_orders IN ACCESS EXCLUSIVE MODE');
     read=requester.get('workbench',{role:'frontdesk',days:1}).finally(()=>{finished=true;});read.catch(()=>{});
     await eventual(async()=>(await f.root.query(`SELECT EXISTS(SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid=l.pid WHERE a.datname=current_database() AND l.relation='pms_app.cleaning_orders'::regclass AND l.mode='AccessShareLock' AND NOT l.granted) ok`)).rows[0].ok,'requester board never reached its actual SQL gate');
     assert.equal(finished,false);decision=await decide(reviewer,'admin',r,'approve',op);
     assert.equal(decision.status,expected,JSON.stringify(decision.data));
     if(expected===200)assert.equal(decision.data.status,'approved');else assert.equal(decision.data.code,'APPROVAL_REQUESTER_BUSY');
     assert.equal(finished,false,'approval decision must finish while actual request read is still paused');
   }finally{await f.root.query('ROLLBACK');if(read)await read.catch(()=>{});}
   assert.equal((await read).status,200,'real board read must finish after gate release');
   return decision;
 };
 try{
   await oldProcess.waitFor('PMS_API_LISTENING');await oldProcess.waitForPage(origin,'栖云智宿 PMS · 工程底座');oldDesk=await f.client(origin,s.scope,s.desk);
   const oldRoom=await s.makeRoom('102'),oldId=await s.book(oldRoom),oldBefore=await amounts(oldId);
   const oldRequest=await request(oldDesk,'frontdesk',{kind:'price-adjust',reservationId:oldId,deltaCents:1}),oldOp=randomUUID();
   const oldResult=await overlap(oldDesk,oldRequest,oldOp,409);
   assert.deepEqual(await amounts(oldId),oldBefore);
   assert.equal((await f.root.query('SELECT status FROM pms_app.approvals WHERE id=$1',[oldRequest.id])).rows[0].status,'pending');
   assert.deepEqual(ok(await reviewer.get('operations/'+oldOp,{command:'approval.approve',role:'admin'})),{status:'unknown'});
   t.diagnostic('fixed 44e74cb actual requester read / current reviewer: '+oldResult.status+' '+oldResult.data.code+'; original pending, zero money change');
   const reservation=await s.book(),before=await amounts(reservation);
   const r=await request(desk,'frontdesk',{kind:'price-adjust',reservationId:reservation,deltaCents:1}),op=randomUUID();
   const decision=await overlap(desk,r,op,200);
   const applied=await amounts(reservation);assert.equal(applied.currentTotalCents,before.currentTotalCents+1);assert.equal(applied.adjustments.length,before.adjustments.length+1);
   assert.deepEqual(ok(await reviewer.get('operations/'+op,{command:'approval.approve',role:'admin'})),{status:'completed',result:decision.data});
   assert.deepEqual(ok(await decide(reviewer,'admin',r,'approve',op)),decision.data);assert.deepEqual(await amounts(reservation),applied);
   const next=await request(desk,'frontdesk',{kind:'price-adjust',reservationId:reservation,deltaCents:2}),op2=randomUUID();
   await f.root.query('BEGIN');
   try{
     // Same exclusive row lock used by actual selection/logout changes; no
     // session or authorization data is redirected or altered by the gate.
     const gate=await f.root.query('SELECT 1 FROM pms_identity.sessions WHERE binding_id=(SELECT session_id FROM pms_app.approvals WHERE id=$1) FOR UPDATE',[next.id]);assert.equal(gate.rowCount,1);
     const busy=await decide(reviewer,'admin',next,'approve',op2);assert.equal(busy.status,409);assert.equal(busy.data.code,'APPROVAL_REQUESTER_BUSY');
   }finally{await f.root.query('ROLLBACK');}
   assert.deepEqual(await amounts(reservation),applied);assert.equal((await f.root.query('SELECT status FROM pms_app.approvals WHERE id=$1',[next.id])).rows[0].status,'pending');
   assert.deepEqual(ok(await reviewer.get('operations/'+op2,{command:'approval.approve',role:'admin'})),{status:'unknown'});
   const final=ok(await decide(reviewer,'admin',next,'approve',op2));assert.equal(final.status,'approved');
   const after=await amounts(reservation);assert.equal(after.currentTotalCents,applied.currentTotalCents+2);assert.equal(after.adjustments.length,applied.adjustments.length+1);
   assert.deepEqual(ok(await decide(reviewer,'admin',next,'approve',op2)),final);assert.deepEqual(await amounts(reservation),after);
   await artifact('B07-requester-session-lock',{fixedBaselineRead:409,currentRead:200,exclusiveSession:409,realApprovalCents:3,receiptReplay:true});
   t.diagnostic('current actual board read/approval overlap 200, exclusive session row remains 409; independently confirmed +1/+2 cents, no duplicate receipt');
 }finally{await oldDesk?.page.close();const stopped=await oldProcess.stop();assert.ok(stopped.code===0||process.platform==='win32'&&stopped.signal==='SIGTERM');}
});
