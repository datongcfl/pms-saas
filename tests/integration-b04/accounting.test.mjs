import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {ledgerSeed as seed,uri,charge,adjust,refused,artifact,account,rows,ok,DAY,NIGHT2,audit,checkIn,rp} from './fixture.mjs';

const night=c=>c.get('night-audit/preview').then(ok);
const quote=(c,id)=>c.get(rp(id,'checkout-preview')).then(ok);
const report=(c,businessDay)=>c.get('day-reconciliation',{businessDay}).then(ok);
const details=(c,id)=>c.get(uri(id),{role:'admin'}).then(ok);

test('0018 A03/A04: append a 3000 fee, freeze it at night audit; reduce 1200 then at most 1800 without moving cash or history',{timeout:180000},async t=>{
 const f=await seed(t),s=f.stores[0],a=s.admin,b=await f.client(f.secondApi,s.scope,s.owner),db=f.root;
 const id=await s.book();await checkIn(a,id,s.room,{depositWaived:false,depositCents:10000,depositMethod:'cash',roomPaymentCents:14100,roomPaymentMethod:'alipay'});
 const path=uri(id),externalBefore=await rows(db,'folio_entries',id),frozenRates=await rows(db,'reservation_nightly_prices',id);
 const original=ok(await a.post(path,charge(DAY,3000))),originalRow=(await rows(db,'misc_entries',id))[0];assert.equal(original.cents,3000);
 assert.equal((await account(b,id)).chargedCents,3000);assert.equal((await account(b,id)).plannedCents,24100);
 await refused(db,()=>b.post(path+'/'+original.id+'/reduce',adjust(DAY,1)),[409]);
 await audit(a);const yesterday=await report(a,DAY);
 assert.equal(yesterday.status,'archived');assert.equal(yesterday.miscNetCents,3000);assert.equal(yesterday.postedCents,12050);
 const archive=await db.query('SELECT to_jsonb(d) doc FROM pms_app.day_audits d WHERE property_id=$1 AND business_day=$2',[s.scope.propertyId,DAY]);
 const auto=(await rows(db,'nightly_postings',id))[0];assert.ok(auto);
 // Nightly charge is identified by reservation/night; its reservation ID cannot be treated as a manual original.
 for(const source of [auto.id??auto.reservation_id,externalBefore[0].id])await refused(db,()=>a.post(path+'/'+source+'/reduce',adjust(NIGHT2,1)),[404,409]);
 await refused(db,()=>a.post(path+'/'+original.id+'/void',adjust(NIGHT2)),[409]);
 const q=await quote(a,id),preview=await night(a);
 const reduction=ok(await b.post(path+'/'+original.id+'/reduce',adjust(NIGHT2,1200)));
 assert.equal(reduction.cents,-1200);assert.equal(reduction.originalId,original.id);assert.equal(reduction.businessDay,NIGHT2);
 const list=await details(a,id);assert.equal(list.netCents,1800);assert.equal(list.entries.find(e=>e.id===original.id).remainingCents,1800);
 assert.equal((await report(b,NIGHT2)).miscNetCents,-1200);
 await refused(db,()=>a.post('night-audit/run',preview),[409]);
 await refused(db,()=>a.post(rp(id,'check-out'),{quoteVersion:q.quoteVersion,earlyCheckoutFeeCents:0}),[409]);
 await refused(db,()=>a.post(path+'/'+original.id+'/reduce',adjust(NIGHT2,1801)),[409]);
 const locked=await Promise.all([a,b].map(x=>x.post(path+'/'+original.id+'/reduce',adjust(NIGHT2,1800))));
 assert.deepEqual(locked.map(x=>x.status<300?'accepted':x.status).sort(),[409,'accepted']);
 assert.equal((await details(b,id)).entries.find(e=>e.id===original.id).remainingCents,0);
 await refused(db,()=>b.post(path+'/'+original.id+'/reduce',adjust(NIGHT2,1)),[409]);
 assert.deepEqual((await rows(db,'misc_entries',id)).find(x=>x.id===original.id),originalRow);
 assert.deepEqual(await rows(db,'folio_entries',id),externalBefore);
 assert.deepEqual(await report(a,DAY),yesterday);assert.deepEqual((await db.query('SELECT to_jsonb(d) doc FROM pms_app.day_audits d WHERE property_id=$1 AND business_day=$2',[s.scope.propertyId,DAY])).rows,archive.rows);
 await audit(b);const q2=await quote(a,id);assert.equal(q2.balanceCents,0);
 const receipt=ok(await a.post(rp(id,'check-out'),{quoteVersion:q2.quoteVersion}));assert.equal(receipt.depositAppliedCents,10000);
 const fin=await account(b,id);assert.deepEqual([fin.chargedCents,fin.externalCents,fin.stayDepositHeldCents,fin.postedBalanceCents],[24100,24100,0,0]);
 assert.equal((await rows(db,'cleaning_orders',id)).length,1);assert.deepEqual(await rows(db,'reservation_nightly_prices',id),frozenRates);
 await refused(db,()=>a.post(path,charge('2027-04-12',1)),[409]);
 await artifact('B04-overnight.json',{originalCents:3000,reductions:[1200,1800],frozenYesterday:yesterday.miscNetCents,actualReceivedCents:fin.externalCents,depositAppliedCents:receipt.depositAppliedCents,balance:fin.postedBalanceCents,scope:'real HTTP + direct independent PG rows'});
});

