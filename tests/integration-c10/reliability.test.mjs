import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { artifact, browserDesk, DAY, eventual, NIGHT2, DEPARTURE, ok, screenshot, seed } from './fixture.mjs';

const rp = id => 'reservations/' + id + '/';
const btn = (target, name) => target.getByRole('button', { name, exact: true });
const rows = async (db, sql, args = []) => (await db.query(sql, args)).rows;
const dayOf = async (db, s) => (await rows(db, 'SELECT business_day::text AS day FROM pms_app.business_days WHERE property_id=$1', [s.scope.propertyId]))[0].day;
const checkIn = (roomId, quotedCents, extra={}) => ({
  roomId, revision:1, quotedCents, depositCents:0, depositMethod:null,
  roomPaymentCents:0, roomPaymentMethod:null, depositWaived:true, ...extra,
});
const audit = async a => ok(await a.post('night-audit/run',ok(await a.get('night-audit/preview'))));
const reserve = (s, begin, end, extra={}) => ({
  roomTypeId:s.type, begin, end, kind:'overnight', channel:'FIXTURE', ...extra,
});

// One statement gives a consistent read-only cut. Event identity is immutable;
// dispatch fields are omitted because the real worker can update them concurrently.
async function snapshot(db, s) {
  const sql = Object.entries({
    orders: "SELECT to_jsonb(x) v FROM pms_app.reservations x WHERE property_id=$1",
    folio: "SELECT to_jsonb(x) v FROM pms_app.folio_entries x WHERE property_id=$1",
    operations: "SELECT to_jsonb(x) v FROM pms_app.operations x WHERE property_id=$1",
    audit: "SELECT to_jsonb(x) v FROM pms_app.audit_events x WHERE property_id=$1",
    events: "SELECT jsonb_build_object('tenant_id',tenant_id,'property_id',property_id,'id',id,'topic',topic,'subject_id',subject_id,'audit_id',audit_id) v FROM pms_app.outbox WHERE property_id=$1",
    settlements: "SELECT to_jsonb(x) v FROM pms_app.stay_settlements x WHERE property_id=$1",
    cleaning: "SELECT to_jsonb(x) v FROM pms_app.cleaning_orders x WHERE property_id=$1",
  }).map(([name, sql]) => `(SELECT coalesce(jsonb_agg(v ORDER BY v::text),'[]') FROM (${sql}) z) AS ${name}`).join(', ');
  return (await rows(db, 'SELECT ' + sql, [s.scope.propertyId]))[0];
}

