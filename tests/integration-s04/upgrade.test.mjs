import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {makeFixture,day,ok} from '../integration-2b1/helpers.mjs';
import {snapshot,noWrite} from '../integration-b02/helpers.mjs';
import {openHotelBook,settleHotelBook} from '../integration-s01/hotel-evidence.mjs';
import {withOperator,platformUser,call,sub} from '../integration-s01/platform-fixture.mjs';
import {newSupport,allow,grants as supportGrants,options,audit as supportAudit,revoke} from '../integration-s02/fixture.mjs';
import {app,keypair,seed,assignBody,approve,roomState} from '../integration-s03/fixture.mjs';
const admin={role:'admin'};
const snap=async(db,schema)=>{
 assert.ok(['pms_integration','pms_support','pms_service'].includes(schema));
 const names=(await db.query('SELECT tablename FROM pg_tables WHERE schemaname=$1 ORDER BY tablename',[schema])).rows.map(x=>x.tablename);
 const results={};
 for(const name of names){
  assert.match(name,/^[a-z_][a-z0-9_]*$/);
  results[name]=(await db.query('SELECT to_jsonb(x)::text AS row FROM '+schema+'.'+name+' x ORDER BY row')).rows.map(x=>x.row);
 }
 return results;
};

test('S04 nonempty 0028→0029 upgrade preserves S01/S02/S03, hotel ledger and application provenance; old processes cannot make a new write',{timeout:180000},async t=>{
 const old=process.env.PMS_S04_0028_API;
 assert.ok(old,'PMS_S04_0028_API must point to a real compiled pre-0029 API');
 const f=await makeFixture(t,{transport:'http'});await f.upgrade('0028');
 const [first,second]=await Promise.all([f.open(old),f.open(old)]);
 const [hotel,standby,other]=await Promise.all([f.client(first,f.S),f.client(second,f.S),f.client(second,f.T)]);
 const book=await openHotelBook(f,hotel);
 const init={businessDay:day},initKey=randomUUID(),dayReceipt=ok(await other.post('business-day/initialize',init,initKey));
 // Same application workflow in a different synthetic hotel, not a manually fabricated receipt.
 const g=await keypair(other,'synthetic-upgrade-app'),external=app(second,f.T,g.credential);
 const room=ok(await other.catalog('floor.create',{code:'UP01',displayName:'Synthetic'})).id;
 const type=ok(await other.catalog('room_type.create',{code:'UP01',displayName:'Synthetic'})).id;
 ok(await other.post('daily-rates',{roomTypeId:type,date:day,cents:12050,revision:null}));
 const target=ok(await other.catalog('room.create',{roomNo:'302',floorId:room,roomTypeId:type})).id;
 const order=ok(await other.post('reservations',{kind:'overnight',begin:day,end:'2027-04-11',channel:'SYN',roomTypeId:type}));
 const input={reservationId:order.id,roomId:target,revision:order.revision},opKey=randomUUID(),pending=ok(await external.cmd('assign_room',input,opKey));
 ok(await approve(other,pending.approvalId));const receipt=ok(await external.exec(pending.approvalId,opKey));
 assert.equal(receipt.status,'executed');
 await withOperator(f.root,async operator=>{
  const platform=await platformUser(f,operator,first,second),scope=f.S.tenantId,operation=randomUUID(),limits={action:'limits',expectedVersion:1,reference:'SYN-S04-upgrade',maxProperties:8,maxRooms:250};
  const limitsReceipt=ok(await call(platform.a,scope,limits,operation));
  const agent=await newSupport(operator,first,second,'upgrade'),grantInput=allow(agent.id),grantKey=randomUUID(),supportReceipt=ok(await hotel.post(supportGrants,grantInput,grantKey));
  const tmp=ok(await hotel.post(supportGrants,grantInput)),revokeKey=randomUUID(),revoked=ok(await revoke(standby,tmp.grantId,revokeKey));
  const pms=await snapshot(f.root),schemas=['pms_integration','pms_support','pms_service'],before=await Promise.all(schemas.map(s=>snap(f.root,s)));
  await f.upgrade('0029');
  assert.deepEqual(await snapshot(f.root),pms);
  assert.deepEqual(await Promise.all(schemas.map(s=>snap(f.root,s))),before,'historical support/subscription/application records changed');
  assert.deepEqual(ok(await other.post('business-day/initialize',init,initKey)),dayReceipt);
  assert.deepEqual(ok(await call(platform.b,scope,limits,operation)),limitsReceipt);
  assert.deepEqual(ok(await hotel.post(supportGrants,grantInput,grantKey)),supportReceipt);
  assert.deepEqual(ok(await revoke(standby,tmp.grantId,revokeKey)),revoked);
  const mismatch=r=>assert.deepEqual([r.status,r.data?.code],[503,'DATABASE_WRITE_VERSION_MISMATCH']);
  await noWrite(f.root,()=>other.post('business-day/initialize',init),503,'DATABASE_WRITE_VERSION_MISMATCH');
  mismatch(await call(platform.b,scope,{...limits,expectedVersion:2,maxRooms:251}));
  mismatch(await hotel.post(supportGrants,grantInput));
  // Only an ordinary new application authorization is attempted; the old process
  // must not introduce fresh grants after a schema version change.
  mismatch(await other.post('integrations/grants',{...g.body,displayName:'synthetic-new-old-process',credentialHash:'a'.repeat(64)},randomUUID()));
  const [n1,n2]=await Promise.all([f.open(),f.open()]),[a,b,two]=await Promise.all([f.client(n1,f.S),f.client(n2,f.S),f.client(n2,f.T)]);
  const recovered=app(n1,f.T,g.credential);
  assert.deepEqual(ok(await recovered.get(pending.approvalId)),receipt);
  assert.deepEqual(ok(await recovered.exec(pending.approvalId,opKey)),receipt);
  assert.deepEqual(ok(await two.get('integrations/approvals',admin)).items.map(x=>[x.approvalId,x.status]),[[pending.approvalId,'executed']]);
  await f.verifyWorker();await settleHotelBook(f,a,b,book);
  t.diagnostic('0028 old APIs retained pre-migration receipts, application identity, service and support; new 0029 worker ready and hotel reconciliation exact 12050 cents');
 });
});
