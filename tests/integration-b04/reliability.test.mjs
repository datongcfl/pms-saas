import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {seed,ledgerSeed,uri,charge,adjust,refused,artifact,ok,DAY,NIGHT2,audit,checkIn,injected,snapshot,rp,account} from './fixture.mjs';

test('0018 identified staff roles, scoped reads, reason validation, committed lost-response recovery and audit-failure atomicity',{timeout:180000},async t=>{
 const f=await seed(t),[s,s2,s3]=f.stores,a=s.admin,b=await f.client(f.secondApi,s.scope,s.owner),db=f.root;
 const id=await s.book();await checkIn(a,id,s.room);const path=uri(id);
 const fd=await f.client(f.firstApi,s.scope,s.desk),mg=await f.client(f.secondApi,s.scope,s.manager);
 await f.employee('clean-b04-test',[[s,'housekeeping']]);const hs=await f.client(f.secondApi,s.scope,'clean-b04-test');
 for(const invalid of [0,-1,1.5,true,'100',Number.MAX_SAFE_INTEGER+1])await refused(db,()=>a.post(path,charge(DAY,invalid)),[422]);
 for(const label of ['', 'x'.repeat(61)])await refused(db,()=>a.post(path,charge(DAY,100,label)),[422]);
 const key=randomUUID(),body={...charge(DAY,100),role:'frontdesk'},getStatus=await fd.lose(path);
 await assert.rejects(()=>fd.post(path,body,key));assert.ok([200,201].includes(getStatus()));
 const independentDesk=await f.client(f.secondApi,s.scope,s.desk);
 const rec=ok(await independentDesk.get('operations/'+key,{command:'misc.charge',role:'frontdesk'}));
 assert.equal(rec.status,'completed');
 const before=await snapshot(db);assert.deepEqual(ok(await independentDesk.post(path,body,key)),rec.result);assert.deepEqual(await snapshot(db),before);
 await refused(db,()=>independentDesk.post(path,{...body,cents:101},key),[409]);
 const id2=ok(await mg.post(path,{...charge(DAY,3000),role:'manager'})).id;
 const e=rec.result.id,voidPath=path+'/'+e+'/void',arg=adjust(DAY);
 for(const [c,role] of [[fd,'frontdesk'],[mg,'manager']]){assert.equal(ok(await c.get(path,{role})).entries.length,2);await refused(db,()=>c.post(voidPath,{...arg,role}),[403]);}
 await refused(db,()=>hs.get(path,{role:'housekeeping'}),[403]);await refused(db,()=>hs.post(path,{...charge(DAY,10),role:'housekeeping'}),[403]);
 for(const store of [s2,s3]){
  const peerId=await store.book();await checkIn(store.admin,peerId,store.room);
  await refused(db,()=>store.admin.get(path,{role:'admin'}),[404]);await refused(db,()=>store.admin.post(uri(peerId)+'/'+e+'/void',arg),[404,409]);
 }
 for(const bad of [{role:'admin',businessDay:DAY},{...arg,reasonCode:'not-a-reason'},{...arg,reason:'free-form original text'}])await refused(db,()=>a.post(voidPath,bad),[422]);
 for(const [route,data] of [[path,charge(DAY,8)],[voidPath,arg]]){
  const op=randomUUID();await injected(db,op,()=>b.post(route,data,op));
 }
 const op=randomUUID();const r=ok(await a.post(voidPath,arg,op));assert.equal(r.originalId,e);
 await refused(db,()=>b.post(voidPath,{...arg,reasonCode:'OTHER'},op),[409]);
 assert.equal(ok(await a.get(path,{role:'admin'})).entries.find(x=>x.id===r.id).reasonCode,arg.reasonCode);
 await audit(b);const redpath=path+'/'+id2+'/reduce',rf=randomUUID();await injected(db,rf,()=>b.post(redpath,adjust(NIGHT2,500),rf));
 await artifact('B04-roles-reliability.json',{storeScopes:3,roles:['frontdesk','manager','admin','housekeeping'],lostResponseRecoveredBySameEmployee:true,rejectedReasonCases:3,finalAuditRollbackFamilies:3,allApplicationTablesCompared:true});
});

test('0018 linked checkout counts charges per member and invalidates an earlier group quotation',{timeout:180000},async t=>{
 const f=await ledgerSeed(t),[s]=f.stores,a=s.admin,b=await f.client(f.secondApi,s.scope,s.owner),db=f.root;
 const second=await s.makeRoom('102'),ids=[await s.book(),await s.book(second)];
 const g=ok(await a.post('linked-groups',{reservationIds:ids,payerReservationId:ids[0]})),path='linked-groups/'+g.id;
 for(const [i,id] of ids.entries())await checkIn(a,id,i?second:s.room,{roomPaymentCents:24100,roomPaymentMethod:'cash'});
 await audit(a);await audit(b);
 const before=ok(await a.get(path+'/checkout-preview'));
 const e=ok(await b.post(uri(ids[0]),charge('2027-04-12',3000)));
 await refused(db,()=>a.post(path+'/checkout',{reservationIds:ids,quoteVersion:before.quoteVersion,refunds:[]}),[409]);
 const changed=ok(await b.get(path+'/checkout-preview'));assert.deepEqual(ids.map(id=>changed.quotes.find(q=>q.id===id).balanceCents),[3000,0]);
 assert.equal((await account(b,ids[1])).miscNetCents,0);
 ok(await a.post(path+'/folio',{category:'room_payment',method:'cash',cents:3000,allocations:[{reservationId:ids[0],cents:3000}]}));
 const q=ok(await a.get(path+'/checkout-preview'));const rc=ok(await b.post(path+'/checkout',{reservationIds:ids,quoteVersion:q.quoteVersion,refunds:[]}));
 assert.equal(rc.checkedOutCount,2);
 for(const [i,id]of ids.entries()){const v=await account(a,id);assert.deepEqual([v.postedBalanceCents,v.stayDepositHeldCents,v.externalCents],[0,0,i?24100:27100]);}
 await artifact('B04-linked.json',{charge:e.cents,groupOwnerCharged:27100,peerCharged:24100,settledMembers:rc.checkedOutCount});
});

test('0018 B03 regression: store admin changes actual frontdesk/manager price-limit targets; nonadmin refused',{timeout:180000},async t=>{
 const f=await ledgerSeed(t),s=f.stores[0],a=s.admin,desk=await f.client(f.secondApi,s.scope,s.desk);
 for(const [role,limitCents] of [['frontdesk',910],['manager',2040]])assert.deepEqual(ok(await a.post('price-limits',{role,limitCents,revision:null})),{role,limitCents,revision:1});
 const unchanged=ok(await a.get('price-limits'));assert.deepEqual(unchanged.limits.map(x=>x.limitCents),[910,2040]);
 await refused(f.root,()=>desk.post('price-limits',{role:'frontdesk',limitCents:2000,revision:1}),[403]);
 assert.deepEqual(ok(await f.stores[1].admin.get('price-limits')).limits,[]);
});