async function a02(f, t) {
  const [s] = f.stores, a=s.admin, b=await f.client(f.secondApi,s.scope,s.owner);
  const fri='2027-04-16',sat='2027-04-17',sun='2027-04-18';
  assert.equal(new Date(fri).getUTCDay(),5);
  const rates = [[fri,12050],[sat,16051],[sun,14000],['2027-04-19',14500]];
  for(const [date,cents] of rates)
    ok(await a.post('daily-rates',{roomTypeId:s.type,date,cents,revision:null}));
  const parallelStores=f.stores.slice(1);
  await Promise.all(parallelStores.map(h=>Promise.all(rates.slice(0,2).map(([date,cents])=>
    h.admin.post('daily-rates',{roomTypeId:h.type,date,cents,revision:null}).then(ok)))));
  const before = await snapshot(f.root,s);
  const attempts = Array.from({length:20},(_,i)=>({node:i%2+1,key:randomUUID()}));
  const [replies,otherReplies] = await Promise.all([
    Promise.all(attempts.map(({node,key})=>(node===1?a:b).post('reservations',reserve(s,fri,sun),key))),
    Promise.all(parallelStores.map(h=>h.admin.post('reservations',reserve(h,fri,sun,{roomId:h.room})))),
  ]);
  assert.deepEqual(otherReplies.map(r=>r.status),[201,201]);
  const controls=await Promise.all(parallelStores.map(async (h,i)=>{
    const [row]=await rows(f.root,`SELECT r.id,r.tenant_id,r.property_id,r.held_room_id,
      rooms.room_no,r.status FROM pms_app.reservations r JOIN pms_app.rooms rooms
      ON (rooms.tenant_id,rooms.property_id,rooms.id)=(r.tenant_id,r.property_id,r.held_room_id)
      WHERE r.id=$1`,[otherReplies[i].data.id]);
    assert.deepEqual(row,{id:otherReplies[i].data.id,tenant_id:h.scope.tenantId,property_id:h.scope.propertyId,
      held_room_id:h.room,room_no:'101',status:'confirmed'});
    return {store:h.label,responseStatus:otherReplies[i].status,row};
  }));
  assert.equal(replies.filter(r=>r.status===201).length,1,JSON.stringify(replies));
  assert.equal(replies.filter(r=>r.status===409).length,19,JSON.stringify(replies));
  const winnerIndex=replies.findIndex(x=>x.status===201), winner=replies[winnerIndex].data;
  assert.equal(winner.assignedRoomId,null);
  const after = await snapshot(f.root,s);
  for (const name of ['orders','operations','audit','events']) assert.equal(after[name].length-before[name].length,1,name);
  assert.deepEqual(after.operations.filter(x=>attempts.some(y=>y.key===x.operation_id)).map(x=>x.operation_id),[attempts[winnerIndex].key]);
  const found=after.orders.find(r=>r.id===winner.id);
  assert.equal(found.held_room_id,s.room);
  assert.equal(found.status,'confirmed');
  const recordedNights=await rows(f.root,`SELECT reservation_id, stay_date::text, cents::text
    FROM pms_app.reservation_nightly_prices WHERE property_id=$1 ORDER BY stay_date,reservation_id`,[s.scope.propertyId]);
  assert.deepEqual(recordedNights,[
    {reservation_id:winner.id,stay_date:fri,cents:'12050'},
    {reservation_id:winner.id,stay_date:sat,cents:'16051'},
  ]);
  const path=rp(winner.id)+'nightly-prices';
  const frozen=ok(await b.get(path));
  assert.deepEqual(frozen.nights.map(x=>[x.date,x.cents,x.revision]),[[fri,12050,1],[sat,16051,1]]);
  assert.equal(winner.priceTotalCents,28101);
  const assignmentReceipt=ok(await b.post(rp(winner.id)+'assign',{roomId:s.room,revision:found.revision}));
  const roomState=()=>rows(f.root,`SELECT r.id,r.assigned_room_id,r.held_room_id,r.revision,rooms.room_no
    FROM pms_app.reservations r JOIN pms_app.rooms rooms
    ON (rooms.tenant_id,rooms.property_id,rooms.id)=(r.tenant_id,r.property_id,r.held_room_id)
    WHERE r.id=$1`,[winner.id]);
  const assignedState=await roomState();
  assert.deepEqual(assignedState,[{id:winner.id,assigned_room_id:s.room,held_room_id:s.room,revision:found.revision+1,room_no:'101'}]);
  assert.equal(ok(await a.post('daily-rates',{roomTypeId:s.type,date:fri,cents:50000,revision:1})).revision,2);
  assert.deepEqual(ok(await b.get(path)),frozen);
  const overlap=await b.post('reservations',reserve(s,sat,'2027-04-19',{roomId:s.room}));
  assert.equal(overlap.status,409,JSON.stringify(overlap));
  const beforeLock=await snapshot(f.root,s);
  const competingMaintenance=await a.post('maintenance',{roomId:s.room,begin:sat+'T00:00',end:sun+'T00:00'});
  assert.equal(competingMaintenance.status,409,JSON.stringify(competingMaintenance));
  assert.deepEqual(await snapshot(f.root,s),beforeLock);
  const adjacent=ok(await a.post('reservations',reserve(s,sun,'2027-04-19',{roomId:s.room})));
  const hold=ok(await b.post('maintenance',{roomId:s.room,begin:'2027-04-19T00:00',end:'2027-04-20T00:00'}));
  const beforeRejection=await snapshot(f.root,s);
  const blocked=await a.post('reservations',reserve(s,'2027-04-19','2027-04-20',{roomId:s.room}));
  assert.equal(blocked.status,409,JSON.stringify(blocked));
  assert.deepEqual(await snapshot(f.root,s),beforeRejection);
  const hardRoom=await s.makeRoom('102');
  ok(await a.catalog('room.maintenance',{roomId:hardRoom,revision:1,locked:true}));
  const hardBefore=await snapshot(f.root,s);
  const hardBlocked=await b.post('reservations',reserve(s,fri,sun,{roomId:hardRoom}));
  assert.equal(hardBlocked.status,409,JSON.stringify(hardBlocked));
  assert.deepEqual(await snapshot(f.root,s),hardBefore);
  const rejectedMove=await a.post(rp(winner.id)+'assign',{roomId:hardRoom,revision:assignedState[0].revision});
  assert.equal(rejectedMove.status,409,JSON.stringify(rejectedMove));
  assert.deepEqual(await snapshot(f.root,s),hardBefore);
  assert.deepEqual(await roomState(),assignedState);
  t.diagnostic('B01 未启动：钟点房前后缓冲及相关规则未开放。');
  await artifact('c10-A02-inventory.json',{
    attempts:attempts.map((p,i)=>({...p,status:replies[i].status,code:replies[i].data.code??null})),
    otherStoresSameWindow:controls, assignmentReceipt, assignedState, rejectedMove,
    winner, reserved:found, adjacentId:adjacent.id, maintenance:hold, frozen, recordedNights, hardBlocked,
    overlap, competingMaintenance, blocked, deferred:'B01 未启动：钟点房前后缓冲',
  });
}

