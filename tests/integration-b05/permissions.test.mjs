import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {hashPassword} from '../../dist/server/packages/identity/src/secrets.js';
import test from 'node:test';
import {fast,full,begin,preview,history,seal,hand,ok,disable,artifact,noWrite,snapshot,PASS,DAY,rp,checkIn,audit} from './fixture.mjs';
import {charge,adjust,uri} from '../integration-b04/fixture.mjs';

test('successor must personally authenticate and remain eligible; participant-only history follows stable identity, not shop nicknames, other shops or old roles',{timeout:150000},async t=>{
 const f=await full(t),[s,s2,s3]=f.stores,a=s.admin,db=f.root;
 const desk=await f.client(f.firstApi,s.scope,s.desk),manager=await f.client(f.secondApi,s.scope,s.manager);
 const otherDeskName='shift-second-staff',otherDeskId=await f.employee(otherDeskName,[[s,'frontdesk']]),peer=await f.client(f.secondApi,s.scope,otherDeskName);
 const labelMap=[{alias:'张前台',id:s.deskId},{alias:'张前台',id:otherDeskId}];assert.equal(labelMap[0].alias,labelMap[1].alias);assert.notEqual(labelMap[0].id,labelMap[1].id);
 const cleanerName='shift-cleaner',cleanerId=await f.employee(cleanerName,[[s,'housekeeping']]),cleaner=await f.client(f.secondApi,s.scope,cleanerName);
 await begin(desk,1100,'frontdesk');const old=await preview(desk,'frontdesk');
 assert.ok(old.successors.some(x=>x.userId===s.managerId));assert.ok(old.successors.some(x=>x.userId===otherDeskId));assert.ok(!old.successors.some(x=>[cleanerId,s2.deskId,s3.deskId,s.deskId].includes(x.userId)));
 const write=(c,body)=>c.post('shifts/handover',body);
 for(const [target,pw] of [[s.managerId,'wrong-synthetic-only'],[cleanerId,PASS],[s2.deskId,PASS],[s3.deskId,PASS],[s.deskId,PASS]]){
  const before=await snapshot(db),r=await write(desk,hand(old,target,pw,1100,'frontdesk'));assert.ok([403,409].includes(r.status),'ineligible successor not rejected: '+r.status);assert.deepEqual(await snapshot(db),before);
 }
 await noWrite(db,()=>write(peer,hand(old,s.managerId,PASS,1100,'frontdesk')),403);
 for(const path of ['shifts/preview','shifts/history'])await noWrite(db,()=>cleaner.get(path,{role:'housekeeping'}),403);
 await noWrite(db,()=>cleaner.post('shifts/open',{role:'housekeeping',version:old.version,openingCashCents:0}),403);
 await disable(a,s,s.managerId);
 const after=await preview(desk,'frontdesk');assert.ok(!after.successors.some(x=>x.userId===s.managerId));
 const r=await write(desk,hand(after,s.managerId,PASS,1100,'frontdesk'));assert.ok([403,409].includes(r.status));
 // No role-removal API exists in this milestone; ONLY seed the revoked-role condition,
 // then use the actual authenticated public B05 API to verify it fails closed.
 await db.query("DELETE FROM pms_app.property_roles WHERE tenant_id=$1 AND property_id=$2 AND user_id=$3 AND role='frontdesk'",[s.scope.tenantId,s.scope.propertyId,otherDeskId]);
 const removed=await preview(desk,'frontdesk');assert.ok(!removed.successors.some(x=>x.userId===otherDeskId));
 const refused=await write(desk,hand(removed,otherDeskId,PASS,1100,'frontdesk'));assert.ok([403,409].includes(refused.status));
 await db.query("INSERT INTO pms_app.property_roles(tenant_id,property_id,user_id,role) VALUES($1,$2,$3,'frontdesk')",[s.scope.tenantId,s.scope.propertyId,otherDeskId]);
 await disable(a,s,s.managerId,true);
 const approved=await preview(desk,'frontdesk');ok(await write(desk,hand(approved,s.managerId,PASS,1100,'frontdesk')));
 // Reactivating the employee does not reactivate a stale store selection.
 await noWrite(db,()=>manager.get('shifts/preview',{role:'manager'}),403,'STORE_ROLE_REQUIRED');
 const reselected=await f.client(f.secondApi,s.scope,s.manager);
 assert.equal((await preview(reselected,'manager')).ownerId,s.managerId);
 assert.equal((await history(desk,'frontdesk')).items[0].shiftId,old.shiftId);
 assert.equal((await history(a)).items[0].shiftId,old.shiftId);
 assert.ok(!(await history(peer,'frontdesk')).items.some(x=>x.shiftId===old.shiftId));
 for(const other of [s2,s3])assert.deepEqual((await history(other.admin)).items,[]);
 await artifact('B05-scopes.json',{stores:3,tenants:2,aliasFixture:'two distinct stable IDs with same synthetic roster nickname; not a product display-name field',wrongPasswordRefused:true,revokedAccessRefused:true,revokedRoleReadiedByFixtureOnly:true,noOtherStaffHistory:true});
});

