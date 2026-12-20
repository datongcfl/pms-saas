import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import {
  api, worker, migrations, sandbox, freePort, databaseFixture, assertNoLocalFiles, nodeProcess,
} from '../helpers/process.mjs';

test('clean PostgreSQL bootstrap, API and worker readiness, and C01-only rollback', { timeout: 25000 }, async t => {
  const cwd = await sandbox(t);
  const port = await freePort();
  const DATABASE_URL = databaseFixture();
  const env = { DATABASE_URL, PMS_C01_VERIFY_BOOTSTRAP: '1', PMS_PORT: String(port) };
  const run = (script, args, settings = env) => nodeProcess(script, { cwd, args, env: settings });
  const client = new pg.Client({ connectionString: DATABASE_URL });
  await client.connect();
  t.after(() => client.end());
  const snapshot = async () => (await client.query(
    "SELECT schemaname, tablename FROM pg_tables WHERE schemaname IN ('public', 'pms_meta') ORDER BY 1,2",
  )).rows;

  // An already-used database is rejected without changes, rather than reset.
  assert.deepEqual(await snapshot(), [], 'integration requires an empty dedicated database');
  const before = await run(api, []).exited;
  assert.equal(before.code, 1);
  assert.match(before.stderr, /PMS_DATABASE_NOT_READY/);
  assert.deepEqual(await snapshot(), [], 'refusal must not create even the ledger');
  const missing = await run(api, [], { ...env, DATABASE_URL: '' }).exited;
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /DATABASE_URL is required/);

  const invalid = new URL(DATABASE_URL);
  invalid.port = String(await freePort());
  const unavailable = await run(api, [], { ...env, DATABASE_URL: invalid.toString() }).exited;
  assert.equal(unavailable.code, 1);
  assert.match(unavailable.stderr, /PMS_DATABASE_NOT_READY/);
  assert.doesNotMatch(unavailable.stderr, /postgres(?:ql)?:\/\//);

  for (let attempt = 0; attempt < 2; attempt++) {
    assert.equal((await run(migrations, ['up', '0001']).exited).code, 0);
  }
  assert.deepEqual(await snapshot(), [{ schemaname: 'pms_meta', tablename: 'schema_migrations' }]);
  assert.equal((await client.query('SELECT * FROM pms_meta.schema_migrations')).rowCount, 1);

  const web = run(api, []);
  const background = run(worker, []);
  try {
    await web.waitFor('PMS_API_LISTENING');
    await background.waitFor('PMS_WORKER_READY');
    const base = `http://127.0.0.1:${port}`;
    const status = await fetch(base + '/api/saas/v1/health');
    assert.equal(status.status, 200);
    assert.deepEqual(await status.json(), { status: 'alive' });
    const ready = await fetch(base + '/api/saas/v1/ready');
    assert.equal(ready.status, 200);
    assert.deepEqual(await ready.json(), { status: 'ready' });
    assert.equal((await fetch(base + '/api/saas/v1/properties')).status, 404);
    assert.equal((await run(migrations, ['down']).exited).code, 1, 'rollback requires explicit test authorization');
    await client.query("INSERT INTO pms_meta.schema_migrations(version) VALUES ('C02-test')");
    const future = await fetch(base + '/api/saas/v1/ready');
    assert.equal(future.status, 503);
    assert.deepEqual(await future.json(), { status: 'not_ready', code: 'DATABASE_NOT_READY' });
    const rollbackEnv = { ...env, PMS_C01_LOCAL_ROLLBACK: '1' };
    assert.equal((await run(migrations, ['down'], rollbackEnv).exited).code, 1);
    assert.equal((await client.query('SELECT * FROM pms_meta.schema_migrations')).rowCount, 2);
    await client.query("DELETE FROM pms_meta.schema_migrations WHERE version = 'C02-test'");
    assert.equal((await run(migrations, ['down'], rollbackEnv).exited).code, 0);
    assert.deepEqual(await snapshot(), []);
  } finally {
    await background.stop();
    await web.stop();
  }
  await assertNoLocalFiles(cwd);
});
