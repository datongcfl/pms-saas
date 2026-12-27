// All traffic, credentials, service roles and data belong to a newly-created loopback test database.
import test from 'node:test';
import assert from 'node:assert/strict';
import {performance} from 'node:perf_hooks';
import {createHash} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';
import {setup,ok,newSupport} from '../integration-s02/fixture.mjs';
import {withOperator} from '../integration-s01/platform-fixture.mjs';
import {gracefulWorker} from '../integration-b02/worker-process.mjs';
import {worker} from '../helpers/process.mjs';
import {upload} from '../integration-b08/fixture.mjs';

const rootPath='/api/saas/v1';
const admin={role:'admin'};
// Latest acceptance runs on 0031. The historical 0030 fixture remains explicit
// for reproducing R4 evidence; this switch does not alter any assertion.
const schema=process.env.PMS_S06_RUNTIME_SCHEMA??'0031';
assert.ok(['0030','0031'].includes(schema));
async function until(fn,label,ms=4000){
  const deadline=performance.now()+ms;
  do { const result=await fn(); if(result)return result; await wait(10); }while(performance.now()<deadline);
  assert.fail(label);
}
const round=n=>Math.round(n*10)/10;

test('S06 S05 status and grant polls on the same session can overlap another legal read but still exclude session changes', {timeout:60000}, async t=>{
  const f=await setup(t,schema);
  for(const [route,relation] of [['status','archives'],['grants','grants']]){
    await f.root.query('BEGIN');
    let pending;
    try{
      await f.root.query('LOCK TABLE pms_recovery.'+relation+' IN ACCESS EXCLUSIVE MODE');
      pending=f.a.get('recovery/'+route,admin);
      await until(async()=>(await f.root.query(`SELECT EXISTS(SELECT FROM pg_locks
        WHERE relation=$1::regclass AND mode='AccessShareLock' AND NOT granted) ok`,['pms_recovery.'+relation])).rows[0].ok,'actual S05 poll did not reach its selected relation');
      // Same row lock modes used in B07 liveApplicant and identity mutations.
      const q='SELECT binding_id FROM pms_identity.sessions WHERE user_id=$1 AND property_id=$2 FOR ';
      const args=[f.actor,f.S.propertyId];
      assert.ok((await f.root.query(q+'SHARE NOWAIT',args)).rowCount>=1,'live applicant check must not conflict with a poll');
      await f.root.query('SAVEPOINT s06_exclusive');
      await assert.rejects(f.root.query(q+'UPDATE NOWAIT',args),{code:'55P03'});
      await f.root.query('ROLLBACK TO SAVEPOINT s06_exclusive');
      const started=performance.now();
      assert.equal((await f.a.get('approvals',admin)).status,200);
      t.diagnostic(route+' + same-session approval list: '+round(performance.now()-started)+'ms; selection mutation stayed serialized');
    }finally{await f.root.query('ROLLBACK');if(pending)await pending;}
    assert.equal((await pending).status,200);assert.equal((await f.desk.get('recovery/'+route,{role:'frontdesk'})).status,403);
  }
});

// A real logout queues behind the in-flight authorization and immediately makes a fresh poll fail.
test('S06 logout waits for an authorized S05 read; a new poll after logout is refused', {timeout:60000}, async t=>{
  const f=await setup(t,schema),s=await sameOriginSession(f.first,f.S);
  const path='/properties/'+f.S.propertyId+'/recovery/status?role=admin&selectionVersion='+s.selectionVersion;
  let poll,logout;
  await f.root.query('BEGIN');
  try{
    await f.root.query('LOCK TABLE pms_recovery.archives IN ACCESS EXCLUSIVE MODE');
    poll=s.get(path);
    await until(async()=>(await f.root.query("SELECT EXISTS(SELECT FROM pg_locks WHERE relation='pms_recovery.archives'::regclass AND mode='AccessShareLock' AND NOT granted) ok")).rows[0].ok,'actual poll was not in flight');
    logout=s.request('/auth/logout',{});
    await until(async()=>{
      // The observing transaction also holds the fixture gate. PostgreSQL otherwise caches activity until
      // the transaction ends, so an early snapshot can mask a DELETE that is genuinely waiting.
      await f.root.query('SELECT pg_stat_clear_snapshot()');
      return (await f.root.query(`SELECT EXISTS(SELECT FROM pg_stat_activity WHERE datname=current_database()
        AND wait_event_type='Lock' AND query ILIKE '%DELETE FROM pms_identity.sessions%' AND pid<>pg_backend_pid()) ok`)).rows[0].ok;
    },'actual logout must serialize against the in-flight poll');
  }finally{await f.root.query('ROLLBACK');}
  assert.equal((await poll).status,200);assert.equal((await logout).status,204);assert.equal((await s.get(path)).status,401);
});

