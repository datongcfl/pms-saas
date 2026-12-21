import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { chromium } from 'playwright';
import { hashPassword } from '../../dist/server/packages/identity/src/secrets.js';

import { api, worker as workerEntry, freePort, migrations, nodeProcess, sandbox } from '../helpers/process.mjs';

test('C08 two nights, checkout and durable dirty room', {timeout:90000}, async t => {
  const url = new URL(process.env.PMS_C02_TEST_ADMIN_URL);
  assert.equal(url.hostname, '127.0.0.1');
  assert.match(url.pathname, /^\/pms_c0[1234]_[a-z0-9_]+$/);
  assert.equal(url.search + url.hash, '');
  const admin = new pg.Client({connectionString:url.href}); await admin.connect();
  const suffix = process.pid + '_' + Date.now();
  const db = 'pms_c06_' + suffix;
  const names = ['owner','web','auth','worker'].map(n => 'c04_' + n + '_' + suffix);
  const groups = [];
  const created = [];
  const pools = [];
  const beforeDrop = [];
  let root, made = false;
  t.after(async () => {
    for(const stop of beforeDrop.reverse()) await stop();
    for(const pool of pools) await pool.end();
    if(root) await root.end();
    if(made) await admin.query('DROP DATABASE '+db);
    for(const role of created.reverse()) await admin.query('DROP ROLE '+role);
    for(const group of groups.reverse()) await admin.query('DROP ROLE '+group);
    await admin.end();
  });
  for(const [file,pair] of [
    ['c02',['pms_web_runtime','pms_worker_runtime']],
    ['c03',['pms_identity_runtime','pms_identity_operator']],
  ]) {
    const n = await admin.query('SELECT rolname FROM pg_roles WHERE rolname=ANY($1::text[])',[pair]);
    assert.ok(n.rowCount===0 || n.rowCount===2);
    if(!n.rowCount) {
      await admin.query(await readFile(new URL('../../ops/'+file+'-roles.example.sql',import.meta.url),'utf8'));
      groups.push(...pair);
    }
  }
  for(const role of names) {
    await admin.query("CREATE ROLE "+role+" LOGIN PASSWORD 'synthetic_c04_fixture'");
    created.push(role);
  }
  await admin.query('GRANT pms_web_runtime TO '+names[1]);
  await admin.query('GRANT pms_identity_runtime TO '+names[2]);
  await admin.query('GRANT pms_worker_runtime TO '+names[3]);
  await admin.query('CREATE DATABASE '+db+' OWNER '+names[0]); made=true;
  function connection(role) {
    const u = new URL(url); u.pathname='/'+db;
    if(role) { u.username=role;u.password='synthetic_c04_fixture'; }
    return u.href;
  }
  root = new pg.Client({connectionString:connection()}); await root.connect();
  const web = new pg.Pool({connectionString:connection(names[1]),max:3});
  pools.push(web);
  async function upgrade(version) {
    const output = await nodeProcess(migrations,{cwd:process.cwd(),args:['up',version],env:{DATABASE_URL:connection(names[0])}}).exited;
    assert.equal(output.code,0,output.stderr);
  }
  await upgrade('0005');
  const actorId=randomUUID();
  const scopeA={tenantId:randomUUID(),propertyId:randomUUID(),actorId,authorizationVersion:1,propertyVersion:1};
  const scopeB={...scopeA,tenantId:randomUUID(),propertyId:randomUUID()};
  await root.query("INSERT INTO pms_app.users(id,account_name) VALUES ($1,'synthetic-c04')",[actorId]);
  for(const {tenantId,propertyId} of [scopeA,scopeB]) {
    await root.query("INSERT INTO pms_app.tenants VALUES ($1,'fixture tenant')",[tenantId]);
    await root.query("INSERT INTO pms_app.properties VALUES ($1,$2,'fixture property')",[tenantId,propertyId]);
    await root.query('INSERT INTO pms_app.tenant_memberships(tenant_id,user_id) VALUES ($1,$2)',[tenantId,actorId]);
    await root.query("INSERT INTO pms_app.property_roles VALUES ($1,$2,$3,'admin')",[tenantId,propertyId,actorId]);
    await root.query('INSERT INTO pms_identity.property_access(tenant_id,property_id,user_id) VALUES ($1,$2,$3)',[tenantId,propertyId,actorId]);
  }
  const scopeC={...scopeA,propertyId:randomUUID()};
  const receptionist=randomUUID();
  await root.query("INSERT INTO pms_app.properties VALUES ($1,$2,'same customer second property')",[scopeC.tenantId,scopeC.propertyId]);
  await root.query("INSERT INTO pms_app.property_roles VALUES ($1,$2,$3,'admin')",[scopeC.tenantId,scopeC.propertyId,actorId]);
  await root.query('INSERT INTO pms_identity.property_access(tenant_id,property_id,user_id) VALUES ($1,$2,$3)',[scopeC.tenantId,scopeC.propertyId,actorId]);
  await root.query("INSERT INTO pms_app.users(id,account_name) VALUES ($1,'synthetic-c05-reception')",[receptionist]);
  await root.query('INSERT INTO pms_app.tenant_memberships(tenant_id,user_id) VALUES ($1,$2)',[scopeA.tenantId,receptionist]);
  await root.query("INSERT INTO pms_app.property_roles VALUES ($1,$2,$3,'frontdesk')",[scopeA.tenantId,scopeA.propertyId,receptionist]);
  await root.query('INSERT INTO pms_identity.property_access(tenant_id,property_id,user_id) VALUES ($1,$2,$3)',[scopeA.tenantId,scopeA.propertyId,receptionist]);
  const password='test-c05-fixture-password';
  const digest=await hashPassword(password);
  for(const who of [actorId,receptionist]) await root.query('INSERT INTO pms_identity.credentials(user_id,password_digest) VALUES ($1,$2)',[who,digest]);
  const cwd=await sandbox(t);
  const jobs=[];
  const browser=await chromium.launch({executablePath:process.env.PMS_C01_CHROMIUM_BINARY||undefined});
  const ports=[await freePort(),await freePort()];
  beforeDrop.push(async()=>{await browser.close();for(const job of jobs) {job.child.kill('SIGKILL');await job.exited;}});
  async function open(port, entry=api) {
    const origin='http://127.0.0.1:'+port;
    const job=nodeProcess(entry,{cwd,env:{
      DATABASE_URL:connection(names[1]),PMS_IDENTITY_DATABASE_URL:connection(names[2]),
      PMS_HOST:'127.0.0.1',PMS_PORT:String(port),PMS_ORIGIN:origin,
    }});
    jobs.push(job);await job.waitFor('PMS_API_LISTENING');
    return origin;
  }
  // Keep an authenticated process booted on 0005 across the atomic upgrade.
  const archived=process.env.PMS_C06_ARCHIVED_0005_API;
  const previous=await open(await freePort(),archived ?? api);
  async function client(origin,account,scope) {
    const page=await browser.newPage();await page.goto(origin);
    const call=(path,body,op)=>page.evaluate(async ([path,body,op])=>{
      const result=await fetch('/api/saas/v1'+path,body===null?{}:{
        method:'POST',headers:{'Content-Type':'application/json',...(op?{'Idempotency-Key':op}:{})},body:JSON.stringify(body),
      });
      return {status:result.status,data:result.status===204?null:await result.json()};
    },[path,body??null,op??null]);
    assert.equal((await call('/auth/login',{account,password})).status,204);
    async function select({tenantId,propertyId}) {
      const result=await call('/me/properties/select',{tenantId,propertyId});
      assert.equal(result.status,200);
      return result.data.selectionVersion;
    }
    let selected=await select(scope);let droppedStatus=null;
    return {
      loseNext:()=>page.route('**/check-out',async route=>{try{const response=await route.fetch();droppedStatus=response.status();}finally{await route.abort();}},{times:1}),
      droppedStatus:()=>droppedStatus,
      version:()=>selected,
      switch:async scope=>{selected=await select(scope);},
      list:(version=selected)=>call('/me/catalog?selectionVersion='+version),
      write:(action,p={},op=randomUUID())=>call('/me/catalog',{...p,action,selectionVersion:selected,operationId:op}),
      inventory:(endpoint,p,op=randomUUID())=>call('/properties/'+scope.propertyId+'/'+endpoint,
        p===undefined?undefined:{...p,selectionVersion:selected},op),
      getInventory:(endpoint,q={})=>call('/properties/'+scope.propertyId+'/'+endpoint+'?'+new URLSearchParams({
        ...q,selectionVersion:String(selected),
      })),
      call,
    };
  }
  const old=await client(previous,'synthetic-c04',scopeA);
  assert.equal((await fetch(previous+'/api/saas/v1/ready')).status,200);
  await upgrade('0007');
  const origins=await Promise.all(ports.map(port => open(port)));
  const a=await client(origins[0],'synthetic-c04',scopeA);
  const a2=await client(origins[1],'synthetic-c04',scopeA);
  const b=await client(origins[1],'synthetic-c04',scopeB);
  const c=await client(origins[0],'synthetic-c04',scopeC);
  const desk=await client(origins[1],'synthetic-c05-reception',scopeA);
  async function catalog(user,second=false) {
    const f=await user.write('floor.create',{code:'G1',displayName:'Floor one'});
    const r=await user.write('room_type.create',{code:'STD',displayName:'Standard'});
    assert.equal(f.status,200);assert.equal(r.status,200);
    const typeId=r.data.id;
    async function room(roomNo) {
      const w=await user.write('room.create',{roomNo,floorId:f.data.id,roomTypeId:typeId});
      assert.equal(w.status,200);return w.data.id;
    }
    return {typeId,one:await room('101'),...(second?{two:await room('102')}:{ }),room};
  }
  const aa=await catalog(a),bb=await catalog(b),cc=await catalog(c);
  const booking=(roomTypeId,begin,end,add={})=>({roomTypeId,begin,end,kind:'overnight',channel:'FIXTURE',...add});


  await upgrade('0009');await upgrade('0010');
  assert.equal((await root.query("SELECT to_regclass('pms_app.c07_one_physical_stay_per_room') IS NOT NULL present")).rows[0].present,true);
  const old10Origin=await open(await freePort());const old10=await client(old10Origin,'synthetic-c04',scopeA);
  await upgrade('0011');
  const origin=await open(await freePort()),origin2=await open(await freePort());
  const clerk=await client(origin,'synthetic-c04',scopeA),other=await client(origin2,'synthetic-c04',scopeB);
  let peer=await client(origin2,'synthetic-c04',scopeA);
  const init={businessDay:'2027-02-10'};
  assert.equal((await clerk.inventory('business-day/initialize',init)).status,200);
  assert.equal((await other.inventory('business-day/initialize',{businessDay:'2027-02-10'})).status,200);
  for(const date of ['2027-02-10','2027-02-11','2027-02-12','2027-02-13'])assert.equal((await clerk.inventory('daily-rates',{roomTypeId:aa.typeId,date,cents:12050,revision:null})).status,200);
  const [emptyA,emptyB]=await Promise.all([clerk.getInventory('night-audit/preview'),other.getInventory('night-audit/preview')]);
  assert.equal(emptyA.data.businessDay,emptyB.data.businessDay);
  assert.equal(emptyA.data.count,0);assert.equal(emptyB.data.count,0);
  assert.notEqual(emptyA.data.previewVersion,emptyB.data.previewVersion);
  const lateRoom=await aa.room('111'),futureRoom=await aa.room('112');
  const late=await clerk.inventory('reservations',booking(aa.typeId,'2027-02-10','2027-02-11',{roomId:lateRoom}));
  const future=await clerk.inventory('reservations',booking(aa.typeId,'2027-02-11','2027-02-12',{roomId:futureRoom}));
  assert.equal(late.status,201);assert.equal(future.status,201);
  for(const order of [late,future])assert.equal((await clerk.inventory('reservations/'+order.data.id+'/folio',{category:'booking_deposit',cents:10000,method:'cash'})).status,200);
  async function deniedArrival(guest,roomId){
    const path='reservations/'+guest.data.id,op=randomUUID();
    const previous=(await clerk.getInventory(path+'/folio')).data;
    const reply=await peer.inventory(path+'/check-in',{roomId,revision:1,depositCents:0,depositMethod:null,roomPaymentCents:2050,roomPaymentMethod:'alipay',quotedCents:12050},op);
    assert.equal(reply.status,409);assert.equal(reply.data.code,'ARRIVAL_BUSINESS_DAY_MISMATCH');
    assert.equal((await peer.getInventory(path)).data.status,'confirmed');assert.deepEqual((await peer.getInventory(path+'/folio')).data,previous);
    const {rows:[writes]}=await root.query(`SELECT (SELECT count(*)::int FROM pms_app.operations WHERE operation_id=$1) receipts,(SELECT count(*)::int FROM pms_app.audit_events WHERE operation_id=$1) audits,(SELECT count(*)::int FROM pms_app.outbox WHERE subject_id=$2 AND topic='inventory.changed') events`,[op,guest.data.id]);
    assert.deepEqual(writes,{receipts:0,audits:0,events:1});
  }
  await deniedArrival(future,futureRoom);
  const newBooking=await clerk.inventory('reservations',booking(aa.typeId,'2027-02-10','2027-02-12',{roomId:aa.one}));assert.equal(newBooking.status,201,JSON.stringify(newBooking));const path='reservations/'+newBooking.data.id;
  const check={roomId:aa.one,revision:1,depositCents:10000,depositMethod:'cash',roomPaymentCents:14100,roomPaymentMethod:'alipay',quotedCents:24100};
  assert.equal((await old10.inventory(path+'/check-in',check)).status,503);
  assert.equal((await clerk.getInventory(path)).data.status,'confirmed');
  const actualArrivalOp=randomUUID();const actualArrival=await clerk.inventory(path+'/check-in',check,actualArrivalOp);assert.equal(actualArrival.status,200);
  const initial=await clerk.getInventory(path+'/checkout-preview');
  assert.equal((await clerk.inventory(path+'/check-out',{quoteVersion:initial.data.quoteVersion})).status,409);
  const otherFirst=(await other.getInventory('night-audit/preview')).data;
  const day1=(await clerk.getInventory('night-audit/preview')).data, auditOp=randomUUID();
  assert.notEqual(day1.previewVersion,otherFirst.previewVersion);
  assert.equal((await other.getInventory('night-audit/preview')).data.previewVersion,otherFirst.previewVersion);
  assert.equal(day1.postedCents,12050);
  assert.equal((await clerk.inventory('night-audit/run',day1,auditOp)).data.businessDay,'2027-02-11');
  assert.equal((await peer.inventory('night-audit/run',day1,auditOp)).data.businessDay,'2027-02-11');
  assert.equal((await peer.inventory('night-audit/run',day1)).status,409);
  assert.deepEqual((await peer.inventory(path+'/check-in',check,actualArrivalOp)).data,actualArrival.data);
  await deniedArrival(late,lateRoom);
  const recon=(await clerk.getInventory('day-reconciliation',{businessDay:'2027-02-10'})).data;
  assert.deepEqual(recon.external,[{method:'alipay',cents:14100},{method:'cash',cents:30000}]);
  assert.equal(recon.postedCents,12050);assert.equal(recon.postedReceivableCents,0);assert.equal(recon.postedCreditCents,2050);assert.equal(recon.status,'archived');assert.equal(recon.stayDepositHeldCents,10000);assert.ok(recon.rooms.some(x=>x.state==='occupied'));
  const day2=(await clerk.getInventory('night-audit/preview')).data;
  assert.equal(day2.postedCents,12050);
  const racing=await Promise.all([clerk.inventory('night-audit/run',day2),peer.inventory('night-audit/run',day2)]);
  assert.deepEqual(racing.map(x=>x.status).sort(),[200,409]);
  assert.equal((await other.getInventory('night-audit/preview')).data.businessDay,'2027-02-10');
  assert.equal((await clerk.inventory(path+'/check-out',{quoteVersion:initial.data.quoteVersion})).status,409);
  const q=(await clerk.getInventory(path+'/checkout-preview')).data;
  assert.equal(q.chargedCents,24100);assert.equal(q.externalCents,24100);assert.equal(q.balanceCents,0);
  const op=randomUUID();
  const state=async()=> (await root.query(`SELECT (SELECT status FROM pms_app.reservations WHERE id=$1) status,(SELECT count(*)::int FROM pms_app.cleaning_orders) cleaning,(SELECT count(*)::int FROM pms_app.stay_settlements) settled,(SELECT count(*)::int FROM pms_app.operations) ops,(SELECT count(*)::int FROM pms_app.audit_events) audits,(SELECT count(*)::int FROM pms_app.outbox) events`,[newBooking.data.id])).rows[0];
  const previousState=await state();
  await root.query(`CREATE FUNCTION pms_app.test_cleaning_failure() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN RAISE EXCEPTION 'synthetic';END$$;CREATE TRIGGER test_cleaning_failure BEFORE INSERT ON pms_app.cleaning_orders FOR EACH ROW EXECUTE FUNCTION pms_app.test_cleaning_failure()`);
  try{assert.equal((await clerk.inventory(path+'/check-out',q,op)).status,503);assert.deepEqual(await state(),previousState);}
  finally{await root.query('DROP TRIGGER test_cleaning_failure ON pms_app.cleaning_orders;DROP FUNCTION pms_app.test_cleaning_failure()');}
  await clerk.loseNext();
  await assert.rejects(clerk.inventory(path+'/check-out',q,op));assert.equal(clerk.droppedStatus(),200);
  jobs.at(-1).child.kill('SIGKILL');await jobs.at(-1).exited;await open(Number(new URL(origin2).port));peer=await client(origin2,'synthetic-c04',scopeA);
  const recovery=await peer.getInventory('operations/'+op,{command:'stay.checkout'});
  assert.equal(recovery.data.status,'completed');
  const done=await peer.inventory(path+'/check-out',q,op);assert.deepEqual(done.data,recovery.data.result);

  assert.equal(done.status,200,JSON.stringify(done));assert.equal(done.data.roomStatus,'dirty');assert.equal(done.data.depositAppliedCents,10000);assert.equal(done.data.heldCents,0);
  assert.deepEqual((await peer.inventory(path+'/check-out',q,op)).data,done.data);
  const post=(await clerk.getInventory(path+'/account')).data;
  assert.equal(post.status,'checked_out');assert.equal(post.stayDepositHeldCents,0);assert.equal(post.depositAppliedCents,10000);assert.equal(post.postedBalanceCents,0);assert.equal(post.externalCents,24100);
  assert.deepEqual((await clerk.getInventory('day-reconciliation',{businessDay:'2027-02-10'})).data,recon);
  const live=(await clerk.getInventory('day-reconciliation',{businessDay:'2027-02-12'})).data;
  assert.equal(live.status,'live');assert.equal(live.postedReceivableCents,0);assert.equal(live.postedCreditCents,0);assert.equal(live.stayDepositHeldCents,0);assert.equal(live.bookingDepositHeldCents,20000);assert.ok(live.rooms.some(x=>x.state==='dirty'));
  assert.equal((await state()).cleaning,1);assert.equal((await state()).settled,1);assert.equal((await state()).status,'checked_out');
  const next=await clerk.inventory('reservations',booking(aa.typeId,'2027-02-12','2027-02-13',{roomId:aa.one}));
  assert.equal(next.status,201,JSON.stringify(next)); // physical hold gone, advance reservation lawful
  assert.deepEqual(live.external,[]);assert.equal(live.depositAppliedCents,10000);
  const dirty=await peer.inventory('reservations/'+next.data.id+'/check-in',{...check,roomPaymentCents:2050,quotedCents:12050});
  assert.equal(dirty.status,409);assert.equal(dirty.data.code,'ROOM_DIRTY');
  const keeperId=randomUUID(),k=[scopeA.tenantId,scopeA.propertyId,keeperId];
  await root.query("INSERT INTO pms_app.users(id,account_name) VALUES ($1,'synthetic-c08-cleaner')",[keeperId]);
  await root.query('INSERT INTO pms_app.tenant_memberships(tenant_id,user_id) VALUES ($1,$2)',[k[0],keeperId]);
  await root.query("INSERT INTO pms_app.property_roles VALUES ($1,$2,$3,'housekeeping')",k);
  await root.query('INSERT INTO pms_identity.property_access(tenant_id,property_id,user_id) VALUES ($1,$2,$3)',k);
  await root.query('INSERT INTO pms_identity.credentials(user_id,password_digest) VALUES ($1,$2)',[keeperId,digest]);
  const keeper=await client(origin,'synthetic-c08-cleaner',scopeA),keeperPeer=await client(origin2,'synthetic-c08-cleaner',scopeA);
  const task='cleaning-orders/'+newBooking.data.id+'/confirm',perm='cleaning-confirm-permissions/'+keeperId;
  assert.equal((await keeper.inventory(task,{})).status,403);
  assert.equal((await other.inventory(perm,{enabled:true})).status,404);
  assert.notEqual((await other.inventory(task,{})).status,200);
  assert.equal((await clerk.inventory(perm,{enabled:true})).status,200);
  assert.equal((await keeper.getInventory(path+'/account')).status,403);
  assert.equal((await keeper.getInventory('day-reconciliation',{businessDay:'2027-02-10'})).status,403);
  const cleanOps=[randomUUID(),randomUUID()];
  const cleaning=await Promise.all([keeper.inventory(task,{},cleanOps[0]),keeperPeer.inventory(task,{},cleanOps[1])]);
  assert.deepEqual(cleaning.map(x=>x.status).sort(),[200,409],JSON.stringify(cleaning));
  const winner=cleaning.findIndex(x=>x.status===200), winningOp=cleanOps[winner];
  assert.deepEqual((await keeper.inventory(task,{},winningOp)).data,cleaning[winner].data);
  assert.deepEqual((await keeper.getInventory('operations/'+winningOp,{command:'cleaning.confirm'})).data.result,cleaning[winner].data);
  const {rows:[cleaned]}=await root.query(`SELECT completed_by,completed_at,
   (SELECT count(*)::int FROM pms_app.audit_events WHERE tenant_id=$2 AND property_id=$3 AND actor_id=$4 AND command='cleaning.confirm') confirms,
   (SELECT count(*)::int FROM pms_app.outbox WHERE subject_id=$1 AND topic='cleaning.confirmed') events
   FROM pms_app.cleaning_orders WHERE reservation_id=$1`,[newBooking.data.id,...k]);
  assert.equal(cleaned.completed_by,keeperId);assert.ok(cleaned.completed_at);assert.equal(cleaned.confirms,1);assert.equal(cleaned.events,1);
  assert.equal((await clerk.inventory(perm,{enabled:false})).status,200);
  assert.equal((await keeper.inventory(task,{},winningOp)).status,403);
  assert.equal((await keeper.getInventory('operations/'+winningOp,{command:'cleaning.confirm'})).status,403);
  const successorPath='reservations/'+next.data.id;
  const successor=await peer.inventory(successorPath+'/check-in',{...check,roomPaymentCents:2050,quotedCents:12050});
  assert.equal(successor.status,200,JSON.stringify(successor));
  assert.equal((await peer.getInventory(successorPath)).data.status,'checked_in');
  const laterDay=(await clerk.getInventory('night-audit/preview')).data;
  assert.equal(laterDay.businessDay,'2027-02-12');
  assert.equal((await clerk.inventory('night-audit/run',laterDay)).data.businessDay,'2027-02-13');
  const third=(await clerk.getInventory('day-reconciliation',{businessDay:'2027-02-12'})).data;
  assert.equal(third.status,'archived');assert.equal(third.depositAppliedCents,10000);
  assert.deepEqual(third.external,[{method:'alipay',cents:2050},{method:'cash',cents:10000}]);
  const laterQuote=(await clerk.getInventory(successorPath+'/checkout-preview')).data;
  assert.equal((await clerk.inventory(successorPath+'/check-out',{quoteVersion:laterQuote.quoteVersion})).status,200);
  const ownerConfirm=await clerk.inventory('cleaning-orders/'+next.data.id+'/confirm',{});
  assert.equal(ownerConfirm.status,200,JSON.stringify(ownerConfirm));
  assert.equal((await root.query('SELECT completed_by FROM pms_app.cleaning_orders WHERE reservation_id=$1',[next.data.id])).rows[0].completed_by,actorId);


  const otherPeer=await client(origin,'synthetic-c04',scopeB);
  assert.equal((await other.inventory('daily-rates',{roomTypeId:bb.typeId,date:'2027-02-10',cents:12050,revision:null})).status,200);
  const racingStay=await other.inventory('reservations',booking(bb.typeId,'2027-02-10','2027-02-11',{roomId:bb.one}));assert.equal(racingStay.status,201);
  const racePath='reservations/'+racingStay.data.id,raceOp=randomUUID();
  assert.equal((await other.inventory(racePath+'/folio',{category:'booking_deposit',cents:10000,method:'cash'})).status,200);
  const emptyCut=(await other.getInventory('night-audit/preview')).data;assert.equal(emptyCut.count,0);
  const [auditRace,arriveRace]=await Promise.all([
    other.inventory('night-audit/run',emptyCut),
    otherPeer.inventory(racePath+'/check-in',{...check,roomId:bb.one,depositCents:0,depositMethod:null,roomPaymentCents:2050,quotedCents:12050},raceOp),
  ]);
  assert.deepEqual([auditRace.status,arriveRace.status].sort(),[200,409]);
  const raceRead=(await other.getInventory(racePath)).data;
  if(auditRace.status===200){
    assert.equal(arriveRace.data.code,'ARRIVAL_BUSINESS_DAY_MISMATCH');
    assert.equal(raceRead.status,'confirmed');
    assert.equal((await other.getInventory(racePath+'/folio')).data.entries.length,1);
    assert.equal((await otherPeer.getInventory('operations/'+raceOp,{command:'folio.check_in'})).data.status,'unknown');
  }else{
    assert.equal(auditRace.data.code,'STALE_AUDIT');assert.equal(raceRead.status,'checked_in');
    const now=(await other.getInventory('night-audit/preview')).data;
    assert.equal(now.count,1);assert.equal((await other.inventory('night-audit/run',now)).status,200);
  }

  // A06 separate authorized synthetic ledger starting state: third night was
  // already posted. This is not a test of how an extension tariff is created.
  const over=await client(origin2,'synthetic-c04',scopeC);
  assert.equal((await over.inventory('business-day/initialize',{businessDay:'2027-04-10'})).status,200);
  for(const date of ['2027-04-10','2027-04-11'])assert.equal((await over.inventory('daily-rates',{roomTypeId:cc.typeId,date,cents:12050,revision:null})).status,200);
  const o=await over.inventory('reservations',booking(cc.typeId,'2027-04-10','2027-04-12',{roomId:cc.one}));assert.equal(o.status,201);
  const overPath='reservations/'+o.data.id;
  assert.equal((await over.inventory(overPath+'/check-in',{...check,roomId:cc.one,roomPaymentCents:8500})).status,200);
  const early=(await over.getInventory(overPath+'/checkout-preview')).data;
  assert.equal((await over.inventory(overPath+'/check-out',{quoteVersion:early.quoteVersion})).status,409);
  for(let i=0;i<2;i++){const preview=(await over.getInventory('night-audit/preview')).data;assert.equal((await over.inventory('night-audit/run',preview)).status,200);}
  const beforeOver=(await over.getInventory(overPath+'/checkout-preview')).data;
  assert.equal(beforeOver.plannedBalanceCents,5600);assert.equal(beforeOver.balanceCents,5600);
  assert.equal((await over.getInventory('night-audit/preview')).data.code,'NIGHT_PRICE_FROZEN_MISSING');
  await root.query('BEGIN');
  try{
    await root.query('INSERT INTO pms_app.nightly_postings VALUES($1,$2,$3,$4,$5,$6,$7)',[scopeC.tenantId,scopeC.propertyId,o.data.id,'2027-04-12',12050,cc.one,cc.typeId]);
    await root.query("UPDATE pms_app.business_days SET business_day='2027-04-13' WHERE (tenant_id,property_id)=($1,$2)",[scopeC.tenantId,scopeC.propertyId]);
    await root.query('COMMIT');
  }catch(e){await root.query('ROLLBACK');throw e;}
  const overdue=(await over.getInventory(overPath+'/checkout-preview')).data;
  assert.equal(overdue.businessDay,'2027-04-13');assert.equal(overdue.plannedCents,24100);assert.equal(overdue.chargedCents,36150);assert.equal(overdue.externalCents,18500);assert.equal(overdue.plannedBalanceCents,5600);assert.equal(overdue.balanceCents,17650);
  assert.equal((await over.inventory(overPath+'/check-out',{quoteVersion:overdue.quoteVersion})).status,409);
  const creditRoom=await cc.room('102');
  assert.equal((await over.inventory('daily-rates',{roomTypeId:cc.typeId,date:'2027-04-13',cents:25000,revision:null})).status,200);
  const credit=await over.inventory('reservations',booking(cc.typeId,'2027-04-13','2027-04-14',{roomId:creditRoom}));assert.equal(credit.status,201);
  assert.equal((await over.inventory('reservations/'+credit.data.id+'/check-in',{...check,roomId:creditRoom,roomPaymentCents:2000,quotedCents:25000})).status,200);
  const scopeTotals=(await over.getInventory('day-reconciliation',{businessDay:'2027-04-13'})).data;
  assert.equal(scopeTotals.postedReceivableCents,27650);assert.equal(scopeTotals.postedCreditCents,2000);assert.equal(scopeTotals.stayDepositHeldCents,20000);
  const overdueAccount=(await over.getInventory(overPath+'/account')).data;assert.equal(overdueAccount.chargedCents,36150);assert.equal(overdueAccount.stayDepositHeldCents,10000);assert.equal(overdueAccount.externalCents,18500);

});
