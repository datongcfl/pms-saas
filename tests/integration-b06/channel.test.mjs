import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {full,DAY,DEPARTURE,channel,ok,noWrite,snapshot,artifact} from './fixture.mjs';
const expectedUri='reports/channel/expected',actualUri='reports/channel/actual';
const expectation=(reservationId)=>({role:'admin',reservationId,saleCents:12050,commissionCents:1500,subsidyCents:250,expectedSettlementCents:10800,expectedDay:DEPARTURE});
const actual=(no,ref,n)=>({role:'admin',channel:'FIXTURE',channelOrderNo:no,actualRef:ref,actualCents:n,departureDay:DEPARTURE,settledDay:DEPARTURE});
const take=(v,no)=>v.items.find(x=>x.channelOrderNo===no);
test('OTA original reference: PMS-only, platform-only, short by one cent, match and over; duplicate/concurrent evidence may not post cash or enter B05', {timeout:180000},async t=>{
 const f=await full(t),[s,two,foreign]=f.stores,a=s.admin,b=await f.client(f.secondApi,s.scope),no='OTA-00零7',id=await s.book(s.room,DAY,DEPARTURE,no);
 const id2=await two.book(two.room,DAY,DEPARTURE,no);await foreign.book(foreign.room,DAY,DEPARTURE,no);
 const read=async c=>ok(await channel(c,DEPARTURE));const shift=async c=>ok(await c.get('shifts/preview',{role:'admin'}));const before=await shift(a);
 let v=take(await read(a),no);assert.deepEqual([v.status,v.expectedSettlementCents,v.actualSettlementCents,v.differenceCents],['expected_unknown',null,null,null]);
 const key=randomUUID(),data=expectation(id),res=ok(await a.post(expectedUri,data,key));
 assert.deepEqual(ok(await b.post(expectedUri,data,key)),res);assert.deepEqual(ok(await b.get('operations/'+key,{command:'report.channel_expected',role:'admin'})),{status:'completed',result:res});
 const sameKeyDifferentMath={...data,saleCents:12051,expectedSettlementCents:10801};await noWrite(f.root,()=>b.post(expectedUri,sameKeyDifferentMath,key),409);
 await noWrite(f.root,()=>b.post(expectedUri,sameKeyDifferentMath,randomUUID()),409);
 v=take(await read(b),no);assert.deepEqual([v.status,v.expectedSettlementCents,v.actualSettlementCents,v.differenceCents],['unsettled',10800,null,null]);
 const line=actual(no,'SYNTHETIC-PART-01',10799),tx=randomUUID(),pair=await Promise.all([a.post(actualUri,line,tx),b.post(actualUri,line,tx)]);
 assert.ok(pair.every(x=>[200,201].includes(x.status)),JSON.stringify(pair));assert.deepEqual(pair[0].data,pair[1].data);
 const short=take(await read(a),no);assert.deepEqual([short.status,short.actualSettlementCents,short.differenceCents,short.lines.length],['short',10799,-1,1]);
 const rejected=await noWrite(f.root,()=>b.post(actualUri,{...line,actualCents:1},randomUUID()),409);assert.ok(rejected.data.code);
 ok(await b.post(actualUri,actual(no,'SYNTHETIC-PART-02',1)));assert.equal(take(await read(a),no).status,'matched');
 ok(await b.post(actualUri,actual(no,'SYNTHETIC-PART-03',1)));const over=take(await read(a),no);assert.deepEqual([over.status,over.differenceCents],['over',1]);
 const orphan='platform-only-007';ok(await b.post(actualUri,actual(orphan,'SYNTHETIC-ONLY',99)));const orphanRow=take(await read(a),orphan);
 assert.deepEqual([orphanRow.status,orphanRow.reservationId,orphanRow.expectedSettlementCents,orphanRow.actualSettlementCents,orphanRow.differenceCents],['platform_only',null,null,99,null]);
 // Same business reference is allowed at an independent store. No other store's statement may match.
 assert.equal(take(await read(two.admin),no).status,'expected_unknown');assert.equal(take(await read(foreign.admin),no).status,'expected_unknown');
 ok(await two.admin.post(expectedUri,expectation(id2)));ok(await two.admin.post(actualUri,actual(no,line.actualRef,65)));
 assert.equal(take(await read(two.admin),no).actualSettlementCents,65);assert.equal(take(await read(a),no).actualSettlementCents,10801);
 const after=await shift(a);assert.deepEqual(after,before);assert.equal(Number((await f.root.query('select count(*) from pms_app.folio_entries')).rows[0].count),0);
 assert.equal((ok(await channel(a,DAY))).items.length,0,'departure-date filter ignored');assert.equal(ok(await channel(a,DEPARTURE,DEPARTURE,{channel:'OTHER'})).items.length,0);
 const desk=await f.client(f.secondApi,s.scope,s.desk);const cleanId=await f.employee('synthetic-b06-channel-hk',[[s,'housekeeping']]);assert.ok(cleanId);
 const clean=await f.client(f.secondApi,s.scope,'synthetic-b06-channel-hk');for(const [c,role]of [[desk,'frontdesk'],[clean,'housekeeping']]){
  assert.equal((await channel(c,DEPARTURE,DEPARTURE,{role})).status,403);await noWrite(f.root,()=>c.post(actualUri,{...actual(no,'DENIED',1),role}),403);
 }
 await artifact('B06-channel',{orderNo:no,short,over,orphan:orphanRow,unrelatedStoresUnaffected:true,folioCount:0,shiftUnchanged:true});
});
test('channel decisions reject bad math/types, a different shop’s order and a last-step failure without partial outcomes',{timeout:150000},async t=>{
 const f=await full(t),[s,two]=f.stores,a=s.admin,other=await two.book(two.room,DAY,DEPARTURE,'OTHER-ID'),id=await s.book(s.room,DAY,DEPARTURE,'EXPECTED');
 const data=expectation(id);for(const diff of [{expectedSettlementCents:10801},{saleCents:true},{commissionCents:-1},{expectedSettlementCents:0.3}]){
   await noWrite(f.root,()=>a.post(expectedUri,{...data,...diff}),422);
 }
 const before=await snapshot(f.root),r=await a.post(expectedUri,expectation(other));assert.ok([403,404,409].includes(r.status),JSON.stringify(r));assert.deepEqual(await snapshot(f.root),before);
 const {injected}=await import('../integration-b02/helpers.mjs');const k=randomUUID();await injected(f.root,k,()=>a.post(actualUri,actual('EXPECTED','FAIL-ONCE',101),k));
 assert.deepEqual(await snapshot(f.root),before);const done=ok(await a.post(actualUri,actual('EXPECTED','FAIL-ONCE',101),k));assert.deepEqual(ok(await a.get('operations/'+k,{command:'report.channel_actual',role:'admin'})),{status:'completed',result:done});
});
test('accounting pagination: 53 exact order keys without repeats; 51 partial receipts all count even when details stop at 50; mismatched departure is not an orphan',{timeout:135000},async t=>{
 const {makeFixture,hotel}=await import('../integration-2b1/helpers.mjs');
 const f=await makeFixture(t);await f.upgrade('0020');const a=await f.client(await f.open(),f.S),b=await f.client(await f.open(),f.S);
 ok(await a.post('business-day/initialize',{businessDay:DAY}));const h=await hotel(a),room=await h.room();
 const origin='00-关联-49',booking=ok(await a.post('reservations',{kind:'overnight',begin:DAY,end:DEPARTURE,channel:'FIXTURE',channelOrderNo:origin,roomId:room,roomTypeId:h.type}));
 ok(await a.post(expectedUri,expectation(booking.id)));
 const names=Array.from({length:51},(_,i)=>'S-'+String(i).padStart(3,'0'));
 for(const [i,name]of names.entries())ok(await (i%2?a:b).post(actualUri,actual(name,'line-'+i,1)));
 for(let i=0;i<51;i++)ok(await (i%2?b:a).post(actualUri,actual('00-partials','partial-'+String(i).padStart(3,'0'),i)));
 ok(await b.post(actualUri,{...actual(origin,'date-independent-match',10799),departureDay:DAY}));
 const first=ok(await channel(a,DEPARTURE));assert.equal(first.items.length,50);assert.ok(first.nextCursor);
 const second=ok(await channel(b,DEPARTURE,DEPARTURE,{cursor:first.nextCursor}));assert.equal(second.nextCursor,null);assert.equal(second.items.length,3);
 const all=first.items.concat(second.items);assert.deepEqual(all.map(x=>x.channelOrderNo).sort(),[...names,origin,'00-partials'].sort());
 const aggregate=all.find(x=>x.channelOrderNo==='00-partials');assert.deepEqual([aggregate.lineCount,aggregate.lines.length,aggregate.linesTruncated,aggregate.actualSettlementCents],[51,50,true,1275]);
 const offDate=ok(await channel(a,DAY)).items[0];assert.deepEqual([offDate.status,offDate.reservationId,offDate.expectedSettlementCents,offDate.actualSettlementCents],['date_mismatch',booking.id,10800,10799]);
 assert.equal((await channel(a,DAY,DAY,{cursor:first.nextCursor})).status,422);
 const start=performance.now(),r=ok(await channel(b,DEPARTURE));const elapsedMs=Math.round((performance.now()-start)*10)/10;
 await artifact('B06-pagination',{keys:all.length,distinctKeys:new Set(all.map(x=>x.channelOrderNo)).size,pageSizes:[50,3],partialEntries:aggregate.lineCount,partialCents:aggregate.actualSettlementCents,firstPageBytes:Buffer.byteLength(JSON.stringify(r)),firstPageMs:elapsedMs,scope:'one synthetic observation, not an SLA'});
});