async function realWorker(f,assigned=[f.S]){
  // Fixture created and registered this normal worker-only LOGIN. No owner role reaches the process.
  const name=(await f.root.query('SELECT current_database() db')).rows[0].db;
  assert.match(name,/^pms_2a_\d+_\d+$/);
  const url=new URL(process.env.PMS_C02_TEST_ADMIN_URL);
  assert.equal(url.hostname,'127.0.0.1');assert.match(url.pathname,/^\/pms_c0[1234]_[a-z0-9_]+$/);
  url.pathname='/'+name;url.username=name.replace('pms_2a_','test_2a_worker_');url.password='synthetic_2a';
  const job=gracefulWorker(worker,{cwd:process.cwd(),env:{DATABASE_URL:url.href,PMS_WORKER_PROPERTY_SCOPES:assigned.map(s=>s.tenantId+'/'+s.propertyId).join(',')}});
  try{await job.waitFor('PMS_WORKER_READY');return job;}catch(e){await job.stop();throw e;}
}

async function sameOriginSession(first,scope){
  let cookie='';
  const request=(path,body,signal)=>fetch(first+rootPath+path,{method:'POST',signal,headers:{origin:first,cookie,'Content-Type':'application/json'},body:JSON.stringify(body)});
  const login=await request('/auth/login',{account:'linked-fixture',password:'synthetic-2a-employee'});
  assert.equal(login.status,204);cookie=login.headers.getSetCookie()[0].split(';',1)[0];
  const sel=await request('/me/properties/select',scope);assert.equal(sel.status,200);const {selectionVersion}=await sel.json();
  return {request,selectionVersion,get:path=>fetch(first+rootPath+path,{headers:{cookie}})};
}
async function liveClient(first,scope){
  const {request,selectionVersion}=await sameOriginSession(first,scope);
  const path='/properties/'+scope.propertyId+'/realtime/';
  return async(cursor)=>{
    const v={role:'admin',selectionVersion};
    const issued=await request(path+'tickets',{...v,...(cursor?{after:cursor}:{})});assert.equal(issued.status,200);
    const {ticket}=await issued.json(),conn=new AbortController();
    const res=await request(path+'stream',{...v,ticket},conn.signal);assert.equal(res.status,200);
    assert.match(res.headers.get('content-type'),/text\/event-stream/);
    const reader=res.body.getReader(),dec=new TextDecoder();let buffer='';
    async function frame(){
      const timeout=setTimeout(()=>conn.abort(),5000);
      try{
        for(;;){
          const n=buffer.indexOf('\n\n');
          if(n>=0){
            const [event,json]=buffer.slice(0,n).split('\n');buffer=buffer.slice(n+2);
            if(!event.startsWith('event: '))continue;
            return {type:event.slice(7),data:JSON.parse(json.slice(6))};
          }
          const chunk=await reader.read();assert.equal(chunk.done,false,'stream closed without expected frame');
          buffer+=dec.decode(chunk.value,{stream:true});
        }
      }finally{clearTimeout(timeout);}
    }
    return {frame,close:async()=>{conn.abort();await reader.cancel().catch(()=>{});}};
  };
}

