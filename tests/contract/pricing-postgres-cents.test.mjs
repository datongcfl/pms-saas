import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePostgresCents } from '../../dist/server/packages/pricing/src/postgres-cents.js';
import { PricingError } from '../../dist/server/packages/pricing/src/calendar.js';

test('canonical PostgreSQL bigint preserves cents at safe bounds', () => {
  for (const [s, n] of [['0',0], ['12050',12050], ['16050',16050], ['9007199254740991',Number.MAX_SAFE_INTEGER]]) {
    assert.equal(parsePostgresCents(s), n);
  }
});
test('stored cents fail closed without coercion, rounding or value disclosure', () => {
  for (const raw of [0, 0n, null, undefined, true, ['0'], '', '00', '+3', '-0', '-1', '0.01',
    '1e4', '0x20', '3\n', ' 3', '3 ', '９', '9007199254740992', '9223372036854775807']) {
    assert.throws(() => parsePostgresCents(raw), error => error instanceof PricingError
       && error.code === 'INVALID_STORED_CENTS' && error.message === 'INVALID_STORED_CENTS');
  }
});