test('new schema, normal old paths still work: B01 admin adjusts role limits, B03 fault released, B04 void and post-audit reduction affect charges not cash',{timeout:120000},async t=>{
 const f=await full(t),s=f.stores[0],a=s.admin,b=await f.client(f.secondApi,s.scope,s.owner);
 for(const [role,limitCents] of [['frontdesk',910],['manager',2040]])assert.deepEqual(ok(await a.post('price-limits',{role,limitCents,revision:null})),{role,limitCents,revision:1});
 await begin(a);const id=await s.book();await checkIn(a,id,s.room);
 const fault=ok(await b.post('rooms/'+s.room+'/faults',{role:'admin',impact:'advisory',summary:'合成房务核查'}));
 ok(await a.post('room-faults/'+fault.id+'/resolve',{role:'admin',resolutionNote:'核实已修'}));
 const e=ok(await a.post(uri(id),charge(DAY,230))),e2=ok(await b.post(uri(id),charge(DAY,120)));
 ok(await a.post(uri(id)+'/'+e2.id+'/void',adjust(DAY)));await audit(a);
 ok(await a.post(uri(id)+'/'+e.id+'/reduce',adjust('2027-04-11',30)));
 const roll=ok(await a.get(uri(id),{role:'admin'}));assert.equal(roll.netCents,200);
 ok(await b.post(rp(id,'folio'),{category:'room_payment',method:'wechat',cents:810}));
 const q=await preview(a);assert.deepEqual([q.summary.count,q.summary.netCents,q.summary.cashNetCents],[1,810,0]);
});

test('owner decision: only an authorized store manager/admin may explicitly close for a disabled/ineligible owner; require successor identity, preserve original owner separately from operator',{timeout:180000},async t=>{
 const f=await full(t),[s,s2]=f.stores,a=s.admin,m=await f.client(f.secondApi,s.scope,s.manager),d=await f.client(f.firstApi,s.scope,s.desk);
 const peerName='b05-staff-other',peerId=await f.employee(peerName,[[s,'frontdesk']]),peer=await f.client(f.secondApi,s.scope,peerName);
 const adminId=(await f.root.query('SELECT id FROM pms_app.users WHERE account_name=$1',[s.owner])).rows[0].id;
 await begin(d,11,'frontdesk');const before=await preview(d,'frontdesk');
 await noWrite(f.root,()=>m.post('shifts/handover',hand(before,peerId,PASS,11,'manager',{takeoverConfirmed:true})),403);
 await disable(a,s,s.deskId);const q=await preview(m,'manager');assert.equal(q.ownerId,s.deskId);assert.equal(q.takeoverRequired,true);
 await noWrite(f.root,()=>m.post('shifts/handover',hand(q,peerId,PASS,11,'manager')),409,'SHIFT_TAKEOVER_CONFIRMATION_REQUIRED');
 assert.equal((await preview(peer,'frontdesk')).canOperate,false);await noWrite(f.root,()=>peer.post('shifts/handover',hand(q,s.managerId,PASS,11,'frontdesk',{takeoverConfirmed:true})),403);
 const wrong=await m.post('shifts/handover',hand(q,s2.deskId,PASS,11,'manager',{takeoverConfirmed:true}));assert.ok([403,409].includes(wrong.status));
 const badPass=await m.post('shifts/handover',hand(q,peerId,'bad-synthetic',11,'manager',{takeoverConfirmed:true}));assert.ok([403,409].includes(badPass.status));
 await noWrite(f.root,()=>m.post('shifts/seal',seal(q,11,'manager',{takeoverConfirmed:true})),409,'SHIFT_SUCCESSOR_AVAILABLE');
 ok(await m.post('shifts/handover',hand(q,peerId,PASS,11,'manager',{takeoverConfirmed:true})));
 const closed=(await history(a)).items.find(x=>x.shiftId===q.shiftId);
 assert.deepEqual([closed.ownerId,closed.actorId,closed.successorId,closed.takeoverReason],[s.deskId,s.managerId,peerId,'owner_ineligible']);
 // Simulated removal of this active owner's only eligible role, without deleting old account or role-independent receipts.
 await f.root.query("DELETE FROM pms_app.property_roles WHERE tenant_id=$1 AND property_id=$2 AND user_id=$3 AND role='frontdesk'",[s.scope.tenantId,s.scope.propertyId,peerId]);
 await disable(a,s,s.managerId);const only=await preview(a);
 assert.deepEqual(only.successors.map(x=>x.userId),[adminId]);await noWrite(f.root,()=>a.post('shifts/seal',seal(only,0,'admin',{takeoverConfirmed:true})),409,'SHIFT_SUCCESSOR_AVAILABLE');
 ok(await a.post('shifts/handover',hand(only,adminId,PASS,0,'admin',{takeoverConfirmed:true})));
 const last=(await history(a)).items.find(x=>x.shiftId===only.shiftId);
 assert.deepEqual([last.ownerId,last.actorId,last.successorId,last.takeoverReason],[peerId,adminId,adminId,'owner_ineligible']);
 await artifact('B05-takeover.json',{activeOwnerNormal:true,notOwnerFrontdeskRejected:true,disabledOwnerManager:true,roleRevokedOwnerAdmin:true,successorStillAuthenticated:true,originalOwnerAndActualOperatorSeparated:true,adminsCannotSealIfAnyEligibleSuccessor:true});
});


