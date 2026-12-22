import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { DAY, artifact, browserDesk, matches, ok, screenshot, seed } from './pricing-fixture.mjs';

const revisionConflict = reply => assert.equal(reply.status,409,JSON.stringify(reply));
const denied = reply => assert.equal(reply.status,403,JSON.stringify(reply));
const missingRule = reply => assert.deepEqual([reply.status,reply.data.code],[409,'HOURLY_RATE_NOT_CONFIGURED']);
const hourly = (s,begin,end) => ({roomTypeId:s.type,roomId:s.room,kind:'hourly',channel:'FIXTURE',begin,end});
const parseTime = x => Date.parse(String(x).replace(' ','T').replace(/\+00$/,'Z'));
function minuteDistance(start,end,n){ assert.equal((parseTime(end)-parseTime(start))/60000,n); }
async function operation(db,key) {
  const {rows:[r]}=await db.query(`SELECT
    (SELECT count(*)::int FROM pms_app.operations WHERE operation_id=$1) AS receipt,
    (SELECT count(*)::int FROM pms_app.audit_events WHERE operation_id=$1) AS audit,
    (SELECT count(*)::int FROM pms_app.outbox o JOIN pms_app.audit_events a ON a.id=o.audit_id AND a.property_id=o.property_id AND a.tenant_id=o.tenant_id WHERE a.operation_id=$1) AS event`,[key]);
  return r;
}
const noOperation={receipt:0,audit:0,event:0};
async function counts(db) {
  return (await db.query(`SELECT
    (SELECT count(*)::int FROM pms_app.reservations) AS reservations,
    (SELECT count(*)::int FROM pms_app.operations) AS operations,
    (SELECT count(*)::int FROM pms_app.audit_events) AS audit,
    (SELECT count(*)::int FROM pms_app.outbox) AS events`)).rows[0];
}
async function frozen(db,id) {
  const {rows:[r]}=await db.query('SELECT to_jsonb(r) AS row FROM pms_app.reservations r WHERE id=$1',[id]);
  assert.ok(r);
  return r.row;
}
test('B01 policy: different storefront and room-type rules, zero/missing, frozen reservation, read-only quotes', {timeout:100000},async t=>{
  const f=await seed(t,{bootstrapEvidence:'B01-pricing-bootstrap.json'}),[a,b]=f.stores;
  const desk=await f.client(f.secondApi,a.scope,a.desk);
  const when=DAY+'T10:00';
  const quote=(s,kind,begin,end)=>s.admin.get('price-preview',{roomTypeId:s.type,kind,begin,...(end?{end}:{})});
  missingRule(await quote(a,'hourly',when));
  missingRule(await a.admin.post('reservations',hourly(a,when,DAY+'T11:00')));
  const rules=[
    {baseMinutes:60,bufferMinutes:11,graceMinutes:7,cents:0},
    {baseMinutes:95,bufferMinutes:23,graceMinutes:19,cents:7351},
  ];
  const limits=[[3000,5000],[1170,2610]];
  for (const [i,s] of [a,b].entries()){
    const fields={roomTypeId:s.type,...rules[i],revision:null};
    denied(await (i===0?desk:await f.client(f.firstApi,s.scope,s.desk)).post('hourly-rules',fields));
    assert.equal(ok(await s.admin.post('hourly-rules',fields)).revision,1);
    revisionConflict(await s.admin.post('hourly-rules',fields));
    for (const [j,role] of ['frontdesk','manager'].entries()){
      const limit={role,limitCents:limits[i][j],revision:null};
      assert.equal(ok(await s.admin.post('price-limits',limit)).revision,1);
      revisionConflict(await s.admin.post('price-limits',limit));
    }
  }
  const isolatedType=ok(await a.admin.catalog('room_type.create',{code:'ALT',displayName:'未设钟点规则房型'})).id;
  missingRule(await a.admin.get('price-preview',{roomTypeId:isolatedType,kind:'hourly',begin:when}));
  const otherDesk=await f.client(f.firstApi,b.scope,b.desk);
  const probeA=await a.book(undefined,'2027-04-11','2027-04-13');
  const probeB=await b.book(undefined,'2027-04-11','2027-04-13');
  const bKey=randomUUID();
  denied(await otherDesk.post('reservations/'+probeB+'/price-adjustments',{deltaCents:1171,reason:'验收乙店实效额度'},bKey));
  assert.deepEqual(await operation(f.root,bKey),noOperation);
  ok(await desk.post('reservations/'+probeA+'/price-adjustments',{deltaCents:1171,reason:'验收甲店实效额度'}));
  assert.equal(ok(await otherDesk.get('reservations/'+probeB+'/price-adjustments')).callerLimitCents,1170);
  assert.equal(ok(await desk.get('reservations/'+probeA+'/price-adjustments')).callerLimitCents,3000);
  const before=await counts(f.root);
  const [zero,other]=await Promise.all([quote(a,'hourly',when).then(ok),quote(b,'hourly',when).then(ok)]);
  assert.equal(zero.totalCents,0);
  assert.equal(other.totalCents,7351);
  for(const [quote,rule] of [[zero,rules[0]],[other,rules[1]]]){
    assert.deepEqual(Object.fromEntries(Object.keys(rule).map(key=>[key,quote.rule[key]])),rule);
    minuteDistance(quote.begin,quote.end,rule.baseMinutes);
    minuteDistance(quote.end,quote.blockedUntil,rule.bufferMinutes);
    minuteDistance(quote.end,quote.overstayAt,rule.graceMinutes);
  }
  const hasMissing=ok(await quote(a,'overnight','2027-04-10','2027-04-14'));
  assert.equal(hasMissing.ready,false);
  assert.deepEqual(hasMissing.missingDates,['2027-04-13']);
  assert.deepEqual(await counts(f.root),before,'quoting is purely read-only');
  const ra=ok(await a.admin.post('reservations',hourly(a,when,DAY+'T11:00')));
  const rb=ok(await b.admin.post('reservations',hourly(b,when,DAY+'T11:35')));
  const oldA=await frozen(f.root,ra.id),oldB=await frozen(f.root,rb.id);
  minuteDistance(oldA.begin_at,oldA.end_at,60);
  minuteDistance(oldB.begin_at,oldB.end_at,95);
  minuteDistance(oldA.end_at,oldA.blocked_until,11);
  minuteDistance(oldB.end_at,oldB.blocked_until,23);
  assert.equal(ok(await a.admin.post('hourly-rules',{roomTypeId:a.type,baseMinutes:75,bufferMinutes:0,graceMinutes:0,cents:1,revision:1})).revision,2);
  assert.deepEqual(await frozen(f.root,ra.id),oldA);
  assert.deepEqual(await frozen(f.root,rb.id),oldB);
  assert.equal(ok(await quote(a,'hourly',when)).totalCents,1);
  assert.deepEqual(ok(await quote(b,'hourly',when)),other);
  await artifact('B01-isolated-rules.json',{rules,limits,zero,other,hasMissing,oldA,oldB,unchangedAfterUpdate:true});
});
test('B01 range: half-open calendar, weekdays, zero price, all-or-nothing revisions, two-instance booking', {timeout:100000},async t=>{
  const f=await seed(t,{bootstrapEvidence:false}),[s]=f.stores;
  const peer=await f.client(f.secondApi,s.scope,s.owner);
  const begin='2027-04-16',end='2027-04-20',fri=begin,sat='2027-04-17',sun='2027-04-18',mon='2027-04-19';
  const range=(opts={})=>({roomTypeId:s.type,begin,end,weekdays:[5,6,0],cents:0,expectedRevisions:{[fri]:null,[sat]:null,[sun]:null},...opts});
  ok(await s.admin.post('daily-rates/range',range()));
  const preview=()=>peer.get('price-preview',{kind:'overnight',roomTypeId:s.type,begin,end}).then(ok);
  const zero=await preview();
  assert.equal(zero.ready,false);
  assert.deepEqual(zero.missingDates,[mon]);
  const input={kind:'overnight',roomTypeId:s.type,roomId:s.room,channel:'FIXTURE',begin:fri,end:sun};
  const old=ok(await s.admin.post('reservations',input));
  const prices=await s.admin.get('reservations/'+old.id+'/nightly-prices').then(ok);
  assert.deepEqual(prices.nights.map(n=>n.cents),[0,0]);
  const before=await preview(),badKey=randomUUID();
  revisionConflict(await peer.post('daily-rates/range',range({cents:9370,expectedRevisions:{[fri]:1,[sat]:9,[sun]:1}}),badKey));
  assert.deepEqual(await preview(),before);
  assert.deepEqual(await operation(f.root,badKey),noOperation);
  const racingRoom=await s.makeRoom('102');
  const [rangeResult, booked]=await Promise.all([
    s.admin.post('daily-rates/range',range({cents:9370,expectedRevisions:{[fri]:1,[sat]:1,[sun]:1}})).then(ok),
    peer.post('reservations',{...input,roomId:racingRoom}).then(ok),
  ]);
  assert.deepEqual(await s.admin.get('reservations/'+old.id+'/nightly-prices').then(ok),prices);
  const latest=await preview();
  assert.deepEqual(latest.missingDates,[mon]);
  const raceNights=await peer.get('reservations/'+booked.id+'/nightly-prices').then(ok);
  const sum=raceNights.nights.reduce((total,n)=>total+n.cents,0);
  assert.ok([0,18740].includes(sum),'two-night booking cannot capture half an atomic range write');
  assert.equal(booked.priceTotalCents,sum);
  await artifact('B01-range.json',{zero,prices,latest,rangeResult,raceNights,failedRangeNoSideEffects:true});
});
test('B01 manual price: fail-closed, absolute cumulative limit, authority isolation, rollback and original replay', {timeout:100000},async t=>{
  const f=await seed(t,{bootstrapEvidence:false}),[s,two,third]=f.stores;
  const desk=await f.client(f.firstApi,s.scope,s.desk);
  const manager=await f.client(f.secondApi,s.scope,s.manager);
  const otherManager=await f.client(f.secondApi,two.scope,two.manager);
  const thirdOwner=await f.client(f.firstApi,third.scope,third.owner);
  const id=await s.book(),path='reservations/'+id+'/price-adjustments';
  const state=()=>desk.get(path).then(ok);
  const key0=randomUUID(),before=await state();
  denied(await desk.post(path,{deltaCents:1,reason:'验收未明示额度'},key0));
  assert.equal(before.callerLimitCents,0);
  assert.deepEqual(await operation(f.root,key0),noOperation);
  denied(await manager.post('price-limits',{role:'manager',limitCents:99999,revision:null}));
  ok(await s.admin.post('price-limits',{role:'frontdesk',limitCents:3000,revision:null}));
  ok(await s.admin.post('price-limits',{role:'manager',limitCents:5000,revision:null}));
  const secondKey=randomUUID(),minus={deltaCents:-2000,reason:'验收回调'};
  const {context,page}=await browserDesk(f,s);
  try {
    assert.equal(await page.getByTestId('b01-settings-open').count(),0,'frontdesk has no store configuration affordance');
    await page.getByTestId('c09-room-101').click();
    await page.getByTestId('b01-price-adjust-open').click();
    const form=page.getByTestId('b01-price-adjust');
    await form.getByText('本岗免批额度',{exact:true}).waitFor();
    await form.getByLabel('差额（元）',{exact:true}).fill('20');
    await form.getByLabel('改价原因',{exact:true}).fill('验收上调');
    const [response]=await Promise.all([
      page.waitForResponse(r=>matches(r,'POST','/'+path)),form.getByRole('button',{name:'确认改价'}).click(),
    ]);
    assert.equal(response.status(),200,await response.text());
    assert.equal((await response.json()).afterCents,before.currentTotalCents+2000);
    await form.getByText('¥20.00',{exact:true}).waitFor();
    await form.getByLabel('改价方向').selectOption('lower');
    await form.getByLabel('差额（元）',{exact:true}).fill('20');
    await form.getByLabel('改价原因',{exact:true}).fill('验收经理复核');
    await form.getByRole('alert').getByText(/超过本岗免批额度/).waitFor();
    assert.equal(await form.getByRole('button',{name:'确认改价'}).isEnabled(),false);
    await screenshot(page,'B01-frontdesk-approval-limit');
  } finally { await context.close(); }
  const afterFirst=await state();
  assert.equal(afterFirst.accumulatedAbsCents,2000);
  denied(await desk.post(path,minus,secondKey));
  assert.deepEqual(await operation(f.root,secondKey),noOperation);
  for (const other of [otherManager,thirdOwner]){
    const key=randomUUID(), r=await other.post(path,minus,key);
    assert.ok([403,404,409].includes(r.status),JSON.stringify(r));
    assert.deepEqual(await operation(f.root,key),noOperation);
  }
  assert.deepEqual(await state(),afterFirst);
  const faultKey=randomUUID();
  await f.root.query(`CREATE FUNCTION pms_app.b01_pricing_audit_fault() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.operation_id = '${faultKey}'::uuid THEN RAISE EXCEPTION 'synthetic B01 audit failure'; END IF; RETURN NEW; END $$;
    CREATE TRIGGER b01_pricing_audit_fault BEFORE INSERT ON pms_app.audit_events FOR EACH ROW EXECUTE FUNCTION pms_app.b01_pricing_audit_fault()`);
  try {
    const fault=await manager.post(path,minus,faultKey);
    assert.ok(fault.status>=500 && fault.status<600,JSON.stringify(fault));
    assert.deepEqual(await operation(f.root,faultKey),noOperation);
    assert.deepEqual(await state(),afterFirst);
  } finally {
    await f.root.query('DROP TRIGGER b01_pricing_audit_fault ON pms_app.audit_events; DROP FUNCTION pms_app.b01_pricing_audit_fault()');
  }
  const landed=await manager.lose(path);
  await assert.rejects(manager.post(path,minus,faultKey));
  assert.equal(landed(),200);
  const peer=await f.client(f.firstApi,s.scope,s.manager);
  const queried=ok(await peer.get('operations/'+faultKey,{command:'b01.price_adjust'}));
  assert.equal(queried.status,'completed');
  const recovered=ok(await peer.post(path,minus,faultKey));
  assert.deepEqual(queried.result,recovered);
  assert.equal(recovered.authorizedBy,s.managerId);
  assert.deepEqual(await operation(f.root,faultKey),{receipt:1,audit:1,event:1});
  assert.deepEqual(ok(await manager.post(path,minus,faultKey)),recovered);
  revisionConflict(await peer.post(path,{...minus,deltaCents:-2001},faultKey));
  const settled=await state();
  assert.equal(settled.accumulatedAbsCents,4000);
  assert.deepEqual(settled.adjustments.map(x=>[x.actorId,x.authorizedBy,x.deltaCents,x.absDeltaCents]),[
    [s.deskId,s.deskId,2000,2000],[s.managerId,s.managerId,-2000,2000],
  ]);
  assert.equal(settled.currentTotalCents,before.currentTotalCents);
  const dump=await f.root.query('SELECT revision FROM pms_app.reservations WHERE id=$1',[id]);
  const room=await s.makeRoom('107');
  ok(await desk.post('reservations/'+id+'/assign',{roomId:room,revision:dump.rows[0].revision}));
  assert.equal((await state()).accumulatedAbsCents,4000,'same-type free reassignment consumes no allowance');
  await artifact('B01-manual-pricing.json',{before,afterFirst,settled,recovered,oneOperation:await operation(f.root,faultKey),noWrongStoreWrites:true});
});