test('S06 A13 delayed store A, two live APIs, scoped SSE disconnect/resume, untouched peer stores, worker retry/quarantine with real receipts', {timeout:90000},async t=>{
  const f=await setup(t,schema),job=await realWorker(f);
  const add=(client,code)=>client.catalog('floor.create',{code,displayName:'Synthetic '+code});
  let stream,slow,stopped;
  try {
    const open=await liveClient(f.first,f.S),start=performance.now();
    stream=await open();const initial=await stream.frame();assert.equal(initial.type,'ready');
    await stream.close();stream=null;
    // Delay ONE legitimate operation at its final receipt via a test-only gate in this disposable DB.
    await f.root.query(`CREATE FUNCTION pms_app.s06_hold_one() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.command='catalog.floor.create' AND NEW.input->>'code'='S06SLOW' THEN PERFORM pg_advisory_xact_lock(30600,16); END IF; RETURN NEW; END$$;
      CREATE TRIGGER s06_hold BEFORE UPDATE OF result ON pms_app.operations FOR EACH ROW EXECUTE FUNCTION pms_app.s06_hold_one()`);
    let result,peerMs;
    await f.root.query('SELECT pg_advisory_lock(30600,16)');
    try{
      slow=add(f.b,'S06SLOW');
      await until(async()=>(await f.root.query("SELECT EXISTS(SELECT FROM pg_locks WHERE locktype='advisory' AND classid=30600 AND objid=16 AND NOT granted) ok")).rows[0].ok,'slow property command did not reach final write');
      const now=performance.now();
      const peers=await Promise.all([add(f.sibling,'S06B'),add(f.foreign,'S06C'),...Array.from({length:8},(_,i)=>(i%2?f.sibling:f.foreign).get('approvals',admin))]);
      for(const reply of peers)ok(reply);
      peerMs=round(performance.now()-now);
      assert.equal((await f.root.query("SELECT count(*)::int n FROM pms_app.floors WHERE code='S06SLOW'")).rows[0].n,0);
    }finally{await f.root.query('SELECT pg_advisory_unlock(30600,16)');if(slow)result=ok(await slow);}
    assert.equal((await f.root.query("SELECT count(*)::int n FROM pms_app.floors WHERE code IN ('S06SLOW','S06B','S06C')")).rows[0].n,3);
    const record=(await f.root.query(`SELECT e.event_id FROM pms_app.b07_events e JOIN pms_app.outbox o
      ON (o.tenant_id,o.property_id,o.id)=(e.tenant_id,e.property_id,e.event_id) WHERE o.property_id=$1 AND o.subject_id=$2`,[f.S.propertyId,result.id])).rows;
    assert.equal(record.length,1);
    const resumed=performance.now();stream=await open(initial.data.cursor);
    assert.equal((await stream.frame()).type,'ready');
    const change=await stream.frame();assert.equal(change.type,'change');
    assert.deepEqual(Object.keys(change.data).sort(),['cursor','eventId','kind']);
    assert.equal(change.data.eventId,record[0].event_id);assert.equal(change.data.kind,'workbench');
    const resumeMs=round(performance.now()-resumed);await stream.close();stream=null;
    for(const origin of [f.first,f.second])for(const [endpoint,value] of [['health','alive'],['ready','ready']]){
      const response=await fetch(origin+rootPath+'/'+endpoint);assert.equal(response.status,200);
      assert.deepEqual(await response.json(),{status:value});assert.match(response.headers.get('cache-control'),/no-store/);
    }
    // No demo handler is installed. A failed notification must NOT be mistaken for delivery or extra ledger activity.
    const event=record[0].event_id;
    const observed=await until(async()=>{
      const state=(await f.root.query(`SELECT o.status,o.attempts,o.last_error,
        (SELECT count(*)::int FROM pms_app.job_receipts WHERE event_id=o.id) receipts,
        (SELECT count(*)::int FROM pms_app.job_failures WHERE event_id=o.id AND reason='HANDLER_UNAVAILABLE') failures
        FROM pms_app.outbox o WHERE o.id=$1`,[event])).rows[0];
      return state?.status==='failed'&&state;
    },'worker did not quarantine the unhandled job',32000);
    assert.deepEqual(observed,{status:'failed',attempts:5,last_error:'HANDLER_UNAVAILABLE',receipts:0,failures:5});
    assert.equal((await f.root.query('SELECT count(*)::int n FROM pms_app.operations WHERE property_id=$1 AND command=$2 AND result IS NOT NULL',[f.S.propertyId,'catalog.floor.create'])).rows[0].n,1);
    assert.equal((await f.root.query('SELECT count(*)::int n FROM pms_app.folio_entries')).rows[0].n,0);
    assert.equal((await f.root.query('SELECT count(*)::int n FROM pms_app.outbox WHERE property_id=ANY($1) AND attempts<>0',[[f.T.propertyId,f.U.propertyId]])).rows[0].n,0);
    t.diagnostic(JSON.stringify({processes:'2 API + 1 scoped worker',postgres:(await f.root.query('show server_version')).rows[0].server_version,peersSucceeded:10,peerFailures:0,peerBatchMs:peerMs,disconnectReplayMs:resumeMs,workerEndToEndMs:round(performance.now()-start),attempts:5,deliveryReceipts:0,quarantined:1}));
  } finally {if(stream)await stream.close();stopped=await job.stop();}
  {const result=stopped;
    if(!t.signal.aborted) t.diagnostic('worker exited naturally: '+result.code);
    // Log is a bounded, process-local operator signal, not a webhook or an externally delivered alert.
    assert.ok(result.stderr.split('\n').includes('PMS_WORKER_OUTBOX_QUARANTINED'),'operator received no terminal-failure signal');
    assert.ok(![f.S.tenantId,f.S.propertyId,f.actor].some(x=>result.stderr.includes(x)),'operator signal exposed internal identifiers');
  }
});