test('two independent synthetic accounts with the exact same displayed employee label cannot read or sign one another’s shift by label',{timeout:105000},async t=>{
 const f=await fast(t),db=f.root,pw='synthetic-2a-employee';
 const suffix=randomUUID().slice(-8),ids=[randomUUID(),randomUUID()].map(x=>x.slice(0,-8)+suffix),names=['cashier-zhang-one','cashier-zhang-two'],digest=await hashPassword(pw);
 // The collision is intentionally generated, not left to chance; enrollment UI does
 // not let the author choose stable IDs. Subsequent login/select/open/read use HTTP.
 for(const [i,id] of ids.entries()){
  await db.query('INSERT INTO pms_app.users(id,account_name) VALUES($1,$2)',[id,names[i]]);
  await db.query('INSERT INTO pms_identity.credentials(user_id,password_digest) VALUES($1,$2)',[id,digest]);
  await db.query('INSERT INTO pms_app.tenant_memberships(tenant_id,user_id) VALUES($1,$2)',[f.S.tenantId,id]);
  await db.query("INSERT INTO pms_app.property_roles(tenant_id,property_id,user_id,role) VALUES($1,$2,$3,'frontdesk')",[f.S.tenantId,f.S.propertyId,id]);
  await db.query('INSERT INTO pms_identity.property_access(tenant_id,property_id,user_id) VALUES($1,$2,$3)',[f.S.tenantId,f.S.propertyId,id]);
 }
 const [first,second]=await Promise.all(names.map((n,i)=>f.client(i?f.second:f.first,f.S,n)));
 await begin(f.a);const firstSnapshot=await preview(f.a);
 const employees=firstSnapshot.successors.filter(x=>ids.includes(x.userId));assert.equal(employees.length,2);assert.equal(employees[0].label,employees[1].label);assert.notEqual(employees[0].userId,employees[1].userId);
 ok(await f.a.post('shifts/handover',hand(firstSnapshot,ids[0],pw)));
 const active=await preview(first,'frontdesk');assert.equal(active.ownerId,ids[0]);assert.equal((await preview(second,'frontdesk')).summary,null);
 await noWrite(db,()=>second.post('shifts/handover',hand(active,f.actor,pw,0,'frontdesk')),403);
 ok(await first.post('shifts/handover',hand(active,f.actor,pw,0,'frontdesk')));
 assert.ok((await history(first,'frontdesk')).items.some(r=>r.shiftId===active.shiftId));
 assert.equal((await history(second,'frontdesk')).items.length,0);
 await artifact('B05-same-label.json',{matchingActualDisplayLabel:true,distinctStableEmployeeIds:true,unrelatedHistoryRecords:0,otherPersonCannotSign:true});
});
