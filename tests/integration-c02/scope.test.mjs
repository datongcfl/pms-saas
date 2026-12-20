import assert from 'node:assert/strict';
import test from 'node:test';
import pg from 'pg';
import { readFile } from 'node:fs/promises';

import { withEmployeeScope, withWorkerScope } from '../../dist/server/packages/storage/src/scope.js';
import { databaseReady } from '../../dist/server/packages/storage/src/postgres.js';
import { api, worker, migrations, sandbox, freePort, assertNoLocalFiles, nodeProcess } from '../helpers/process.mjs';

const uid = n => '00000000-0000-0000-0000-' + String(n).padStart(12, '0');
const A = { tenantId: uid(1), propertyId: uid(11), actorId: uid(20), authorizationVersion: 7 };
const A2 = { ...A, propertyId: uid(12) };
const B = { tenantId: uid(2), propertyId: uid(11), actorId: uid(21), authorizationVersion: 9 };

function syntheticAdminUrl() {
  const url = new URL(process.env.PMS_C02_TEST_ADMIN_URL);
  if (!['postgres:', 'postgresql:'].includes(url.protocol)
    || !['localhost', '127.0.0.1'].includes(url.hostname)
    || !/^\/pms_c0[12]_[a-z0-9_]+$/.test(url.pathname) || url.search || url.hash) {
    throw new Error('C02 requires a dedicated local synthetic PostgreSQL fixture');
  }
  return url;
}

async function fixture(t) {
  const rootUrl = syntheticAdminUrl();
  const root = new pg.Client({ connectionString: rootUrl.toString() });
  await root.connect();
  const suffix = process.pid + '_' + Date.now();
  const database = 'pms_c02_' + suffix;
  const owner = 'c02_owner_' + suffix;
  const web = 'c02_web_' + suffix;
  const worker = 'c02_worker_' + suffix;
  const password = 'synthetic_c02_only';
  const createdRoles = [];
  const createdGroups = [];
  const pools = [];
  let seed = null;
  let created = false;
  t.after(async () => {
    for (const pool of pools) await pool.end();
    if (seed) await seed.end();
    if (created) await root.query('DROP DATABASE ' + database);
    for (const name of createdRoles.reverse()) await root.query('DROP ROLE ' + name);
    for (const group of createdGroups.reverse()) await root.query('DROP ROLE ' + group);
    await root.end();
  });
  const groups = await root.query("SELECT rolname FROM pg_roles WHERE rolname IN ('pms_web_runtime', 'pms_worker_runtime')");
  assert.ok(groups.rowCount === 0 || groups.rowCount === 2, 'fixture groups must be absent or fully provisioned');
  if (groups.rowCount === 0) {
    await root.query(await readFile(new URL('../../ops/c02-roles.example.sql', import.meta.url), 'utf8'));
    createdGroups.push('pms_web_runtime', 'pms_worker_runtime');
  }
  for (const name of [owner, web, worker]) {
    await root.query("CREATE ROLE " + name + " LOGIN NOSUPERUSER INHERIT NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '" + password + "'");
    createdRoles.push(name);
  }
  await root.query('GRANT pms_web_runtime TO ' + web);
  await root.query('GRANT pms_worker_runtime TO ' + worker);
  await root.query('CREATE DATABASE ' + database + ' OWNER ' + owner);
  created = true;
  const target = (account, secret) => {
    const url = new URL(rootUrl);
    url.pathname = '/' + database;
    url.username = account;
    url.password = secret;
    return url.toString();
  };
  const ownerUrl = target(owner, password);
  const webUrl = target(web, password);
  const workerUrl = target(worker, password);
  const webPool = new pg.Pool({ connectionString: webUrl, max: 1 });
  const workerPool = new pg.Pool({ connectionString: workerUrl, max: 1 });
  pools.push(webPool, workerPool);
  const adminUrl = new URL(rootUrl);
  adminUrl.pathname = '/' + database;
  seed = new pg.Client({ connectionString: adminUrl.toString() });
  await seed.connect();
  return { ownerUrl, webUrl, workerUrl, webPool, workerPool, seed };
}

