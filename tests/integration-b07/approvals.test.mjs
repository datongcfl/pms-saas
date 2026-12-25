import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {full,ok,DAY,NIGHT2,checkIn,audit,prepare,request,decide,list,noWrite,artifact} from './fixture.mjs';
import {disable} from '../integration-b05/fixture.mjs';
const night={kind:'night-audit'};
test('A05/A13 pending → independent decision → real business result on two API processes',{timeout:200000},async t=>{
 const f=await full(t),[s,other,foreign]=f.stores;const admin=s.admin,manager=await f.client(f.firstApi,s.scope,s.manager);
 const desk=await f.client(f.secondApi,s.scope,s.desk);const secondName='b07-second-manager';await f.employee(secondName,[[s,'manager']]);const manager2=await f.client(f.secondApi,s.scope,secondName);
 const n=async(table)=>Number((await f.root.query('select count(*) n from pms_app.'+table+' where property_id=$1',[s.scope.propertyId])).rows[0].n);
 const archived=()=>f.root.query('select business_day::text d,posted_cents::int cents from pms_app.day_audits where property_id=$1 order by d',[s.scope.propertyId]).then(x=>x.rows);
 const id=await s.book();await checkIn(admin,id,s.room);await audit(admin); // genuine first night, not a database fixture
 await t.test('A05 same-day catch-up: race two authorized reviewers; receipt replay and stale independent request do not advance a second day',async()=>{
  const r=await request(admin,'admin',night),old=await request(admin,'admin',night);assert.equal(r.preview.businessDay,NIGHT2);
  for(const x of [other,foreign]) assert.deepEqual(await list(x.admin,'admin'),[],'no other-store request');
  await noWrite(f.root,()=>decide(admin,'admin',r),403);
  const reviewers=[manager,manager2],keys=[randomUUID(),randomUUID()];
  const result=await Promise.all(reviewers.map((a,i)=>decide(a,'manager',r,'approve',keys[i])));
  assert.deepEqual(result.map(x=>x.status).sort(),[200,409]);const winner=result.findIndex(x=>x.status===200);assert.equal(result[winner].data.status,'approved');
  assert.deepEqual(ok(await decide(reviewers[winner],'manager',r,'approve',keys[winner])),result[winner].data);
  const receipt=ok(await reviewers[winner].get('operations/'+keys[winner],{command:'approval.approve',role:'manager'}));
  assert.deepEqual(receipt,{status:'completed',result:result[winner].data});
  assert.deepEqual(await archived(),[{d:DAY,cents:12050},{d:NIGHT2,cents:12050}]);assert.equal(await n('nightly_postings'),2);
  await noWrite(f.root,()=>decide(manager,'manager',old),409);
  const nextPreview=ok(await admin.get('night-audit/preview'));assert.equal(nextPreview.businessDay,'2027-04-12');assert.equal(nextPreview.ready,false,'still-occupied room has no frozen third night');
  assert.equal((await prepare(other.admin,'admin',night)).businessDay,DAY);
  await artifact('B07-a05',{requestDay:NIGHT2,decisionStatuses:result.map(x=>x.status),winnerReplayIdentical:true,archived:await archived(),otherPropertyDay:DAY});
 });
 await t.test('B01 special limits: a permitted requester cannot self-authorize, reviewing manager needs own allowance; revoked, changed-price and rejected applications do not move a cent',async()=>{
  const slot=await s.makeRoom('119'),later=await s.book(slot,'2027-04-12','2027-04-13');
  const fields={kind:'price-adjust',reservationId:later,deltaCents:263};const p='reservations/'+later+'/price-adjustments';
  const applied=()=>f.root.query('select delta_cents::int cents from pms_app.price_adjustments where reservation_id=$1 order by sequence',[later]).then(r=>r.rows.map(x=>x.cents));
  const r=await request(desk,'frontdesk',fields);await noWrite(f.root,()=>decide(desk,'frontdesk',r),403);
  assert.equal((await list(desk,'frontdesk')).filter(x=>x.id===r.id).length,1);
  const denied=await decide(manager,'manager',r);assert.ok([403,409].includes(denied.status),JSON.stringify(denied));assert.deepEqual(await applied(),[]);
  ok(await admin.post('price-limits',{role:'manager',limitCents:500,revision:null}));
  const same=await request(desk,'frontdesk',fields);
  assert.equal(ok(await decide(manager,'manager',same)).status,'approved');assert.deepEqual(await applied(),[263]);
  await noWrite(f.root,()=>decide(manager,'manager',r),409);
  const reject=await request(desk,'frontdesk',{...fields,deltaCents:100});assert.equal(ok(await decide(manager,'manager',reject,'reject')).status,'rejected');
  await noWrite(f.root,()=>decide(manager2,'manager',reject),409);assert.deepEqual(await applied(),[263]);
  const last=await request(desk,'frontdesk',{...fields,deltaCents:17});await disable(admin,s,s.deskId);
  const blocked=await decide(manager2,'manager',last);assert.ok([403,409].includes(blocked.status),JSON.stringify(blocked));
  assert.deepEqual(await applied(),[263]);const state=ok(await manager.get(p,{role:'manager'}));assert.equal(state.accumulatedAbsCents,263);
  await artifact('B07-price',{onlyAppliedDeltaCents:263,limit:500,blockedBeforeGrant:denied.status,withdrawnRequester:blocked.status,rejectedTerminal:true});
 });

 await t.test('51 separate approval proposals: two pages exactly match submitted ids; same owner in another store cannot reuse that page cursor',async()=>{
  const actor=other.admin,id=await other.book(),ids=[];let prior;
  for(let cents=1;cents<=51;cents++){const r=await request(actor,'admin',{kind:'price-adjust',reservationId:id,deltaCents:cents});ids.push(r.id);prior=r;}
  const first=ok(await actor.get('approvals',{role:'admin'}));assert.equal(first.approvals.length,50);assert.equal(first.hasMore,true);assert.equal(typeof first.nextCursor,'string');
  const second=ok(await actor.get('approvals',{role:'admin',cursor:first.nextCursor}));
  assert.equal(second.approvals.length,1);assert.equal(second.hasMore,false);assert.equal(second.nextCursor,null);
  assert.deepEqual([...first.approvals,...second.approvals].map(v=>v.id).sort(),ids.sort());
  assert.equal((await admin.get('approvals',{role:'admin',cursor:first.nextCursor})).status,422);
  const mgr=await f.client(f.secondApi,other.scope,other.manager);
  const switched=await actor.call('/me/properties/select',s.scope);assert.equal(switched.status,200);
  await noWrite(f.root,()=>decide(mgr,'manager',prior),409,'APPROVAL_REQUESTER_STALE');
  assert.equal(ok(await mgr.get('reservations/'+id+'/price-adjustments',{role:'manager'})).accumulatedAbsCents,0);
 });
});
