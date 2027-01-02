import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {setTimeout as pause} from 'node:timers/promises';
import {openHotelBook} from '../integration-s01/hotel-evidence.mjs';
import {day,next,last,folio,rp} from '../integration-2b1/helpers.mjs';
import {session,clerkPass} from '../integration-s01/platform-fixture.mjs';
import {upload} from '../integration-b08/fixture.mjs';
import {fixture,actor,role,path,status,request,change,cash,receipt,ok,reject,allScopeRows,blockFinalAudit,workerFor,until} from './maintenance-fixture.mjs';

const blocked='STORE_MAINTENANCE_ACTIVE';

test('S06 maintenance: real inflight drain, scoped administrator control, legal receipts/read, frozen operation rows and independent other-store sales',{timeout:180000},async t=>{
 const oldApi=process.env.PMS_S06_0030_API;assert.ok(oldApi,'actual independently compiled 0030 baseline required');
 const f=await fixture(t,'0030');
 try{
  const legacyOrigin=await f.open(oldApi),old=await actor(f,legacyOrigin,0);
  const oldBook=await openHotelBook(f,old),preKey=randomUUID();
  const pre=ok(await cash(old,oldBook.id,7,preKey));
  await f.upgrade('0031');assert.equal((await f.root.query('SELECT max(version) AS v FROM pms_meta.schema_migrations')).rows[0].v,'0031');
  const [o1,o2]=await Promise.all([f.open(),f.open()]);
  const [a,a2,b,c]=await Promise.all([actor(f,o1,0),actor(f,o2,0),actor(f,o1,1),actor(f,o2,2)]);
  const [bBook,cBook]=await Promise.all([openHotelBook(f,b),openHotelBook(f,c)]);
  const [manager,desk,hk]=await Promise.all(['manager','frontdesk','housekeeping'].map(r=>f.client(o1,f.S,'s06-maint-'+r)));
  const newRoom=ok(await a.catalog('room.create',{roomNo:'102',floorId:(await f.root.query('SELECT id FROM pms_app.floors WHERE property_id=$1',[f.S.propertyId])).rows[0].id,roomTypeId:oldBook.type})).id;
  const booking={...role,kind:'overnight',begin:day,end:next,channel:'FIXTURE',roomId:newRoom,roomTypeId:oldBook.type};
  const unassigned=ok(await a.post('reservations',{...booking,begin:next,end:last,roomId:undefined})); // valid future order for later assignment
  assert.equal((await status(a)).enabled,false);assert.equal((await status(a)).version,0);
  for(const [u,r] of [[manager,'manager'],[desk,'frontdesk'],[hk,'housekeeping']]){
   assert.deepEqual(await status(u,r),{enabled:false,version:0});reject(await change(u,{...request(true,0),role:r}),403);
  }
  const cross=await session(o2,f.callers[1].account,clerkPass);
  reject(await cross.post('/me/properties/select',f.S),404);
  const outside=await cross.post('/me/properties/select',f.T);assert.equal(outside.status,200);
  const sel=outside.data.selectionVersion;
  const denied=await cross.post('/properties/'+f.S.propertyId+'/'+path,{...request(true,0),selectionVersion:sel});
  assert.ok([403,409].includes(denied.status),'other store selection should not authorize maintenance');
  reject(await change(a,{...request(true,0),confirmed:false}),422);
  const frozenBefore=await allScopeRows(f.root,f.S);
  const oldNew=await cash(old,oldBook.id,8,randomUUID());
  reject(oldNew,503,'DATABASE_WRITE_VERSION_MISMATCH');
  assert.deepEqual(await allScopeRows(f.root,f.S),frozenBefore);
  assert.deepEqual(await receipt(old,preKey),{status:'completed',result:pre});
  const inFlightKey=randomUUID(),enableKey=randomUUID(),on=request(true,0);
  let inflight,finished,successful;
  await blockFinalAudit(f,inFlightKey,async(wait,release)=>{
   inflight=cash(a,oldBook.id,11,inFlightKey);inflight.catch(()=>{});
   try{
    await wait();
    reject(await change(a2,on,enableKey),409,'MAINTENANCE_BUSY');
   }finally{await release();finished=ok(await inflight);}
  });
  assert.deepEqual(await receipt(a2,inFlightKey),{status:'completed',result:finished});
  successful=ok(await change(a,on,enableKey));assert.deepEqual(successful,{enabled:true,version:1});
  assert.deepEqual(await status(a2),successful);
  assert.deepEqual(ok(await change(a2,on,enableKey)),successful);
  reject(await change(a,{...request(false,1)},enableKey),409);
  reject(await change(a2,request(false,0)),409,'MAINTENANCE_VERSION_CONFLICT');
  for(const [p,s] of [[b,f.T],[c,f.U]])assert.deepEqual(await status(p),{enabled:false,version:0},'other store maintenance unexpectedly changed');
  // Explicit safe control-plane exceptions remain available without resuming sales.
  const managerId=(await f.root.query("SELECT id FROM pms_app.users WHERE account_name='s06-maint-manager'")).rows[0].id;
  assert.equal((await a2.changeAccess(managerId,false)).status,204);
  reject(await manager.get(path,{role:'manager'}),403);
  const archived=ok(await a.post('recovery/backups',{...role,authorizationVersion:0,kind:'backup'}));
  const verified=ok(await a2.post('recovery/backups/'+archived.archiveId+'/verify',{...role,authorizationVersion:0,sha256:archived.sha256}));
  assert.equal(verified.verified,true);
  assert.equal((await status(a)).enabled,true);
  const frozen=await allScopeRows(f.root,f.S);
  const blockedUse=async make=>reject(await make(),409,blocked);
  const deniedKey=randomUUID();
  await blockedUse(()=>cash(a,oldBook.id,31,deniedKey));
  await blockedUse(()=>cash(a2,oldBook.id,1,randomUUID(),{originalId:oldBook.original,method:'alipay'}));
  await blockedUse(()=>a.post('reservations',booking));
  await blockedUse(()=>a2.post(rp(unassigned.id)+'assign',{...role,roomId:newRoom,revision:unassigned.revision}));
  await blockedUse(()=>a.post('rooms/'+newRoom+'/faults',{...role,impact:'advisory',summary:'synthetic work order'}));
  await blockedUse(()=>a2.post('rooms/'+newRoom+'/maintenance-lock',{...role,locked:true,revision:1}));
  const audit=ok(await a.get('night-audit/preview',role));
  await blockedUse(()=>a2.post('night-audit/run',{...audit,...role}));
  assert.deepEqual(await receipt(a,deniedKey),{status:'unknown'});
  assert.deepEqual(await receipt(a,preKey),{status:'completed',result:pre});
  assert.deepEqual(ok(await cash(a2,oldBook.id,7,preKey)),pre,'old receipt must be replayed without another write');
  assert.deepEqual(await allScopeRows(f.root,f.S),frozen,'paused business/stock/ledger/audit/event rows changed');
  // Independent same-customer and cross-customer accounts can still book,
  // read, receive money, and settle the exact signed cent delta.
  const ks=[randomUUID(),randomUUID()],cents=[101,202];
  const sides=[b,c],books=[bBook,cBook];
  const rec=await Promise.all(sides.map(async(u,i)=>ok(await cash(u,books[i].id,cents[i],ks[i]))));
  for(const [i,u] of sides.entries()){
   assert.deepEqual(ok(await cash(u,books[i].id,cents[i],ks[i])),rec[i]);
   assert.deepEqual(await receipt(u,ks[i]),{status:'completed',result:rec[i]});
   const ledger=await folio(u,books[i].id);assert.equal(ledger.filter(x=>Number(x.cents)===cents[i]&&x.id===rec[i].id).length,1);
   assert.equal(ledger.filter(x=>x.category==='room_payment').reduce((n,x)=>n+Number(x.cents),0),2150+cents[i]);
  }
  assert.deepEqual(await allScopeRows(f.root,f.S),frozen);
  assert.deepEqual(ok(await change(a2,request(false,1))),{enabled:false,version:2});
  assert.deepEqual(await status(a),{enabled:false,version:2});
  assert.deepEqual(ok(await change(a2,on,enableKey)),successful,'an old enable receipt must not re-enable maintenance');
  assert.deepEqual(await status(a),{enabled:false,version:2});
  const accepted=ok(await cash(a2,oldBook.id,31,deniedKey));assert.deepEqual(await receipt(a,deniedKey),{status:'completed',result:accepted});
  const ledger=await folio(a,oldBook.id);
  assert.equal(ledger.filter(x=>Number(x.cents)===31).length,1);
  assert.equal(ledger.filter(x=>Number(x.cents)===11).length,1);
  assert.equal(ledger.filter(x=>x.category==='room_payment').reduce((n,x)=>n+Number(x.cents),0),2199);
  ok(await a.post('reservations',booking));
  t.diagnostic('0030 old process fenced; maintenance BUSY until real audit commit; all target business facts frozen; other stores +101/+202 cents once each; old operation and control replays did not reactivate or duplicate work');
 }finally{await f.disposeLab();}
});

