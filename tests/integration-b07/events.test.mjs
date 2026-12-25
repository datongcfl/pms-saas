import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {full,ok,checkIn,eventual,artifact,request} from './fixture.mjs';
import {replicas} from './two-replica-origin.mjs';
import {disable} from '../integration-b05/fixture.mjs';

// A separate same-session page on the other API process redeems the ticket through
// fetch, as a real browser does. Keep the transport ticket in memory, never in TAP.
async function listen(f,client,origin,role,after){
 const path='/api/saas/v1'+client.prefix+'realtime/';
 const grant=await client.post('realtime/tickets',{role,...(after?{after}:{})});
 assert.equal(grant.status,200,'ticket issuance status');assert.equal(typeof grant.data.ticket,'string');
 const p=await client.page.context().newPage();await p.goto(origin+'/api/saas/v1/health');
 const events=()=>p.evaluate(()=>window.__b07?.messages??[]),done=()=>p.evaluate(()=>window.__b07?.done===true);
 const status=await p.evaluate(async({path,role,selectionVersion,ticket})=>{
  const ctl=new AbortController();const state=window.__b07={messages:[],done:false,cancel:()=>ctl.abort()};
  const res=await fetch(path+'stream',{method:'POST',signal:ctl.signal,headers:{'Content-Type':'application/json','Accept':'text/event-stream'},body:JSON.stringify({role,selectionVersion,ticket})});
  if(res.ok&&res.headers.get('content-type')?.startsWith('text/event-stream')){
   const reader=res.body.pipeThrough(new TextDecoderStream()).getReader();
   (async()=>{let buffer='';try{for(;;){const {value,done}=await reader.read();if(done)break;buffer+=value;
    for(let sep;(sep=/\r?\n\r?\n/.exec(buffer));){const lines=buffer.slice(0,sep.index).split(/\r?\n/);buffer=buffer.slice(sep.index+sep[0].length);
     const name=lines.find(x=>x.startsWith('event:'))?.slice(6).trim();if(!name)continue;
     const data=lines.filter(x=>x.startsWith('data:')).map(x=>x.slice(5).trimStart()).join('\n');
     state.messages.push({name,data:data?JSON.parse(data):{}});
    }
   }}catch(e){if(e.name!=='AbortError')state.error=String(e);}finally{state.done=true;reader.releaseLock();}})();
  }
  return res.status;
 },{path,role,selectionVersion:client.selectionVersion,ticket:grant.data.ticket});
 assert.equal(status,200);await eventual(async()=>(await events()).some(x=>x.name==='ready'),'stream did not open');
 const close=async()=>{if(!p.isClosed()){await p.evaluate(()=>window.__b07?.cancel());await p.close();}};

 const changes=async()=>(await events()).filter(e=>e.name==='change').map(x=>x.data);
 return {events,done,close,changes,grant,wait:async id=>{await eventual(async()=>(await changes()).some(e=>e.eventId===id),'missing committed event');return (await changes()).find(e=>e.eventId===id);}};
}

