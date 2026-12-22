import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {seed,DAY,ok,artifact} from './pricing-fixture.mjs';

const path=(id,route)=>'reservations/'+id+'/'+route;
const rate=7200;
const T=(s,h)=>s.day+'T'+h;
const hourly=(s,begin,end)=>({kind:'hourly',roomTypeId:s.type,roomId:s.room,begin:T(s,begin),end:T(s,end),channel:'DIRECT'});
const checkin=(s,cents,deposit=1200)=>({roomId:s.room,revision:1,quotedCents:cents,depositCents:deposit,
 depositMethod:deposit?'cash':null,roomPaymentCents:cents-deposit,roomPaymentMethod:cents>deposit?'alipay':null,
 ...(deposit?{}:{depositWaived:true})});
const reject=(r,status,code)=>{assert.equal(r.status,status,JSON.stringify(r));if(code)assert.equal(r.data.code,code);};
async function config(s){return ok(await s.admin.post('hourly-rules',{roomTypeId:s.type,baseMinutes:90,bufferMinutes:17,graceMinutes:0,cents:rate,revision:null}));}
const checkout=async(a,id,key)=>{const q=ok(await a.get(path(id,'checkout-preview')));assert.equal(q.balanceCents,0);return ok(await a.post(path(id,'check-out'),{quoteVersion:q.quoteVersion},key));};

test('B01 hourly dual API: overlapping buffered booking, live receivable, night-audit stop, replay, dirty/clean and immediate resale', {timeout:120000},async t=>{
 const f=await seed(t,{bootstrapEvidence:false}),[s]=f.stores,a=s.admin,b=await f.client(f.secondApi,s.scope,s.owner);
 await config(s);
 const first=hourly(s,'09:00','10:30');
 const many=await Promise.all(Array.from({length:10},(_,i)=>(i%2?a:b).post('reservations',first)));
 assert.equal(many.filter(x=>x.status===201).length,1);
 assert.equal(many.filter(x=>x.status===409).length,9);
 const {id}=many.find(x=>x.status===201).data;
 reject(await b.post('reservations',hourly(s,'10:46','12:16')),409);
 const next=ok(await b.post('reservations',hourly(s,'10:47','12:17'))).id;
 const phase=checkin(s,rate);
 const key=randomUUID();
 const enrolled=ok(await a.post(path(id,'check-in'),phase,key));
 assert.deepEqual(ok(await b.post(path(id,'check-in'),phase,key)),enrolled);
 const entries=async id=>(await f.root.query(`SELECT category,cents::int,method FROM pms_app.folio_entries 
 WHERE reservation_id=$1 ORDER BY category`,[id])).rows;
 assert.deepEqual(await entries(id),[
  {category:'room_payment',cents:6000,method:'alipay'},
  {category:'stay_deposit',cents:1200,method:'cash'},
 ]);
 const tx=ok(await a.get(path(id,'account')));
 assert.equal(tx.plannedCents,rate);
 assert.equal(tx.chargedCents,rate);
 assert.equal(tx.externalCents,rate);
 const blocked=ok(await a.get('night-audit/preview'));
 assert.equal(blocked.ready,false);
 assert.ok(JSON.stringify(blocked).includes(id),'preview names exact blocking in-house hourly booking');
 reject(await b.post('night-audit/run',blocked),409);
 assert.equal(ok(await a.get('night-audit/preview')).businessDay,DAY);
 const settled=await checkout(a,id);
 assert.equal(settled.depositAppliedCents,1200);
 assert.equal(settled.externalCents,rate);
 assert.equal(settled.roomStatus,'dirty');
 reject(await b.post(path(next,'check-in'),checkin(s,rate,0)),409,'ROOM_DIRTY');
 ok(await a.post('cleaning-orders/'+id+'/confirm',{}));
 ok(await b.post(path(next,'check-in'),checkin(s,rate,0)));
 const extra=ok(await b.post(path(next,'folio'),{category:'room_payment',cents:200,method:'cash'}));
 const surplus=ok(await a.get(path(next,'checkout-preview')));
 assert.equal(surplus.balanceCents,-200);
 const refundKey=randomUUID(), body={quoteVersion:surplus.quoteVersion,refunds:[{category:'room_payment',method:'cash',cents:200,originalId:extra.id}]};
 const secondSettlement=ok(await b.post(path(next,'check-out'),body,refundKey));
 assert.deepEqual(ok(await a.post(path(next,'check-out'),body,refundKey)),secondSettlement);
 const refunds=(await f.root.query('SELECT cents::int,method,original_id FROM pms_app.folio_entries WHERE reservation_id=$1 AND original_id=$2',[next,extra.id])).rows;
 assert.deepEqual(refunds,[{cents:-200,method:'cash',original_id:extra.id}]);
 assert.equal(secondSettlement.externalCents,rate);
 const recon=ok(await a.get('day-reconciliation',{businessDay:DAY}));
 assert.equal(recon.postedReceivableCents,0);
 assert.equal(recon.hourlyPostedCents,rate*2);
 assert.equal(recon.hourlyPostedCount,2);
 assert.equal(recon.stayDepositHeldCents,0);
 const clear=ok(await a.get('night-audit/preview'));
 assert.equal(clear.ready,true);
 ok(await b.post('night-audit/run',clear));
 const archived=ok(await a.get('day-reconciliation',{businessDay:DAY}));
 assert.equal(archived.status,'archived');
 assert.equal(archived.postedReceivableCents,0);
 assert.equal(archived.postedCents,rate*2);
 assert.equal(archived.hourlyPostedCents,rate*2);
 await artifact('B01-hourly-ledger.json',{statuses:many.map(x=>x.status),entries:await entries(id),account:tx,settled,recon,archived,refunds,secondSettlement});
});

