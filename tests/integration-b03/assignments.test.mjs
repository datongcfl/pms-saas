import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {seed,ok,artifact,cleaner,dirty,board,noWrite,noPrivateFields,assignUri,confirmUri} from './fixture.mjs';

test('B03 two cleaners sharing one business name use distinct stable IDs; unassigned/assigned ACL, grants, departures and cross-store directory',{timeout:120000},async t=>{
 const f=await seed(t),[s,other]=f.stores,a=s.admin,db=f.root;
 // Account names are unique by design; the synthetic shop roster has two 张师傅.
 // Business aliases are test metadata, never an identity key or an invented production column.
 const roster=[{name:'张师傅',...await cleaner(f,s,'b03-zhang-one')},{name:'张师傅',...await cleaner(f,s,'b03-zhang-two')}];
 const [x,y]=roster;assert.equal(x.name,y.name);assert.notEqual(x.id,y.id);
 const desk=await f.client(f.firstApi,s.scope,s.desk),manager=await f.client(f.secondApi,s.scope,s.manager);
 const {id,task}=await dirty(f,s);assert.notEqual(id,task,'cleaning ID must not reveal the stay ID');
 const listing=async c=>{const data=ok(await c.get('housekeeping/staff'));assert.ok(Array.isArray(data.staff));for(const u of data.staff)assert.deepEqual(Object.keys(u).sort(),['label','role','userId']);return data.staff;};
 for(const c of [a,desk,manager]){const directory=await listing(c);for(const member of roster){assert.ok(directory.some(z=>z.userId===member.id));assert.equal(JSON.stringify(directory).includes(member.account),false);}assert.ok(!directory.some(z=>z.userId===other.deskId));}
 assert.equal((await x.client.get('housekeeping/staff')).status,403);
 assert.equal((await desk.call('/properties/'+other.scope.propertyId+'/housekeeping/staff?selectionVersion='+desk.selectionVersion)).status,403);
 const has=async(c,role='housekeeping')=>{const v=await board(c,role);if(role==='housekeeping')noPrivateFields(v,[id]);return v.cleaningOrders.find(z=>z.id===task);};
 assert.ok(await has(x.client));assert.ok(await has(y.client));
 await noWrite(db,()=>x.client.post(assignUri(task),{assignedTo:y.id}),403);
 await noWrite(db,()=>desk.post(assignUri(task),{assignedTo:other.deskId}),409);
 const key=randomUUID(),res=ok(await desk.post(assignUri(task),{assignedTo:x.id},key));
 assert.equal(res.assignedTo,x.id);assert.equal((await has(x.client)).assignedTo,x.id);assert.equal(await has(y.client),undefined);
 await noWrite(db,()=>y.client.post(confirmUri(task),{}),403);
 const withheld=await y.client.get('operations/'+key,{command:'b03.cleaning_assign'});assert.equal(withheld.status,403,'no assignment receipt for housekeeping');
 assert.deepEqual(ok(await other.admin.get('operations/'+key,{command:'b03.cleaning_assign'})),{status:'unknown'});
 ok(await manager.post(assignUri(task),{assignedTo:y.id}));assert.equal(await has(x.client),undefined);assert.equal((await has(y.client)).assignedTo,y.id);
 ok(await a.post(assignUri(task),{assignedTo:null}));assert.ok(await has(x.client));assert.ok(await has(y.client));
 ok(await a.post('cleaning-confirm-permissions/'+x.id,{enabled:false}));assert.equal(await has(x.client),undefined);
 await noWrite(db,()=>x.client.post(confirmUri(task),{}),403);
 ok(await desk.post(assignUri(task),{assignedTo:y.id}));
 assert.equal((await a.call('/me/staff/access',{user:y.id,enabled:false,selectionVersion:a.selectionVersion})).status,204);
 for(const [c,role] of [[desk,'frontdesk'],[manager,'manager'],[a,'admin']])assert.equal((await has(c,role)).assignedTo,y.id);
 assert.ok(!(await listing(desk)).some(z=>z.userId===y.id));await noWrite(db,()=>desk.post(assignUri(task),{assignedTo:y.id}),409);
 ok(await a.post('cleaning-confirm-permissions/'+x.id,{enabled:true}));ok(await desk.post(assignUri(task),{assignedTo:x.id}));ok(await x.client.post(confirmUri(task),{}));
 // Same user has both grants. A working frontdesk account must still receive the
 // restricted output and actions when it explicitly chooses housekeeping.
 const dualName='b03-dual-counter',dualId=await f.employee(dualName,[[s,'frontdesk'],[s,'housekeeping']]);
 ok(await a.post('cleaning-confirm-permissions/'+dualId,{enabled:true}));
 const dual=await f.client(f.secondApi,s.scope,dualName);assert.equal((await dual.get('housekeeping/staff',{role:'frontdesk'})).status,200);
 assert.equal((await dual.get('housekeeping/staff',{role:'housekeeping'})).status,403);noPrivateFields(await board(dual,'housekeeping'),[id]);
 await noWrite(db,()=>dual.post(assignUri(task),{role:'housekeeping',assignedTo:dualId}),403);
 const completed=(await db.query('SELECT completed_by,completed_at FROM pms_app.cleaning_orders WHERE id=$1',[task])).rows[0];assert.equal(completed.completed_by,x.id);assert.ok(completed.completed_at);
 const room2=await s.makeRoom('102'),d2=await dirty(f,s,room2);
 const mBoard=await board(manager,'manager');if(!mBoard.canConfirmClean){await noWrite(db,()=>manager.post(confirmUri(d2.task),{}),403);ok(await a.post('cleaning-confirm-permissions/'+s.managerId,{enabled:true}));}
 assert.equal((await board(manager,'manager')).canConfirmClean,true);ok(await manager.post(confirmUri(d2.task),{}));
 await artifact('B03-assignment.json',{uniqueStaffIds:roster.map(u=>u.id),oneBusinessAlias:true,assignedVisibleOnlyToAssignee:true,completedBy:completed.completed_by,unassignedRequiresGrant:true,revokedAssigneeRecovered:true,crossPropertyDirectory:403});
});
