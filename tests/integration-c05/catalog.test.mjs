import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { chromium } from 'playwright';
import { hashPassword } from '../../dist/server/packages/identity/src/secrets.js';

import { api, freePort, migrations, nodeProcess, sandbox } from '../helpers/process.mjs';

test('C05 isolated catalog commands through 2 real browser origins and PostgreSQL runtimes', async t => {
  const url = new URL(process.env.PMS_C02_TEST_ADMIN_URL);
  assert.equal(url.hostname, '127.0.0.1');
  assert.match(url.pathname, /^\/pms_c0[1234]_[a-z0-9_]+$/);
  assert.equal(url.search + url.hash, '');
  const admin = new pg.Client({connectionString:url.href}); await admin.connect();
  const suffix = process.pid + '_' + Date.now();
  const db = 'pms_c05_' + suffix;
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
  await upgrade('0004');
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
  const oldFloor=randomUUID(), oldType=randomUUID(), oldRoom=randomUUID();
  const k=[scopeA.tenantId,scopeA.propertyId];
  await root.query("INSERT INTO pms_app.floors VALUES ($1,$2,$3,'old floor')",[...k,oldFloor]);
  await root.query("INSERT INTO pms_app.room_types VALUES ($1,$2,$3,'old type')",[...k,oldType]);
  await root.query("INSERT INTO pms_app.rooms VALUES ($1,$2,$3,'099',$4,$5)",[...k,oldRoom,oldFloor,oldType]);
  await upgrade('0005'); await upgrade('0005');
  // Inspect effective role grants without trying a prohibited mutation.
  const fields=await root.query(`SELECT c.column_name,has_column_privilege($1,
      'pms_app.'||c.table_name,c.column_name,'UPDATE') AS allowed
    FROM information_schema.columns c WHERE c.table_schema='pms_app'
    AND c.table_name IN ('floors','room_types','rooms','room_manual_rates')
    AND c.column_name IN ('tenant_id','property_id','id','room_id')`,[names[1]]);
  assert.equal(fields.rowCount,12);
  assert.ok(fields.rows.every(row=>!row.allowed));
  const deletes=await root.query(`SELECT has_table_privilege($1,'pms_app.'||name,'DELETE') AS allowed
    FROM unnest(ARRAY['floors','room_types','rooms','room_manual_rates']) name`,[names[1]]);
  assert.ok(deletes.rows.every(row=>!row.allowed));
  // Fixed synthetic disabled row for read-path coverage only; not occupancy evidence.
  await root.query('UPDATE pms_app.rooms SET enabled=false WHERE id=$1',[oldRoom]);
  const cwd=await sandbox(t);
  const jobs=[];
  const browser=await chromium.launch({executablePath:process.env.PMS_C01_CHROMIUM_BINARY||undefined});
  const ports=[await freePort(),await freePort()];
  beforeDrop.push(async()=>{await browser.close();for(const job of jobs) {job.child.kill();await job.exited;}});
  async function open(port) {
    const origin='http://127.0.0.1:'+port;
    const job=nodeProcess(api,{cwd,env:{
      DATABASE_URL:connection(names[1]),PMS_IDENTITY_DATABASE_URL:connection(names[2]),
      PMS_HOST:'127.0.0.1',PMS_PORT:String(port),PMS_ORIGIN:origin,
    }});
    jobs.push(job);await job.waitFor('PMS_API_LISTENING');
    return origin;
  }
  const origins=await Promise.all(ports.map(open));
  async function client(origin,account,scope) {
    const page=await browser.newPage();await page.goto(origin);
    const call=(path,body)=>page.evaluate(async ([path,body])=>{
      const result=await fetch('/api/saas/v1'+path,body===null?{}:{
        method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),
      });
      return {status:result.status,data:result.status===204?null:await result.json()};
    },[path,body??null]);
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
      call,
    };
  }
  {
    const a=await client(origins[0],'synthetic-c04',scopeA);
    const a2=await client(origins[1],'synthetic-c04',scopeA);
    const b=await client(origins[1],'synthetic-c04',scopeB);
    const c=await client(origins[0],'synthetic-c04',scopeC);
    const denied=await client(origins[0],'synthetic-c05-reception',scopeA);
    assert.equal((await denied.list()).status,403);
    assert.equal((await denied.write('floor.create',{code:'NO',displayName:'Not applicable'})).status,403);
    const old=(await a.list()).data;
    assert.equal(old.rooms[0].id,oldRoom);
    assert.equal(old.rooms[0].room_no,'099');
    assert.equal(old.rooms[0].enabled,false);
    assert.equal(old.floors[0].code,'OLD-'+oldFloor.toUpperCase());
    async function ids(user) {
      const f=await user.write('floor.create',{code:'g1',displayName:'Floor one'});
      const r=await user.write('room_type.create',{code:'std',displayName:'Standard'});
      assert.equal(f.status,200);assert.equal(r.status,200);
      return {floorId:f.data.id,roomTypeId:r.data.id};
    }
    const defs=await ids(a), defsB=await ids(b), defsC=await ids(c);
    assert.equal((await a.write('floor.create',{code:'G1',displayName:'Duplicate'})).status,409);
    assert.equal((await a.write('room.create',{...defsB,roomNo:'bad-ref'})).status,409);
    const run=(user,refs,op=randomUUID())=>user.write('room.create',{...refs,roomNo:'101'},op);
    const contenders=Array.from({length:20},(_,i)=>({actor:i%2?a:a2,op:randomUUID()}));
    const results=await Promise.all(contenders.map(({actor,op})=>run(actor,defs,op)));
    const success=results.findIndex(r=>r.status===200);
    assert.ok(success>=0,JSON.stringify(results));
    assert.equal(results.filter(r=>r.status===200).length,1);
    assert.equal(results.filter(r=>r.status===409).length,19,JSON.stringify(results));
    const {id}=results[success].data;
    assert.deepEqual((await run(contenders[success].actor,defs,contenders[success].op)).data,results[success].data);
    assert.equal((await run(b,defsB)).status,200);
    assert.equal((await run(c,defsC)).status,200);
    assert.equal((await a.write('room.rename',{roomId:id,revision:1,roomNo:'201'})).status,200);
    assert.equal((await a.write('room.maintenance',{roomId:id,revision:2,locked:true})).status,200);
    assert.equal((await a.write('room.manual_rate',{roomId:id,revision:3,cents:'4500'})).status,422);
    assert.equal((await a.write('room.manual_rate',{roomId:id,revision:3,cents:4500})).status,200);
    const disableId=randomUUID();
    const disable=await a.write('room.enabled',{roomId:id,revision:4,enabled:false},disableId);
    assert.equal(disable.status,409);
    assert.equal(disable.data.code,'OCCUPANCY_NOT_VERIFIED');
    assert.equal((await a.write('room.enabled',{roomId:id,revision:4,enabled:false},disableId)).data.code,'OCCUPANCY_NOT_VERIFIED');
    assert.equal((await root.query('SELECT count(*)::int AS n FROM pms_app.operations WHERE operation_id=$1',[disableId])).rows[0].n,0);
    assert.equal((await a.list()).data.rooms.find(row=>row.id===id).revision,4);
    assert.equal((await a.write('room.enabled',{roomId:id,revision:4,enabled:true})).status,200);
    assert.equal((await a.write('room.maintenance',{roomId:id,revision:2,locked:false})).status,409);
    const saved=(await a.list()).data.rooms.find(x=>x.id===id);
    assert.deepEqual(saved,{id,room_no:'201',floor_id:defs.floorId,room_type_id:defs.roomTypeId,
      enabled:true,maintenance_locked:true,manual_rate_cents:4500,revision:5});
    assert.equal((await b.write('room.enabled',{roomId:id,revision:5,enabled:true})).status,409);
    assert.equal((await b.list()).data.rooms.some(x=>x.id===id),false);
    const oldSelection=a.version();
    await a.switch(scopeC);
    assert.equal((await a.list()).data.rooms.some(x=>x.id===id),false);
    assert.equal((await a.list(oldSelection)).status,409);
    const counts=(await root.query(`SELECT (SELECT count(*)::int FROM pms_app.operations) operations,
       (SELECT count(*)::int FROM pms_app.audit_events) audit,(SELECT count(*)::int FROM pms_app.outbox) events`)).rows[0];
    assert.deepEqual(counts,{operations:13,audit:13,events:13});
  }
});
