import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {seed,ok,artifact,dirty,board,snapshot,noWrite,injected,assignUri,reportUri,resolveUri,releaseUri,lockUri,DAY,DEPARTURE} from './fixture.mjs';
test('B03 final audit failures rollback every row and ID; lost report response queried and replayed by same actor across API processes',{timeout:120000},async t=>{
 const f=await seed(t),[s,other,tenant2]=f.stores,a=s.admin,b=await f.client(f.secondApi,s.scope,s.owner),db=f.root,{task}=await dirty(f,s);
 const fault=ok(await a.post(reportUri(s.room),{impact:'advisory',summary:'插座松动'}));
 const period=ok(await b.post('maintenance',{roomId:s.room,begin:DAY+'T12:00',end:DEPARTURE+'T12:00'}));
 for(const [path,body]of [[assignUri(task),{assignedTo:s.deskId}],[reportUri(s.room),{impact:'advisory',summary:'灯罩松动'}],[resolveUri(fault.id),{resolutionNote:'核实已修'}],[releaseUri(period.id),{}],[lockUri(s.room),{locked:true,revision:1}]]){
  const key=randomUUID();await injected(db,key,()=>b.post(path,body,key));
 }
 const body={impact:'blocking',summary:'门锁待修'},key=randomUUID(),path=reportUri(s.room),status=await b.lose(path);
 await assert.rejects(()=>b.post(path,body,key));assert.ok([200,201].includes(status()),'only transport reply was dropped after commit');
 const read=ok(await a.get('operations/'+key,{command:'b03.fault_report'}));assert.equal(read.status,'completed');const before=await snapshot(db);
 assert.deepEqual(ok(await a.post(path,body,key)),read.result);assert.deepEqual(await snapshot(db),before);
 for(const st of [other,tenant2]){assert.deepEqual(ok(await st.admin.get('operations/'+key,{command:'b03.fault_report'})),{status:'unknown'});assert.equal((await board(st.admin)).faults.length,0);}
 await noWrite(db,()=>a.post(path,{...body,summary:'不同参数'},key),409);
 assert.equal((await db.query('select count(*)::int n from pms_app.room_faults where id=$1',[read.result.id])).rows[0].n,1);
 await artifact('B03-rollback-replay.json',{auditFaultFamilies:5,wholeAppSnapshotsUnchanged:true,completedOperation:key,otherStoreAndTenantUnknown:true,lostResponseStatus:status()});
});
test('B03 dual APIs: one repair lock versus reservation, concurrent reports and task assignments remain consistent and idempotent',{timeout:120000},async t=>{
 const f=await seed(t),[s]=f.stores,a=s.admin,b=await f.client(f.secondApi,s.scope,s.owner),db=f.root;
 const {task}=await dirty(f,s);const outcomes=await Promise.all([a.post(assignUri(task),{assignedTo:s.deskId}),b.post(assignUri(task),{assignedTo:s.managerId})]);for(const r of outcomes)ok(r);
 assert.equal((await db.query('SELECT count(*)::int n FROM pms_app.cleaning_orders WHERE room_id=$1 AND completed_at IS NULL',[s.room])).rows[0].n,1);
 assert.ok([s.deskId,s.managerId].includes((await board(a)).cleaningOrders.find(z=>z.id===task).assignedTo));
 const key=randomUUID(),reports=await Promise.all([a,b].map(c=>c.post(reportUri(s.room),{impact:'advisory',summary:'电视遥控待换'},key)));assert.deepEqual(ok(reports[0]),ok(reports[1]));assert.equal((await db.query('select count(*)::int n from pms_app.room_faults')).rows[0].n,1);
 for(let i=0;i<3;i++){const r=await s.makeRoom('2'+String(i).padStart(2,'0')),inputs=[['maintenance',{roomId:r,begin:DAY+'T00:00',end:DEPARTURE+'T00:00'}],['reservations',{roomId:r,roomTypeId:s.type,begin:DAY,end:DEPARTURE,kind:'overnight',channel:'B03'}]];
  const replies=await Promise.all(inputs.map(([path,body],j)=>(j%2===i%2?a:b).post(path,body)));assert.equal(replies.filter(x=>x.status<300).length,1);assert.equal(replies.filter(x=>x.status===409).length,1);
  const n=(await db.query("select ((select count(*) from pms_app.room_maintenance_periods where room_id=$1 and released_at is null)+(select count(*) from pms_app.reservations where held_room_id=$1 and status='confirmed'))::int n",[r])).rows[0].n;assert.equal(n,1);
 }
});