test('0018 same-day full reversal exactly once; zero-net intervening charge plus reversal still invalidates previous night audit preview',{timeout:180000},async t=>{
 const f=await seed(t),s=f.stores[0],a=s.admin,b=await f.client(f.secondApi,s.scope,s.owner),db=f.root;
 const id=await s.book();await checkIn(a,id,s.room);const early=await night(a),path=uri(id),key=randomUUID();
 const e=ok(await a.post(path,charge(DAY,533))),p=path+'/'+e.id+'/void',payload=adjust(DAY);
 const [rx,ry]=await Promise.all([a.post(p,payload,key),b.post(p,payload,key)]);assert.deepEqual(ok(rx),ok(ry));
 assert.equal(rx.data.cents,-533);await refused(db,()=>a.post(p,payload),[409]);
 await refused(db,()=>b.post(path+'/'+rx.data.id+'/void',payload),[404,409]);
 const reportNow=await report(a,DAY);assert.deepEqual([reportNow.miscNetCents,reportNow.miscEntryCount],[0,2]);
 await refused(db,()=>a.post('night-audit/run',early),[409]);await audit(b);assert.equal((await report(a,DAY)).miscNetCents,0);
});

test('0018 hourly 8000 + manual 3000, deposit application and actual receipts 11000: no double hourly posting',{timeout:180000},async t=>{
 const f=await seed(t),s=f.stores[0],a=s.admin,db=f.root;
 ok(await a.post('hourly-rules',{roomTypeId:s.type,baseMinutes:90,bufferMinutes:15,graceMinutes:0,cents:8000,revision:null}));
 const id=ok(await a.post('reservations',{kind:'hourly',roomId:s.room,roomTypeId:s.type,begin:DAY+'T09:00',end:DAY+'T10:30',channel:'DIRECT'})).id;
 await checkIn(a,id,s.room,{depositWaived:false,depositCents:1000,depositMethod:'cash',roomPaymentCents:7000,roomPaymentMethod:'alipay'});
 const old=await quote(a,id);ok(await a.post(uri(id),charge(DAY,3000)));
 assert.deepEqual([(await account(a,id)).chargedCents,(await account(a,id)).plannedCents,(await quote(a,id)).balanceCents],[11000,8000,3000]);
 await refused(db,()=>a.post(rp(id,'check-out'),{quoteVersion:old.quoteVersion}),[409]);
 ok(await a.post(rp(id,'folio'),{category:'room_payment',method:'cash',cents:3000}));
 const final=await quote(a,id);assert.equal(final.balanceCents,0);ok(await a.post(rp(id,'check-out'),{quoteVersion:final.quoteVersion}));
 const acct=await account(a,id);assert.deepEqual([acct.postedBalanceCents,acct.externalCents,acct.miscNetCents,acct.hourlyChargeCents,acct.depositAppliedCents],[0,11000,3000,8000,1000]);
 assert.equal(Number((await rows(db,'hourly_postings',id))[0].cents),8000);
 await audit(a);const cut=await report(a,DAY);assert.deepEqual([cut.miscNetCents,cut.hourlyPostedCents,cut.postedCents],[3000,8000,8000]);
 await artifact('B04-hourly.json',{room:acct.hourlyChargeCents,misc:acct.miscNetCents,received:acct.externalCents,depositApplied:acct.depositAppliedCents,postedBalance:acct.postedBalanceCents});
});
