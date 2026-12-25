import assert from 'node:assert/strict';
import test from 'node:test';
import {makeFixture} from '../integration-2a/fixture.mjs';

test('B08 0022 API process is fenced after 0023 while the same operation works through the new version',{timeout:120000},async t=>{
  const oldEntry=process.env.PMS_B08_OLD_API_ENTRYPOINT;assert.ok(oldEntry,'compiled fixed 0022 API required (PMS_B08_OLD_API_ENTRYPOINT)');
  const f=await makeFixture(t);await f.upgrade('0022');
  const oldOrigin=await f.open(oldEntry),oldAdmin=await f.client(oldOrigin,f.S);
  await f.upgrade('0023');
  const blocked=await oldAdmin.post('price-limits',{role:'frontdesk',limitCents:195,revision:null});
  assert.equal(blocked.status,503,JSON.stringify(blocked.data));assert.equal(blocked.data.code,'DATABASE_WRITE_VERSION_MISMATCH');
  const newOrigin=await f.open(),newAdmin=await f.client(newOrigin,f.S);
  const allowed=await newAdmin.post('price-limits',{role:'frontdesk',limitCents:195,revision:null});
  assert.ok([200,201].includes(allowed.status),JSON.stringify(allowed.data));
});