async function seedRows(db) {
  await db.query("INSERT INTO pms_app.tenants VALUES ($1, '甲'), ($2, '乙')", [A.tenantId, B.tenantId]);
  await db.query("INSERT INTO pms_app.users (id, account_name) VALUES ($1, 'demo-a'), ($2, 'demo-b')", [A.actorId, B.actorId]);
  await db.query(
    'INSERT INTO pms_app.tenant_memberships (tenant_id,user_id,authorization_version) VALUES ($1,$2,7),($3,$4,9)',
    [A.tenantId, A.actorId, B.tenantId, B.actorId],
  );
  for (const [i, s, role] of [[1, A, 'admin'], [2, A2, 'frontdesk'], [3, B, 'admin']]) {
    const scope = [s.tenantId, s.propertyId];
    await db.query('INSERT INTO pms_app.properties VALUES ($1,$2,$3)', [...scope, '合成门店 ' + i]);
    await db.query('INSERT INTO pms_app.property_roles VALUES ($1,$2,$3,$4)', [...scope, s.actorId, role]);
    await db.query("INSERT INTO pms_app.floors VALUES ($1,$2,$3,'一层')", [...scope, uid(30 + i)]);
    await db.query("INSERT INTO pms_app.room_types VALUES ($1,$2,$3,'单床')", [...scope, uid(40 + i)]);
    await db.query("INSERT INTO pms_app.rooms VALUES ($1,$2,$3,'101',$4,$5)", [...scope, uid(50 + i), uid(30 + i), uid(40 + i)]);
  }
}