test('S06 worker maintenance: prequeued B08 attachment jobs are not attempted in paused store, other stores finish, and resume processes once',{timeout:120000},async t=>{
 const oldWorker=process.env.PMS_S06_0030_WORKER;assert.ok(oldWorker,'actual independently compiled 0030 Worker required');
 const f=await fixture(t,'0030');
 let stale;
 try{
  // Existing process started on 0030 with no queued business jobs. Keep it
  // running across the upgrade, then prove it cannot consume newer tasks.
  stale=await workerFor(t,f,oldWorker);
  await f.upgrade('0031');
  const [o1,o2]=await Promise.all([f.open(),f.open()]);
  const actors=await Promise.all([actor(f,o1,0),actor(f,o2,1),actor(f,o1,2)]);
  const jobs=await Promise.all(actors.map(async(a)=>{
   const att=await upload(a,'admin','synthetic.png');
   const made=ok(await a.post('feedback',{...role,description:'synthetic maintenance task',pageName:'fixture',appVersion:'s06',attachmentIds:[att.id]}));
   const j=ok(await a.post('attachments/'+att.id+'/deletion-requests',role));
   return {...j,attachment:att.id,feedback:made.feedbackId};
  }));
  const read=async j=>(await f.root.query('SELECT d.status,d.attempts,d.completed_at IS NOT NULL AS done, a.content IS NOT NULL AS present FROM pms_app.attachment_deletion_jobs d JOIN pms_app.attachments a ON a.id=d.attachment_id WHERE d.id=$1',[j.jobId])).rows[0];
  const pending={status:'pending',attempts:0,done:false,present:true},done={status:'done',attempts:1,done:true,present:false};
  for(const j of jobs)assert.deepEqual(await read(j),pending);
  const outbox=async s=>(await f.root.query('SELECT id,status,attempts FROM pms_app.outbox WHERE property_id=$1 ORDER BY id',[s.propertyId])).rows;
  ok(await change(actors[0],request(true,0)));
  const before=await Promise.all(f.callers.map(x=>outbox(x.scope)));assert.ok(before[0].length>0);
  await pause(2400);
  for(const j of jobs)assert.deepEqual(await read(j),pending,'old Worker wrote after migration');
  assert.deepEqual(await Promise.all(f.callers.map(x=>outbox(x.scope))),before,'old Worker attempted new-schema events');
  assert.equal((await stale.stop()).code,0);stale=undefined;
  const w=await workerFor(t,f);
  try{
   await until(async()=>((await read(jobs[1])).done&&(await read(jobs[2])).done),'independent stores worker jobs not completed');
   for(const j of jobs.slice(1))assert.deepEqual(await read(j),done);
   // Two additional polling ticks during paused state; no target outbox attempts either.
   await pause(2200);
   assert.deepEqual(await read(jobs[0]),pending);assert.deepEqual(await outbox(f.S),before[0]);
   ok(await change(actors[0],request(false,1)));
   await until(async()=>(await read(jobs[0])).done,'resumed store worker job not completed');
   await pause(1200);for(const j of jobs)assert.deepEqual(await read(j),done);
  }finally{const stopped=await w.stop();assert.equal(stopped.code,0);assert.equal(stopped.signal,null);}
  t.diagnostic('old 0030 Worker made no attempt on 0031; all three real B08 attachment jobs completed once; paused target data unchanged during other-store processing, resumed after explicit admin control; no paused outbox retry attempts');
 }finally{try{if(stale) await stale.stop();}finally{await f.disposeLab();}}
});