test('S06 readiness degrades without leaking details and recovers on both running replicas after a temporary metadata wait', {timeout:60000}, async t=>{
  const f=await setup(t,schema);
  const probe=async(origin,route)=>{
    const r=await fetch(origin+rootPath+'/'+route,{signal:AbortSignal.timeout(6000)});
    assert.match(r.headers.get('cache-control'),/no-store/);
    return {code:r.status,body:await r.json()};
  };
  const origins=[f.first,f.second],ready={code:200,body:{status:'ready'}},down={code:503,body:{status:'not_ready',code:'DATABASE_NOT_READY'}};
  assert.deepEqual(await Promise.all(origins.map(o=>probe(o,'ready'))),[ready,ready]);
  await f.root.query('BEGIN');let degradedMs;
  try{
    // Simulate planned DDL contention on the startup ledger. The processes remain healthy; they are not ready.
    await f.root.query('LOCK TABLE pms_meta.schema_migrations IN ACCESS EXCLUSIVE MODE');
    const start=performance.now();
    const [healthA,healthB,readyA,readyB]=await Promise.all([probe(f.first,'health'),probe(f.second,'health'),probe(f.first,'ready'),probe(f.second,'ready')]);
    assert.deepEqual([healthA,healthB],Array(2).fill({code:200,body:{status:'alive'}}));
    assert.deepEqual([readyA,readyB],[down,down]);degradedMs=round(performance.now()-start);
  }finally{await f.root.query('ROLLBACK');}
  const recovery=performance.now();assert.deepEqual(await Promise.all(origins.map(o=>probe(o,'ready'))),[ready,ready]);
  t.diagnostic(JSON.stringify({degradedReplicas:2,liveReplicas:2,degradedDetectionMs:degradedMs,postReleaseReadyMs:round(performance.now()-recovery)}));
});