async function fault(db,ddl,drop,fn) {
  await db.query(ddl);
  try { return await fn(); }
  finally { await db.query(drop); }
}

async function a04(f) {
  const [s]=f.stores,a=s.admin;
  const id=await s.book(s.room,DAY,DEPARTURE,'C10-A04'), path=rp(id)+'folio';
  const payload={category:'booking_deposit',method:'cash',cents:1700};
  const faultEvidence=[];
  for(const stage of ['mid','last']) {
    const op=randomUUID();
    const before=await snapshot(f.root,s);
    const target=stage==='mid'?'folio_entries':'operations';
    const event=stage==='mid'?'AFTER INSERT':'AFTER UPDATE';
    const match=stage==='mid'?`NEW.reservation_id = '${id}'::uuid AND NEW.cents = 1700`:`NEW.operation_id = '${op}'::uuid AND NEW.result IS NOT NULL`;
    const {r, hits}=await fault(f.root,`
      CREATE SEQUENCE pms_app.c10_fault_marker;
      GRANT USAGE ON SEQUENCE pms_app.c10_fault_marker TO pms_web_runtime;
      CREATE FUNCTION pms_app.c10_fault() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF ${match} THEN PERFORM nextval('pms_app.c10_fault_marker'); RAISE EXCEPTION 'C10 intentional synthetic rollback'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER c10_fault ${event} ON pms_app.${target} FOR EACH ROW EXECUTE FUNCTION pms_app.c10_fault();
    `,`DROP TRIGGER c10_fault ON pms_app.${target}; DROP FUNCTION pms_app.c10_fault(); DROP SEQUENCE pms_app.c10_fault_marker;`,async()=>{
      const r=await a.post(path,payload,op);
      const [{last_value,is_called}]=await rows(f.root,'SELECT last_value::text,is_called FROM pms_app.c10_fault_marker');
      return {r,hits:is_called?Number(last_value):0};
    });
    assert.equal(hits,1,'failure must originate in the fixture, not setup or the API client');
    assert.equal(r.status,503,JSON.stringify(r));
    assert.equal(r.data.code,'IDENTITY_NOT_READY'); // existing generic API fallback for unexpected SQL faults
    const after=await snapshot(f.root,s);
    assert.deepEqual(after,before,stage+' synthetic 1700-cent fault left writes');
    faultEvidence.push({stage,operationId:op,status:r.status,code:r.data.code,faultTriggerHits:hits,before,after});
  }
  const before=await snapshot(f.root,s);
  const {context,page}=await browserDesk(f,s);
  const url='**/'+path;
  let handler;
  try {
    const original=[];
    page.on('request', r=>{
      if(r.method()==='POST'&&new URL(r.url()).pathname.endsWith('/'+path))original.push(r.headers()['idempotency-key']);
    });
    await page.getByTestId('c09-room-101').click();
    await btn(page,'客账收退款').click();
    const form=page.getByTestId('c09-folio');
    await form.getByLabel('金额（元）',{exact:true}).fill('10');
    await form.getByLabel('支付渠道',{exact:true}).selectOption('cash');
    let committedStatus;
    handler=async route=>{
      if(route.request().method()!=='POST')return route.continue();
      try {committedStatus=(await route.fetch()).status();}
      finally {await route.abort();}
    };
    await page.route(url,handler);
    try {
      await btn(form,'确认收款').click();
      await page.getByTestId('c09-pending').waitFor();
      await eventual(()=>committedStatus!==undefined,'committed response not delivered to fault harness');
    } finally { await page.unroute(url,handler); }
    assert.equal(committedStatus,200);
    assert.equal(original.length,1);
    assert.match(original[0],/^[0-9a-f-]{36}$/);
    const afterCommit=await snapshot(f.root,s);
    const inserted=afterCommit.folio.filter(x=>!before.folio.some(b=>b.id===x.id));
    assert.equal(inserted.length,1);
    assert.deepEqual(inserted.map(x=>[x.category,x.method,x.cents,x.reservation_id]),[['booking_deposit','cash',1000,id]]);
    for(const name of ['operations','audit','events']) assert.equal(afterCommit[name].length-before[name].length,1,name);
    const receipt=afterCommit.operations.find(x=>x.operation_id===original[0]);
    assert.ok(receipt?.result);
    await page.reload();
    const pending=page.getByTestId('c09-pending');
    await pending.getByText(original[0],{exact:true}).waitFor();
    const [lookup]=await Promise.all([
      page.waitForResponse(r=>r.request().method()==='GET'&&new URL(r.url()).pathname.endsWith('/operations/'+original[0])),
      btn(pending,'查原操作号').click(),
    ]);
    assert.equal(lookup.status(),200);
    assert.deepEqual(await lookup.json(),{status:'completed',result:receipt.result});
    await page.getByText('已查回原操作成功回执。',{exact:true}).waitFor();
    const otherApi=await f.client(f.secondApi,s.scope,s.desk);
    const replay=ok(await otherApi.post(path,{category:'booking_deposit',method:'cash',cents:1000},original[0]));
    assert.deepEqual(replay,receipt.result);
    assert.equal(original.length,1,'browser must not retry payment with another operation');
    const afterRecovery=await snapshot(f.root,s);
    assert.deepEqual(afterRecovery,afterCommit);
    await screenshot(page,'C10-A04-original-operation-recovered');
    await artifact('c10-A04-rollback-recovery.json',{
      faults:faultEvidence,lostResponse:{operationId:original[0],committedStatus,before,afterCommit,afterRecovery,replay},
      workerDispatchFields:'omitted from outbox identity snapshot; worker allowed to run',
    });
  } finally {await context.close();}
}

