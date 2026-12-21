import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {nodeProcess,worker as newWorker} from '../helpers/process.mjs';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {makeFixture,hotel,check,day,next,last,ok,rejects,snap,rp,quote,audit} from './helpers.mjs';

test('0012 live business commands are fenced at the database; completed historical commands recover on 0013',{timeout:120000},async t=>{
 const f=await makeFixture(t),db=f.root;
 const oldEntry=process.env.PMS_2B1_OLD_API_ENTRYPOINT;
 assert.ok(oldEntry,'PMS_2B1_OLD_API_ENTRYPOINT must name the separately built 2ffcdda7 API');
 await f.upgrade('0012');const origin=await f.open(oldEntry),old=await f.client(origin,f.S);
 ok(await old.post('business-day/initialize',{businessDay:day}));
 const h=await hotel(old),rooms=[],ids=[],history=[];
 async function committed(command,uri,body){
  const key=randomUUID(),receipt=ok(await old.post(uri,body,key));history.push({command,uri,body,key,receipt});return receipt;
 }
 for(let n=0;n<8;n++){
  rooms[n]=await h.room();ids[n]=await h.book(rooms[n],n===7?next:day,n===7?last:next);
  if(n<5)await committed('folio.check_in',rp(ids[n])+'check-in',check(rooms[n],{quotedCents:12050,depositCents:12050,depositMethod:'cash'}));
 }
 const members=ids.slice(0,2);
 const group=(await committed('linked.create','linked-groups',{reservationIds:members,payerReservationId:members[0]})).id;
 const gp='linked-groups/'+group;
 const linkedPay={category:'room_payment',method:'alipay',cents:1,allocations:[{reservationId:members[0],cents:1}]};
 const money=await committed('linked.post',gp+'/folio',linkedPay);
 const refund=await committed('linked.post',gp+'/folio',{...linkedPay,originalTransactionId:money.id});
 const p={category:'room_payment',method:'cash',cents:1}, single=await committed('folio.post',rp(ids[4])+'folio',p);
 await committed('folio.post',rp(ids[4])+'folio',{...p,originalId:single.id});
 await audit(old);
 await committed('stay.checkout',rp(ids[3])+'check-out',{quoteVersion:await quote(old,ids[3])});
 const groupQuote=async id=>ok(await old.get(gp+'/checkout-preview',{reservationIds:id})).quoteVersion;
 await committed('linked.checkout',gp+'/checkout',{reservationIds:[ids[1]],refunds:[],quoteVersion:await groupQuote(ids[1])});
 // Discharge other unrelated stays as needed. Occupied past departure would make the *old* audit preview invalid.
 // For roll-forward the night-audit gate uses an independent shop with an empty, genuinely executable preview.
 const other=await f.client(origin,f.T);ok(await other.post('business-day/initialize',{businessDay:next}));
 // Synthetic legacy records: orphaned operation must stop migration atomically.
 // Correct the *fixture* only after proving the migration left it untouched.
 const noProof=await committed('linked.post',gp+'/folio',{...linkedPay,cents:2,allocations:[{reservationId:members[0],cents:2}]});
 const noProofRefund=await committed('linked.post',gp+'/folio',{...linkedPay,cents:2,allocations:[{reservationId:members[0],cents:2}],originalTransactionId:noProof.id});
 await db.query('DELETE FROM pms_app.linked_allocations WHERE transaction_id=$1',[noProof.id]);
 const priorOp=(await db.query('SELECT operation_id FROM pms_app.linked_transactions WHERE id=$1',[noProof.id])).rows[0].operation_id;
 await db.query('UPDATE pms_app.linked_transactions SET operation_id=$1 WHERE id=$2',[randomUUID(),noProof.id]);
 const orphan=await snap(db);await assert.rejects(f.upgrade('0013'));
 assert.deepEqual(await snap(db),orphan);assert.equal((await db.query('SELECT max(version) v FROM pms_meta.schema_migrations')).rows[0].v,'0012');
 await db.query('UPDATE pms_app.linked_transactions SET operation_id=$1 WHERE id=$2',[priorOp,noProof.id]);
 // Timestamps on old immutable voucher fixtures may sort before their own original.
 // Migration must derive real values, not generate its start time.
 const clock=['2027-04-10T08:00:01.123Z','2027-04-10T08:00:00.123Z'];
 for(const [i,tid] of [money.id,refund.id].entries())await db.query('UPDATE pms_app.folio_entries f SET created_at=$2 FROM pms_app.linked_allocations a WHERE a.transaction_id=$1 AND a.entry_id=f.id',[tid,clock[i]]);
 const storedBefore=(await db.query('SELECT id,cents::text FROM pms_app.linked_transactions ORDER BY id')).rows;
 await f.upgrade('0013');const current=await f.client(await f.open(),f.S);
 const ready=await fetch(origin+'/api/saas/v1/ready');assert.equal(ready.status,503);assert.equal((await ready.json()).code,'DATABASE_NOT_READY');
 const rows=(await db.query('SELECT id,cents::text,created_at,business_day::text FROM pms_app.linked_transactions ORDER BY id')).rows;
 assert.deepEqual(rows.map(({id,cents})=>({id,cents})),storedBefore);assert.equal(rows.find(x=>x.id===noProofRefund.id).business_day,next);assert.ok([money.id,refund.id].every(id=>rows.find(x=>x.id===id).business_day===day));assert.equal(rows.find(x=>x.id===noProof.id).created_at,null);assert.equal(rows.find(x=>x.id===noProof.id).business_day,null);for(const [i,id] of [money.id,refund.id].entries())assert.equal(rows.find(x=>x.id===id).created_at.toISOString(),clock[i]);
 const list=ok(await current.get(gp)).transactions,idx=x=>list.findIndex(row=>row.id===x);
 assert.ok(idx(money.id)>=0&&idx(refund.id)>idx(money.id),'refund after its own original');
 const commands=[
  [old,rp(ids[7])+'check-in',check(rooms[7],{quotedCents:12050,depositCents:200,depositMethod:'cash'})],
  [old,rp(ids[2])+'folio',p],
  [old,rp(ids[2])+'check-out',{quoteVersion:await quote(old,ids[2])}],
  [other,'night-audit/run',ok(await other.get('night-audit/preview'))],
  [old,'linked-groups',{reservationIds:ids.slice(5,7),payerReservationId:ids[5]}],
  [old,gp+'/folio',linkedPay],
  [old,gp+'/checkout',{quoteVersion:await groupQuote(ids[0]),reservationIds:[ids[0]],refunds:[]}]
 ];
 for(const [client,path,body] of commands){const key=randomUUID();await rejects(db,()=>client.post(path,body,key),[503],'DATABASE_WRITE_VERSION_MISMATCH');t.diagnostic('fresh 0012 '+path+' -> 503; all PMS tables unchanged');}
 const before=await snap(db);
 for(const {command,uri,body,key,receipt} of history){
  assert.deepEqual(ok(await current.get('operations/'+key,{command})),{status:'completed',result:receipt});
  assert.deepEqual(ok(await current.post(uri,body,key)),receipt,'historical '+command+' exact replay');
 }
 assert.deepEqual(await snap(db),before);
 // Start a real isolated worker with only the worker runtime membership. Wait for evidence
 // the unknown topic was consumed and rejected, not just a startup banner.
 const dbName=db.connectionParameters.database, suffix=dbName.replace(/^pms_2a_/,'');
 assert.match(suffix,/^\d+_\d+$/);
 const url=(role)=>{const u=new URL(process.env.PMS_C02_TEST_ADMIN_URL);u.pathname='/'+dbName;u.username=role;u.password='synthetic_2a';return u.href;};
 const workerRole='qa_2b_worker_'+suffix, oldWorker=oldEntry.replace(/[/\\]apps[/\\]api[/\\]/,m=>m.replace('api','worker'));
 assert.notEqual(oldWorker,oldEntry);
 await db.query("CREATE ROLE "+workerRole+" LOGIN PASSWORD 'synthetic_2a'");let job;
 try{
  await db.query('GRANT pms_worker_runtime TO '+workerRole);
  const oldApiExit=await nodeProcess(oldEntry,{cwd:process.cwd(),env:{DATABASE_URL:url('test_2a_web_'+suffix),PMS_IDENTITY_DATABASE_URL:url('test_2a_auth_'+suffix),PMS_ORIGIN:'http://127.0.0.1:18000',PMS_PORT:'18000'}}).exited;
  assert.equal(oldApiExit.code,1);assert.match(oldApiExit.stderr,/NOT_READY/);
  const env={DATABASE_URL:url(workerRole),PMS_WORKER_PROPERTY_SCOPES:f.S.tenantId+'/'+f.S.propertyId};
  const older=await nodeProcess(oldWorker,{cwd:process.cwd(),env}).exited;assert.equal(older.code,1);assert.match(older.stderr,/PMS_WORKER_DATABASE_NOT_READY/);
  job=nodeProcess(newWorker,{cwd:process.cwd(),env});await job.waitFor('PMS_WORKER_READY');
  let processed=false;
  for(let attempt=0;attempt<40&&!processed;attempt++){
   const {rows:[x]}=await db.query("SELECT count(*) FILTER(WHERE attempts>0 AND last_error='HANDLER_UNAVAILABLE')::int retried,count(*) FILTER(WHERE status='done')::int done FROM pms_app.outbox WHERE tenant_id=$1 AND property_id=$2",[f.S.tenantId,f.S.propertyId]);
   assert.equal(x.done,0);processed=x.retried>0;if(!processed)await delay(100);
  }
  assert.equal(processed,true,'worker must actually classify an unknown event');
 }finally{if(job){if(job.child.exitCode===null&&job.child.signalCode===null)job.child.kill('SIGKILL');await job.exited;}await db.query('DROP ROLE '+workerRole);}
 t.diagnostic('Re-read and replayed '+history.length+' exact pre-upgrade receipts from 0013, zero delta');
});
