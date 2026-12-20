import assert from 'node:assert/strict';
import test from 'node:test';
import { hashPassword, verifyPassword, issueToken, tokenDigest } from '../../dist/server/packages/identity/src/secrets.js';

test('identity credentials use salted password hashes and opaque fixed-size token digests', async () => {
  const password = 'local synthesis sample password';
  const stored = await hashPassword(password);
  assert.notEqual(stored, await hashPassword(password));
  assert.ok(!stored.includes(password));
  assert.equal(await verifyPassword(password, stored), true);
  assert.equal(await verifyPassword('different local sample password', stored), false);
  const token = issueToken();
  assert.equal(tokenDigest(token).byteLength, 32);
  assert.equal(tokenDigest('not-a-session'), null);
});
