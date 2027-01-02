// All calls use the repository's ordinary disposable fixture and legitimate
// roles; the model remains a synthetic loopback fixture, never a real provider.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {setup,ok,allow,newSupport,read,revoke as revokeSupport,denied as supportDenied} from '../integration-s02/fixture.mjs';
import {withOperator,platformUser,sub,call} from '../integration-s01/platform-fixture.mjs';
import {keypair,app,seed,approve,assignBody,revoke as revokeIntegration,roomState} from '../integration-s03/fixture.mjs';
import {mock,deferred,reply,enabled} from '../integration-s04/fixture.mjs';
import {day,next} from '../integration-2b1/helpers.mjs';

const admin={role:'admin'},path='store-maintenance';
const toggle=(client,on,expected,op=randomUUID())=>client.post(path,{...admin,enabled:on,expectedVersion:expected,confirmed:true},op);
const rejected=(r,code='STORE_MAINTENANCE_ACTIVE',status=409)=>assert.deepEqual([r.status,r.data?.code],[status,code]);

test('S06 maintenance control plane preserves S01 operator, S02 observed reads/revocation and S03 legal old receipt while blocking new grant/application writes',{timeout:120000},async t=>{
 const f=await setup(t,'0031'),firstOrder=await seed(f);
 const clerkPermissions=['cleaning-confirm-permissions/'+f.clerk,'invoice-correction-permissions/'+f.clerk];
 for(const p of clerkPermissions)assert.equal(ok(await f.a.post(p,{...admin,enabled:true})).enabled,true);
 await withOperator(f.root,async op=>{
  const support=await newSupport(op,f.first,f.second),platform=await platformUser(f,op,f.first,f.second);
  const supportInput=allow(support.id),supportKey=randomUUID(),supportGrant=ok(await f.a.post('support/grants',supportInput,supportKey));
  const integration=await keypair(f.a),one=app(f.first,f.S,integration.credential),two=app(f.second,f.S,integration.credential);
  const earlierKey=randomUUID(),earlier=ok(await one.cmd('assign_room',assignBody(firstOrder),earlierKey));
  ok(await approve(f.a,earlier.approvalId));const completed=ok(await one.exec(earlier.approvalId,earlierKey));
  const laterOrder=ok(await f.a.post('reservations',{kind:'overnight',begin:day,end:next,channel:'SYN',roomTypeId:firstOrder.type}));
  const later={reservationId:laterOrder.id,roomId:firstOrder.room2,revision:(await roomState(f,laterOrder.id)).revision};
  const laterKey=randomUUID(),laterApproval=ok(await one.cmd('assign_room',later,laterKey));
  ok(await approve(f.a,laterApproval.approvalId));
  assert.deepEqual(ok(await toggle(f.a,true,0)),{enabled:true,version:1});
  for(const p of clerkPermissions){
   const key=randomUUID(),rev=ok(await f.a.post(p,{...admin,enabled:false},key));assert.equal(rev.enabled,false);
   assert.deepEqual(ok(await f.b.post(p,{...admin,enabled:false},key)),rev);
   rejected(await f.b.post(p,{...admin,enabled:true}));
  }
  for(const table of ['cleaning_confirm_grants','invoice_correction_grants'])assert.equal((await f.root.query('SELECT enabled FROM pms_app.'+table+' WHERE property_id=$1 AND user_id=$2',[f.S.propertyId,f.clerk])).rows[0].enabled,false);
  const before=await roomState(f,laterOrder.id);
  rejected(await f.b.post('support/grants',supportInput));
  assert.deepEqual(ok(await f.b.post('support/grants',supportInput,supportKey)),supportGrant);
  const diagnostics=ok(await read(support.one,supportGrant.grantId,f.S));
  assert.equal(diagnostics.diagnostics.roomCount,2);
  assert.equal(ok(await revokeSupport(f.b,supportGrant.grantId)).event,'revoked');
  supportDenied(await read(support.two,supportGrant.grantId,f.S));
  assert.deepEqual(ok(await f.b.post('integrations/grants',integration.body,integration.key)),{grantId:integration.grantId,operationId:integration.key,event:'granted'});
  rejected(await f.a.post('integrations/grants',{...integration.body,credentialHash:createHash('sha256').update(randomUUID()).digest('hex')}));
  assert.equal(ok(await two.cmd('list_rooms',{})).items.length,2);
  assert.deepEqual(ok(await two.exec(earlier.approvalId,earlierKey)),completed);
  rejected(await two.cmd('assign_room',later,randomUUID()));
  rejected(await two.exec(laterApproval.approvalId,laterKey));
  const rpc=ok(await two.rpc('tools/call',{name:'assign_room',arguments:{phase:'execute',approvalId:laterApproval.approvalId}},42,laterKey));
  assert.deepEqual([rpc.id,rpc.result.isError,rpc.result.content[0].text],[42,true,'STORE_MAINTENANCE_ACTIVE']);
  assert.deepEqual(await roomState(f,laterOrder.id),before);
  assert.equal(ok(await revokeIntegration(f.a,integration.grantId)).event,'revoked');
  rejected(await two.cmd('list_rooms',{}),'INTEGRATION_ACCESS_DENIED',403);
  const old=ok(await platform.a.get(sub(f.S.tenantId)));
  const limited=ok(await call(platform.a,f.S.tenantId,{action:'limits',reference:'S06-control',expectedVersion:old.version,maxProperties:null,maxRooms:null}));
  assert.equal(limited.version,old.version+1);
  assert.equal(ok(await f.sibling.get('subscription',admin)).salesAllowed,true);
  assert.deepEqual(ok(await f.sibling.get(path,admin)),{enabled:false,version:0});
  assert.deepEqual(ok(await f.foreign.get(path,admin)),{enabled:false,version:0});
  assert.deepEqual(ok(await f.b.get(path,admin)),{enabled:true,version:1});
  t.diagnostic('Cleaning/invoice revocation commands and receipts preserved; new grants denied. S01 tenant contract preserved; S02 authorized diagnostic and revocation preserved, fresh grant denied; S03 REST/MCP writes denied, old receipt and authorized audit preserved, revoked credential denied; target room unchanged.');
 });
});

