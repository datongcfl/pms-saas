import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {setTimeout as pause} from 'node:timers/promises';
import {deferred,setup,config,enabled,admin,ask,usage,request,marker,noMarkers,ok,reply,sharedSession} from './fixture.mjs';
import {openHotelBook,settleHotelBook} from '../integration-s01/hotel-evidence.mjs';
import {day,next,hotel} from '../integration-2b1/helpers.mjs';
import {snapshot} from '../integration-b02/helpers.mjs';
import {keypair,app,approve,roomState} from '../integration-s03/fixture.mjs';
const max={timeout:180000};
test('S04 default disabled, approved simulator only, no model leaves ordinary hotel work intact',max,async t=>{
 const f=await setup(t,{model:false});
 assert.equal(ok(await f.a.get(config,admin)).enabled,false);
 assert.equal(ok(await request(f.a)).status,'disabled');
 const arbitrary=await f.a.post(config,{...enabled(),endpointId:'unapproved-synthetic'});
 assert.deepEqual([arbitrary.status,arbitrary.data?.code],[422,'INVALID_AI_INPUT']);
 for(const extra of [{apiKey:'synthetic-unused-key'},{url:'not-an-approved-endpoint'}]){
  const refused=await f.a.post(config,{...enabled(),...extra});assert.deepEqual([refused.status,refused.data?.code],[422,'INVALID_AI_INPUT']);
 }
 const missing=await f.a.post(config,enabled());
 assert.deepEqual([missing.status,missing.data?.code],[409,'AI_MODEL_NOT_CONFIGURED']);
 assert.equal((await f.desk.post(config,{...enabled(),role:'frontdesk'})).status,403);
 assert.equal(f.frames.length,0);
 const book=await openHotelBook(f,f.a);await settleHotelBook(f,f.a,f.b,book);
 assert.equal(f.frames.length,0);
});
test('S04 A10: actual authorized business notes, synthetic phone/ID/remark and extra response fields never appear in model requests, results, context or business audit',max,async t=>{
 const marks=marker(),fakePhone='10000000000',fakeId='00000019990101000X';
 const sensitive=[...marks,fakePhone,fakeId],returns=[];
 const f=await setup(t,{response:(r,i)=>i===3?reply('room_status_help',{raw:marks[1]}):reply('room_status_help')});
 const book=await openHotelBook(f,f.a);
 const invoice='reservations/'+book.id+'/invoice-note',note=marks[2]+' '+fakePhone+' '+fakeId;
 // Legitimate order-local business data, stored only in the synthetic database.
 const input={...admin,revision:0,status:'issued',title:marks[0],taxNumber:marks[1],note};
 ok(await f.a.post(invoice,input));const permitted=ok(await f.b.get(invoice,admin));
 assert.ok(permitted.note===note&&permitted.taxNumber===marks[1],'authorized original invoice fields not preserved');
 const policy=ok(await f.a.post(config,enabled()));assert.equal(policy.secretRef,'synthetic-local');
 const session=await sharedSession(f,f.S),before=await snapshot(f.root),first=ok(await request(session.a,'room_status',{note}));
 returns.push(first);noMarkers([first,...f.frames],sensitive,'first model call');assert.equal(first.status,'ok');assert.equal(f.frames.length,1);
 assert.deepEqual(Object.keys(f.frames[0].wire).sort(),['messages','model']);
 assert.equal(f.frames[0].wire.model,'local-synthetic');assert.equal(f.frames[0].wire.messages.length,1);
 assert.equal(f.frames[0].path,'/s04/simulate');assert.equal(f.frames[0].method,'POST');
 assert.deepEqual(f.frames[0].body,{action:'room_status',context:null,note:'[redacted]'});
 const second=ok(await request(session.a,'room_status',{context:first.requestId,note:sensitive.join(' ').slice(0,160)}));
 returns.push(second);noMarkers([second,...f.frames],sensitive,'context call');assert.equal(second.status,'ok');assert.deepEqual(f.frames[1].body.context,{action:'room_status',answerCode:'room_status_help'});
 const corrupt=ok(await request(session.a,'room_status',{context:second.requestId}));returns.push(corrupt);noMarkers(corrupt,sensitive,'invalid model output');assert.equal(corrupt.status,'invalid_response');assert.equal('answer' in corrupt,false);
 const again=ok(await request(session.a,'room_status',{context:second.requestId}));returns.push(again);assert.equal(again.status,'ok');
 noMarkers(f.frames,sensitive,'local mock requests');noMarkers(returns,sensitive,'all model responses');
 const after=await snapshot(f.root);
 for(const tab of ['reservations','folio_entries','order_invoice_notes','audit_events','operations','outbox']){
  const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
  assert.ok(hash(after[tab])===hash(before[tab]),tab+' changed by read-only model tasks');
  if(tab!=='order_invoice_notes')noMarkers(after[tab],sensitive,tab);
 }
 // Persisted model records are intentionally checked separately from authorized business notes.
 const names=(await f.root.query("SELECT schemaname,tablename FROM pg_tables WHERE schemaname IN ('pms_ai','pms_model') ORDER BY schemaname,tablename")).rows;
 assert.ok(names.length,'model governance must persist auditable records');
 for(const {schemaname,tablename} of names){assert.match(tablename,/^[a-z_][a-z0-9_]*$/);const rows=(await f.root.query('SELECT to_jsonb(x) AS row FROM '+schemaname+'.'+tablename+' x')).rows;noMarkers(rows,sensitive,'model table '+tablename);}
 await settleHotelBook(f,f.a,f.b,book);
});
test('S04 concurrent quota across two API instances, original operation recovery, used and held accounting; AI does not mutate reservation',max,async t=>{
 const gate=deferred(),marks=marker();
 const f=await setup(t,{response:async()=>{await gate.promise;return reply('room_status_help');}});
 t.after(()=>gate.resolve());
 ok(await f.a.post(config,enabled(1)));
 const session=await sharedSession(f,f.S),op=randomUUID(),first=request(session.a,'room_status',{},op);
 try{
  await f.waitFrames(1);
  const u=ok(await f.b.get(usage,admin));assert.deepEqual([u.used,u.held,u.limit,u.attempted],[0,1,1,1]);
  const r=ok(await request(session.a,'room_status',{},op));assert.equal(r.status,'pending');
  const independentlySignedIn=await request(f.b,'room_status',{},op);assert.equal(independentlySignedIn.status,403);
  const other=await Promise.all(Array.from({length:10},(_,i)=>request(i%2?f.a:f.b)));
  for(const result of other)assert.equal(ok(result).status,'quota');
  assert.equal(f.frames.length,1);
 }finally{gate.resolve();}
 const finished=ok(await first);assert.equal(finished.status,'ok');
 assert.deepEqual(ok(await request(session.a,'room_status',{},op)),finished);
 const total=ok(await f.b.get(usage,admin));assert.deepEqual([total.used,total.held,total.limit,total.attempted],[1,0,1,1]);
 assert.equal(f.frames.length,1);noMarkers(f.frames,marks,'quota requests');
 const book=await openHotelBook(f,f.a);await settleHotelBook(f,f.a,f.b,book);
});