test('B01 overdue conversion atomically replaces charge and preserves payments; missing price and future same-room conflicts do not mutate', {timeout:120000},async t=>{
 const f=await seed(t,{bootstrapEvidence:false,days:Array(3).fill('2024-04-10')}),[s]=f.stores,a=s.admin,b=await f.client(f.secondApi,s.scope,s.owner);
 await config(s);
 const id=ok(await a.post('reservations',hourly(s,'09:00','10:30'))).id;
 const later=ok(await a.post('reservations',{...hourly(s,'16:00','17:30'),channelOrderNo:'B01-OVERSTAY-ADJACENT'}));
 ok(await a.post(path(id,'check-in'),checkin(s,rate)));
 const snapshot=async()=> (await f.root.query(`SELECT
 (SELECT row_to_json(r) FROM pms_app.reservations r WHERE id=$1) orders,
 (SELECT jsonb_agg(to_jsonb(e) ORDER BY id) FROM pms_app.folio_entries e WHERE reservation_id=$1) movements,
 (SELECT jsonb_agg(to_jsonb(p) ORDER BY stay_date) FROM pms_app.reservation_nightly_prices p WHERE reservation_id=$1) nights`,[id])).rows[0];
 const first=await snapshot();
 // A later overlapping hourly reservation is valid before conversion but
 // cannot be displaced by the implicit whole-night physical allocation.
 reject(await b.post(path(id,'convert-overnight'),{}),409,'ROOM_OCCUPANCY_CONFLICT');
 assert.deepEqual(await snapshot(),first);
 // Use a separate physical room for the successful conversion.
 const secondRoom=await s.makeRoom('102');
 const second={...s,room:secondRoom};
 const other=ok(await a.post('reservations',hourly(second,'09:00','10:30'))).id;
 ok(await a.post(path(other,'check-in'),checkin(second,rate)));
 const adjustment=async()=>ok(await a.get(path(other,'price-adjustments')));
 const before=ok(await b.get(path(other,'account')));
 assert.equal(before.externalCents,rate);
 const op=randomUUID();
 const converted=ok(await a.post(path(other,'convert-overnight'),{},op));
 assert.deepEqual(ok(await b.post(path(other,'convert-overnight'),{},op)),converted);
 const after=ok(await b.get(path(other,'account')));
 assert.equal(after.plannedCents,s.first);
 assert.equal(after.externalCents,rate);
 assert.equal(after.roomPaymentCents,6000);
 assert.equal(after.stayDepositHeldCents,1200);
 const projected=ok(await b.get(path(other,'checkout-preview')));
 assert.equal(projected.plannedBalanceCents,s.first-rate);
 assert.equal((await adjustment()).accumulatedAbsCents,0);
 const rows=(await f.root.query('SELECT kind FROM pms_app.reservations WHERE id=ANY($1::uuid[]) ORDER BY kind',[[other,later.id]])).rows;
 assert.deepEqual(rows.map(x=>x.kind).sort(),['hourly','overnight']);
 // No rate is set for this newly added type; only the hourly rule exists.
 const type=ok(await a.catalog('room_type.create',{code:'NOOVERNIGHT',displayName:'未配置全天价'})).id;
 const missingRoom=ok(await a.catalog('room.create',{roomNo:'103',floorId:s.floor,roomTypeId:type})).id;
 const missing={...s,type,room:missingRoom};
 await config(missing);
 const miss=ok(await a.post('reservations',hourly(missing,'09:00','10:30'))).id;
 ok(await a.post(path(miss,'check-in'),checkin(missing,rate)));
 const missBefore=ok(await a.get(path(miss,'account')));
 reject(await a.post(path(miss,'convert-overnight'),{}),409,'RATE_NOT_CONFIGURED');
 assert.deepEqual(ok(await a.get(path(miss,'account'))),missBefore);
 await artifact('B01-conversion.json',{before,after,converted,conflictRetained:later.id,missingRetained:miss,plannedBalanceCents:projected.plannedBalanceCents});
});