// These nine named employee GETs were observed in the S01–04 review index.
// Keep the platform diagnostics command (it audits each read), model calls, and all product writes outside the whitelist.
test('S06 nine explicitly reviewed employee GETs are scoped read-only and coexist with same-session use; no broad GET exemption', {timeout:90000}, async t=>{
  const f=await setup(t,schema);
  const operator=await withOperator(f.root,async op=>(await newSupport(op,f.first,f.second,'甲')).id);
  const current=await sameOriginSession(f.first,f.S);
  const list=[
    ['subscription','pms_service.subscriptions',200],
    ['support/operators/'+operator,'pms_support.agents',403],['support/grants','pms_support.grants',403],['support/audit','pms_support.audit',403],
    ['integrations/grants','pms_integration.grants',403],['integrations/approvals','pms_integration.requests',403],
    ['ai/status','pms_ai.settings',200],['ai/config','pms_ai.settings',403],['ai/usage','pms_ai.requests',403],
  ];
  // Exact rows of affected schemas in a small private fixture, not snapshots of shared/production data.
  async function persistentFacts(){
    const {rows}=await f.root.query("SELECT schemaname,tablename FROM pg_tables WHERE schemaname IN ('pms_service','pms_support','pms_integration','pms_ai','pms_app') ORDER BY schemaname,tablename");
    const data=[];
    for(const {schemaname,tablename} of rows){
      assert.match(schemaname,/^pms_[a-z]+$/);assert.match(tablename,/^[a-z_][a-z0-9_]*$/);
      data.push((await f.root.query('SELECT to_jsonb(t)::text AS row FROM '+schemaname+'.'+tablename+' t ORDER BY row')).rows);
    }
    return createHash('sha256').update(JSON.stringify(data)).digest('hex');
  }
  const before=await persistentFacts(),exclusions=[];
  for(const [path,relation,frontdeskStatus] of list){
    const canonical=ok(await f.a.get(path,admin)),label=path.startsWith('support/operators/')?'support/operators/:o':path;
    const other=await current.get('/properties/'+f.T.propertyId+'/'+path+'?role=admin&selectionVersion='+current.selectionVersion);
    assert.equal(other.status,403,'wrong selected store: '+label);
    assert.equal((await f.desk.get(path,{role:'frontdesk'})).status,frontdeskStatus,'least privilege: '+label);
    let reading,coexists=true;
    await f.root.query('BEGIN');
    try{
      await f.root.query('LOCK TABLE '+relation+' IN ACCESS EXCLUSIVE MODE');
      reading=f.a.get(path,admin);
      await until(async()=>(await f.root.query("SELECT EXISTS(SELECT FROM pg_locks WHERE relation=$1::regclass AND mode='AccessShareLock' AND NOT granted) ok",[relation])).rows[0].ok,'legitimate '+label+' did not reach the expected relation');
      await f.root.query('SAVEPOINT s06_pending');
      try{await f.root.query('SELECT binding_id FROM pms_identity.sessions WHERE user_id=$1 AND property_id=$2 FOR SHARE NOWAIT',[f.actor,f.S.propertyId]);}
      catch(e){if(e.code!=='55P03')throw e;coexists=false;exclusions.push(label);}
      await f.root.query('ROLLBACK TO SAVEPOINT s06_pending');
      if(coexists){assert.equal((await f.a.get('approvals',admin)).status,200);}
    }finally{await f.root.query('ROLLBACK');if(reading)await reading;}
    assert.deepEqual(ok(await reading),canonical,'business result drift: '+label);
    t.diagnostic(label+': selected store retained; desk '+frontdeskStatus+'; overlapping shared check '+(coexists?'ok':'55P03'));
  }
  assert.deepEqual(await persistentFacts(),before,'a purported read performed a persistent business, audit or configuration write');
  assert.deepEqual(exclusions,[],'read-only named employee GETs with exclusive session contention');
});