test('S06 maintenance waits for an admitted S04 synthetic model call, preserves earlier receipt and rejects fresh requests without a simulator call',{timeout:90000},async t=>{
 const gate=deferred(),m=await mock(t,{response:async(_request,n)=>{if(n===2)await gate.promise;return reply('room_status_help');}});
 const f=await setup(t,'0031');
 const priorCfg=ok(await f.a.post('ai/config',enabled(10)));
 assert.equal(priorCfg.enabled,true);
 const body={...admin,action:'room_status'},firstOp=randomUUID(),nextOp=randomUUID();
 const prior=ok(await f.a.post('ai/ask',body,firstOp));assert.equal(prior.status,'ok');
 const pending=f.a.post('ai/ask',body,nextOp);
 const switchOp=randomUUID();
 try{
  await m.waitFrames(2);
  rejected(await toggle(f.b,true,0,switchOp),'MAINTENANCE_BUSY');
  assert.deepEqual(ok(await f.b.get(path,admin)),{enabled:false,version:0});
 }finally{gate.resolve();}
 const completed=ok(await pending);assert.equal(completed.status,'ok');
 assert.deepEqual(ok(await toggle(f.b,true,0,switchOp)),{enabled:true,version:1});
 assert.deepEqual(ok(await f.a.post('ai/ask',body,firstOp)),prior);
 assert.deepEqual(ok(await f.a.post('ai/ask',body,nextOp)),completed);
 rejected(await f.a.post('ai/ask',body));
 rejected(await f.b.post('ai/config',{...enabled(10),expectedVersion:1}));
 assert.equal(m.frames.length,2,'a paused store cannot initiate a new model call');
 const disabled=ok(await f.b.post('ai/config',{...enabled(10),enabled:false,expectedVersion:1}));
 assert.equal(disabled.enabled,false);
 assert.deepEqual(ok(await f.a.get(path,admin)),{enabled:true,version:1});
 assert.deepEqual(ok(await toggle(f.b,false,1)),{enabled:false,version:2});
 assert.equal(ok(await f.a.post('ai/config',{...enabled(10),expectedVersion:2})).enabled,true);
 assert.equal(ok(await f.a.post('ai/ask',body)).status,'ok');assert.equal(m.frames.length,3);
 t.diagnostic('Real loopback simulator only: two admitted responses retained; pause conflict leaves state unchanged; fresh paused call absent, disable retained, resume permits one new call.');
});
