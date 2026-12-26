import assert from 'node:assert/strict';
import test from 'node:test';
import {makeFixture,ok} from '../integration-2b1/helpers.mjs';
import {withOperator,platformUser,session,clerkPass,sub,call} from './platform-fixture.mjs';

test('S01 service banner exposes exactly five fields for legitimate hotel roles; only platform receives customer-wide limits and ledger',{timeout:120000},async t=>{
 const f=await makeFixture(t,{transport:'http'});await f.upgrade('0026');
 // Synthetic multi-role employee; each request selects its ordinary active role.
 for(const role of ['manager','housekeeping'])await f.root.query("INSERT INTO pms_app.property_roles(tenant_id,property_id,user_id,role) VALUES ($1,$2,$3,$4)",[f.S.tenantId,f.S.propertyId,f.clerk,role]);
 const first=await f.open(),second=await f.open(),id=f.S.tenantId;
 const admin=await f.client(first,f.S),clerk=await f.client(second,f.S,'linked-clerk');
 const other=await f.client(second,f.T),foreign=await f.client(first,f.U);
 await withOperator(f.root,async op=>{
  const p=await platformUser(f,op,first,second), current=ok(await p.a.get(sub(id)));
  const reference='SYN-PLATFORM-PRIVATE-VOUCHER';
  ok(await call(p.a,id,{action:'limits',expectedVersion:current.version,reference,maxProperties:9,maxRooms:78}));
  const detail=ok(await p.b.get(sub(id)));
  assert.deepEqual([detail.maxProperties,detail.maxRooms,detail.propertyCount,detail.roomCount,detail.nextBeforeVersion],[9,78,2,0,null]);
  assert.equal(detail.ledger.length,1);
  assert.deepEqual([detail.ledger[0].reference,detail.ledger[0].actorId],[reference,p.actor]);
  const older=ok(await p.b.get(sub(id)+'?beforeVersion='+detail.ledger[0].version));assert.deepEqual(older.ledger,[]);
  const list=ok(await p.a.get('/platform/subscriptions'));assert.equal(list.nextAfter,null);assert.equal(list.items.length,2);
  const firstOnly=ok(await p.a.get('/platform/subscriptions?after='+list.items[0].tenantId));assert.deepEqual(firstOnly.items,list.items.slice(1));
  for(const [client,role,scope] of [[admin,'admin',f.S],[clerk,'frontdesk',f.S],[clerk,'manager',f.S],[clerk,'housekeeping',f.S],[other,'admin',f.T],[foreign,'admin',f.U]]){
   const actual=ok(await client.get('subscription',{role}));
   assert.deepEqual(Object.keys(actual).sort(),['tenantId','propertyId','status','salesAllowed','notice'].sort(),role+' receives only its store service fields');
   assert.deepEqual([actual.tenantId,actual.propertyId,actual.status,actual.salesAllowed],[scope.tenantId,scope.propertyId,'active',true]);
  }
  const unauthorised=await session(second,'linked-clerk',clerkPass);
  assert.equal((await unauthorised.get('/platform/subscriptions')).status,403);
  assert.equal((await unauthorised.get(sub(id))).status,403);
 });
});