// Unlike unknown outbox events, attachment deletion is an actual registered
// worker operation with its own persistent receipt. Use the real API request,
// worker runtime and legitimate store assignments, without injecting handlers.
test('S06 B08 supported work finishes exactly once and the receipt survives a real worker restart', {timeout:90000}, async t=>{
  const f=await setup(t,schema);
  const endpoint=id=>'attachments/'+id+'/deletion-requests';
  const first=await upload(f.desk,'frontdesk','S06 first.png'),second=await upload(f.desk,'frontdesk','S06 second.png');
  const peer=await upload(f.sibling,'admin','S06 untouched.png');
  for(const attachment of [first,second])ok(await f.desk.post('feedback',{role:'frontdesk',
    description:'合成待删除反馈',pageName:'前台工作台',appVersion:'s06-test',attachmentIds:[attachment.id]}));
  assert.equal((await f.desk.post(endpoint(first.id),{role:'frontdesk'})).status,403);
  const pending=ok(await f.a.post(endpoint(first.id),admin));
  assert.equal(pending.status,'pending');
  assert.deepEqual(ok(await f.b.post(endpoint(first.id),admin)),pending,'duplicate pending request must name original job');
  const peerJob=ok(await f.sibling.post(endpoint(peer.id),admin));assert.equal(peerJob.status,'pending');
  const read=async id=>(await f.root.query(`SELECT j.status,j.attempts,j.last_error,j.completed_at,a.deleted_at,
    a.content IS NOT NULL AS has_content
    FROM pms_app.attachment_deletion_jobs j JOIN pms_app.attachments a
    ON (j.tenant_id,j.property_id,j.attachment_id)=(a.tenant_id,a.property_id,a.id)
    WHERE j.id=$1`,[id])).rows[0];
  const jobs=async(client,id)=>ok(await client.get(endpoint(id),admin)).items;
  const untouched={status:'pending',attempts:0,last_error:null,completed_at:null,deleted_at:null,has_content:true};
  const peerBytes=async()=>createHash('sha256').update((await f.root.query('SELECT content FROM pms_app.attachments WHERE id=$1',[peer.id])).rows[0].content).digest('hex');
  const peerDigest=await peerBytes();assert.equal(peerDigest,peer.sha256);
  assert.deepEqual(await read(pending.jobId),untouched);assert.deepEqual(await read(peerJob.jobId),untouched);
  const successful=async id=>{
    const fact=await until(async()=>{const r=await read(id);return r?.status==='done'&&r;},'B08 real worker did not complete the legitimate pending request',15000);
    assert.deepEqual([fact.attempts,fact.last_error,fact.has_content],[1,null,false]);assert.ok(fact.completed_at);assert.ok(fact.deleted_at);return fact;
  };
  let finished,firstReceipt,durationFirst,durationSecond,proc;
  const started=performance.now();proc=await realWorker(f);
  try{
    finished=await successful(pending.jobId);durationFirst=round(performance.now()-started);
    const records=await jobs(f.a,first.id);assert.equal(records.length,1);firstReceipt=records[0];
    assert.deepEqual([firstReceipt.id,firstReceipt.status,firstReceipt.attempts,firstReceipt.lastError],[pending.jobId,'done',1,null]);
    assert.ok(firstReceipt.completedAt);assert.equal((await f.b.post(endpoint(first.id),admin)).status,404);
    assert.deepEqual(await read(peerJob.jobId),untouched);
  }finally{await proc.stop();}

  // Start a different worker only after a new legitimate job is queued. Its
  // successful processing proves the new worker swept the old scope, so
  // an unchanged first job is not merely an idle-process observation.
  const next=ok(await f.b.post(endpoint(second.id),admin));
  assert.deepEqual(await read(next.jobId),untouched);
  const restarted=performance.now();proc=await realWorker(f);
  try{
    await successful(next.jobId);durationSecond=round(performance.now()-restarted);
    assert.deepEqual(await read(pending.jobId),finished,'completed business write and receipt were not repeated');
    assert.deepEqual(await jobs(f.b,first.id),[firstReceipt],'original receipt survives restart under a different replica');
    const secondReceipts=await jobs(f.a,second.id);assert.equal(secondReceipts.length,1);
    assert.deepEqual([secondReceipts[0].id,secondReceipts[0].status,secondReceipts[0].attempts],[next.jobId,'done',1]);
    assert.equal((await f.a.post(endpoint(second.id),admin)).status,404);
    assert.deepEqual(await read(peerJob.jobId),untouched);assert.equal(await peerBytes(),peerDigest);
    assert.equal((await f.root.query('SELECT count(*)::int n FROM pms_app.attachment_deletion_jobs')).rows[0].n,3);
    assert.equal((await f.root.query('SELECT count(*)::int n FROM pms_app.folio_entries')).rows[0].n,0);
  }finally{await proc.stop();}
  t.diagnostic(JSON.stringify({attachmentJobsDone:2,attachmentJobsFailed:0,attachmentJobsPeerPending:1,
    attachmentJobsRepeated:0,pendingReceiptDeduplicated:1,preservedAfterRestart:1,firstWorkerCompletionMs:durationFirst,restartedWorkerCompletionMs:durationSecond}));
});


