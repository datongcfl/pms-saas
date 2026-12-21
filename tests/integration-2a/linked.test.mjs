import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {makeFixture} from './fixture.mjs';

function success(r, codes=[200,201]) {
  assert.ok(codes.includes(r.status),JSON.stringify(r));return r.data;
}
function refused(r,codes=[400,403,404,409,422]) {assert.ok(codes.includes(r.status),JSON.stringify(r));}
const sum=rows=>rows.reduce((s,x)=>s+Number(x.cents),0);

test('2A linked rooms: employee lifecycle, scoped originals, concurrent cents and all-or-nothing checkout', {timeout:90000}, async t=>{
  const {root:q,upgrade,open,client,S,T,U,actor,clerk,browserVersion}=await makeFixture(t);
  const dbVersion=async()=> (await q.query('SELECT max(version) AS v FROM pms_meta.schema_migrations')).rows[0].v;
  assert.equal(await dbVersion(),'0011');
  const oldAPI=process.env.PMS_2A_OLD_API_ENTRYPOINT;
  assert.ok(oldAPI,'Set PMS_2A_OLD_API_ENTRYPOINT to the built, exact 0011 baseline API');
  const old=await client(await open(oldAPI),S);
  const day='2027-04-10', end='2027-04-11';
  success(await old.post('business-day/initialize',{businessDay:day}));
  await upgrade('0012');await upgrade('0012');assert.equal(await dbVersion(),'0012');
  assert.ok((await q.query("SELECT to_regclass('pms_app.c07_one_physical_stay_per_room')::text x")).rows[0].x);
  const first=await open(),second=await open();
  const [a,a2,otherStore,otherCustomer,clerk2]=await Promise.all([client(first,S),client(second,S),client(second,T),client(second,U),client(second,S,'linked-clerk')]);
  t.diagnostic('Two independent API processes; Chromium '+browserVersion+'; '+(await q.query('SHOW server_version')).rows[0].server_version);

  const floor=success(await a.catalog('floor.create',{code:'F3',displayName:'Fixture F3'})).id;
  const ids=[],rooms=[],deposits=[1000,2000,3000],charges=[5000,6000,7000];
  const folio=(i,who=a)=>who.get('reservations/'+ids[i]+'/folio').then(r=>success(r).entries);
  const single=(i,body,who=a)=>who.post('reservations/'+ids[i]+'/folio',body);
  for(let i=0;i<3;i++){
    const type=success(await a.catalog('room_type.create',{code:'TYPE'+i,displayName:'Fixture type '+i})).id;
    const room=success(await a.catalog('room.create',{roomNo:String(301+i),floorId:floor,roomTypeId:type})).id;
    rooms.push(room);
    success(await a.post('daily-rates',{roomTypeId:type,date:day,cents:charges[i],revision:null}));
    const order=success(await a.post('reservations',{roomTypeId:type,roomId:room,begin:day,end,kind:'overnight',channel:'FIXTURE'})).id;
    ids.push(order);
    success(await a.post('reservations/'+order+'/check-in',{roomId:room,revision:1,depositCents:deposits[i],depositMethod:'cash',roomPaymentCents:0,roomPaymentMethod:null,quotedCents:charges[i]}));
  }
  const originalDeposits=await Promise.all(ids.map((_,i)=>folio(i).then(rs=>{
    assert.equal(rs.length,1);assert.equal(Number(rs[0].cents),deposits[i]);return rs[0].id;
  })));
  const audit=success(await a.get('night-audit/preview'));assert.equal(audit.count,3);assert.equal(audit.postedCents,18000);
  success(await a.post('night-audit/run',audit));
  const posted=(await q.query('SELECT reservation_id,cents FROM pms_app.nightly_postings')).rows;
  for(let i=0;i<3;i++)assert.equal(Number(posted.find(x=>x.reservation_id===ids[i]).cents),charges[i]);

  // A snapshot compares content as well as counts; a mutated status or overwritten
  // receipt must not pass merely because the number of rows stayed the same.
  const tables=['linked_groups','linked_group_members','linked_transactions','linked_allocations','folio_entries','nightly_postings','reservations','stay_settlements','cleaning_orders','audit_events','operations','outbox'];
  async function snap(){
    const rows=await q.query(tables.map(n=>"SELECT '"+n+"' AS tab, to_jsonb(x)::text AS content FROM pms_app."+n+" x").join(' UNION ALL ')+' ORDER BY tab,content');
    return rows.rows;
  }
  async function noWrite(action,codes){const old=await snap();refused(await action(),codes);assert.deepEqual(await snap(),old);}
  async function operation(op,expected){
    const result=await q.query(`SELECT (SELECT count(*)::int FROM pms_app.operations WHERE operation_id=$1 AND result IS NOT NULL) receipts,
      (SELECT count(*)::int FROM pms_app.audit_events WHERE operation_id=$1) audits,
      (SELECT count(*)::int FROM pms_app.outbox e JOIN pms_app.audit_events a ON (e.tenant_id,e.property_id,e.audit_id)=(a.tenant_id,a.property_id,a.id) WHERE a.operation_id=$1) events`,[op]);
    assert.deepEqual(result.rows[0],{receipts:expected,audits:expected,events:expected});
  }
  const groupInput={reservationIds:ids,payerReservationId:ids[0]};
  await noWrite(()=>a.post('linked-groups',{...groupInput,payerReservationId:randomUUID()}));
  for(const wrong of [otherStore,otherCustomer])await noWrite(()=>wrong.post('linked-groups',groupInput));
  const groupId=success(await a.post('linked-groups',groupInput)).id;
  const path='linked-groups/'+groupId, moneyPath=path+'/folio';
  await noWrite(()=>a.post('linked-groups',groupInput));
  const getGroup=async()=>success(await a.get(path));
  const allocate=(amounts,extra={})=>({category:'room_payment',method:'alipay',cents:amounts.reduce((s,v)=>s+v,0),allocations:amounts.map((cents,i)=>({reservationId:ids[i],cents})).filter(x=>x.cents!==0),...extra});
  const payment=allocate([3334,3334,3333]), key=randomUUID();
  await noWrite(()=>a.post(moneyPath,{...payment,cents:10000}));
  const lost=await a.lose(moneyPath);
  await assert.rejects(a.post(moneyPath,payment,key));assert.ok([200,201].includes(lost()));
  const afterLost=await snap();
  const lookup=success(await a2.get('operations/'+key,{command:'linked.post'}));assert.equal(lookup.status,'completed');
  const retries=await Promise.all(Array.from({length:6},(_,i)=>(i%2?a:a2).post(moneyPath,payment,key)));
  const receipt=success(retries[0]);for(const r of retries)assert.deepEqual(success(r),receipt);
  assert.deepEqual(await snap(),afterLost);await operation(key,1);
  const oldKey=randomUUID(), oldSnapshot=await snap();
  refused(await old.post('reservations/'+ids[0]+'/folio',{category:'room_payment',cents:1,method:'cash'},oldKey),[503]);
  assert.deepEqual(await snap(),oldSnapshot);await operation(oldKey,0);
  await noWrite(()=>a2.post(moneyPath,{...payment,method:'cash'},key),[409]);
  const original=receipt.id;
  const allocated=await Promise.all(ids.map((_,i)=>folio(i).then(rs=>rs.find(x=>x.category==='room_payment'&&x.method==='alipay'))));
  assert.deepEqual(allocated.map(x=>Number(x.cents)),[3334,3334,3333]);
  const detail=await getGroup();assert.equal(detail.transactions.find(x=>x.id===original).allocations.length,3);
  for(const wrong of [otherStore,otherCustomer]) {
    refused(await wrong.get(path));await noWrite(()=>wrong.post(moneyPath,allocate([0,1,0],{originalTransactionId:original})));
  }
  const refund=(amts,who=a,op=randomUUID())=>who.post(moneyPath,allocate(amts,{originalTransactionId:original}),op);
  await noWrite(()=>a.post(moneyPath,allocate([0,1,0],{method:'cash',originalTransactionId:original})));
  await noWrite(()=>refund([0,3335,0]));
  // Distinct, deliberately non-equal explicit allocations; no fixed equal-split policy.
  const concurrentCollection=await Promise.all([
    a.post(moneyPath,allocate([0,13,27])),single(1,{category:'room_payment',cents:17,method:'cash'},a2)
  ]);
  const mixed=success(concurrentCollection[0]).id;const individual=success(concurrentCollection[1]).id;
  assert.equal(sum((await folio(1)).filter(x=>x.category==='room_payment')),3334+13+17);
  const mixedEntries=await folio(1), mixedEntry=mixedEntries.find(x=>x.method==='alipay'&&Number(x.cents)===13);
  const standalone=success(await a.post(moneyPath,allocate([0,7,0]))).id;
  const standaloneEntry=(await getGroup()).transactions.find(x=>x.id===standalone).allocations[0].entryId;
  const standaloneOp=randomUUID();
  const standaloneRefund=success(await a2.post('reservations/'+ids[1]+'/folio',{category:'room_payment',cents:7,method:'alipay',originalId:standaloneEntry},standaloneOp));
  const traced=(await getGroup()).transactions.find(x=>x.operationId===standaloneOp);
  assert.equal(traced.originalTransactionId,standalone);assert.equal(traced.actorId,actor);assert.equal(traced.command,'folio.post');
  assert.deepEqual(traced.allocations,[{reservationId:ids[1],entryId:standaloneRefund.id,cents:'-7'}]);
  const gr=()=>a.post(moneyPath,allocate([0,13,27],{originalTransactionId:mixed}));
  const race=await Promise.all([gr(),single(1,{category:'room_payment',cents:13,method:'alipay',originalId:mixedEntry.id},a2)]);
  // The single command may reject grouped original outright. If allowed, both
  // entrances must share the same refund cap; only one can spend these 13 cents.
  assert.equal(race.filter(r=>r.status===200).length,1,JSON.stringify(race));
  if(race[1].status===200)success(await a.post(moneyPath,allocate([0,0,27],{originalTransactionId:mixed})));
  refused(race.find(r=>r.status!==200));success(await single(1,{category:'room_payment',cents:17,method:'cash',originalId:individual}));
  assert.deepEqual(await Promise.all(ids.map((_,i)=>folio(i).then(rs=>sum(rs.filter(x=>x.category==='room_payment'))))),[3334,3334,3333]);

  const cash=(i,cents)=>single(i,{category:'room_payment',cents,method:'cash'});
  const refundDeposits=indices=>indices.map(i=>({reservationId:ids[i],originalId:originalDeposits[i],cents:deposits[i],method:'cash'}));
  async function quote(indices){return success(await a.get(path+'/checkout-preview',indices?{reservationIds:indices.map(i=>ids[i]).join(',')} : {}));}
  const commit=(quote,idx,op=randomUUID(),who=a)=>who.post(path+'/checkout',{quoteVersion:quote.quoteVersion,reservationIds:idx.map(i=>ids[i]),refunds:refundDeposits(idx)},op);
  const roomState=async i=>(await q.query(`SELECT r.status,(SELECT count(*)::int FROM pms_app.cleaning_orders c WHERE c.reservation_id=r.id AND c.room_id=r.held_room_id) cleaning,
      (SELECT count(*)::int FROM pms_app.stay_settlements s WHERE s.reservation_id=r.id) settled FROM pms_app.reservations r WHERE r.id=$1`,[ids[i]])).rows[0];
  const occupant={status:'checked_in',cleaning:0,settled:0},out={status:'checked_out',cleaning:1,settled:1};
  success(await cash(0,1666));const payerQuote=await quote([0]);
  success(await commit(payerQuote,[0]));
  assert.deepEqual(await Promise.all([0,1,2].map(roomState)),[out,occupant,occupant]);
  assert.equal((await getGroup()).group.payer_reservation_id,ids[0]);
  const rkey=randomUUID(), r302=success(await refund([0,1000,0],a,rkey));
  const replayState=await snap();assert.deepEqual(success(await refund([0,1000,0],a2,rkey)),r302);assert.deepEqual(await snap(),replayState);
  const rkeys=[randomUUID(),randomUUID()];
  const competitors=await Promise.all([refund([0,0,2000],a,rkeys[0]),refund([0,0,2000],clerk2,rkeys[1])]);
  assert.deepEqual(competitors.map(x=>x.status).sort(),[200,409],JSON.stringify(competitors));
  for(let i=0;i<2;i++)await operation(rkeys[i],competitors[i].status===200?1:0);
  const winner=competitors.findIndex(x=>x.status===200);
  const rf303=(await getGroup()).transactions.find(tx=>tx.id===competitors[winner].data.id);
  assert.equal(rf303.actorId,[actor,clerk][winner]);assert.equal(rf303.operationId,rkeys[winner]);assert.equal(rf303.originalTransactionId,original);
  await noWrite(()=>refund([0,0,1334]));
  success(await cash(1,3666));const stale=await quote();
  await noWrite(()=>commit(stale,[1,2]));
  success(await cash(2,5667));const valid=await quote();
  await noWrite(()=>commit(stale,[1,2]));
  // Inject on exactly the second cleaning insert (regardless of member sort),
  // and prove the first insertion actually ran. Sequence is a fixture counter.
  await q.query(`CREATE SEQUENCE pms_app.test_2a_counter; GRANT USAGE, SELECT ON SEQUENCE pms_app.test_2a_counter TO pms_web_runtime;
    CREATE FUNCTION pms_app.test_2a_last() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN
    IF nextval('pms_app.test_2a_counter')=2 THEN RAISE EXCEPTION 'synthetic final cleaning row'; END IF;RETURN NEW;END$$;
    CREATE TRIGGER test_2a_last BEFORE INSERT ON pms_app.cleaning_orders FOR EACH ROW EXECUTE FUNCTION pms_app.test_2a_last()`);
  const failedKey=randomUUID();
  try{
    await noWrite(()=>commit(valid,[1,2],failedKey),[503]);
    assert.equal(Number((await q.query('SELECT last_value FROM pms_app.test_2a_counter')).rows[0].last_value),2);
    await operation(failedKey,0);
  }finally{await q.query('DROP TRIGGER test_2a_last ON pms_app.cleaning_orders; DROP FUNCTION pms_app.test_2a_last(); DROP SEQUENCE pms_app.test_2a_counter');}
  assert.deepEqual(await Promise.all([0,1,2].map(roomState)),[out,occupant,occupant]);
  const finalOp=randomUUID();const done=success(await commit(valid,[1,2],finalOp));
  const finalSnapshot=await snap();assert.deepEqual(success(await commit(valid,[1,2],finalOp,a2)),done);
  assert.deepEqual(await snap(),finalSnapshot);await operation(finalOp,1);
  assert.deepEqual(await Promise.all([0,1,2].map(roomState)),[out,out,out]);
  const final=await Promise.all(ids.map((_,i)=>folio(i)));
  for(let i=0;i<3;i++){
    assert.equal(sum(final[i].filter(x=>x.category==='room_payment')),charges[i]);
    assert.equal(sum(final[i].filter(x=>x.category==='stay_deposit')),0);
    assert.equal(final[i].filter(x=>x.original_id===originalDeposits[i]&&x.method==='cash'&&Number(x.cents)===-deposits[i]).length,1);
    const account=success(await a.get('reservations/'+ids[i]+'/account'));
    assert.equal(account.stayDepositHeldCents,0);assert.equal(account.postedBalanceCents,0);
  }
  assert.equal(final.flat().filter(x=>x.method!==null).reduce((v,x)=>v+Number(x.cents),0),18000);
});
