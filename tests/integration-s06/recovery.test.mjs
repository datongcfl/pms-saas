import assert from 'node:assert/strict';
import test from 'node:test';
import {randomBytes,randomUUID,createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import pg from 'pg';
import {makeFixture,ok,folio,rp} from '../integration-2b1/helpers.mjs';
import {setup} from '../integration-s02/fixture.mjs';
import {openHotelBook,settleHotelBook} from '../integration-s01/hotel-evidence.mjs';
import {gracefulWorker} from '../integration-b02/worker-process.mjs';
import {worker,sandbox} from '../helpers/process.mjs';
import {readIsolatedArchive,restoreIsolatedArchive,recoveryFacts} from '../../dist/server/packages/storage/src/s05-isolated-restore.js';
import {hashPassword} from '../../dist/server/packages/identity/src/secrets.js';
import {clerkPass} from '../integration-s01/platform-fixture.mjs';
import {lab,projection} from './recovery-lab.mjs';
import {allScopeRows} from './maintenance-fixture.mjs';
import {PNG} from '../integration-b08/fixture.mjs';


const elapsed=s=>Math.round(performance.now()-s);
const version=async c=>(await c.query('SELECT max(version) AS v FROM pms_meta.schema_migrations')).rows[0].v;
const cash=(c,id,cents,key)=>c.post(rp(id)+'folio',{category:'room_payment',cents,method:'cash'},key);
const admin={role:'admin'};
async function logicalRestore(t,from,to,oldEntry){
 const f=await makeFixture(t,{transport:'http'});await f.upgrade(from);
 const oldApis=await Promise.all([f.open(oldEntry),f.open(oldEntry)]);
 const oldActors=await Promise.all([f.client(oldApis[0],f.S),f.client(oldApis[0],f.T),f.client(oldApis[1],f.U)]);
 const preBooks=await Promise.all(oldActors.map(actor=>openHotelBook(f,actor)));
 const l=await lab(f);
 try{
  const before=await projection(f.root);assert.ok(before.rows>29,'nonempty migration fixture');
  assert.ok(await l.native('pg_dump',l.db,['--format=custom','--file',l.archive]));
  // Needed to detect incomplete, even structurally parseable, backup transfers.
  const intact=await readFile(l.archive);assert.ok(intact.length>10000);
  const broken=l.archive+'.partial';await writeFile(broken,intact.subarray(0,Math.floor(intact.length/2)),{mode:0o600});
  await f.upgrade(to);assert.equal(await version(f.root),to);
  // Business continues on the upgraded schema. A snapshot from before this point must never be
  // promoted in place or imply that these new receipts were restored from it.
  const liveApis=await Promise.all([f.open(),f.open()]);
  const live=await Promise.all([f.client(liveApis[0],f.T),f.client(liveApis[1],f.U)]);
  const cents=[111,222],ks=[randomUUID(),randomUUID()];
  await Promise.all(live.map(async(c,i)=>ok(await cash(c,preBooks[i+1].id,cents[i],ks[i]))));
  const newPostings=async db=>Number((await db.query("SELECT count(*) AS n FROM pms_app.folio_entries WHERE (reservation_id=$1 AND cents=$2 OR reservation_id=$3 AND cents=$4) AND category='room_payment' AND method='cash'",[preBooks[1].id,cents[0],preBooks[2].id,cents[1]])).rows[0].n);
  assert.equal(await newPostings(f.root),2);
  const after=await projection(f.root);const target=await l.target();
  try{
   assert.equal(await l.native('pg_restore',target.name,['--exit-on-error','--single-transaction',broken]),false);
   assert.equal((await target.client.query("SELECT to_regnamespace('pms_app') IS NULL AS empty")).rows[0].empty,true);
   assert.deepEqual(await projection(f.root),after);
   const start=performance.now();
   assert.ok(await l.native('pg_restore',target.name,['--exit-on-error','--single-transaction',l.archive]));
   assert.equal(await version(target.client),from);assert.deepEqual(await projection(target.client),before);
   assert.deepEqual(await projection(f.root),after);
   assert.equal(await newPostings(target.client),0);assert.equal(await newPostings(f.root),2);
   t.diagnostic('pre-upgrade full logical restore + fixed row reconciliation ms='+elapsed(start)+'; backup bytes='+intact.length+'; verified PMS tables='+before.tables+', rows='+before.rows+'; live database remained at '+to+'; rollback target never served');
  }finally{await target.close();}
 }finally{await l.dispose();}
}
test('S06 pre-upgrade logical restore to a quarantined empty database; broken backup cannot replace the live schema',{timeout:180000},t=>logicalRestore(t,'0029','0030'));
test('S06 current 0030-to-0031 upgrade: quarantined old facts only, corrupt archive rollback, independent new receipts protected',{timeout:180000},async t=>{
 const old=process.env.PMS_S06_0030_API;assert.ok(old,'actual independently compiled 0030 source API required');
 await logicalRestore(t,'0030','0031',old);
});

async function scopedRestore(t,sourceVersion,maintained=false){
 const f=await setup(t,sourceVersion);
 const [a,b,c]=await Promise.all([openHotelBook(f,f.a),openHotelBook(f,f.sibling),openHotelBook(f,f.foreign)]);
 // A distinct reviewer is revoked; do not revoke the cashier who must receive handover.
 const reviewer=randomUUID(),name='synthetic-s06-recovery-reviewer';
 await f.root.query('INSERT INTO pms_app.users(id,account_name) VALUES($1,$2)',[reviewer,name]);
 await f.root.query('INSERT INTO pms_identity.credentials(user_id,password_digest) VALUES($1,$2)',[reviewer,await hashPassword(clerkPass)]);
 await f.root.query('INSERT INTO pms_app.tenant_memberships(tenant_id,user_id) VALUES($1,$2)',[f.S.tenantId,reviewer]);
 await f.root.query("INSERT INTO pms_app.property_roles VALUES($1,$2,$3,'manager')",[f.S.tenantId,f.S.propertyId,reviewer]);
 await f.root.query('INSERT INTO pms_identity.property_access(tenant_id,property_id,user_id) VALUES($1,$2,$3)',[f.S.tenantId,f.S.propertyId,reviewer]);
 const m=await f.client(f.first,f.S,name),g={...admin,userId:reviewer,expectedVersion:0,enabled:true};
 assert.equal(ok(await f.a.post('recovery/grants',g)).status,'active');
 assert.equal(ok(await m.get('recovery/status',{role:'manager'})).authorizationVersion,1);
 let paused,attachment,frozen;
 const maintenance=()=>f.a.get('store-maintenance',admin).then(ok);
 if(maintained){
  const uploaded=await f.desk.post('attachments',{role:'frontdesk',originalName:'synthetic-s06-current-restore.png',mimeType:'image/png',dataBase64:PNG});
  assert.equal(uploaded.status,201);attachment=uploaded.data;
  assert.deepEqual(await maintenance(),{enabled:false,version:0});
  paused=ok(await f.a.post('store-maintenance',{...admin,enabled:true,expectedVersion:0,confirmed:true}));
  assert.deepEqual(paused,{enabled:true,version:1});frozen=await allScopeRows(f.root,f.S);
 }
 const bk=ok(await f.a.post('recovery/backups',{...admin,kind:'exit'}));
 ok(await f.b.post('recovery/backups/'+bk.archiveId+'/verify',{...admin,sha256:bk.sha256}));
 const arc=await readIsolatedArchive(f.root,{...f.S,archiveId:bk.archiveId,sha256:bk.sha256,kind:'exit'});
 assert.equal(ok(await f.b.post('recovery/grants',{...g,expectedVersion:1,enabled:false})).status,'revoked');
 const scopeDenied=async()=>{const r=await m.get('recovery/status',{role:'manager'});assert.equal(r.status,403);assert.ok(!('backups' in r.data));};
 await scopeDenied();
 const l=await lab(f);
 try{const target=await l.target(true);
  try{
   if(maintained){
    assert.equal(await version(f.root),'0031');assert.equal(await version(target.client),'0030','S05 inert target contract unchanged');
    assert.deepEqual(Object.keys(bk.tableCounts).sort(),[...recoveryFacts].sort());assert.equal(recoveryFacts.length,49);
    assert.equal((await target.client.query("SELECT to_regnamespace('pms_maintenance') IS NULL AS absent")).rows[0].absent,true);
    assert.deepEqual(await maintenance(),paused);
   }
   let walked=false;const first=randomUUID(),second=randomUUID();
   await assert.rejects(restoreIsolatedArchive(target.client,arc.archiveText,arc.sha256,async()=>{
    assert.equal((await target.client.query('SELECT count(*)::int AS n FROM pms_s05_restore.properties')).rows[0].n,1);
    const [r1,r2]=await Promise.all([cash(f.sibling,b.id,101,first),cash(f.foreign,c.id,202,second)]);
    ok(r1);ok(r2);walked=true;throw new Error('synthetic interruption before restore commit');
   }),e=>e.message==='synthetic interruption before restore commit');assert.equal(walked,true);
   assert.equal((await target.client.query("SELECT to_regnamespace('pms_s05_restore') IS NULL AS empty")).rows[0].empty,true);
   if(maintained){
    assert.deepEqual(await maintenance(),paused,'failed restore must not resume business');
    const refused=await cash(f.b,a.id,303,randomUUID());
    assert.deepEqual([refused.status,refused.data?.code],[409,'STORE_MAINTENANCE_ACTIVE']);
    assert.deepEqual(await allScopeRows(f.root,f.S),frozen);
   }
   const start=performance.now();
   const res=await restoreIsolatedArchive(target.client,arc.archiveText,arc.sha256);
   assert.deepEqual(res.folioByCategory,{room_payment:'2150',stay_deposit:'10000'});
   assert.deepEqual(res.tableCounts,bk.tableCounts);assert.equal(res.sha256,bk.sha256);
   const ms=elapsed(start);
   for(const table of ['pms_app.operations','pms_app.outbox','pms_identity.credentials','pms_identity.sessions','pms_identity.property_access','pms_recovery.grants']){
    assert.equal((await target.client.query('SELECT count(*)::int AS n FROM '+table)).rows[0].n,0);
   }
   await scopeDenied();
   if(maintained){
    const row=(await target.client.query('SELECT sha256,content FROM pms_s05_restore.attachments WHERE id=$1',[attachment.id])).rows[0];
    assert.equal(row.sha256,createHash('sha256').update(Buffer.from(PNG,'base64')).digest('hex'));
    assert.equal(Buffer.compare(row.content,Buffer.from(PNG,'base64')),0);
    assert.deepEqual(await maintenance(),paused,'successful rehearsal without admin action must not resume');
    assert.deepEqual(await allScopeRows(f.root,f.S),frozen);
   }
   ok(await cash(f.sibling,b.id,101,first));ok(await cash(f.foreign,c.id,202,second));
   assert.equal((await folio(f.sibling,b.id)).filter(x=>Number(x.cents)===101).length,1);
   assert.equal((await folio(f.foreign,c.id)).filter(x=>Number(x.cents)===202).length,1);
   // New authorized export if preceding access changes moved the business point.
   const current=ok(await f.a.post('recovery/backups',{...admin,kind:'exit'}));
   ok(await f.b.post('recovery/backups/'+current.archiveId+'/verify',{...admin,sha256:current.sha256}));
   await readIsolatedArchive(f.root,{...f.S,archiveId:current.archiveId,sha256:current.sha256,kind:'exit'});
   const input={...admin,archiveId:current.archiveId,sha256:current.sha256},key=randomUUID();
   const receipt=ok(await f.a.post('recovery/exit/confirm',input,key));assert.equal(receipt.state,'retention_pending');
   assert.deepEqual(ok(await f.b.post('recovery/exit/confirm',input,key)),receipt);
   assert.equal(ok(await f.foreign.get('recovery/status',admin)).exitState,'none');
   if(maintained){
    assert.deepEqual(await maintenance(),paused);assert.deepEqual(await allScopeRows(f.root,f.S),frozen);
    const resumed=ok(await f.b.post('store-maintenance',{...admin,enabled:false,expectedVersion:1,confirmed:true}));
    assert.deepEqual(resumed,{enabled:false,version:2});
   }
   await settleHotelBook(f,f.a,f.b,a);
   t.diagnostic('source schema='+sourceVersion+'; '+(maintained?'maintained store stays paused on failure and successful rehearsal, explicit admin resumes; 49 unchanged inert facts + attachment bytes; ':'')+'inert retry restore + ledger check ms='+ms+'; two other stores committed exactly 101 and 202 cents during interrupted restore; scoped exit pending and 12050-cent stay closed independently');
  }finally{await target.close();}
 }finally{await l.dispose();}
}
test('S06 A14/A15 scoped restore while other properties post, rollback of interrupted restore, revoked access remains revoked and active stay settles after retention preparation',{timeout:180000},t=>scopedRestore(t,'0030'));
test('S06 current 0031 A14/A15 maintained store export + rollback; only inert 0030 facts, other stores receive funds, pause remains until explicit release',{timeout:180000},t=>scopedRestore(t,'0031',true));

async function rotateWorker(t,schema){
 // On a hosted failure, emit a fixed stage only, never subprocess/SQL diagnostics.
 const check=async(label,fn)=>{try{return await fn();}catch{t.diagnostic('rotation failure schema='+schema+' stage='+label);throw new Error('rotation check failed: '+label);}};
 const f=await check('fixture',()=>makeFixture(t,{transport:'http'}));await check('upgrade',async()=>{await f.upgrade(schema);assert.equal(await version(f.root),schema);});
 const l=await check('lab',()=>lab(f));try{
  const role='test_2a_worker_'+l.db.slice(7);assert.match(role,/^test_2a_worker_[0-9]+_[0-9]+$/);
  const old='synthetic_2a',fresh=randomBytes(32).toString('hex'),cwd=await sandbox(t);
  const connected=async()=>Number((await f.root.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND usename=$1',[role])).rows[0].n);
  const authenticate=async pass=>{const c=new pg.Client({connectionString:l.urlFor(l.db,role,pass).href,connectionTimeoutMillis:3000});try{await c.connect();return (await c.query('SELECT current_user AS u')).rows[0].u;}finally{await c.end().catch(()=>{});}};
  const start=pass=>gracefulWorker(worker,{cwd,env:{DATABASE_URL:l.urlFor(l.db,role,pass).href,PMS_WORKER_PROPERTY_SCOPES:''}});
  // Refuse a trust-authenticated test that could never exercise password revocation.
  await check('reject-wrong',()=>assert.rejects(authenticate(randomBytes(24).toString('hex')),e=>e.code==='28P01'));
  await check('old-login',async()=>assert.equal(await authenticate(old),role));
  const w=start(old);const begin=performance.now();
  try{await check('old-ready',async()=>{await w.waitFor('PMS_WORKER_READY');assert.ok(await connected()>0);});
   // Only this disposable test role. No secrets in argv, TAP, command output or file.
   await check('password-change',async()=>assert.equal(await l.rotateWorker(role,fresh),true));
   await check('reject-old',()=>assert.rejects(authenticate(old),e=>e.code==='28P01'));
   await check('new-login',async()=>assert.equal(await authenticate(fresh),role));
  }finally{await check('old-stop',async()=>{const stopped=await w.stop();assert.ok(![old,fresh].some(secret=>(stopped.stdout+stopped.stderr).includes(secret)));});}
  await check('old-drain',async()=>assert.equal(await connected(),0));
  const w2=start(fresh);try{await check('new-ready',async()=>{await w2.waitFor('PMS_WORKER_READY');assert.ok(await connected()>0);});}
  finally{await check('new-stop',async()=>{const result=await w2.stop();assert.equal(result.code,0);assert.ok(![old,fresh].some(secret=>(result.stdout+result.stderr).includes(secret)));});}
  await check('new-drain',async()=>assert.equal(await connected(),0));t.diagnostic('schema='+schema+'; worker old auth denied on new connection, both workers drained naturally, replacement readiness and final zero sessions verified; rotation rehearsal ms='+elapsed(begin));
 }finally{await l.dispose();}
}
test('S06 rotate the isolated worker DB login, drain old worker, refuse old password and start real replacement worker',{timeout:180000},t=>rotateWorker(t,'0030'));
test('S06 current 0031 worker credential rotation: real drain, old password denied and replacement ready',{timeout:180000},t=>rotateWorker(t,'0031'));
