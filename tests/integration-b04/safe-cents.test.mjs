import assert from 'node:assert/strict';
import test from 'node:test';
import {ledgerSeed,charge,uri,refused,artifact,ok,checkIn,DAY,account,rp,audit} from './fixture.mjs';

test('safe cents: an unapplied deposit must not mask a one-cent overflow in the account; reject atomically and allow the exact safe boundary',{timeout:150000},async t=>{
 const f=await ledgerSeed(t),s=f.stores[0],a=s.admin,b=await f.client(f.secondApi,s.scope,s.owner),id=await s.book();
 await checkIn(a,id,s.room,{depositWaived:false,depositCents:10000,depositMethod:'cash'});
 const limit=Number.MAX_SAFE_INTEGER,room=24100,exact=limit-room;
 assert.equal((await account(a,id)).plannedCents,room);
 const rejected=await refused(f.root,()=>b.post(uri(id),charge(DAY,exact+1)),[409]);assert.equal(rejected.data.code,'AMOUNT_OUT_OF_RANGE');
 ok(await a.post(uri(id),charge(DAY,exact)));
 const x=await account(b,id);assert.equal(x.pendingCollectionCents,limit);assert.equal(x.miscNetCents,exact);assert.equal(x.stayDepositHeldCents,10000);
 const quote=ok(await b.get(rp(id,'checkout-preview')));assert.equal(quote.plannedBalanceCents,limit-10000);
 const day=ok(await b.get('day-reconciliation',{businessDay:DAY}));assert.equal(day.miscNetCents,exact);
});

test('safe cents: individually valid room charges cannot overflow the property day; below-limit control and actual audit remain readable',{timeout:150000},async t=>{
 const f=await ledgerSeed(t),s=f.stores[0],a=s.admin,b=await f.client(f.secondApi,s.scope,s.owner),room2=await s.makeRoom('102');
 const aId=await s.book(),bId=await s.book(room2);await checkIn(a,aId,s.room);await checkIn(b,bId,room2);
 const half=Number((BigInt(Number.MAX_SAFE_INTEGER)+1n)/2n);
 ok(await a.post(uri(aId),charge(DAY,half)));
 const rejected=await refused(f.root,()=>b.post(uri(bId),charge(DAY,half)),[409]);assert.equal(rejected.data.code,'AMOUNT_OUT_OF_RANGE');
 assert.equal((await account(b,bId)).miscNetCents,0);
 // The pre-audit day total still fits here, but two known 12050-cent nights
 // would push the posted balance over the limit during the actual audit.
 const future=await refused(f.root,()=>b.post(uri(bId),charge(DAY,half-1-1000)),[409]);
 assert.equal(future.data.code,'AMOUNT_OUT_OF_RANGE');
 const slightlyLess=half-1-48200;
 ok(await b.post(uri(bId),charge(DAY,slightlyLess)));
 const net=Number(BigInt(half)+BigInt(slightlyLess));assert.equal(net,Number.MAX_SAFE_INTEGER-48200);
 const cut=ok(await a.get('day-reconciliation',{businessDay:DAY}));assert.equal(cut.miscNetCents,net);
 assert.equal(ok(await b.get('night-audit/preview')).ready,true);await audit(a);
 const closed=ok(await b.get('day-reconciliation',{businessDay:DAY}));assert.equal(closed.status,'archived');assert.equal(closed.miscNetCents,net);
 await artifact('B04-safe-cents.json',{limit:Number.MAX_SAFE_INTEGER,oneCentAccountOverflow:'409, no application writes',oneCentPropertyDayOverflow:'409, no application writes',safeDayNet:net,closedDayRead:true});
});