async function a05(f) {
  const [aa,bb,cc]=f.stores, b=bb.admin, c=await f.client(f.firstApi,cc.scope,cc.owner);
  const peer=await f.client(f.firstApi,bb.scope,bb.owner);
  const dayStates=()=>Promise.all([aa,bb,cc].map(s=>dayOf(f.root,s)));
  await audit(b);
  await audit(c); await audit(c);
  const days=await dayStates();
  assert.deepEqual(days,[DAY,NIGHT2,DEPARTURE]);
  const bId=await bb.book(bb.room,NIGHT2,DEPARTURE,'C10-A05-B');
  ok(await b.post(rp(bId)+'check-in',checkIn(bb.room,bb.second)));
  const cId=ok(await c.post('reservations',reserve(cc,DEPARTURE,'2027-04-13',{roomId:cc.room,channelOrderNo:'C10-A05-C'}))).id;
  ok(await c.post(rp(cId)+'check-in',checkIn(cc.room,cc.second)));
  const preview=ok(await b.get('night-audit/preview'));
  assert.equal(preview.postedCents,bb.second);
  const selector=17700605;
  const auditKey=randomUUID();
  const started=[];
  let bRun,cRun, unlocked=false, inside, auditResult;
  await f.root.query(`
   CREATE FUNCTION pms_app.c10_pause_audit() RETURNS trigger LANGUAGE plpgsql AS $$
   BEGIN IF NEW.topic='business_day.closed' AND NEW.property_id='${bb.scope.propertyId}'::uuid
   THEN PERFORM pg_advisory_xact_lock(${selector}); END IF; RETURN NEW; END $$;
   CREATE TRIGGER c10_pause_audit BEFORE INSERT ON pms_app.outbox FOR EACH ROW EXECUTE FUNCTION pms_app.c10_pause_audit();
  `);
  try {
    await f.root.query('SELECT pg_advisory_lock($1)',[selector]);
    bRun=b.post('night-audit/run',preview,auditKey); bRun.catch(()=>{});
    await eventual(async()=>{
      const waits=await rows(f.root,"SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND wait_event='advisory' AND query LIKE 'INSERT INTO pms_app.outbox%'");
      if(waits.length===1){started.push(waits[0]);return true;}
      return false;
    },'甲二店 audit never reached held commit',4500);
    const doCheckout=async()=>{
      const fp=rp(cId)+'folio';
      const paid=ok(await c.post(fp,{category:'room_payment',method:'cash',cents:1700}));
      const entries=ok(await c.get(fp)).entries;
      const original=entries.find(e=>Number(e.cents)===1700 && e.method==='cash');
      assert.ok(original);
      const q=ok(await c.get(rp(cId)+'checkout-preview'));
      return {paid,checkout:ok(await c.post(rp(cId)+'check-out',{quoteVersion:q.quoteVersion,earlyCheckoutFeeCents:0,
        refunds:[{category:'room_payment',method:'cash',cents:1700,originalId:original.id}]}))};
    };
    cRun=doCheckout();cRun.catch(()=>{});
    let timer;
    try {inside=await Promise.race([cRun,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('乙一店 checkout did not complete while 甲二店 audit was paused')),4500);})]);}
    finally {clearTimeout(timer);}
    assert.deepEqual(await dayStates(),days,'uncommitted audit or different store changed business day');
    assert.equal(inside.checkout.balanceCents,0);
    const cRows=await rows(f.root,`SELECT status,
      (SELECT count(*)::int FROM pms_app.cleaning_orders WHERE reservation_id=$1) cleaning
      FROM pms_app.reservations WHERE id=$1`,[cId]);
    assert.deepEqual(cRows,[{status:'checked_out',cleaning:1}]);
    const movements=await rows(f.root,'SELECT cents::text,original_id FROM pms_app.folio_entries WHERE reservation_id=$1 ORDER BY cents',[cId]);
    assert.equal(movements.length,2);
    assert.deepEqual(movements.map(r=>r.cents),['-1700','1700']);
    assert.ok(movements[0].original_id);
    inside.movements=movements;
    await f.root.query('SELECT pg_advisory_unlock($1)',[selector]);unlocked=true;
    auditResult=ok(await bRun);
  } finally {
    if(!unlocked) await f.root.query('SELECT pg_advisory_unlock($1)',[selector]);
    await Promise.allSettled([bRun,cRun]);
    await f.root.query('DROP TRIGGER c10_pause_audit ON pms_app.outbox; DROP FUNCTION pms_app.c10_pause_audit()');
  }
  assert.deepEqual(await dayStates(),[DAY,DEPARTURE,DEPARTURE]);
  const beforeReplay=await snapshot(f.root,bb);
  assert.deepEqual(ok(await peer.post('night-audit/run',preview,auditKey)),auditResult);
  const stale=await peer.post('night-audit/run',preview);
  assert.equal(stale.status,409);assert.equal(stale.data.code,'STALE_AUDIT');
  assert.deepEqual(await snapshot(f.root,bb),beforeReplay);
  const missing=ok(await b.get('night-audit/preview'));
  assert.equal(missing.ready,false);
  assert.deepEqual(missing.missingPrices.map(p=>[p.reservationId,p.stayDate]),[[bId,DEPARTURE]]);
  const rejectMissing=await peer.post('night-audit/run',missing);
  assert.equal(rejectMissing.status,409);assert.equal(rejectMissing.data.code,'NIGHT_PRICE_FROZEN_MISSING');
  assert.deepEqual(await snapshot(f.root,bb),beforeReplay);
  ok(await b.post(rp(bId)+'night-price',{stayDate:DEPARTURE,cents:0}));
  const zero=ok(await peer.get('night-audit/preview'));
  assert.equal(zero.ready,true);assert.equal(zero.count,1);assert.equal(zero.postedCents,0);
  const zeroAudit=ok(await peer.post('night-audit/run',zero));
  assert.equal(zeroAudit.postedCents,0);
  const dayRows=await rows(f.root,'SELECT tenant_id,property_id,business_day::text,posted_cents::text,posted_count,accounting_snapshot FROM pms_app.day_audits ORDER BY property_id,business_day');
  assert.deepEqual(dayRows.filter(r=>r.property_id===bb.scope.propertyId).map(r=>r.posted_cents),['0',String(bb.second),'0']);
  assert.ok(dayRows.every(r=>r.property_id!==aa.scope.propertyId));
  await artifact('c10-A05-parallel-closing.json',{
    distinctBefore:days, auditPausedInRealDatabase:started.length===1, otherStoreFinishedBeforeAuditUnlock:inside,
    auditResult, stale, missing, rejectMissing, zero, zeroAudit, dayRows,
  });
}

test('C10 A02/A04/A05 | capacity, transactional payment, cross-store parallel settlement', {timeout:120000}, async t=>{
  const f=await seed(t,{bootstrapEvidence:'C10-reliability-bootstrap.json'});
  await t.test('A02 two API instances and 20 requests, frozen weekend rates, room and maintenance locks',()=>a02(f,t));
  await t.test('A04 1700-cent middle and final rollbacks, 1000-cent committed dropped response',()=>a04(f));
  await t.test('A05 different business days, paused audit independent of other-store checkout, exact zero',()=>a05(f));
});
