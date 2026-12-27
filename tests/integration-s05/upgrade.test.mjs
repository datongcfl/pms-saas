import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {makeFixture,day,ok} from '../integration-2b1/helpers.mjs';
import {snapshot,noWrite} from '../integration-b02/helpers.mjs';
import {openHotelBook,settleHotelBook} from '../integration-s01/hotel-evidence.mjs';
import {withOperator,platformUser,call} from '../integration-s01/platform-fixture.mjs';
import {newSupport,allow,grants,revoke} from '../integration-s02/fixture.mjs';
import {keypair} from '../integration-s03/fixture.mjs';
const admin={role:'admin'};
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
async function digestSchemas(db){
 const names=(await db.query("SELECT schemaname,tablename FROM pg_tables WHERE schemaname IN ('pms_support','pms_integration','pms_service','pms_ai') ORDER BY schemaname,tablename")).rows;
 const result={};
 for(const {schemaname:s,tablename:n} of names){
  assert.match(s,/^pms_(support|integration|service|ai)$/);
  assert.match(n,/^[a-z_]+$/);
  result[s+'.'+n]=hash((await db.query('SELECT to_jsonb(x)::text AS row FROM '+s+'.'+n+' x ORDER BY row')).rows.map(x=>x.row));
 }
 return result;
}
test('S05 nonempty 0029→0030 preserves business ledger, old operation receipts and nonreinstated revoked support; old processes cannot create new writes',{timeout:180000},async t=>{
 const old=process.env.PMS_S05_0029_API;
 assert.ok(old,'PMS_S05_0029_API must point to the actual compiled 0029 baseline');
 const f=await makeFixture(t,{transport:'http'});await f.upgrade('0029');
 const [first,second]=await Promise.all([f.open(old),f.open(old)]);
 const [a,b,sibling]=await Promise.all([f.client(first,f.S),f.client(second,f.S),f.client(second,f.T)]);
 const book=await openHotelBook(f,a);
 const init={businessDay:day},initKey=randomUUID(),receipt=ok(await sibling.post('business-day/initialize',init,initKey));
 const grant=await keypair(sibling,'synthetic-s05-old-grant');
 const aiConfig={...admin,enabled:false,endpointId:'local-synthetic',dailyLimit:7,expectedVersion:0},configKey=randomUUID(),configReceipt=ok(await a.post('ai/config',aiConfig,configKey));
 const aiKey=randomUUID(),aiInput={...admin,action:'room_status'},aiReceipt=ok(await a.post('ai/ask',aiInput,aiKey));
 assert.equal(aiReceipt.status,'disabled');
 await withOperator(f.root,async op=>{
  const platform=await platformUser(f,op,first,second),limits={action:'limits',expectedVersion:1,reference:'synthetic-s05-upgrade',maxProperties:8,maxRooms:250},limitKey=randomUUID();
  const limitReceipt=ok(await call(platform.a,f.S.tenantId,limits,limitKey));
  const cs=await newSupport(op,first,second,'恢复升级'),input=allow(cs.id),grantKey=randomUUID();
  const g=ok(await a.post(grants,input,grantKey)),revokeKey=randomUUID(),revoked=ok(await revoke(b,g.grantId,revokeKey));
  const before=hash(await snapshot(f.root)),controls=await digestSchemas(f.root);
  await f.upgrade('0030');
  assert.equal(hash(await snapshot(f.root)),before,'migration rewrote existing business rows');
  assert.deepEqual(await digestSchemas(f.root),controls);
  assert.deepEqual(ok(await sibling.post('business-day/initialize',init,initKey)),receipt);
  assert.deepEqual(ok(await call(platform.b,f.S.tenantId,limits,limitKey)),limitReceipt);
  assert.deepEqual(ok(await revoke(b,g.grantId,revokeKey)),revoked);
  await noWrite(f.root,()=>sibling.post('business-day/initialize',init),503,'DATABASE_WRITE_VERSION_MISMATCH');
  const oldSupport=await a.post(grants,input);assert.deepEqual([oldSupport.status,oldSupport.data?.code],[503,'DATABASE_WRITE_VERSION_MISMATCH']);
  assert.deepEqual(ok(await a.post('ai/config',aiConfig,configKey)),configReceipt);
  const oldConfig=await a.post('ai/config',{...aiConfig,dailyLimit:2,expectedVersion:1});
  assert.deepEqual([oldConfig.status,oldConfig.data?.code],[503,'DATABASE_WRITE_VERSION_MISMATCH']);
  const oldApp=await sibling.post('integrations/grants',{...grant.body,displayName:'synthetic-new-old-app',credentialHash:createHash('sha256').update(randomUUID()).digest('hex')});
  assert.deepEqual([oldApp.status,oldApp.data?.code],[503,'DATABASE_WRITE_VERSION_MISMATCH']);
  const [n1,n2]=await Promise.all([f.open(),f.open()]),[one,two]=await Promise.all([f.client(n1,f.S),f.client(n2,f.S)]);
  assert.equal(ok(await one.get(grants,admin)).items.find(row=>row.grantId===g.grantId).status,'revoked');
  const newConfig=ok(await one.post('ai/config',{...aiConfig,dailyLimit:3,expectedVersion:1}));assert.equal(newConfig.dailyLimit,3);
  assert.equal(ok(await two.post('ai/ask',aiInput)).status,'disabled');
  await f.verifyWorker();await settleHotelBook(f,one,two,book);
  t.diagnostic('nonempty 0029 original business rows and control digests preserved; new 0030 worker and hotel settlement reconciled 12050 cents');
 });
});
