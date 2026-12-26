import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {day,hotel} from '../integration-2b1/helpers.mjs';
import {withOperator,platformUser,session,clerkPass,sub,call} from '../integration-s01/platform-fixture.mjs';
import {openHotelBook} from '../integration-s01/hotel-evidence.mjs';
import {snapshot} from '../integration-b02/helpers.mjs';
import {action,purpose,grants,platform,options,setup,allow,newSupport,ok,read,list,audit,revoke,denied,dbClock,waitPast} from './fixture.mjs';
const getGrant=(f,operatorId)=>f.a.post(grants,allow(operatorId)).then(ok);
const getHotelGrants=(client)=>client.get(grants,options).then(ok).then(r=>r.items);
const actors=async(f,op)=>Promise.all([newSupport(op,f.first,f.second,'甲'),newSupport(op,f.first,f.second,'乙')]);
function assertRead(result,grantId,scope,roomCount){
 assert.deepEqual(Object.keys(result).sort(),['grantId','tenantId','propertyId','action','diagnostics'].sort());
 assert.deepEqual(result,{grantId,...scope,action,diagnostics:{roomCount}});
}
test('A01/A13 real hotel-owned consent: active admin only, distinct two customers/three hotels, minimum diagnosis, customer-checkable support records',{timeout:160000},async t=>{
 const f=await setup(t);
 const book=await openHotelBook(f,f.a);
 for(const [store,n] of [[f.sibling,2],[f.foreign,3]]){
   ok(await store.post('business-day/initialize',{businessDay:day}));const seed=await hotel(store);
   for(let i=0;i<n;i++)await seed.room();
 }
 await withOperator(f.root,async op=>{
  const [mine,other]=await actors(f,op);const operator=await platformUser(f,op,f.first,f.second);
  const admin=await session(f.first,'linked-fixture',clerkPass);
  assert.deepEqual(await list(mine.one),[]);assert.deepEqual(await getHotelGrants(f.a),[]);
  assert.deepEqual(ok(await mine.one.get(platform+'/status/'+f.S.tenantId)),{status:'active'});
  const me=ok(await mine.one.get('/me/properties'));assert.deepEqual(me.properties,[]);assert.equal(me.selected,null);
  assert.deepEqual(me.supportOperator,{operatorId:mine.id,displayName:mine.name});
  assert.equal((await mine.one.get('/platform/subscriptions')).status,403);
  assert.equal((await operator.a.get(platform+'/grants')).status,403);
  assert.equal((await admin.get(platform+'/grants')).status,403);
  denied(await read(mine.one,randomUUID(),f.S));
  const operatorInfo=ok(await f.a.get('support/operators/'+mine.id,options));
  assert.deepEqual(operatorInfo,{operatorId:mine.id,displayName:mine.name});
  const deskAttempt=await f.desk.post(grants,{...allow(mine.id),role:'frontdesk'});assert.equal(deskAttempt.status,403);
  const input=allow(mine.id),key=randomUUID(),receipt=ok(await f.a.post(grants,input,key)),g=receipt.grantId;
  assert.deepEqual(receipt,{grantId:g,operationId:key,...f.S,event:'granted'});
  assert.deepEqual(ok(await f.b.post(grants,input,key)),receipt);
  assert.equal((await f.b.post(grants,{...input,operatorId:other.id},key)).status,409);
  assert.equal((await f.sibling.get('support/audit',options)).data.items.length,0);
  for(const c of [f.sibling,f.foreign])assert.deepEqual(await getHotelGrants(c),[]);
  const [view]=await list(mine.two);
  assert.deepEqual([view.grantId,view.tenantId,view.propertyId,view.operatorId,view.displayName,view.purpose,view.actions,view.expiresAt,view.status],[g,f.S.tenantId,f.S.propertyId,mine.id,mine.name,purpose,[action],input.expiresAt,'active']);
  assert.deepEqual(await list(other.one),[]);
  const before=await snapshot(f.root),keyRead=randomUUID();
  assertRead(ok(await read(mine.one,g,f.S,keyRead)),g,f.S,1);
  for(const wrong of [f.T,f.U])denied(await read(mine.two,g,wrong));
  denied(await read(other.two,g,f.S));
  const select=await mine.one.post('/me/properties/select',f.S);
  assert.deepEqual([select.status,select.data.code],[404,'STORE_NOT_AVAILABLE']);
  assert.equal(me.selectionVersion,0,'a dedicated support login cannot obtain a current, positive hotel selection version');
  for(const body of [{category:'room_payment',cents:1,method:'cash'},{category:'room_payment',cents:1,method:'alipay',originalId:book.original}]){
   const r=await mine.one.post('/properties/'+f.S.propertyId+'/reservations/'+book.id+'/folio',{selectionVersion:1,...body});
   assert.deepEqual([r.status,r.data.code],[409,'STORE_SELECTION_CHANGED']);
  }
  assert.deepEqual(await snapshot(f.root),before,'no support reads/denials or platform access may change hotel records');
  const revokeKey=randomUUID();const rev=ok(await revoke(f.a,g,revokeKey));assert.equal(rev.event,'revoked');
  denied(await read(mine.two,g,f.S,keyRead));assert.deepEqual(await list(mine.one),[]);
  assert.deepEqual(ok(await revoke(f.b,g,revokeKey)),rev);assert.deepEqual(ok(await f.b.post(grants,input,key)),receipt);
  assert.equal((await revoke(f.b,g)).status,409);denied(await read(mine.one,g,f.S));assert.deepEqual(await list(mine.two),[]);
  const rows=(await audit(f.b)).filter(x=>x.grantId===g);
  assert.equal(rows.filter(x=>x.event==='granted'&&x.actorId===f.actor&&x.operationId===key).length,1);
  assert.equal(rows.filter(x=>x.event==='revoked'&&x.actorId===f.actor&&x.operationId===revokeKey).length,1);
  assert.equal(rows.filter(x=>x.event==='read'&&x.actorId===mine.id).length,1);
  assert.ok(rows.some(x=>x.event==='read_denied'&&x.actorId===mine.id));
  for(const x of rows){assert.equal(x.tenantId,f.S.tenantId);assert.equal(x.propertyId,f.S.propertyId);assert.ok(Number.isFinite(Date.parse(x.createdAt)));}
  for(const c of [f.sibling,f.foreign])assert.deepEqual(await audit(c),[]);
  assert.equal((await getHotelGrants(f.a)).find(x=>x.grantId===g).status,'revoked');
  t.diagnostic('two customer accounts, 3 properties with 1/2/3 physical rooms; 2 PostgreSQL-backed API processes, 2 distinct support operators; service-only operator and hotel money roles kept separate; known-answer diagnostic 1 room; actual ledger unchanged.');
 });
});
test('real expiry and serial read/revoke, never deliver an earlier diagnostic after revocation',{timeout:120000},async t=>{
 const f=await setup(t);
 await withOperator(f.root,async op=>{
   const mine=await newSupport(op,f.first,f.second),g=(await getGrant(f,mine.id)).grantId;
   const results=await Promise.all([read(mine.two,g,f.S),revoke(f.a,g)]);
   const rows=(await audit(f.b)).filter(x=>x.grantId===g);
   const revoked=rows.find(x=>x.event==='revoked');assert.ok(revoked);assert.equal(results[1].status,200);
   if(results[0].status===200){assertRead(results[0].data,g,f.S,0);const readRow=rows.find(x=>x.event==='read');assert.ok(BigInt(readRow.id)<BigInt(revoked.id));}
   else{denied(results[0]);assert.equal(rows.some(x=>x.event==='read'),false);}
   denied(await read(mine.one,g,f.S));
   const exp=allow(mine.id,(await dbClock(f.root))+2400),grant=ok(await f.a.post(grants,exp)).grantId;
   const k=randomUUID();assertRead(ok(await read(mine.one,grant,f.S,k)),grant,f.S,0);
   await waitPast(f.root,exp.expiresAt);
   denied(await read(mine.two,grant,f.S,k));assert.deepEqual(await list(mine.two),[]);
   assert.equal((await getHotelGrants(f.b)).find(x=>x.grantId===grant).status,'expired');
   assert.ok((await audit(f.b)).some(x=>x.grantId===grant&&x.event==='read_denied'&&x.actorId===mine.id));
 });
});
test('closed or restricted hotel can explicitly grant and revoke; support never resumes own or other tenant sales',{timeout:120000},async t=>{
 const f=await setup(t);await withOperator(f.root,async op=>{
  const mine=await newSupport(op,f.first,f.second),p=await platformUser(f,op,f.first,f.second);
  let version=1;
  for(const state of [['restrict','restricted'],['close','closed']]){
   ok(await call(p.a,f.S.tenantId,{action:state[0],reference:'SYN-S02-'+state[0],expectedVersion:version++}));
   assert.deepEqual(ok(await mine.one.get(platform+'/status/'+f.S.tenantId)),{status:state[1]});
   const id=(await getGrant(f,mine.id)).grantId;assertRead(ok(await read(mine.one,id,f.S)),id,f.S,0);
   ok(await revoke(f.b,id));denied(await read(mine.two,id,f.S));
   assert.equal(ok(await p.a.get(sub(f.S.tenantId))).salesAllowed,false);
   assert.equal(ok(await p.a.get(sub(f.U.tenantId))).salesAllowed,true);
  }
 });
});
test('required audit unavailable: abort the read, no diagnostic returned; recover and disclose once after evidence can be recorded',{timeout:90000},async t=>{
 const f=await setup(t);await withOperator(f.root,async op=>{
  const mine=await newSupport(op,f.first,f.second);
  const id=(await getGrant(f,mine.id)).grantId,initial=await audit(f.a),before=await snapshot(f.root);
  // Disposable in-process database fixture only: exercise an unavailable audit sink.
  await f.root.query("CREATE FUNCTION pms_support.test_s02_offline() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic audit unavailable'; END $$");
  await f.root.query("CREATE TRIGGER test_s02_offline BEFORE INSERT ON pms_support.audit FOR EACH ROW WHEN (NEW.event='read') EXECUTE FUNCTION pms_support.test_s02_offline()");
  try{
   const failed=await read(mine.two,id,f.S);assert.ok(failed.status>=500&&failed.status<=599,JSON.stringify(failed));
   assert.doesNotMatch(JSON.stringify(failed.data),/diagnostics|roomCount|synthetic audit unavailable/i);
   assert.deepEqual(await audit(f.b),initial);
   assert.deepEqual(await snapshot(f.root),before);
  }finally{
   await f.root.query('DROP TRIGGER test_s02_offline ON pms_support.audit');
   await f.root.query('DROP FUNCTION pms_support.test_s02_offline()');
  }
  assertRead(ok(await read(mine.one,id,f.S)),id,f.S,0);
  assert.equal((await audit(f.b)).filter(x=>x.grantId===id&&x.event==='read').length,1);
 });
});
test('invalid scope never silently falls back to unrestricted access; role explicitly active admin, not alternate hotel role',{timeout:90000},async t=>{
 const f=await setup(t);await withOperator(f.root,async op=>{
   // Known synthetic staff has two valid hats at the same property.
   await f.root.query("INSERT INTO pms_app.property_roles VALUES ($1,$2,$3,'manager')",[f.S.tenantId,f.S.propertyId,f.actor]);
   const multi=await f.client(f.first,f.S),mine=await newSupport(op,f.first,f.second);
   const good=allow(mine.id),before=await audit(multi);
   for(const body of [
    {...good,purpose:''},{...good,actions:[]},{...good,purpose:'all'},
    {...good,actions:[action,'edit_folio']},{...good,expiresAt:new Date((await dbClock(f.root))-1e4).toISOString()},
    Object.fromEntries(Object.entries(good).filter(([k])=>k!=='operatorId'))
   ]){
    const r=await multi.post(grants,body);assert.deepEqual([r.status,r.data.code],[422,body.operatorId?'INVALID_SUPPORT_INPUT':'INVALID_IDENTIFIER']);
   }
   assert.equal((await multi.post(grants,{...good,role:'manager'})).status,403);
   assert.deepEqual(await audit(multi),before);assert.deepEqual(await list(mine.one),[]);
   const grant=ok(await multi.post(grants,good));assert.equal((await getHotelGrants(multi)).length,1);
   const bad=await mine.one.post(platform+'/grants/'+grant.grantId+'/read',{...f.S,action:'edit_folio'});
   assert.deepEqual([bad.status,bad.data.code],[422,'INVALID_SUPPORT_INPUT']);assert.doesNotMatch(JSON.stringify(bad.data),/roomCount/);
 });
});
test('role maintenance keeps existing hotel, dormant employee, support and subscription operators separate; rejected registrations are atomic',{timeout:100000},async t=>{
 const f=await setup(t);await withOperator(f.root,async op=>{
  const support=await newSupport(op,f.first,f.second),billing=await platformUser(f,op,f.first,f.second);
  await f.root.query('UPDATE pms_app.tenant_memberships SET enabled=false WHERE tenant_id=$1 AND user_id=$2',[f.S.tenantId,f.clerk]);
  const registrations=async()=>Object.fromEntries(await Promise.all([
   ['hotels','SELECT tenant_id,user_id,enabled FROM pms_app.tenant_memberships ORDER BY tenant_id,user_id'],
   ['property','SELECT tenant_id,id FROM pms_app.properties ORDER BY tenant_id,id'],
   ['users','SELECT id,account_name,enabled FROM pms_app.users ORDER BY id'],
   ['support','SELECT user_id,display_name FROM pms_support.agents ORDER BY user_id'],
   ['billing','SELECT user_id FROM pms_service.platform_operators ORDER BY user_id']
  ].map(async([key,sql])=>[key,(await f.root.query(sql)).rows])));
  const before=await registrations();
  assert.deepEqual(before.support,[{user_id:support.id,display_name:support.name}]);assert.deepEqual(before.billing,[{user_id:billing.actor}]);
  // Isolated migration-owner maintenance operations: the same formal role registration
  // must reject incompatible memberships regardless of which one was recorded first.
  const maintenance=[
   ['INSERT INTO pms_support.agents(user_id,display_name) VALUES($1,$2)',[f.actor,'现任员工']],
   ['INSERT INTO pms_support.agents(user_id,display_name) VALUES($1,$2)',[f.clerk,'停用员工']],
   ['INSERT INTO pms_support.agents(user_id,display_name) VALUES($1,$2)',[billing.actor,'运营人员']],
   ['INSERT INTO pms_service.platform_operators(user_id) VALUES($1)',[support.id]],
   ['INSERT INTO pms_app.tenant_memberships(tenant_id,user_id) VALUES($1,$2)',[f.S.tenantId,support.id]]
  ];
  for(const [sql,params] of maintenance){
   await assert.rejects(f.root.query(sql,params),e=>e.code==='P7528'&&e.message==='PLATFORM_ACCOUNT_SEPARATE');
   assert.deepEqual(await registrations(),before);
  }
  const clash=await op('support-provision',{account:'linked-fixture',password:clerkPass,displayName:'已有员工'});
  assert.equal(clash.code,1);assert.equal(clash.data,null);assert.deepEqual(await registrations(),before);
  const wrong=await op('provision',{account:support.account,tenantId:f.S.tenantId,propertyName:'不应创建的测试门店'});
  assert.equal(wrong.code,1);assert.match(wrong.stderr,/PLATFORM_ACCOUNT_SEPARATE/);assert.deepEqual(await registrations(),before);
 });
});
