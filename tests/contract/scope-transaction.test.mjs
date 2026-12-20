import assert from 'node:assert/strict';
import test from 'node:test';
import { withEmployeeScope } from '../../dist/server/packages/storage/src/scope.js';

const scope = {
  tenantId: '00000000-0000-0000-0000-000000000001',
  propertyId: '00000000-0000-0000-0000-000000000002',
  actorId: '00000000-0000-0000-0000-000000000003', authorizationVersion: 1,
};

function connectionFixture(failure) {
  const released = [];
  const statements = [];
  let probes = 0;
  const client = {
    async query(sql) {
      statements.push(sql);
      if (sql.includes('AS eligible')) return { rows: [{ eligible: true }] };
      if (sql.includes('AS clean')) {
        if (++probes === 2 && failure === 'cleanup') throw new Error('synthetic cleanup I/O failure');
        return { rows: [{ clean: true }] };
      }
      if (sql.startsWith('SELECT role FROM')) return { rows: [{ role: 'admin' }] };
      if (sql === 'COMMIT') {
        if (failure === 'commit') throw new Error('synthetic confirmation I/O failure');
        return { command: 'COMMIT' };
      }
      return { rows: [] };
    },
    release(destroy) { released.push(destroy); },
  };
  return { pool: { connect: async () => client }, released, statements };
}

test('known COMMIT remains successful when post-commit cleanup checking fails', async () => {
  const f = connectionFixture('cleanup');
  const result = await withEmployeeScope(f.pool, scope, async () => 'committed result');
  assert.equal(result, 'committed result');
  assert.deepEqual(f.released, [true], 'unsafe client cannot be checked back into the pool');
  assert.ok(!f.statements.includes('ROLLBACK'), 'the confirmed transaction already ended');
});

test('missing commit confirmation is not reported as successful', async () => {
  const f = connectionFixture('commit');
  await assert.rejects(withEmployeeScope(f.pool, scope, async () => 'unconfirmed result'), /confirmation I\/O failure/);
});
