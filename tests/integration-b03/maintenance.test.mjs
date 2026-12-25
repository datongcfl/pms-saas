import assert from 'node:assert/strict';
import test from 'node:test';
import pg from 'pg';
import {seed,ok,artifact,board,noWrite,reportUri,releaseUri,lockUri,rp,checkIn,changes,preview,account,DAY,DEPARTURE} from './fixture.mjs';
const period=roomId=>({roomId,begin:DAY+'T00:00',end:DEPARTURE+'T00:00'});
const availability=(c,s)=>c.get('availability',{kind:'overnight',roomTypeId:s.type,begin:DAY,end:DEPARTURE}).then(ok);
test('B03 roles and overlap block both maintenance paths, releasing retained history restores both boards, inventory, assigning/checking in and B02 room change',{timeout:120000},async t=>{
 const f=await seed(t),[s]=f.stores,a=s.admin,db=f.root,m=await f.client(f.secondApi,s.scope,s.manager),d=await f.client(f.firstApi,s.scope,s.desk);
 await f.employee('b03-clean-board',[[s,'housekeeping']]);const hk=await f.client(f.firstApi,s.scope,'b03-clean-board');
 const held=await s.makeRoom('102'),live=await s.makeRoom('103'),target=await s.makeRoom('104');await s.book(held);const liveId=await s.book(live);await checkIn(a,liveId,live);
 const roomState=async(c,role,id)=>(await board(c,role)).rooms.find(z=>z.id===id);
 for(const client of [a,m])for(const r of [held,live]){await noWrite(db,()=>client.post('maintenance',period(r)),409);await noWrite(db,()=>client.post(lockUri(r),{locked:true,revision:1}),409);}
 for(const c of [d,hk]){await noWrite(db,()=>c.post('maintenance',period(s.room)),403);await noWrite(db,()=>c.post(lockUri(s.room),{locked:true,revision:1}),403);}
 const key=ok(await m.post('maintenance',period(s.room))).id;
 assert.ok((await board(a)).maintenancePeriods.some(z=>z.id===key));for(const [c,role] of [[a,'admin'],[hk,'housekeeping']])assert.equal((await roomState(c,role,s.room)).status,'maintenance');
 assert.ok(!(await availability(a,s)).rooms.some(z=>z.id===s.room));
 for(const c of [d,hk])await noWrite(db,()=>c.post(releaseUri(key),{}),403);
 ok(await a.post(releaseUri(key),{}));const history=(await db.query('SELECT released_at,released_by FROM pms_app.room_maintenance_periods WHERE id=$1',[key])).rows;assert.equal(history.length,1);assert.ok(history[0].released_at);assert.ok(history[0].released_by);
 for(const [c,role] of [[d,'frontdesk'],[hk,'housekeeping']]){const b=await board(c,role);assert.equal(b.rooms.find(z=>z.id===s.room).status,'available');assert.ok(!b.blocks.some(z=>z.roomId===s.room&&z.kind==='maintenance'));}
 assert.ok((await availability(a,s)).rooms.some(z=>z.id===s.room));
 const input={action:'move',roomId:s.room,priceMode:'keep_rate'},q=await preview(a,liveId,'move',input);ok(await a.post(rp(liveId,'move'),changes(q,input)));assert.equal((await account(a,liveId)).roomId,s.room);
 const manual=ok(await m.post(lockUri(target),{locked:true,revision:1}));assert.equal((await roomState(hk,'housekeeping',target)).status,'maintenance');
 // Existing catalog path must enforce exactly the same permissions.
 await noWrite(db,()=>d.catalog('room.maintenance',{roomId:target,locked:false,revision:manual.revision}),403);
 ok(await a.post(lockUri(target),{locked:false,revision:manual.revision}));
 const timed=ok(await a.post('maintenance',period(target)));ok(await m.post(releaseUri(timed.id),{}));
 const soft=ok(await a.post('reservations',{kind:'overnight',roomTypeId:s.type,begin:DAY,end:DEPARTURE,channel:'B03'}));
 ok(await d.post(rp(soft.id,'assign'),{roomId:target,revision:soft.revision}));await checkIn(d,soft.id,target);
 await artifact('B03-maintenance-lifecycle.json',{managerCanCreate:true,heldAndInHouseRejected:true,releaseRetainsRow:true,availabilityAndBoardsRecovered:true,realMoveAssignAndCheckIn:true});
});
test('B03 invalid maintenance spans, noncivil dates and invalid fault text reject before entering inventory locks',{timeout:120000},async t=>{
 const f=await seed(t),[s]=f.stores,a=s.admin,gate=new pg.Client({connectionString:f.dbUrls.owner});await gate.connect();
 try{await gate.query('BEGIN');await gate.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[['c06-type',f.S.tenantId,f.S.propertyId,s.type].join('/')]);
  const pid=(await gate.query('SELECT pg_backend_pid() n')).rows[0].n;
  const invalid=[()=>a.post('maintenance',{roomId:s.room,begin:DAY+'T00:00',end:'2027-05-12T00:00'}),()=>a.post('maintenance',{roomId:s.room,begin:'2027-02-30T00:00',end:'2027-03-03T00:00'}),()=>a.post(reportUri(s.room),{impact:'blocking',summary:'甲'.repeat(121)})];let releaseNeeded=false;
  for(const req of invalid){let done=false;const waiting=noWrite(f.root,req,422).finally(()=>{done=true;});waiting.catch(()=>{});let blocks=0;
   for(let i=0;i<100&&!done;i++){blocks=Number((await f.root.query('SELECT count(*) AS n FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))',[pid])).rows[0].n);if(blocks)break;await new Promise(r=>setTimeout(r,20));}
   if(!done){releaseNeeded=true;await gate.query('ROLLBACK');}await waiting;assert.equal(blocks,0,'invalid request entered type lock');assert.equal(releaseNeeded,false,'invalid request failed to settle before lock release');
  }
 }finally{await gate.query('ROLLBACK');await gate.end();}
});
test('B03 released maintenance no longer affects B01 hourly to overnight conversion',{timeout:120000},async t=>{
 const past='2024-04-10',f=await seed(t,{days:[past,past,past]}),[s]=f.stores,a=s.admin;
 ok(await a.post('hourly-rules',{roomTypeId:s.type,baseMinutes:60,bufferMinutes:0,graceMinutes:0,cents:5000,revision:null}));
 const id=ok(await a.post('reservations',{kind:'hourly',roomTypeId:s.type,roomId:s.room,begin:past+'T10:00',end:past+'T11:00',channel:'DIRECT'})).id;
 const lock=ok(await a.post('maintenance',{roomId:s.room,begin:past+'T12:00',end:past+'T14:00'}));
 await checkIn(a,id,s.room);await noWrite(f.root,()=>a.post(rp(id,'convert-overnight'),{}),409);ok(await a.post(releaseUri(lock.id),{}));
 const overnight=ok(await a.post(rp(id,'convert-overnight'),{}));assert.equal(overnight.kind,'overnight');assert.equal(Number((await f.root.query('SELECT count(*) AS n FROM pms_app.room_maintenance_periods WHERE id=$1 AND released_at IS NOT NULL',[lock.id])).rows[0].n),1);
});