test('S04 timeout and invalid model response are counted and safely degrade; independent hotel settlement continues across two API processes',max,async t=>{
 const delayed=deferred(),marks=marker();
 const f=await setup(t,{response:async(r,i)=>i===1?(await delayed.promise,reply('room_status_help')):{status:500,body:{message:marks[0]}}});
 t.after(()=>delayed.resolve());
 ok(await f.a.post(config,enabled(2)));const book=await openHotelBook(f,f.a);
 const session=await sharedSession(f,f.S),key=randomUUID();const timedOut=ok(await request(session.a,'room_status',{note:marks[1]},key));delayed.resolve();
 assert.equal(timedOut.status,'timeout');noMarkers(timedOut,marks,'timeout receipt');
 assert.deepEqual(ok(await request(session.a,'room_status',{note:marks[1]},key)),timedOut);
 const error=ok(await request(f.b,'room_status',{note:marks[2]}));
 assert.ok(['unavailable','invalid_response'].includes(error.status));noMarkers(error,marks,'model failure receipt');
 assert.equal(f.frames.length,2);noMarkers(f.frames,marks,'timeout and error requests');
 const denied=ok(await request(f.a));assert.equal(denied.status,'quota');assert.equal(f.frames.length,2);
 const u=ok(await f.a.get(usage,admin));assert.deepEqual([u.used,u.held,u.limit,u.attempted,u.success,u.failed,u.timedOut],[2,0,2,2,0,1,1]);
 await settleHotelBook(f,f.a,f.b,book);
});
test('S04 three synthetic properties with separate contexts and quotas; S03 ordinary separately approved execution remains required',max,async t=>{
 const f=await setup(t);for(const c of [f.a,f.sibling,f.foreign])ok(await c.post(config,enabled(3)));
 const session=await sharedSession(f,f.S),first=ok(await request(session.a));assert.equal(first.status,'ok');
 const newLogin=await sharedSession(f,f.S);
 const cleanStartCount=f.frames.length;const noOldLogin=await request(newLogin.a,'room_status',{context:first.requestId});
 assert.equal(noOldLogin.status,403);assert.equal(f.frames.length,cleanStartCount);
 for(const c of [f.sibling,f.foreign]){
  const baseline=ok(await c.get(usage,admin));assert.equal(baseline.used,0);
  const before=f.frames.length;
  const rejected=await request(c,'room_status',{context:first.requestId});
  assert.ok([403,409,422].includes(rejected.status),'a different property cannot consume prior context');
  assert.equal(f.frames.length,before);assert.deepEqual(ok(await c.get(usage,admin)),baseline);
  const independent=ok(await request(c));assert.equal(independent.status,'ok');
  assert.equal(f.frames.at(-1).body.context,null);
 }
 // Normal store switching on one authenticated session invalidates the old
 // history even if the user returns to the original hotel.
 await session.select(f.T);const switchedBefore=f.frames.length;
 const cross=await request(session.a,'room_status',{context:first.requestId});assert.equal(cross.status,403);assert.equal(f.frames.length,switchedBefore);
 await session.select(f.S);const returned=await request(session.a,'room_status',{context:first.requestId});assert.equal(returned.status,403);assert.equal(f.frames.length,switchedBefore);
 // Actual S03 workflow remains separately scoped and requires the existing store-admin approval.
 okHotel(await f.a.post('business-day/initialize',{businessDay:day}));
 const h=await hotel(f.a),room=await h.room(),order=okHotel(await f.a.post('reservations',{kind:'overnight',begin:day,end:next,channel:'SYN',roomTypeId:h.type}));
 const g=await keypair(f.a),external=app(f.second,f.S,g.credential),op=randomUUID();
 const q=ok(await external.cmd('assign_room',{reservationId:order.id,roomId:room,revision:order.revision},op));
 assert.equal(q.status,'pending');assert.equal((await external.exec(q.approvalId,op)).status,409);
 assert.equal((await roomState(f,order.id)).room,null);
 ok(await approve(f.a,q.approvalId));ok(await external.exec(q.approvalId,op));assert.equal((await roomState(f,order.id)).room,room);
 function okHotel(r){assert.ok([200,201].includes(r.status),'hotel status '+r.status);return r.data;}
});

