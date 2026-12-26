import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {makeFixture,day,ok} from '../integration-2b1/helpers.mjs';
import {noWrite,snapshot} from '../integration-b02/helpers.mjs';
import {withOperator,platformUser,call,sub} from '../integration-s01/platform-fixture.mjs';
import {openHotelBook,settleHotelBook} from '../integration-s01/hotel-evidence.mjs';
import {newSupport,allow,grants,options,revoke,audit} from '../integration-s02/fixture.mjs';

test('nonempty 0027→0028: real hotel, subscription and named support grants survive; old processes replay committed receipts but cannot add writes',{timeout:180000},async t=>{
 const pinned=process.env.PMS_S03_0027_API;
 assert.ok(pinned,'PMS_S03_0027_API must name the actual compiled 0027 baseline');
 const f=await makeFixture(t,{transport:'http'});await f.upgrade('0027');
 const [o,p]=await Promise.all([f.open(pinned),f.open(pinned)]),[a,b,two]=await Promise.all([f.client(o,f.S),f.client(p,f.S),f.client(o,f.T)]);
 const book=await openHotelBook(f,a);
 const init={businessDay:day},k=randomUUID(),originalDay=ok(await two.post('business-day/initialize',init,k));
 await withOperator(f.root,async op=>{
  const platform=await platformUser(f,op,o,p);
  const tenant=f.S.tenantId, limits={action:'limits',expectedVersion:1,reference:'SYN-S03-upgrade',maxProperties:6,maxRooms:218};
  const limKey=randomUUID(),oldLimits=ok(await call(platform.a,tenant,limits,limKey));
  const support=await newSupport(op,o,p,'升级'),grantKey=randomUUID(),scope=allow(support.id);
  const oldGrant=ok(await a.post(grants,scope,grantKey)),rcKey=randomUUID();
  const temporary=ok(await a.post(grants,scope));const oldRevoke=ok(await revoke(a,temporary.grantId,rcKey));
  const before=await snapshot(f.root),sv=ok(await platform.b.get(sub(tenant))),history=await audit(a),gs=ok(await b.get(grants,options));
  await f.upgrade('0028');
  const after=await snapshot(f.root);
  for(const [name,rows] of Object.entries(before)){
   if(!['operations','audit_events'].includes(name)){assert.deepEqual(after[name],rows,'changed past hotel rows: '+name);continue;}
   // Validate every historical column byte-for-byte; only the five explicit
   // additive provenance columns may differ, and every old row must be employee-origin.
   assert.ok(rows.length);const added=['caller_kind','application_grant_id','application_approval_id','application_operation_id','approved_by'];
   const prior=(await f.root.query('SELECT (to_jsonb(x)-$1::text[])::text AS row FROM pms_app.'+name+' x ORDER BY row',[added])).rows.map(x=>x.row);
   assert.deepEqual(prior,rows,'changed pre-0028 contents: '+name);
   for(const row of after[name].map(s=>JSON.parse(s)))assert.deepEqual(added.map(k=>row[k]),['employee',null,null,null,null],'wrong legacy caller attribution');
  }
  assert.deepEqual(ok(await two.post('business-day/initialize',init,k)),originalDay);
  assert.deepEqual(ok(await call(platform.b,tenant,limits,limKey)),oldLimits);
  assert.deepEqual(ok(await b.post(grants,scope,grantKey)),oldGrant);
  assert.deepEqual(ok(await revoke(b,temporary.grantId,rcKey)),oldRevoke);
  const mismatch=r=>assert.deepEqual([r.status,r.data.code],[503,'DATABASE_WRITE_VERSION_MISMATCH']);
  await noWrite(f.root,()=>two.post('business-day/initialize',init),503,'DATABASE_WRITE_VERSION_MISMATCH');
  mismatch(await call(platform.b,tenant,{...limits,expectedVersion:sv.version,maxRooms:219}));
  mismatch(await b.post(grants,scope));mismatch(await revoke(a,oldGrant.grantId));
  assert.deepEqual(ok(await platform.b.get(sub(tenant))),sv);
  const [first,second]=await Promise.all([f.open(),f.open()]),[admin,standby]=await Promise.all([f.client(first,f.S),f.client(second,f.S)]);
  assert.deepEqual(ok(await admin.get(grants,options)),gs);
  assert.deepEqual(await audit(standby),history);
  assert.deepEqual(ok(await standby.post(grants,scope,grantKey)),oldGrant);
  assert.deepEqual(ok(await revoke(admin,temporary.grantId,rcKey)),oldRevoke);
  await f.verifyWorker();
  await settleHotelBook(f,admin,standby,book);
  t.diagnostic('actual pre-started 0027 processes, nonempty S01 + S02 + hotel; upgraded worker reached readiness; synthetic money reconciliation remains 12050 cents.');
 });
});