const pid = async connection => (await connection.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
const roomRows = async connection => (await connection.query('SELECT id, room_no FROM pms_app.rooms ORDER BY id')).rows;
const unscoped = async (pool, previous) => {
  assert.deepEqual(await roomRows(pool), []);
  assert.equal(await pid(pool), previous, 'the same physical PG connection has no residual scope');
};

test('C02 migration, roles, same-connection isolation and real startup', { timeout: 45000 }, async t => {
  const cwd = await sandbox(t);
  const { ownerUrl, webUrl, workerUrl, webPool, workerPool, seed } = await fixture(t);
  const run = (url, path, args = [], env = {}) => nodeProcess(path, { cwd, args, env: { DATABASE_URL: url, PMS_C02_VERIFY_BOOTSTRAP: '1', ...env } });

  await t.test('upgrade C01 without business seeds; runtime cannot migrate or own the scoped catalogue', async () => {
    assert.equal((await run(ownerUrl, migrations, ['up', '0001']).exited).code, 0);
    assert.equal((await run(ownerUrl, api).exited).code, 1, '0001-only database not ready for C02');
    assert.equal((await run(webUrl, migrations, ['up', '0002']).exited).code, 1, 'runtime cannot apply migrations');
    assert.equal((await run(ownerUrl, migrations, ['up', '0002']).exited).code, 0);
    assert.equal((await run(ownerUrl, migrations, ['up', '0002']).exited).code, 0, 'upgrade is idempotent');
    const versions = await seed.query('SELECT version FROM pms_meta.schema_migrations ORDER BY version');
    assert.deepEqual(versions.rows.map(row => row.version), ['0001', '0002']);
    assert.equal((await seed.query('SELECT count(*)::int AS n FROM pms_app.tenants')).rows[0].n, 0);
    assert.equal((await run(ownerUrl, migrations, ['down', '0002']).exited).code, 1);
    for (const pool of [webPool, workerPool]) {
      const role = await pool.query(
        "SELECT NOT (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb) AS restricted FROM pg_roles WHERE rolname = current_user",
      );
      assert.equal(role.rows[0].restricted, true);
    }
    assert.equal(await databaseReady(webPool), true);
    assert.equal(await databaseReady(workerPool, 'pms_worker_runtime'), true);
    assert.equal(await databaseReady(webPool, 'pms_worker_runtime'), false);
    assert.equal((await run(ownerUrl, api).exited).code, 1, 'C02 API must not start as migration owner');
  });

  await seedRows(seed);

  await t.test('three 101 rooms across two tenants; same web connection changes roles and denies no scope', async () => {
    assert.equal((await seed.query('SELECT count(*)::int AS n FROM pms_app.rooms')).rows[0].n, 3);
    const conn = await pid(webPool);
    await unscoped(webPool, conn);
    const insert = "INSERT INTO pms_app.rooms VALUES ($1,$2,$3,'102',$4,$5)";
    // pg.Pool.query discards its client on any statement error. Keep a
    // checked-out client here to observe PostgreSQL's actual same-session state.
    const direct = await webPool.connect();
    try {
      assert.equal(await pid(direct), conn);
      await assert.rejects(direct.query(insert, [A.tenantId, A.propertyId, uid(80), uid(31), uid(41)]), { code: '42501' });
      assert.equal((await direct.query("UPDATE pms_app.rooms SET room_no='102'")).rowCount, 0);
      assert.equal(await pid(direct), conn);
    } finally {
      direct.release();
    }
    for (const [scope, role, id] of [[A, 'admin', 51], [A2, 'frontdesk', 52], [B, 'admin', 53], [A, 'admin', 51]]) {
      await withEmployeeScope(webPool, scope, async (db, roles) => {
        assert.equal(await pid(db), conn);
        assert.deepEqual(roles, [role]);
        assert.deepEqual(await roomRows(db), [{ id: uid(id), room_no: '101' }]);
      });
      await unscoped(webPool, conn);
    }
    await assert.rejects(withEmployeeScope(webPool, {
      ...A, tenantId: B.tenantId,
    }, async () => assert.fail('other tenant must not enter work')), { code: 'SCOPE_DENIED' });
    await assert.rejects(withEmployeeScope(webPool, {
      ...A, authorizationVersion: 6,
    }, async () => assert.fail('old authorization must not enter work')), { code: 'SCOPE_DENIED' });
    await assert.rejects(withEmployeeScope(webPool, A2, db => db.query(insert,
      [A2.tenantId, A2.propertyId, uid(81), uid(32), uid(42)])), { code: '42501' });
    await unscoped(webPool, conn);
  });

  await t.test('composite floor/type constraints and thrown callback rollback on the same connection', async () => {
    const conn = await pid(webPool);
    const insert = "INSERT INTO pms_app.rooms VALUES ($1,$2,$3,'102',$4,$5)";
    await assert.rejects(withEmployeeScope(webPool, A, db => db.query(insert,
      [A.tenantId, A.propertyId, uid(82), uid(32), uid(41)])), { code: '23503' });
    await assert.rejects(withEmployeeScope(webPool, A, db => db.query(insert,
      [A.tenantId, A.propertyId, uid(83), uid(31), uid(43)])), { code: '23503' });
    await assert.rejects(withEmployeeScope(webPool, A, async db => {
      assert.equal((await db.query("UPDATE pms_app.rooms SET room_no='102'")).rowCount, 1);
      throw new Error('synthetic rollback');
    }), /synthetic rollback/);
    await unscoped(webPool, conn);
    await withEmployeeScope(webPool, A, async db => {
      assert.equal(await pid(db), conn);
      assert.deepEqual(await roomRows(db), [{ id: uid(51), room_no: '101' }]);
    });
    await assert.rejects(withEmployeeScope(webPool, A, db => db.query(
      "INSERT INTO pms_app.rooms VALUES ($1,$2,$3,'101',$4,$5)",
      [A.tenantId, A.propertyId, uid(85), uid(31), uid(41)])), { code: '23505' });
    await assert.rejects(withEmployeeScope(webPool, A, async db => {
      assert.equal((await db.query(insert, [A.tenantId, A.propertyId, uid(86), uid(31), uid(41)])).rowCount, 1);
      await assert.rejects(db.query(
        "INSERT INTO pms_app.rooms VALUES ($1,$2,$3,'101',$4,$5)",
        [A.tenantId, A.propertyId, uid(87), uid(31), uid(41)]), { code: '23505' });
      // A caller handling the statement exception cannot turn the server's
      // transaction-level rollback into a successful write result.
      return 'not actually committed';
    }), { code: 'TRANSACTION_NOT_COMMITTED' });
    await unscoped(webPool, conn);
    await withEmployeeScope(webPool, A, async db => {
      assert.deepEqual(await roomRows(db), [{ id: uid(51), room_no: '101' }]);
      assert.equal((await db.query(insert, [A.tenantId, A.propertyId, uid(84), uid(31), uid(41)])).rowCount, 1);
    });
    await unscoped(webPool, conn);
  });

  await t.test('worker only reads scoped catalogue, then clears same connection on success and exception', async () => {
    const conn = await pid(workerPool);
    await unscoped(workerPool, conn);
    await withWorkerScope(workerPool, A2, async db => {
      assert.equal(await pid(db), conn);
      assert.deepEqual(await roomRows(db), [{ id: uid(52), room_no: '101' }]);
    });
    await unscoped(workerPool, conn);
    await assert.rejects(withWorkerScope(workerPool, B, async db => {
      assert.equal(await pid(db), conn);
      assert.deepEqual(await roomRows(db), [{ id: uid(53), room_no: '101' }]);
      throw new Error('synthetic job interruption');
    }), /synthetic job interruption/);
    await unscoped(workerPool, conn);
    await assert.rejects(withWorkerScope(workerPool, B, db => db.query("UPDATE pms_app.rooms SET room_no='102'")), { code: '42501' });
    await unscoped(workerPool, conn);
  });

  await t.test('real API and worker start with separate C02 runtime accounts, no local files', async () => {
    const port = await freePort();
    const site = run(webUrl, api, [], { PMS_PORT: String(port) });
    const job = run(workerUrl, worker);
    try {
      await site.waitFor('PMS_API_LISTENING');
      await job.waitFor('PMS_WORKER_READY');
      const response = await fetch('http://127.0.0.1:' + port + '/api/saas/v1/ready');
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { status: 'ready' });
    } finally {
      await job.stop();
      await site.stop();
    }
    await assertNoLocalFiles(cwd);
  });
});
