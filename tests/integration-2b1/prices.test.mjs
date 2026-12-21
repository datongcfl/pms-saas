import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setup,hotel,check,day,next,last,ok,rejects,snap,rp,audit} from './helpers.mjs';

test('missing price vs explicit zero: one-winner controlled locks, ignores neither maintenance nor a successor', {timeout:90000},async t=>{
 const {root:q,a,b,desk,two,three,S,clerk}=await setup(t),h=await hotel(a);
 const rooms=[],ids=[];
 for(let i=0;i<3;i++){
  rooms.push(await h.room());ids.push(await h.book(rooms[i],day,next));
 }
 // Valid future reservations/maintenance may already be arranged before today's guest checks in.
 const successor=await h.book(rooms[1],next,last);
 ok(await a.post('maintenance',{roomId:rooms[2],begin:next+'T00:00',end:last+'T00:00'}));
 for(let i=0;i<3;i++)ok(await a.post(rp(ids[i])+'check-in',check(rooms[i],{quotedCents:12050,depositWaived:true})));
 await audit(a);
 const pre=ok(await a.get('night-audit/preview'));assert.equal(pre.ready,false);assert.equal(pre.missingPrices.length,3);
 for(let i=0;i<3;i++){
  const missing=pre.missingPrices.find(x=>x.reservationId===ids[i]);assert.deepEqual(missing,{reservationId:ids[i],roomId:rooms[i],roomNo:String(i+101),roomTypeId:h.type,stayDate:next,calendarCents:12050,previousCents:12050});
 }
 await rejects(q,()=>b.post('night-audit/run',pre),[409],'NIGHT_PRICE_FROZEN_MISSING');
 const amount={stayDate:next,cents:0},path=rp(ids[0])+'night-price';
 await rejects(q,()=>desk.post(path,amount),[403]);
 for(const wrong of [two,three])await rejects(q,()=>wrong.post(path,amount),[403,404,409]);
 for(const d of [day,last])await rejects(q,()=>a.post(path,{...amount,stayDate:d}),[409,422]);
 await rejects(q,()=>a.post(path,{...amount,cents:-1}),[422]);
 for(let i=1;i<=2;i++)await rejects(q,()=>b.post(rp(ids[i])+'night-price',amount),[409]);
 const beforeEnd=(await q.query('SELECT id,end_at,status FROM pms_app.reservations ORDER BY id')).rows;
 const keys=[randomUUID(),randomUUID()];
 const responses=await Promise.all([a.post(path,amount,keys[0]),b.post(path,amount,keys[1])]);assert.deepEqual(responses.map(r=>r.status).sort(),[200,409]);
 const winner=responses.findIndex(r=>r.status===200),after=await snap(q);
 assert.deepEqual(ok(await b.post(path,amount,keys[winner])),ok(responses[winner]));assert.deepEqual(await snap(q),after);
 await rejects(q,()=>a.post(path,{...amount,cents:1},keys[winner]),[409]);
 assert.deepEqual((await q.query('SELECT id,end_at,status FROM pms_app.reservations ORDER BY id')).rows,beforeEnd);
 assert.equal(beforeEnd.find(x=>x.id===successor).status,'confirmed');
 const remaining=ok(await a.get('night-audit/preview'));assert.equal(remaining.ready,false);assert.equal(remaining.missingPrices.length,2);
 assert.ok(!remaining.missingPrices.some(r=>r.reservationId===ids[0]));await rejects(q,()=>a.post('night-audit/run',remaining),[409],'NIGHT_PRICE_FROZEN_MISSING');
 // Switching the employee's role must change authorization immediately, including a cached session.
 await q.query("UPDATE pms_app.property_roles SET role='housekeeping' WHERE property_id=$1 AND user_id=$2",[S.propertyId,clerk]);
 for(const [p,body] of [[path,amount],[rp(ids[0])+'check-out',{quoteVersion:ok(await a.get(rp(ids[0])+'checkout-preview')).quoteVersion}],[rp(successor)+'check-in',check(rooms[1],{quotedCents:12050,depositWaived:true})]])await rejects(q,()=>desk.post(p,body),[403]);
});

test('explicit zero snapshot is a real night; manager can confirm the missing current price',{timeout:90000},async t=>{
 const {root:q,a,desk,S,clerk}=await setup(t),h=await hotel(a),room=await h.room(),id=await h.book(room,day,next);
 await q.query("UPDATE pms_app.property_roles SET role='manager' WHERE property_id=$1 AND user_id=$2",[S.propertyId,clerk]);
 ok(await desk.post(rp(id)+'check-in',check(room,{quotedCents:12050,depositWaived:true})));await audit(a);
 const pre=ok(await a.get('night-audit/preview'));assert.equal(pre.ready,false);const key=randomUUID();
 const result=ok(await desk.post(rp(id)+'night-price',{stayDate:next,cents:0},key));assert.deepEqual(ok(await desk.get('operations/'+key,{command:'night.price_lock'})),{status:'completed',result});
 const ready=ok(await a.get('night-audit/preview'));assert.equal(ready.ready,true);assert.deepEqual(ready.missingPrices,[]);assert.equal(ready.postedCents,0);
 ok(await a.post('night-audit/run',ready));
 const rows=(await q.query('SELECT cents::text FROM pms_app.nightly_postings WHERE reservation_id=$1 ORDER BY stay_date',[id])).rows;
 assert.deepEqual(rows,[{cents:'12050'},{cents:'0'}]);
 await q.query('UPDATE pms_identity.property_access SET enabled=false,version=version+1 WHERE property_id=$1 AND user_id=$2',[S.propertyId,clerk]);
 await rejects(q,()=>desk.post(rp(id)+'night-price',{stayDate:last,cents:5}),[403]);
 await rejects(q,()=>desk.get('operations/'+key,{command:'night.price_lock'}),[403]);
});
