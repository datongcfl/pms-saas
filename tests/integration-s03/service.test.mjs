import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {withOperator,platformUser,call,sub} from '../integration-s01/platform-fixture.mjs';
import {newSupport,allow,grants as supportGrants,list,read,action} from '../integration-s02/fixture.mjs';
import {day,next} from '../integration-2b1/helpers.mjs';
import {app,setup,keypair,seed,assignBody,roomState,approve,ok} from './fixture.mjs';

test('S01 restricted tenant is not a new sale; S02 support has diagnostics only, S03 grants do not appear there', {timeout:180000},async t=>{
 const f=await setup(t),s=await seed(f),g=await keypair(f.a,'合成接续应用'),key=randomUUID(),client=app(f.second,f.S,g.credential);
 await withOperator(f.root,async op=>{
  const operator=await platformUser(f,op,f.first,f.second),agent=await newSupport(op,f.first,f.second);
  const current=ok(await operator.a.get(sub(f.S.tenantId)));
  ok(await call(operator.b,f.S.tenantId,{action:'restrict',expectedVersion:current.version,reference:'SYN-S03'}));
  assert.equal(ok(await operator.a.get(sub(f.S.tenantId))).salesAllowed,false);
  assert.deepEqual(await list(agent.one),[]);
  const grant=ok(await f.b.post(supportGrants,allow(agent.id)));
  const visible=await list(agent.two);assert.equal(visible.length,1);assert.equal(visible[0].grantId,grant.grantId);
  assert.deepEqual(ok(await read(agent.one,grant.grantId,f.S)),{grantId:grant.grantId,...f.S,action,diagnostics:{roomCount:2}});
  assert.equal((await read(agent.two,g.grantId,f.S)).status,403);
  assert.equal((await app(f.first,f.T,g.credential).cmd('list_rooms',{})).status,403);
  const blocked=await f.a.post('reservations',{kind:'overnight',begin:day,end:next,channel:'SYN',roomTypeId:s.type,roomId:s.room2});
  assert.deepEqual([blocked.status,blocked.data.code],[409,'SUBSCRIPTION_SALES_RESTRICTED']);
  const req=ok(await client.cmd('assign_room',assignBody(s),key));
  ok(await approve(f.a,req.approvalId));ok(await client.exec(req.approvalId,key));
  assert.deepEqual(await roomState(f,s.reservationId),{room:s.roomId,revision:s.revision+1});
  assert.equal(ok(await operator.a.get(sub(f.S.tenantId))).salesAllowed,false);
  assert.ok(!(await list(agent.one)).some(x=>x.grantId===g.grantId));
 });
});
