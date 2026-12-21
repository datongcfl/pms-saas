import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { findPropertyCommandResult, runPropertyCommand } from '../../dist/server/packages/storage/src/command.js';
import { consumeNext } from '../../dist/server/packages/storage/src/outbox.js';
import { migrations, nodeProcess } from '../helpers/process.mjs';

test('C04 transactional rollback, replay, scoped delivery and durable bounded retry', async t => {
  const url = new URL(process.env.PMS_C02_TEST_ADMIN_URL);
  assert.equal(url.hostname, '127.0.0.1');
  assert.match(url.pathname, /^\/pms_c0[1234]_[a-z0-9_]+$/);
  assert.equal(url.search + url.hash, '');
  const admin = new pg.Client({connectionString:url.href}); await admin.connect();
  const suffix = process.pid + '_' + Date.now();
  const db = 'pms_c04_' + suffix;
  const names = ['owner','web','worker'].map(n => 'c04_' + n + '_' + suffix);
  const groups = [];
  const created = [];
  const pools = [];
  let root, made = false;
  t.after(async () => {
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
  await admin.query('GRANT pms_worker_runtime TO '+names[2]);
  await admin.query('CREATE DATABASE '+db+' OWNER '+names[0]); made=true;
  function connection(role) {
    const u = new URL(url); u.pathname='/'+db;
    if(role) { u.username=role;u.password='synthetic_c04_fixture'; }
    return u.href;
  }
  root = new pg.Client({connectionString:connection()}); await root.connect();
  const web = new pg.Pool({connectionString:connection(names[1]),max:3});
  const worker = new pg.Pool({connectionString:connection(names[2]),max:3});
  pools.push(web,worker);
  async function upgrade(version) {
    const output = await nodeProcess(migrations,{cwd:process.cwd(),args:['up',version],env:{DATABASE_URL:connection(names[0])}}).exited;
    assert.equal(output.code,0,output.stderr);
  }
  await upgrade('0003');
  assert.equal((await root.query('SELECT max(version) AS version FROM pms_meta.schema_migrations')).rows[0].version,'0003');
  await upgrade('0004');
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
  async function counts() {
    return (await root.query(`SELECT (SELECT count(*)::int FROM pms_app.floors) floors,
       (SELECT count(*)::int FROM pms_app.operations) operations,
       (SELECT count(*)::int FROM pms_app.audit_events) audit,
       (SELECT count(*)::int FROM pms_app.outbox) events`)).rows[0];
  }
  const op=randomUUID();
  function definition(scope) {
    return { name:'fixture.floor',roles:['admin'], async execute(tx,args) {
      const id=randomUUID();
      await tx.query('INSERT INTO pms_app.floors(tenant_id,property_id,id,display_name) VALUES ($1,$2,$3,$4)',[scope.tenantId,scope.propertyId,id,args.code]);
      return {receipt:{id,cents:args.cents},event:{topic:'fixture.floor',subjectId:id}};
    }};
  }
  await root.query(`CREATE FUNCTION public.c04_test_audit_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic audit failure'; END $$;
    CREATE TRIGGER c04_test_audit_failure BEFORE INSERT ON pms_app.audit_events FOR EACH ROW EXECUTE FUNCTION public.c04_test_audit_failure()`);
  await assert.rejects(runPropertyCommand(web,scopeA,definition(scopeA),op,{code:'A',cents:1700}));
  assert.deepEqual(await counts(),{floors:0,operations:0,audit:0,events:0});
  await root.query('DROP TRIGGER c04_test_audit_failure ON pms_app.audit_events');
  assert.equal(await findPropertyCommandResult(web,scopeA,definition(scopeA),op),null);
  const replay = await Promise.all(Array.from({length:8},()=>runPropertyCommand(web,scopeA,definition(scopeA),op,{cents:1000,code:'A'})));
  const [a] = replay;
  assert.ok(replay.every(row=>row.id===a.id));
  await assert.rejects(runPropertyCommand(web,scopeA,definition(scopeA),op,{code:'A',cents:1700}),{code:'OPERATION_CONFLICT'});
  const b = await runPropertyCommand(web,scopeB,definition(scopeB),op,{code:'A',cents:1000});
  assert.notEqual(b.id,a.id);
  assert.deepEqual(await findPropertyCommandResult(web,scopeA,definition(scopeA),op),a);
  assert.deepEqual(await findPropertyCommandResult(web,scopeB,definition(scopeB),op),b);
  assert.deepEqual(await counts(),{floors:2,operations:2,audit:2,events:2});
  const called = [];
  const handlers = new Map([['fixture.floor', async (_tx,job) => {called.push(job.subject_id);} ]]);
  const deliveries=await Promise.all([consumeNext(worker,scopeA,handlers),consumeNext(worker,scopeA,handlers)]);
  assert.deepEqual(deliveries.sort(),['done','idle']);
  assert.deepEqual(called,[a.id]);
  assert.equal((await root.query('SELECT count(*)::int total FROM pms_app.job_receipts')).rows[0].total,1);
  for(let i=1;i<=5;i++) {
    assert.equal(await consumeNext(worker,scopeB,new Map()),i===5?'failed':'retry');
    const row=(await root.query('SELECT attempts,status,last_error,available_at>clock_timestamp() deferred FROM pms_app.outbox WHERE property_id=$1',[scopeB.propertyId])).rows[0];
    assert.deepEqual(row,{attempts:i,status:i===5?'failed':'pending',last_error:'HANDLER_UNAVAILABLE',deferred:true});
    await root.query("UPDATE pms_app.outbox SET available_at=clock_timestamp() WHERE property_id=$1",[scopeB.propertyId]);
  }
  assert.equal(await consumeNext(worker,scopeB,handlers),'idle');
  await root.query('UPDATE pms_identity.property_access SET enabled=false,version=version+1 WHERE property_id=$1',[scopeB.propertyId]);
  await assert.rejects(findPropertyCommandResult(web,scopeB,definition(scopeB),op),{code:'SCOPE_DENIED'});
  assert.deepEqual(await findPropertyCommandResult(web,scopeA,definition(scopeA),op),a);
  assert.deepEqual((await root.query('SELECT attempt FROM pms_app.job_failures ORDER BY attempt')).rows.map(r=>r.attempt),[1,2,3,4,5]);
});