// An actual row lock delays just the first store's legitimate pending blob update.
// Observe the other two scoped consumer results BEFORE the first attempt returns;
// allowing those jobs to finish after a lock timeout would not prove isolation.
test('S06 B08 slow store does not block two other assigned stores during the same worker cycle', {timeout:90000}, async t=>{
  const f=await setup(t,schema);
  const cases=[];
  for(const [scope,client] of [[f.S,f.a],[f.T,f.sibling],[f.U,f.foreign]]){
    const attachment=await upload(client,'admin','S06 worker scope.png');
    const job=ok(await client.post('attachments/'+attachment.id+'/deletion-requests',admin));
    assert.equal(job.status,'pending');cases.push({scope,attachment,job});
  }
  // Duplicate configured assignment must not give the slow store a second slot.
  const queuedAttachment=await upload(f.a,'admin','S06 same store queued.png');
  const queuedJob=ok(await f.a.post('attachments/'+queuedAttachment.id+'/deletion-requests',admin));
  assert.equal(queuedJob.status,'pending');
  cases.push({scope:f.S,attachment:queuedAttachment,job:queuedJob});
  const state=async()=>(await f.root.query(`SELECT j.id,j.status,j.attempts,a.deleted_at IS NOT NULL deleted
    FROM pms_app.attachment_deletion_jobs j JOIN pms_app.attachments a
    ON (j.tenant_id,j.property_id,j.attachment_id)=(a.tenant_id,a.property_id,a.id) WHERE j.id=ANY($1)`,
    [cases.map(c=>c.job.jobId)])).rows;
  const peerIds=cases.slice(1,3).map(c=>c.job.jobId);
  const assigned=[f.S,{tenantId:f.S.tenantId.toUpperCase(),propertyId:f.S.propertyId.toUpperCase()},f.T,f.U];
  let proc;
  await f.root.query('BEGIN');
  try{
    await f.root.query('SELECT id FROM pms_app.attachments WHERE id=$1 FOR UPDATE',[cases[0].attachment.id]);
    proc=await realWorker(f,assigned);
    const waiting=async()=>{
      await f.root.query('SELECT pg_stat_clear_snapshot()');
      return (await f.root.query(`SELECT EXISTS(SELECT FROM pg_stat_activity WHERE datname=current_database()
        AND wait_event_type='Lock' AND query ILIKE '%UPDATE pms_app.attachments SET content=NULL%'
        AND pid<>pg_backend_pid()) yes`)).rows[0].yes;
    };
    await until(waiting,'first real B08 consumer did not reach a waiting attachment write');
    const start=performance.now();
    const evidence=await until(async()=>{
      const rows=await state(),peerRows=rows.filter(r=>peerIds.includes(r.id));
      if(peerRows.length===2&&peerRows.every(r=>r.status==='done'))return {rows,waiting:await waiting()};
    },'other two B08 worker jobs did not complete',8000);
    const slow=evidence.rows.find(r=>r.id===cases[0].job.jobId);
    assert.deepEqual({status:slow.status,attempts:slow.attempts,deleted:slow.deleted,waiting:evidence.waiting},
      {status:'pending',attempts:0,deleted:false,waiting:true},'peer jobs must finish during the first real waiting attempt, not after timeout');
    const queued=evidence.rows.find(r=>r.id===queuedJob.jobId);
    assert.deepEqual([queued.status,queued.attempts,queued.deleted],['pending',0,false],'duplicate scope did not start a concurrent second task');
    for(const peer of evidence.rows.filter(r=>peerIds.includes(r.id)))assert.deepEqual([peer.status,peer.attempts,peer.deleted],['done',1,true]);
    t.diagnostic(JSON.stringify({attachmentWaitingStores:1,attachmentPeerJobsDoneWhileWaiting:2,peerWorkMs:round(performance.now()-start)}));
  }finally{await f.root.query('ROLLBACK');if(proc)await proc.stop();}
  // The remaining legitimate task can finish after the real lock is released.
  proc=await realWorker(f,assigned);
  try{
    const all=await until(async()=>{const rows=await state();return rows.length===4&&rows.every(r=>r.status==='done')&&rows;},
      'released worker scope did not catch up',15000);
    for(const row of all)assert.deepEqual([row.status,row.attempts,row.deleted],['done',1,true]);
  }finally{await proc.stop();}
});