test('S04 permission change and disable during an ordinary in-flight task leave no actionable old answer; no new call after disable',max,async t=>{
 const gate=deferred(),f=await setup(t,{response:async()=>{await gate.promise;return reply('room_status_help');}});
 t.after(()=>gate.resolve());
 const configured=ok(await f.a.post(config,enabled(5)));
 // A separate legitimate store-admin actor can be revoked while a request is pending.
 await f.root.query("INSERT INTO pms_app.property_roles VALUES ($1,$2,$3,'admin')",[f.S.tenantId,f.S.propertyId,f.clerk]);
 const actor=await f.client(f.second,f.S,'linked-clerk'),id=randomUUID(),pending=request(actor,'room_status',{},id);
 try{
  await f.waitFrames(1);
  assert.equal((await f.a.changeAccess(f.clerk,false)).status,204);
  const current=ok(await f.a.get(config,admin));
  ok(await f.a.post(config,{...admin,enabled:false,endpointId:null,dailyLimit:5,expectedVersion:current.version}));
 }finally{gate.resolve();}
 const old=await pending;assert.ok(old.status>=400||!('answer' in old.data),'revoked actor must not get old rendered answer');
 const replay=await request(actor,'room_status',{},id);assert.ok([401,403,409].includes(replay.status));
 assert.equal(ok(await request(f.b)).status,'disabled');assert.equal(f.frames.length,1);
 // A revoked in-flight owner cannot finish; the expired reservation is unknown,
 // never claimed as a confirmed transport timeout nor dispatched again.
 for(let i=0;i<55;i++){const u=ok(await f.b.get(usage,admin));if(u.unresolved===1){assert.equal(u.used,1);assert.equal(u.held,0);assert.equal(u.timedOut,0);break;}assert.ok(i<54,'unresolved usage did not settle at reservation deadline');await pause(250);}
 assert.equal(f.frames.length,1);
});