test('A13 cross-process single-use ticket, transaction feed, store/tenant barriers, resume, and actual revocation',{timeout:180000},async t=>{
 const f=await full(t),[s,two,three]=f.stores,lb=await replicas(t,f),desk=await lb.login(s,s.desk),twoReader=await lb.login(two,two.owner),threeReader=await lb.login(three,three.owner);
 const peer=await f.client(f.secondApi,f.S,s.owner),room=await s.book();await checkIn(peer,room,s.room);
 const hk='b07-cleaning-staff';await f.employee(hk,[[s,'housekeeping']]);const cleaner=await lb.login(s,hk);
 const g=await listen(f,desk,lb.origin,'frontdesk'), hkFeed=await listen(f,cleaner,lb.origin,'housekeeping');
 const reused=await desk.page.evaluate(async({p,ver,ticket})=>{
  const r=await fetch('/api/saas/v1'+p+'realtime/stream',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({ticket,selectionVersion:ver,role:'frontdesk'})});r.body?.cancel();return r.status;
 },{p:desk.prefix,ver:desk.selectionVersion,ticket:g.grant.data.ticket});assert.ok([401,403,409].includes(reused),'redeemed ticket cannot create a second consumer');
 const s2=await listen(f,twoReader,lb.origin,'admin'),s3=await listen(f,threeReader,lb.origin,'admin');
 const idFor=async(s,op)=>(await f.root.query('select o.id from pms_app.outbox o join pms_app.audit_events a on (a.tenant_id,a.property_id,a.id)=(o.tenant_id,o.property_id,o.audit_id) where o.property_id=$1 and a.operation_id=$2 order by o.id',[s.scope.propertyId,op])).rows.map(r=>r.id);
 const pay=async cents=>{const op=randomUUID(),payload={category:'room_payment',method:'cash',cents},r=ok(await peer.post('reservations/'+room+'/folio',payload,op));return {op,payload,r};};
 const first=await pay(701),[oneId]=await idFor(s,first.op),received=await g.wait(oneId);
 assert.deepEqual(Object.keys(received).sort(),['cursor','eventId','kind']);assert.equal(received.kind,'workbench');
 const barrier=async store=>{const key=randomUUID();ok(await store.admin.post('price-limits',{role:'frontdesk',limitCents:193,revision:null},key));return (await idFor(store,key))[0];};
 const twoBarrier=await barrier(two),threeBarrier=await barrier(three);await Promise.all([s2.wait(twoBarrier),s3.wait(threeBarrier)]);
 assert.deepEqual((await s2.changes()).map(x=>x.eventId),[twoBarrier]);assert.deepEqual((await s3.changes()).map(x=>x.eventId),[threeBarrier]);
 // A front-desk requester receives only a minimal invalidation for its own approval.
 const businessDesk=await f.client(f.firstApi,f.S,s.desk),approval=await request(businessDesk,'frontdesk',{kind:'price-adjust',reservationId:room,deltaCents:3});
 const approvalEvent=(await f.root.query('select event_id from pms_app.b07_events where approval_id=$1',[approval.id])).rows[0].event_id;
 const notice=await g.wait(approvalEvent);assert.deepEqual(Object.keys(notice).sort(),['approvalId','cursor','eventId','kind']);
 assert.equal(notice.kind,'approval');assert.equal(notice.approvalId,approval.id);
 const spare=await s.makeRoom('907');const roomEvent=(await f.root.query("select id from pms_app.outbox where property_id=$1 and subject_id=$2 and topic='catalog.changed'",[s.scope.propertyId,spare])).rows[0].id;
 const finalFrame=await g.wait(roomEvent);await hkFeed.wait(roomEvent);
 assert.deepEqual((await hkFeed.changes()).map(e=>e.eventId),[roomEvent],'room staff must never receive payment or approval notifications');
 assert.deepEqual(Object.keys((await hkFeed.changes())[0]).sort(),['cursor','eventId','kind']);
 await g.close();const lost1=await pay(302),lost2=await pay(401); // closed client: both arrive while disconnected
 assert.deepEqual(ok(await peer.post('reservations/'+room+'/folio',lost2.payload,lost2.op)),lost2.r);
 const expected=[...(await idFor(s,lost1.op)),...(await idFor(s,lost2.op))];assert.equal(expected.length,2);
 const again=await listen(f,desk,lb.origin,'frontdesk',finalFrame.cursor);await again.wait(expected[1]);assert.deepEqual((await again.changes()).map(x=>x.eventId),expected);
 const receipt=ok(await peer.get('operations/'+lost2.op,{command:'folio.post'}));assert.deepEqual(receipt,{status:'completed',result:lost2.r});
 const paymentRows=await f.root.query("select count(*)::int n,sum(cents)::int cents from pms_app.folio_entries where reservation_id=$1 and category='room_payment'",[room]);assert.deepEqual(paymentRows.rows,[{n:3,cents:1404}]);
 // Legal same-actor switch on the original session, not an edited credential.
 const selected=await twoReader.call('/me/properties/select',s.scope);assert.equal(selected.status,200);
 await eventual(s2.done,'old store stream did not terminate on selection change');assert.ok((await s2.events()).some(e=>e.name==='revoked'));
 await disable(s.admin,s,s.deskId);await eventual(again.done,'disabled employee stream remained open');assert.ok((await again.events()).some(e=>e.name==='revoked'));
 await pay(13);assert.ok(lb.count[0].tickets>=4&&lb.count[1].streams>=4);assert.deepEqual([lb.count[0].streams,lb.count[1].tickets],[0,0]);
 assert.deepEqual((await again.changes()).map(x=>x.eventId),expected);assert.deepEqual((await s2.changes()).map(x=>x.eventId),[twoBarrier]);
 const denied=await desk.post('realtime/tickets',{role:'frontdesk'});assert.ok([401,403,409].includes(denied.status));
 await artifact('B07-events',{crossProcess:{pids:lb.pid,requests:lb.count},consumedTicketStatus:reused,roomStaffSensitiveFrames:0,crossStoreAndTenantDeliveries:0,reconnect:{expectedEvents:2,observed:expected.length},paymentRows:paymentRows.rows[0],revocationTerminated:true,selectionTerminated:true});
});
