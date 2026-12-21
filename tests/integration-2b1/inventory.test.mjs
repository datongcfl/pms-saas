import test from 'node:test';
import assert from 'node:assert/strict';
import {setup,hotel,check,day,next,last,ok,rejects,rp,quote} from './helpers.mjs';

test('cleaning is not availability; independent maintenance and future reservations retain their boundaries', {timeout:90000},async t=>{
 const {a,b,root:q}=await setup(t),h=await hotel(a);
 for(const kind of ['maintenance','otherBooking']){
  const room=await h.room(),id=await h.book(room);
  ok(await a.post(rp(id)+'check-in',check(room,{depositWaived:true})));
  ok(await a.post(rp(id)+'check-out',{quoteVersion:await quote(a,id),earlyCheckoutFeeCents:0,refunds:[]}));
  ok(await a.post('cleaning-orders/'+id+'/confirm',{}));
  if(kind==='maintenance')ok(await a.post('maintenance',{roomId:room,begin:day+'T00:00',end:next+'T00:00'}));
  else await h.book(room,day,next);
  await rejects(q,()=>b.post('reservations',{kind:'overnight',begin:day,end:next,channel:'FIXTURE',roomId:room,roomTypeId:h.type}),[409]);
  const c=(await q.query('SELECT completed_at FROM pms_app.cleaning_orders WHERE reservation_id=$1',[id])).rows;assert.equal(c.length,1);assert.ok(c[0].completed_at);
 }
});