test('S04 owner-approved use scope: legitimate on-duty front desk and manager can ask, but only admin configures and sees management data; housekeeping and other stores cannot use it',max,async t=>{
 const f=await setup(t);ok(await f.a.post(config,enabled(10)));
 // Distinct fixture roles created for the same synthetic employee by the test
 // administrator. Each call is through the normal server-selected legal role.
 for(const role of ['manager','housekeeping'])await f.root.query('INSERT INTO pms_app.property_roles VALUES ($1,$2,$3,$4)',[f.S.tenantId,f.S.propertyId,f.clerk,role]);
 const desk=await f.client(f.second,f.S,'linked-clerk');
 const states=await Promise.all(['frontdesk','manager'].map(role=>desk.get('ai/status',{role})));
 for(const r of states){const state=ok(r);assert.deepEqual(Object.keys(state).sort(),['available','configured','enabled','version']);assert.equal(state.enabled,true);assert.equal(state.available,10);assert.equal(state.configured,true);
  for(const field of ['secretRef','endpointId','credential','apiKey','modelUrl','used','held','attempted','success','failed','timedOut','unresolved'])assert.equal(field in state,false,field+' exposed to use-only role');
 }
 const context=ok(await request(desk,'room_status',{role:'frontdesk'}));assert.equal(context.status,'ok');
 const front=await request(desk,'room_status',{role:'frontdesk',context:context.requestId});assert.equal(ok(front).status,'ok');
 const count=f.frames.length;assert.equal((await request(desk,'room_status',{role:'manager',context:context.requestId})).status,403);
 const owner=ok(await request(f.a,'room_status'));
 assert.equal((await request(desk,'room_status',{role:'frontdesk',context:owner.requestId})).status,403);
 assert.equal((await request(desk,'room_status',{role:'frontdesk'},owner.requestId)).status,403);
 assert.equal(f.frames.length,count+1);
 const manager=ok(await request(desk,'shift_guidance',{role:'manager'}));assert.equal(manager.status,'ok');
 for(const role of ['frontdesk','manager']){
  assert.equal((await desk.get(config,{role})).status,403);
  assert.equal((await desk.get(usage,{role})).status,403);
  assert.equal((await desk.post(config,{...enabled(),role,expectedVersion:1})).status,403);
 }
 const baseline=f.frames.length;
 assert.equal((await desk.get('ai/status',{role:'housekeeping'})).status,403);
 assert.equal((await request(desk,'room_status',{role:'housekeeping'})).status,403);
 assert.equal(ok(await request(f.sibling)).status,'disabled');assert.equal(ok(await request(f.foreign)).status,'disabled');
 assert.equal(f.frames.length,baseline);
 assert.equal((await f.a.changeAccess(f.clerk,false)).status,204);
 for(const role of ['frontdesk','manager'])assert.ok([401,403,409].includes((await request(desk,'room_status',{role})).status));
 assert.equal(f.frames.length,baseline);
});
