import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { chromium } from 'playwright';
import { hashPassword } from '../../dist/server/packages/identity/src/secrets.js';

import { api, worker as workerEntry, freePort, migrations, nodeProcess, sandbox } from '../helpers/process.mjs';

test('C07 atomic single-room receipts and original-reference concurrent refunds', {timeout:90000}, async t => {
  const url = new URL(process.env.PMS_C02_TEST_ADMIN_URL);
  assert.equal(url.hostname, '127.0.0.1');
  assert.match(url.pathname, /^\/pms_c0[1234]_[a-z0-9_]+$/);
  assert.equal(url.search + url.hash, '');
  const admin = new pg.Client({connectionString:url.href}); await admin.connect();
  const suffix = process.pid + '_' + Date.now();
  const db = 'pms_c06_' + suffix;
  const names = ['owner','web','auth','worker'].map(n => 'c04_' + n + '_' + suffix);
  const groups = [];
  const created = [];
  const pools = [];
  const beforeDrop = [];
  // Diagnostics only. Do not change the 90s test limit, assertions or API process behavior.
  const watched = [];
  const started=performance.now();
  let marker='fixture';let since=started;let busy=false;
  const phase=(next)=>{marker=next;since=performance.now();console.error('[c07-phase] '+Math.round(since-started)+'ms '+marker);};
  const watchdog=setInterval(async()=>{
    const held=performance.now()-since;if(held<15000||busy)return;
    busy=true;
    const c=new pg.Client({connectionString:url.href,connectionTimeoutMillis:1000,query_timeout:1500});
    try {
      await c.connect();
      const {rows}=await c.query(`SELECT pid,state,wait_event_type,wait_event,pg_blocking_pids(pid) AS blockers
        FROM pg_stat_activity WHERE datname=$1 ORDER BY pid`,[db]);
      console.error('[c07-wait] '+JSON.stringify({phase:marker,phaseMs:Math.round(held),pg:rows,
        processes:watched.map(p=>({pid:p.pid,exit:p.exitCode,signal:p.signalCode,killed:p.killed}))}));
    } catch { console.error('[c07-wait] sample unavailable: '+marker); }
    finally {await c.end().catch(()=>{});busy=false;}
  },5000);
  watchdog.unref();

  let root, made = false;
  t.after(async () => {
    phase('teardown.start');
    try {
    for(const stop of beforeDrop.reverse()) await stop();
    for(const pool of pools) await pool.end();
    if(root) await root.end();
    if(made) await admin.query('DROP DATABASE '+db);
    for(const role of created.reverse()) await admin.query('DROP ROLE '+role);
    for(const group of groups.reverse()) await admin.query('DROP ROLE '+group);
    await admin.end();phase('teardown.done');
    } finally { clearInterval(watchdog); }
  });
  for(const [file,pair] of [
    ['c02',['pms_web_runtime','pms_worker_runtime']],
    ['c03',['pms_identity_runtime','pms_identity_operator']],
  ]) {
    const n = await admin.query('SELECT rolname FROM pg_roles WHERE rolname=ANY($1::text[])',[pair]);
    assert.ok(n.rowCount===0 || n.rowCount===2);
    if(!n.rowCount) {
      await admin.query(await readFile(new URL('../../ops/'+file+'-roles.example.sql',import.meta.url),'utf8'));
      groups.push(...pair);
    }
  }
  for(const role of names) {
    await admin.query("CREATE ROLE "+role+" LOGIN PASSWORD 'synthetic_c04_fixture'");
    created.push(role);
  }
  await admin.query('GRANT pms_web_runtime TO '+names[1]);
  await admin.query('GRANT pms_identity_runtime TO '+names[2]);
  await admin.query('GRANT pms_worker_runtime TO '+names[3]);
  await admin.query('CREATE DATABASE '+db+' OWNER '+names[0]); made=true;
  function connection(role) {
    const u = new URL(url); u.pathname='/'+db;
    if(role) { u.username=role;u.password='synthetic_c04_fixture'; }
    return u.href;
  }
  root = new pg.Client({connectionString:connection()}); await root.connect();
  const web = new pg.Pool({connectionString:connection(names[1]),max:3});
  pools.push(web);
  async function upgrade(version) {
    const output = await nodeProcess(migrations,{cwd:process.cwd(),args:['up',version],env:{DATABASE_URL:connection(names[0])}}).exited;
    assert.equal(output.code,0,output.stderr);
  }
  await upgrade('0005');
  const actorId=randomUUID();
  const scopeA={tenantId:randomUUID(),propertyId:randomUUID(),actorId,authorizationVersion:1,propertyVersion:1};
  const scopeB={...scopeA,tenantId:randomUUID(),propertyId:randomUUID()};
  await root.query("INSERT INTO pms_app.users(id,account_name) VALUES ($1,'synthetic-c04')",[actorId]);
  for(const {tenantId,propertyId} of [scopeA,scopeB]) {
    await root.query("INSERT INTO pms_app.tenants VALUES ($1,'fixture tenant')",[tenantId]);
    await root.query("INSERT INTO pms_app.properties VALUES ($1,$2,'fixture property')",[tenantId,propertyId]);
    await root.query('INSERT INTO pms_app.tenant_memberships(tenant_id,user_id) VALUES ($1,$2)',[tenantId,actorId]);
    await root.query("INSERT INTO pms_app.property_roles VALUES ($1,$2,$3,'admin')",[tenantId,propertyId,actorId]);
    await root.query('INSERT INTO pms_identity.property_access(tenant_id,property_id,user_id) VALUES ($1,$2,$3)',[tenantId,propertyId,actorId]);
  }
  const scopeC={...scopeA,propertyId:randomUUID()};
  const receptionist=randomUUID();
  await root.query("INSERT INTO pms_app.properties VALUES ($1,$2,'same customer second property')",[scopeC.tenantId,scopeC.propertyId]);
  await root.query("INSERT INTO pms_app.property_roles VALUES ($1,$2,$3,'admin')",[scopeC.tenantId,scopeC.propertyId,actorId]);
  await root.query('INSERT INTO pms_identity.property_access(tenant_id,property_id,user_id) VALUES ($1,$2,$3)',[scopeC.tenantId,scopeC.propertyId,actorId]);
  await root.query("INSERT INTO pms_app.users(id,account_name) VALUES ($1,'synthetic-c05-reception')",[receptionist]);
  await root.query('INSERT INTO pms_app.tenant_memberships(tenant_id,user_id) VALUES ($1,$2)',[scopeA.tenantId,receptionist]);
  await root.query("INSERT INTO pms_app.property_roles VALUES ($1,$2,$3,'frontdesk')",[scopeA.tenantId,scopeA.propertyId,receptionist]);
  await root.query('INSERT INTO pms_identity.property_access(tenant_id,property_id,user_id) VALUES ($1,$2,$3)',[scopeA.tenantId,scopeA.propertyId,receptionist]);
  const password='test-c05-fixture-password';
  const digest=await hashPassword(password);
  for(const who of [actorId,receptionist]) await root.query('INSERT INTO pms_identity.credentials(user_id,password_digest) VALUES ($1,$2)',[who,digest]);
  const cwd=await sandbox(t);
  const jobs=[];
  const browser=await chromium.launch({executablePath:process.env.PMS_C01_CHROMIUM_BINARY||undefined});
  const ports=[await freePort(),await freePort()];
  beforeDrop.push(async()=>{phase('teardown.browser');await browser.close();for(const job of jobs) {phase('teardown.api.'+job.child.pid);job.child.kill();await job.exited;}});
  async function open(port, entry=api) {
    const origin='http://127.0.0.1:'+port;
    const job=nodeProcess(entry,{cwd,env:{
      DATABASE_URL:connection(names[1]),PMS_IDENTITY_DATABASE_URL:connection(names[2]),
      PMS_HOST:'127.0.0.1',PMS_PORT:String(port),PMS_ORIGIN:origin,
    }});
    jobs.push(job); watched.push(job.child); await job.waitFor('PMS_API_LISTENING');
    return origin;
  }
  // Keep an authenticated process booted on 0005 across the atomic upgrade.
  const archived=process.env.PMS_C06_ARCHIVED_0005_API;
  const previous=await open(await freePort(),archived ?? api);
  async function client(origin,account,scope) {
    const page=await browser.newPage();await page.goto(origin);
    const call=(path,body,op)=>page.evaluate(async ([path,body,op])=>{
      const result=await fetch('/api/saas/v1'+path,body===null?{}:{
        method:'POST',headers:{'Content-Type':'application/json',...(op?{'Idempotency-Key':op}:{})},body:JSON.stringify(body),
      });
      return {status:result.status,data:result.status===204?null:await result.json()};
    },[path,body??null,op??null]);
    assert.equal((await call('/auth/login',{account,password})).status,204);
    async function select({tenantId,propertyId}) {
      const result=await call('/me/properties/select',{tenantId,propertyId});
      assert.equal(result.status,200);
      return result.data.selectionVersion;
    }
    let selected=await select(scope);let droppedStatus=null;
    return {
      loseNext:()=>page.route('**/check-in',async route=>{try{const response=await route.fetch();droppedStatus=response.status();phase('drop.upstream.'+droppedStatus);}finally{await route.abort();phase('drop.aborted');}},{times:1}),
      droppedStatus:()=>droppedStatus,
      version:()=>selected,
      switch:async scope=>{selected=await select(scope);},
      list:(version=selected)=>call('/me/catalog?selectionVersion='+version),
      write:(action,p={},op=randomUUID())=>call('/me/catalog',{...p,action,selectionVersion:selected,operationId:op}),
      inventory:(endpoint,p,op=randomUUID())=>call('/properties/'+scope.propertyId+'/'+endpoint,
        p===undefined?undefined:{...p,selectionVersion:selected},op),
      getInventory:(endpoint,q={})=>call('/properties/'+scope.propertyId+'/'+endpoint+'?'+new URLSearchParams({
        ...q,selectionVersion:String(selected),
      })),
      call,
    };
  }
  const old=await client(previous,'synthetic-c04',scopeA);
  assert.equal((await fetch(previous+'/api/saas/v1/ready')).status,200);
  await upgrade('0007');
  const origins=await Promise.all(ports.map(port => open(port)));
  const a=await client(origins[0],'synthetic-c04',scopeA);
  const a2=await client(origins[1],'synthetic-c04',scopeA);
  const b=await client(origins[1],'synthetic-c04',scopeB);
  const c=await client(origins[0],'synthetic-c04',scopeC);
  const desk=await client(origins[1],'synthetic-c05-reception',scopeA);
  async function catalog(user,second=false) {
    const f=await user.write('floor.create',{code:'G1',displayName:'Floor one'});
    const r=await user.write('room_type.create',{code:'STD',displayName:'Standard'});
    assert.equal(f.status,200);assert.equal(r.status,200);
    const typeId=r.data.id;
    async function room(roomNo) {
      const w=await user.write('room.create',{roomNo,floorId:f.data.id,roomTypeId:typeId});
      assert.equal(w.status,200);return w.data.id;
    }
    return {typeId,one:await room('101'),...(second?{two:await room('102')}:{ }),room};
  }
  const aa=await catalog(a),bb=await catalog(b),cc=await catalog(c);
  const booking=(roomTypeId,begin,end,add={})=>({roomTypeId,begin,end,kind:'overnight',channel:'FIXTURE',...add});

  await upgrade('0010');
  const origin=await open(await freePort()),origin2=await open(await freePort());
  const clerk=await client(origin,'synthetic-c04',scopeA), other=await client(origin2,'synthetic-c04',scopeB);
  let peer=await client(origin2,'synthetic-c04',scopeA);
  for(const date of ['2027-02-01','2027-02-02'])assert.equal((await clerk.inventory('daily-rates',{roomTypeId:aa.typeId,date,cents:12050,revision:null})).status,200);
  const booked=await clerk.inventory('reservations',booking(aa.typeId,'2027-02-01','2027-02-03',{roomId:aa.one}));
  assert.equal(booked.status,201,JSON.stringify(booked));const id=booked.data.id,endpoint='reservations/'+id;
  const deposit={category:'booking_deposit',cents:10000,method:'cash'};
  const dep=await clerk.inventory(endpoint+'/folio',deposit);assert.equal(dep.status,200,JSON.stringify(dep));
  const initial={roomId:aa.one,revision:1,depositCents:0,roomPaymentCents:14100,quotedCents:24100,depositMethod:null,roomPaymentMethod:'alipay'};
  const op=randomUUID();
  const snap=async()=> (await root.query(`SELECT (SELECT jsonb_agg(to_jsonb(x)) FROM pms_app.folio_entries x) ledger,(SELECT jsonb_agg(to_jsonb(x)) FROM pms_app.reservations x) bookings,(SELECT count(*) FROM pms_app.operations) operations,(SELECT count(*) FROM pms_app.audit_events) audits,(SELECT count(*) FROM pms_app.outbox) events`)).rows[0];
  phase('audit.snapshot');
  const before=await snap();await root.query(`CREATE FUNCTION pms_app.c07_fail() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN RAISE EXCEPTION 'synthetic'; END$$;CREATE TRIGGER c07_fail BEFORE INSERT ON pms_app.audit_events FOR EACH ROW EXECUTE FUNCTION pms_app.c07_fail()`);
  try{phase('audit.http');assert.equal((await clerk.inventory(endpoint+'/check-in',initial,op)).status,503);phase('audit.rollback');assert.deepEqual(await snap(),before);}finally{phase('audit.cleanup');await root.query('DROP TRIGGER c07_fail ON pms_app.audit_events;DROP FUNCTION pms_app.c07_fail()');}
  phase('drop.install');await clerk.loseNext();phase('drop.http');await assert.rejects(clerk.inventory(endpoint+'/check-in',initial,op));assert.equal(clerk.droppedStatus(),200);
  phase('receipt.lookup');
  const recovered=await peer.getInventory('operations/'+op,{command:'folio.check_in'});assert.equal(recovered.data.status,'completed');const checked={status:200,data:recovered.data.result};assert.equal(checked.data.transferredDepositCents,10000);
  // Actual API restart must recover the committed receipt without another write.
  // Test durable recovery after process loss, not graceful HTTP drain.
  phase('restart.crash');const knockedOut=jobs.at(-1);
  knockedOut.child.kill('SIGKILL');await knockedOut.exited;
  phase('restart.listen');await open(Number(new URL(origin2).port));phase('restart.login');peer=await client(origin2,'synthetic-c04',scopeA);phase('restart.receipt');
  assert.deepEqual((await peer.getInventory('operations/'+op,{command:'folio.check_in'})).data,{status:'completed',result:checked.data});
  assert.equal((await peer.inventory(endpoint+'/check-in',{...initial,roomPaymentCents:1},op)).status,409);
  assert.deepEqual((await peer.inventory(endpoint+'/check-in',initial,op)).data,checked.data);assert.equal((await peer.inventory(endpoint+'/check-in',initial)).status,409);
  const get=()=>clerk.getInventory(endpoint+'/folio');
  let rows=(await get()).data.entries;assert.equal(rows.filter(x=>x.transfer_id).length,2);assert.equal(rows.filter(x=>x.category==='stay_deposit').reduce((n,x)=>n+Number(x.cents),0),10000);assert.equal(rows.reduce((n,x)=>n+(x.method?Number(x.cents):0),0),24100);
  assert.equal((await clerk.inventory(endpoint+'/folio',{category:'room_payment',cents:100,method:'company'})).status,422);
  phase('refunds.concurrent');
  const extra=await clerk.inventory(endpoint+'/folio',{category:'stay_deposit',cents:1500,method:'cash'});assert.equal(extra.status,200);
  const refund={category:'stay_deposit',cents:1000,method:'cash',originalId:extra.data.id};
  const concurrent=await Promise.all([clerk.inventory(endpoint+'/folio',refund),peer.inventory(endpoint+'/folio',refund)]);assert.equal(concurrent.filter(x=>x.status===200).length,1,JSON.stringify(concurrent));assert.equal(concurrent.filter(x=>x.status===409).length,1);
  const back=await clerk.inventory(endpoint+'/folio',{...refund,cents:500});assert.equal(back.status,200);
  assert.equal((await other.inventory(endpoint+'/folio',deposit)).status,409);
  rows=(await get()).data.entries;assert.equal(rows.filter(x=>x.category==='stay_deposit').reduce((n,x)=>n+Number(x.cents),0),10000);
  for(const cents of [true,[100],0,-1,1.1,'100',Number.MAX_SAFE_INTEGER+1])assert.equal((await clerk.inventory(endpoint+'/folio',{category:'stay_deposit',cents,method:'cash'})).status,422);
  assert.equal((await peer.getInventory(endpoint)).data.status,'checked_in');
  // Transfer is not a tender receipt: return the original external cash line.
  const transferRow=rows.find(x=>x.transfer_id&&x.category==='stay_deposit');
  assert.equal((await clerk.inventory(endpoint+'/folio',{category:'stay_deposit',cents:500,method:'cash',originalId:transferRow.id})).status,409);
  assert.equal((await clerk.inventory(endpoint+'/folio',{category:'stay_deposit',cents:500,method:'alipay',originalId:dep.data.id})).status,409);
  assert.equal((await clerk.inventory(endpoint+'/folio',{category:'stay_deposit',cents:500,method:'cash',originalId:dep.data.id})).status,200);
  phase('tender.and.precision');
  const directRoom=await aa.room('103');
  const direct=await clerk.inventory('reservations',booking(aa.typeId,'2027-02-01','2027-02-03',{roomId:directRoom}));assert.equal(direct.status,201);
  const directPath='reservations/'+direct.data.id;
  assert.equal((await clerk.inventory(directPath+'/check-in',{roomId:directRoom,revision:1,depositCents:10000,depositMethod:'cash',roomPaymentCents:14100,roomPaymentMethod:'alipay',quotedCents:24100})).status,200);
  const directRows=(await clerk.getInventory(directPath+'/folio')).data.entries;
  assert.deepEqual(directRows.map(x=>[x.category,Number(x.cents),x.method]).sort(),[['room_payment',14100,'alipay'],['stay_deposit',10000,'cash']]);
  const bigRoom=await aa.room('104');const big=await clerk.inventory('reservations',booking(aa.typeId,'2027-02-01','2027-02-03',{roomId:bigRoom}));assert.equal(big.status,201);
  const bigPath='reservations/'+big.data.id;assert.equal((await clerk.inventory(bigPath+'/folio',{category:'booking_deposit',cents:Number.MAX_SAFE_INTEGER,method:'cash'})).status,200);
  assert.equal((await clerk.inventory(bigPath+'/check-in',{roomId:bigRoom,revision:1,depositCents:1,depositMethod:'cash',roomPaymentCents:0,roomPaymentMethod:null,quotedCents:24100})).status,409);
  assert.equal((await clerk.getInventory(bigPath)).data.status,'confirmed');assert.equal((await clerk.getInventory(bigPath+'/folio')).data.entries.length,1);

  // Legitimate historical fixture; no fabricated C08 checkout or closure of an active stay.
  phase('historical.attribution');
  const historicRoom=await aa.room('105'),historicId=randomUUID(),historicEntry=randomUUID();
  await root.query('BEGIN');
  try{
    await root.query("SELECT set_config('pms.reservation_write_version','0008',true),set_config('pms.pricing_write_version','0009',true)");
    await root.query(`INSERT INTO pms_app.reservations(tenant_id,property_id,id,room_type_id,held_room_id,assigned_room_id,begin_at,end_at,blocked_until,kind,channel,status) VALUES($1,$2,$3,$4,$5,$5,'2020-02-01T00:00:00+08','2020-02-03T00:00:00+08','2020-02-03T00:00:00+08','overnight','FIXTURE','checked_out')`,[scopeA.tenantId,scopeA.propertyId,historicId,aa.typeId,historicRoom]);
    await root.query(`INSERT INTO pms_app.folio_entries(tenant_id,property_id,id,reservation_id,room_id,room_type_id,category,cents,method,actor_id) VALUES($1,$2,$3,$4,$5,$6,'room_payment',24100,'cash',$7)`,[scopeA.tenantId,scopeA.propertyId,historicEntry,historicId,historicRoom,aa.typeId,actorId]);
    await root.query('COMMIT');
  }catch(e){await root.query('ROLLBACK');throw e;}
  const historyPath='reservations/'+historicId+'/folio';const historicBefore=(await clerk.getInventory(historyPath)).data;
  await root.query(`UPDATE pms_app.room_types SET display_name='Renamed synthetic type' WHERE (tenant_id,property_id,id)=($1,$2,$3)`,[scopeA.tenantId,scopeA.propertyId,aa.typeId]);
  assert.equal((await clerk.write('room.rename',{roomId:historicRoom,revision:1,roomNo:'old105'})).status,200);
  assert.equal((await clerk.write('room.enabled',{roomId:historicRoom,revision:2,enabled:false})).status,200);
  assert.deepEqual((await clerk.getInventory(historyPath)).data,historicBefore);
  assert.equal(historicBefore.entries[0].room_id,historicRoom);assert.equal(historicBefore.entries[0].room_type_id,aa.typeId);assert.equal(historicBefore.entries[0].cents,'24100');

  for(const date of ['2027-03-01','2027-03-02']) assert.equal((await clerk.inventory('daily-rates',{roomTypeId:aa.typeId,date,cents:12050,revision:null})).status,200);
  async function adjacent(n){
    const roomId=await aa.room(n);
    const ids=[];
    for(const [begin,end] of [['2027-03-01','2027-03-02'],['2027-03-02','2027-03-03']]){
      const made=await clerk.inventory('reservations',booking(aa.typeId,begin,end,{roomId}));
      assert.equal(made.status,201,JSON.stringify(made));
      const path='reservations/'+made.data.id;
      assert.equal((await clerk.inventory(path+'/folio',{category:'booking_deposit',cents:10000,method:'cash'})).status,200);
      ids.push({id:made.data.id,path});
    }
    const params={roomId,revision:1,depositCents:0,depositMethod:null,roomPaymentCents:2050,roomPaymentMethod:'alipay',quotedCents:12050};
    return {roomId,ids,params};
  }
  for(const [n,mode] of [['106','earlier'],['107','later'],['108','race']]){
    const {roomId,ids,params}=await adjacent(n), ops=[randomUUID(),randomUUID()];
    const enter=(i)=>[clerk,peer][i].inventory(ids[i].path+'/check-in',params,ops[i]);
    const order=mode==='later'?[1,0]:[0,1], result=[];
    if(mode==='race')result.push(...await Promise.all([enter(0),enter(1)]));
    else for(const i of order)result[i]=await enter(i);
    assert.deepEqual(result.map(x=>x.status).sort(),[200,409],JSON.stringify(result));
    const i=result.findIndex(x=>x.status===409);
    if(mode!=='race')assert.equal(i,order[1]);
    const old=(await clerk.getInventory(ids[i].path)).data;
    assert.equal(old.status,'confirmed');assert.equal(old.revision,1);
    const deniedRows=(await clerk.getInventory(ids[i].path+'/folio')).data.entries;
    assert.deepEqual(deniedRows.map(e=>[e.category,e.cents,e.method]),[['booking_deposit','10000','cash']]);
    const absent=(await root.query(`SELECT (SELECT count(*)::int FROM pms_app.operations WHERE operation_id=$1) AS ops,(SELECT count(*)::int FROM pms_app.audit_events WHERE operation_id=$1) AS audits,(SELECT count(*)::int FROM pms_app.outbox WHERE subject_id=$2 AND topic='inventory.changed') AS events,(SELECT count(*)::int FROM pms_app.reservations WHERE tenant_id=$3 AND property_id=$4 AND held_room_id=$5 AND status='checked_in') AS physical`,[ops[i],ids[i].id,scopeA.tenantId,scopeA.propertyId,roomId])).rows[0];
    assert.deepEqual(absent,{ops:0,audits:0,events:1,physical:1}); // one prior booking event only
  }
  phase('worker.poll');
  const workerJob=nodeProcess(workerEntry,{cwd,env:{DATABASE_URL:connection(names[3]),PMS_WORKER_PROPERTY_SCOPES:scopeA.tenantId+'/'+scopeA.propertyId}});jobs.push(workerJob);await workerJob.waitFor('PMS_WORKER_READY');
  const deadline=Date.now()+8000;let attempted=false;
  while(Date.now()<deadline){attempted=(await root.query('SELECT EXISTS(SELECT FROM pms_app.outbox WHERE tenant_id=$1 AND property_id=$2 AND attempts>0) AS value',[scopeA.tenantId,scopeA.propertyId])).rows[0].value;if(attempted)break;await new Promise(r=>setTimeout(r,40));}
  assert.equal(attempted,true);assert.equal((await root.query('SELECT count(*)::int count FROM pms_app.job_receipts')).rows[0].count,0);

});
