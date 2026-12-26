import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {makeFixture,ok} from '../integration-2b1/helpers.mjs';
import {snapshot} from '../integration-b02/helpers.mjs';
import {withOperator,platformUser,sub,call,reject,future} from './platform-fixture.mjs';

for(const action of ['activate','restore'])test('S01 '+action+' requires explicit expiry; null and specified terms never guessed from omitted field',{timeout:120000},async t=>{
 const f=await makeFixture(t,{transport:'http'});await f.upgrade('0026');
 const first=await f.open(),second=await f.open(),id=f.S.tenantId;
 await withOperator(f.root,async op=>{
  const p=await platformUser(f,op,first,second), read=()=>p.b.get(sub(id)).then(ok);
  let state=await read();
  const originalHotel=await snapshot(f.root);
  const apply=async(action,extra={})=>{
   const key=randomUUID(),body={action,expectedVersion:state.version,reference:'SYN-expiry-'+action,...extra};
   const result=ok(await call(p.a,id,body,key));state=await read();
   assert.equal(state.version,body.expectedVersion+1);
   assert.deepEqual(ok(await call(p.b,id,body,key)),result);
   assert.equal((await read()).version,state.version);
   return result;
  };
  const omitted=async(action)=>{
   const before=await read();
   const beforeService=(await f.root.query('SELECT to_jsonb(s)::text AS body FROM pms_service.subscriptions s ORDER BY tenant_id')).rows;
   const beforeLedger=(await f.root.query('SELECT to_jsonb(l)::text AS body FROM pms_service.ledger l ORDER BY tenant_id,version')).rows;
   reject(await call(p.a,id,{action,expectedVersion:before.version,reference:'SYN-expiry-omitted'}),422,'INVALID_SUBSCRIPTION_INPUT');
   assert.deepEqual(await read(),before);
   assert.deepEqual((await f.root.query('SELECT to_jsonb(s)::text AS body FROM pms_service.subscriptions s ORDER BY tenant_id')).rows,beforeService);
   assert.deepEqual((await f.root.query('SELECT to_jsonb(l)::text AS body FROM pms_service.ledger l ORDER BY tenant_id,version')).rows,beforeLedger);
   assert.deepEqual(await snapshot(f.root),originalHotel);
  };
  const prepare=async()=>{await apply('trial',{validUntil:future(3)});
   if(action==='restore')await apply('restrict');
  };
  await prepare();await omitted(action);
  assert.equal((await apply(action,{validUntil:null})).validUntil,null);assert.equal(state.validUntil,null);
  await prepare();await omitted(action);
  const expiry=future(90);
  assert.equal((await apply(action,{validUntil:expiry})).validUntil,expiry);
  assert.equal(state.validUntil,expiry);
  assert.deepEqual(await snapshot(f.root),originalHotel);
 });
});
