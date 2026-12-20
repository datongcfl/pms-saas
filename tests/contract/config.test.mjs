import test from 'node:test';
import assert from 'node:assert/strict';
import { readConfig, startupMessage } from '../../dist/server/packages/runtime/src/config.js';

const DATABASE_URL = 'postgresql://synthetic@127.0.0.1:5432/pms_c01_test';

test('validated config only binds to loopback by default', () => {
  assert.deepEqual(readConfig({ DATABASE_URL }), { databaseUrl: DATABASE_URL, host: '127.0.0.1', port: 3000 });
  assert.equal(readConfig({ DATABASE_URL, PMS_PORT: '43154' }).port, 43154);
});

test('missing/invalid database and port fail with sanitized descriptions', () => {
  assert.throws(() => readConfig({}), /^Error: DATABASE_URL is required$/);
  for (const DATABASE_URL of [
    'postgresql://localhost', ' postgresql://localhost/pms', 'file:///tmp/pms.db', 'https://localhost/a',
  ]) assert.throws(() => readConfig({ DATABASE_URL }), /PostgreSQL host and database/);
  for (const PMS_PORT of ['', '65536', '3000.5', '0', ' 3000', 'three']) {
    assert.throws(() => readConfig({ DATABASE_URL, PMS_PORT }), /invalid/);
  }
  assert.equal(startupMessage(new Error('private contents'), 'sanitized'), 'sanitized');
});
