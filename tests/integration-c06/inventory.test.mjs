import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { chromium } from 'playwright';
import { hashPassword } from '../../dist/server/packages/identity/src/secrets.js';

import { api, freePort, migrations, nodeProcess, sandbox } from '../helpers/process.mjs';

test('C06 continuous inventory, real two-instance last-room contention and authoritative disable', async t => {
  const url = new URL(process.env.PMS_C02_TEST_ADMIN_URL);
  assert.equal(url.hostname, '127.0.0.1');
  assert.match(url.pathname, /^\/pms_c0[1234]_[a-z0-9_]+$/);
  assert.equal(url.search + url.hash, '');
  const admin = new pg.Client({connectionString:url.href}); await admin.connect();
  const suffix = process.pid + '_' + Date.now();
  const db = 'pms_c06_' + suffix;
  const names = ['owner','web','auth'].map(n => 'c04_' + n + '_' + suffix);
  const groups = [];
  const created = [];
  const pools = [];
  const beforeDrop = [];
  let root, made = false;
  t.after(async () => {
    for(const stop of beforeDrop.reverse()) await stop();
    for(const pool of pools) await pool.end();
    if(root) await root.end();
    if(made) await admin.query('DROP DATABASE '+db);
    for(const role of created.reverse()) await admin.query('DROP ROLE '+role);
    for(const group of groups.reverse()) await admin.query('DROP ROLE '+group);
    await admin.end();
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
  beforeDrop.push(async()=>{await browser.close();for(const job of jobs) {job.child.kill();await job.exited;}});
  async function open(port, entry=api) {
    const origin='http://127.0.0.1:'+port;
    const job=nodeProcess(entry,{cwd,env:{
      DATABASE_URL:connection(names[1]),PMS_IDENTITY_DATABASE_URL:connection(names[2]),
      PMS_HOST:'127.0.0.1',PMS_PORT:String(port),PMS_ORIGIN:origin,
    }});
    jobs.push(job);await job.waitFor('PMS_API_LISTENING');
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
    let selected=await select(scope);
    return {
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
  const last=booking(aa.typeId,'2032-04-10','2032-04-12');
  const contenders=Array.from({length:20},(_,i)=>({user:i%2?a:a2,op:randomUUID()}));
  const results=await Promise.all(contenders.map(({user,op})=>user.inventory('reservations',last,op)));
  assert.equal(results.filter(r=>r.status===201).length,1,JSON.stringify(results));
  assert.equal(results.filter(r=>r.status===409).length,19,JSON.stringify(results));
  const winner=results.findIndex(r=>r.status===201), held=results[winner].data;
  assert.equal(held.assignedRoomId,null);
  assert.deepEqual((await contenders[winner].user.inventory('reservations',last,contenders[winner].op)).data,held);
  const snapshot=async()=> (await root.query(`SELECT
    (SELECT jsonb_build_array(revision,maintenance_locked,enabled) FROM pms_app.rooms WHERE id=$1) room,
    (SELECT count(*) FROM pms_app.operations) operations,
    (SELECT count(*) FROM pms_app.audit_events) audit,
    (SELECT count(*) FROM pms_app.outbox) events`,[aa.one])).rows[0];
  const before=await snapshot();
  assert.equal((await fetch(previous+'/api/saas/v1/ready')).status,503);
  const staleId=randomUUID();
  for (let attempt=0;attempt<2;attempt++) {
    const stopped=await old.write('room.maintenance',{roomId:aa.one,revision:1,locked:true},staleId);
    assert.equal(stopped.status,503);
    assert.equal(stopped.data.code,archived ? 'IDENTITY_NOT_READY' : 'DATABASE_WRITE_VERSION_MISMATCH');
    assert.deepEqual(await snapshot(),before);
  }
  assert.equal((await a.write('room.maintenance',{roomId:aa.one,revision:1,locked:true})).data.code,'ROOM_HAS_OCCUPANCY');
  assert.deepEqual(await snapshot(),before);
  const heldView=(await a.getInventory('reservations/'+held.id)).data;
  assert.equal(heldView.assigned_room_id,null);
  assert.equal(Object.hasOwn(heldView,'held_room_id'),false);
  assert.equal((await b.getInventory('reservations/'+held.id)).status,404);
  assert.equal((await desk.getInventory('availability',last)).data.available,0);
  assert.equal((await b.inventory('reservations',booking(bb.typeId,'2032-04-10','2032-04-12',{channelOrderNo:'OTA 01 '}))).status,201);
  assert.equal((await c.inventory('reservations',booking(cc.typeId,'2032-04-10','2032-04-12',{channelOrderNo:'OTA 01 '}))).status,201);
  assert.equal((await c.inventory('reservations',booking(cc.typeId,'2032-04-12','2032-04-13',{channelOrderNo:'OTA 01 '}))).status,409);
  assert.equal((await b.getInventory('reservations')).data.reservations[0].channel_order_no,'OTA 01 ');
  assert.equal((await a.write('room.enabled',{roomId:aa.one,revision:1,enabled:false})).data.code,'ROOM_HAS_OCCUPANCY');
  const two=await aa.room('102');
  assert.equal((await a.inventory('reservations/'+held.id+'/assign',{roomId:aa.one,revision:1})).status,200);
  assert.equal((await desk.inventory('reservations/'+held.id+'/assign',{roomId:two,revision:2})).status,200);
  assert.equal((await a.getInventory('reservations/'+held.id)).data.assigned_room_id,two);
  // Whole-stay continuity: available 101 on night two only, 102 on night one only.
  assert.equal((await a.inventory('reservations',booking(aa.typeId,'2032-05-10','2032-05-11',{roomId:aa.one}))).status,201);
  assert.equal((await a.inventory('reservations',booking(aa.typeId,'2032-05-11','2032-05-12',{roomId:two}))).status,201);
  assert.equal((await a.getInventory('availability',booking(aa.typeId,'2032-05-10','2032-05-11'))).data.available,1);
  assert.equal((await a.getInventory('availability',booking(aa.typeId,'2032-05-11','2032-05-12'))).data.available,1);
  assert.equal((await a.inventory('reservations',booking(aa.typeId,'2032-05-10','2032-05-12'))).status,409);

  assert.equal((await a.inventory('maintenance',{roomId:aa.one,begin:'2032-06-10T00:00',end:'2032-06-11T00:00'})).status,201);
  assert.equal((await desk.inventory('maintenance',{roomId:aa.one,begin:'2032-06-11T00:00',end:'2032-06-12T00:00'})).status,403);
  assert.equal((await desk.inventory('reservations',booking(aa.typeId,'2032-06-10','2032-06-11',{roomId:aa.one}))).status,409);
  assert.equal((await desk.inventory('reservations',booking(aa.typeId,'2032-06-11','2032-06-12',{roomId:aa.one}))).status,201);
  const hourly=(begin,end)=>({roomTypeId:aa.typeId,roomId:aa.one,kind:'hourly',channel:'FIXTURE',begin,end});
  assert.equal((await desk.inventory('reservations',hourly('2032-07-10T23:30','2032-07-11T00:30'))).status,201);
  assert.equal((await desk.inventory('reservations',hourly('2032-07-11T00:59','2032-07-11T01:30'))).status,409);
  assert.equal((await desk.inventory('reservations',hourly('2032-07-11T01:00','2032-07-11T02:00'))).status,201);

  const vacant=await aa.room('103');
  const inRace=await desk.inventory('reservations',booking(aa.typeId,'2032-08-10','2032-08-11',{roomId:aa.one}));
  assert.equal(inRace.status,201);
  const [assignment,disabled]=await Promise.all([
    a2.inventory('reservations/'+inRace.data.id+'/assign',{roomId:vacant,revision:1}),
    a.write('room.enabled',{roomId:vacant,revision:1,enabled:false}),
  ]);
  assert.deepEqual([assignment.status,disabled.status].sort(),[200,409]);
  if(assignment.status===200) assert.equal(disabled.data.code,'ROOM_HAS_OCCUPANCY');
  const after=(await a.list()).data.rooms.find(r=>r.id===vacant);
  assert.equal(after.enabled,assignment.status===200);
  const maintenanceRoom=await aa.room('105');
  assert.equal((await a.write('room.maintenance',{roomId:maintenanceRoom,revision:1,locked:true})).status,200);
  const freeRoom=await aa.room('104');
  assert.equal((await a.write('room.enabled',{roomId:freeRoom,revision:1,enabled:false})).status,200);
  assert.equal((await a.list()).data.rooms.find(r=>r.id===freeRoom).enabled,false);
  assert.equal((await desk.inventory('reservations',booking(aa.typeId,'2032-08-12','2032-08-13',{roomId:freeRoom}))).status,409);
  // Upgrade the same fixture: existing data keeps confirmed/soft semantics.
  const emptyAcrossUpgrade=await aa.room('106');
  await upgrade('0008');
  const afterOrigin=await open(await freePort());
  const v11=await client(afterOrigin,'synthetic-c04',scopeA);
  const migrated=await v11.getInventory('reservations/'+held.id);
  assert.equal(migrated.data.status,'confirmed');
  assert.equal(migrated.data.room_locked,false);
  assert.equal(migrated.data.assigned_room_id,two);
  const dnm=await v11.inventory('reservations',booking(aa.typeId,'2032-10-08','2032-10-09',{roomId:aa.one,roomLocked:true}));
  assert.equal(dnm.status,201);
  const dnmPath='reservations/'+dnm.data.id;
  assert.equal((await v11.getInventory(dnmPath)).data.room_locked,true);
  assert.equal((await v11.inventory(dnmPath+'/assign',{roomId:two,revision:1,roomLocked:false})).status,409);
  assert.equal((await v11.getInventory(dnmPath)).data.assigned_room_id,aa.one);
  assert.equal((await v11.inventory(dnmPath+'/assign',{roomId:aa.one,revision:1,roomLocked:false})).status,200);
  assert.equal((await v11.inventory(dnmPath+'/assign',{roomId:two,revision:2})).status,200);
  assert.equal((await v11.inventory('reservations',booking(aa.typeId,'2032-10-09','2032-10-10',{roomLocked:true}))).status,422);
  assert.equal((await v11.inventory('reservations',booking(aa.typeId,'2032-10-09','2032-10-10',{roomId:aa.one,roomLocked:'false'}))).status,422);
  const historical=await v11.inventory('reservations',booking(aa.typeId,'2032-10-09','2032-10-10',{roomId:two,roomLocked:true}));
  assert.equal(historical.status,201);
  const contig=booking(aa.typeId,'2032-10-08','2032-10-10');
  assert.equal((await v11.getInventory('availability',contig)).data.rooms.some(r=>r.id===two),false);
  assert.equal((await v11.inventory('maintenance',{roomId:two,begin:'2032-10-09T00:00',end:'2032-10-10T00:00'})).status,409);
  assert.equal((await v11.inventory('maintenance',{roomId:two,begin:'2032-10-10T00:00',end:'2032-10-11T00:00'})).status,201);

  // SQL compares instants, including fractional seconds and equivalent offsets.
  const {rows:[windows]}=await root.query(`SELECT
    pms_app.reservation_blocks('confirmed','2032-10-08T16:00:00.000Z','2032-10-09T16:00:00.001Z','2032-10-10T00:00:00.001+08:00','2032-10-11T00:00:00+08:00') adjacent,
    pms_app.reservation_blocks('confirmed','2032-10-08T16:00:00.000Z','2032-10-09T16:00:00.001Z','2032-10-10T00:00:00.000+08:00','2032-10-11T00:00:00+08:00') overlap,
    pms_app.reservation_blocks('checked_in','2032-10-08T16:00:00.000Z','2032-10-09T16:00:00.000Z','2032-10-10T00:00:00+08:00',NULL) still_in_house,
    pms_app.reservation_blocks('cancelled','2032-10-08T16:00:00.000Z','2032-10-09T16:00:00.000Z','2032-10-08T16:00:00.000Z',NULL) released`);
  assert.deepEqual(windows,{adjacent:false,overlap:true,still_in_house:true,released:false});
  const afterUpgrade=await snapshot();
  assert.equal((await a.write('room.maintenance',{roomId:emptyAcrossUpgrade,revision:1,locked:true})).status,503);
  assert.deepEqual(await snapshot(),afterUpgrade);
  assert.equal((await v11.list()).data.rooms.find(r=>r.id===emptyAcrossUpgrade).maintenance_locked,false);

  // Corrected 0008 only: ordinary, otherwise nonconflicting 0007 writes must be refused.
  const mutationSnapshot=async()=>({
    ...(await snapshot()),
    ...(await root.query(`SELECT
      (SELECT count(*) FROM pms_app.reservations) reservations,
      (SELECT count(*) FROM pms_app.room_maintenance_periods) timed_maintenance,
      (SELECT jsonb_build_array(revision,assigned_room_id,held_room_id)
       FROM pms_app.reservations WHERE id=$1) assignment`,[dnm.data.id])).rows[0],
  });
  const staleBefore=await mutationSnapshot();
  for(const [endpoint,input] of [
    ['reservations',booking(aa.typeId,'2032-10-11','2032-10-12',{roomId:emptyAcrossUpgrade})],
    [dnmPath+'/assign',{roomId:emptyAcrossUpgrade,revision:3}],
    ['maintenance',{roomId:emptyAcrossUpgrade,begin:'2032-10-12T00:00',end:'2032-10-13T00:00'}],
  ]) {
    const response=await a.inventory(endpoint,input);
    assert.equal(response.status,503,JSON.stringify(response));
    assert.equal(response.data.code,'DATABASE_WRITE_VERSION_MISMATCH');
    assert.deepEqual(await mutationSnapshot(),staleBefore);
  }

  // New process still performs all four valid transitions and refuses occupied rooms.
  for(const [action,args] of [
    ['room.enabled',{revision:1,enabled:false}],
    ['room.enabled',{revision:2,enabled:true}],
    ['room.maintenance',{revision:3,locked:true}],
    ['room.maintenance',{revision:4,locked:false}],
  ]) {
    const result=await v11.write(action,{roomId:emptyAcrossUpgrade,...args});
    assert.equal(result.status,200,JSON.stringify(result));
    assert.equal(result.data.revision,args.revision+1);
    const row=(await v11.list()).data.rooms.find(r=>r.id===emptyAcrossUpgrade);
    assert.equal(row.revision,args.revision+1);
    assert.equal(row.enabled,args.enabled??true);
    assert.equal(row.maintenance_locked,args.locked??false);
  }
  const occupiedRoom=(await v11.list()).data.rooms.find(r=>r.id===two);
  const v11Other=await client(afterOrigin,'synthetic-c04',scopeB);
  const occupiedBefore=await mutationSnapshot();
  for(const [action,args] of [['room.enabled',{enabled:false}],['room.maintenance',{locked:true}]]) {
    const response=await v11.write(action,{roomId:two,revision:occupiedRoom.revision,...args});
    assert.equal(response.status,409);
    assert.equal(response.data.code,'ROOM_HAS_OCCUPANCY');
  }
  const cross=await v11Other.write('room.enabled',{roomId:two,revision:occupiedRoom.revision,enabled:false});
  assert.ok([404,409].includes(cross.status),JSON.stringify(cross));
  assert.deepEqual(await mutationSnapshot(),occupiedBefore);
  assert.deepEqual((await v11.list()).data.rooms.find(r=>r.id===two),occupiedRoom);

  // 0009 is additive; exercise it only after preserving all 0008 regressions.
  await upgrade('0009');
  const pricingOrigin=await open(await freePort());
  const pricing=await client(pricingOrigin,'synthetic-c04',scopeA);
  const pricingDesk=await client(pricingOrigin,'synthetic-c05-reception',scopeA);
  const pricingOther=await client(pricingOrigin,'synthetic-c04',scopeB);
  const legacyPrice=await pricing.getInventory(dnmPath+'/nightly-prices');
  assert.deepEqual(legacyPrice.data,{status:'not_captured'});
  const addRate=(date,cents,revision=null)=>({roomTypeId:aa.typeId,date,cents,revision});
  assert.equal((await pricingDesk.inventory('daily-rates',addRate('2027-01-08',12050))).status,403);
  assert.equal((await pricing.inventory('daily-rates',addRate('2027-01-08',12050))).status,200);
  assert.equal((await pricing.inventory('daily-rates',addRate('2027-01-09',16050))).status,200);
  assert.equal((await pricing.inventory('daily-rates',addRate('2027-01-10',0))).status,200);

  const pricedState=async()=>[await mutationSnapshot(),(await root.query('SELECT count(*) FROM pms_app.reservation_nightly_prices')).rows[0]];
  const missingBefore=await pricedState();
  const missing=booking(aa.typeId,'2027-01-11','2027-01-12',{roomId:aa.one});
  const refused=await pricingDesk.inventory('reservations',missing);
  assert.equal(refused.status,409);assert.equal(refused.data.code,'RATE_NOT_CONFIGURED');
  assert.equal((await v11.inventory('reservations',missing)).status,503);
  assert.deepEqual(await pricedState(),missingBefore);
  const zero=await pricingDesk.inventory('reservations',booking(aa.typeId,'2027-01-10','2027-01-11',{roomId:aa.one}));
  assert.equal(zero.status,201,JSON.stringify(zero));assert.equal(zero.data.priceTotalCents,0);

  const weekend=booking(aa.typeId,'2027-01-08','2027-01-10',{roomId:aa.one});
  const idempotency=randomUUID();
  const first=await pricingDesk.inventory('reservations',weekend,idempotency);
  assert.equal(first.status,201,JSON.stringify(first));assert.equal(first.data.priceTotalCents,28100);
  const path='reservations/'+first.data.id+'/nightly-prices';
  const snapshotPrice=(await pricingDesk.getInventory(path)).data;
  assert.deepEqual(snapshotPrice.nights.map(n=>[n.date,n.cents,n.revision]),
    [['2027-01-08',12050,1],['2027-01-09',16050,1]]);
  assert.equal((await pricingOther.getInventory(path)).status,404);
  assert.equal((await pricing.inventory('daily-rates',addRate('2027-01-08',50000,1))).data.revision,2);
  const stale=await pricing.inventory('daily-rates',addRate('2027-01-08',1,1));
  assert.equal(stale.status,409);assert.equal(stale.data.code,'RATE_VERSION_CONFLICT');
  const replayBefore=await pricedState();
  assert.deepEqual((await pricingDesk.inventory('reservations',weekend,idempotency)).data,first.data);
  assert.deepEqual(await pricedState(),replayBefore);
  assert.deepEqual((await pricingDesk.getInventory(path)).data,snapshotPrice);
  const next=await pricingDesk.inventory('reservations',{...weekend,roomId:two});
  assert.equal(next.status,201,JSON.stringify(next));assert.equal(next.data.priceTotalCents,66050);

  assert.equal((await pricing.inventory('daily-rates',addRate('2027-01-12',9000))).status,200);
  const faultBooking=booking(aa.typeId,'2027-01-12','2027-01-13',{roomId:aa.one});
  const faultId=randomUUID(), faultBefore=await pricedState();
  await root.query(`CREATE FUNCTION pms_app.test_priced_event_failure() RETURNS trigger
  LANGUAGE plpgsql AS $$BEGIN RAISE EXCEPTION 'synthetic event write failure'; END$$;
  CREATE TRIGGER test_priced_event_failure BEFORE INSERT ON pms_app.outbox
  FOR EACH ROW EXECUTE FUNCTION pms_app.test_priced_event_failure()`);
  try {
    assert.ok((await pricingDesk.inventory('reservations',faultBooking,faultId)).status>=500);
    assert.deepEqual(await pricedState(),faultBefore);
  } finally {
    await root.query('DROP TRIGGER test_priced_event_failure ON pms_app.outbox; DROP FUNCTION pms_app.test_priced_event_failure()');
  }
  assert.equal((await pricingDesk.inventory('reservations',faultBooking,faultId)).status,201);

  // Two real API instances. A fixture lock pauses the first command at its outbox,
  // after its normal rate/night lock is held, but before COMMIT.
  const pricingPeer=await client(await open(await freePort()),'synthetic-c04',scopeA);
  async function inCommitOrder(first,second) {
    await root.query(`CREATE FUNCTION pms_app.test_pricing_pause() RETURNS trigger
      LANGUAGE plpgsql AS $$BEGIN PERFORM pg_advisory_xact_lock(826900009); RETURN NEW; END$$;
      CREATE TRIGGER test_pricing_pause BEFORE INSERT ON pms_app.outbox
      FOR EACH ROW EXECUTE FUNCTION pms_app.test_pricing_pause()`);
    await root.query('SELECT pg_advisory_lock(826900009)');
    let a,b;
    async function waiting(needle) {
      const deadline=Date.now()+5000;
      while(Date.now()<deadline) {
        const r=await root.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event='advisory' AND query LIKE $1",['%'+needle+'%']);
        if(r.rowCount)return;
        await new Promise(resolve=>setTimeout(resolve,15));
      }
      assert.fail('expected blocked query: '+needle);
    }
    try {
      a=first();
      await waiting('INSERT INTO pms_app.outbox');
      b=second();
      await waiting('pg_advisory_xact_lock($1');
    } finally {
      await root.query('SELECT pg_advisory_unlock(826900009)');
      await Promise.allSettled([a,b]);
      await root.query('DROP TRIGGER test_pricing_pause ON pms_app.outbox; DROP FUNCTION pms_app.test_pricing_pause()');
    }
    return Promise.all([a,b]);
  }
  for(const [date,end,editFirst] of [['2027-01-13','2027-01-14',true],['2027-01-14','2027-01-15',false]]) {
    assert.equal((await pricing.inventory('daily-rates',addRate(date,11000))).status,200);
    const payload=booking(aa.typeId,date,end,{roomId:aa.one});
    const edit=()=>pricing.inventory('daily-rates',addRate(date,19000,1));
    const buy=()=>pricingPeer.inventory('reservations',payload);
    const results=await inCommitOrder(editFirst?edit:buy,editFirst?buy:edit);
    const [edited,bought]=editFirst?results:results.reverse();
    assert.equal(edited.data.revision,2);assert.equal(bought.status,201,JSON.stringify(bought));
    const read=(await pricing.getInventory('reservations/'+bought.data.id+'/nightly-prices')).data;
    assert.deepEqual(read.nights.map(n=>[n.cents,n.revision]),[editFirst?[19000,2]:[11000,1]]);
  }
  assert.deepEqual((await pricingDesk.getInventory(path)).data,snapshotPrice);
  const {rows:stored}=await root.query(`
    SELECT to_char(stay_date,'YYYY-MM-DD') AS date,cents::text
    FROM pms_app.room_type_daily_rates WHERE tenant_id=$1 AND property_id=$2 AND room_type_id=$3
    AND stay_date IN ('2027-01-10','2027-01-11') ORDER BY stay_date`,[scopeA.tenantId,scopeA.propertyId,aa.typeId]);
  assert.deepEqual(stored,[{date:'2027-01-10',cents:'0'}]);
  // SQL revision constraint is exercised by the synthetic schema owner, with no lasting mutation.
  await assert.rejects(root.query(`UPDATE pms_app.room_type_daily_rates SET revision=revision+2
    WHERE tenant_id=$1 AND property_id=$2 AND room_type_id=$3 AND stay_date='2027-01-13'`,
    [scopeA.tenantId,scopeA.propertyId,aa.typeId]),{code:'23514',message:'RATE_REVISION_NOT_NEXT'});
  assert.equal((await pricing.inventory('daily-rates',addRate('2027-01-13',20000,2))).data.revision,3);
  assert.equal((await pricing.inventory('daily-rates',addRate('2027-01-15',9000))).status,200);
  const snapBooking=booking(aa.typeId,'2027-01-15','2027-01-16',{roomId:aa.one});
  const snapOp=randomUUID(), snapBefore=await pricedState();
  await root.query(`CREATE FUNCTION pms_app.test_snapshot_failure() RETURNS trigger
    LANGUAGE plpgsql AS $$BEGIN RAISE EXCEPTION 'synthetic snapshot write failure'; END$$;
    CREATE TRIGGER test_snapshot_failure BEFORE INSERT ON pms_app.reservation_nightly_prices
    FOR EACH ROW EXECUTE FUNCTION pms_app.test_snapshot_failure()`);
  try {
    assert.ok((await pricingDesk.inventory('reservations',snapBooking,snapOp)).status>=500);
    assert.deepEqual(await pricedState(),snapBefore);
  } finally {
    await root.query('DROP TRIGGER test_snapshot_failure ON pms_app.reservation_nightly_prices; DROP FUNCTION pms_app.test_snapshot_failure()');
  }
  assert.equal((await pricingDesk.inventory('reservations',snapBooking,snapOp)).data.priceTotalCents,9000);

});
