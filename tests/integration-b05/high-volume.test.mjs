import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import {seed,stopWorker,checkIn} from '../integration-b02/helpers.mjs';
import {nodeProcess,migrations} from '../helpers/process.mjs';
import {artifact,begin} from './fixture.mjs';

async function full22(t){
 const f=await seed(t,{bootstrapEvidence:false,migrateBeyondB02:async({cwd,ownerUrl,root})=>{
  const m=await nodeProcess(migrations,{cwd,args:['up','0022'],env:{DATABASE_URL:ownerUrl}}).exited;
  assert.equal(m.code,0,m.stderr);
  assert.equal((await root.query('select max(version) v from pms_meta.schema_migrations')).rows[0].v,'0022');
 }});
 await stopWorker(f);return f;
}

// B05 preview used to evaluate b05_cashier()/inventory_staff() for every
// candidate receipt row. A burst of 1-cent synthetic payments can therefore
// exceed the 1500ms statement timeout and the old error path reported 503
// IDENTITY_NOT_READY. 0022 checks the cashier once and reads only the current
// allocation/pending interval through the owner scope policy.
test('0022 B05 high-volume shift preview: 250 and 2000 receipts stay within budget; timeouts map to REQUEST_TIMEOUT',{timeout:360000},async t=>{
 const f=await full22(t);const s=f.stores[0],admin=s.admin;
 const reservation=await s.book();await checkIn(admin,reservation,s.room);
 const preview=()=>admin.get('shifts/preview',{role:'admin'});
 let p=await preview();assert.equal(p.status,200);assert.equal(p.data.pendingCount,0);
 const path='reservations/'+reservation+'/folio';
 for(let i=0;i<250;i++){
  const r=await admin.post(path,{category:'room_payment',method:'cash',cents:1});
  assert.equal(r.status,200,'payment '+i+': '+JSON.stringify(r));
 }
 let started=Date.now();p=await preview();const preview250ms=Date.now()-started;
 assert.equal(p.status,200,JSON.stringify(p));assert.equal(p.data.pendingCount,250);assert.equal(p.data.pendingSummary.netCents,250);
 t.diagnostic('B05 preview after 250 receipts: '+preview250ms+'ms');

 // Add the remaining 1750 receipts with set-based synthetic data only for the
 // read-query capacity check; no audit/outbox is claimed for these fixture rows.
 const c=f.root;
 await c.query('BEGIN');
 await c.query('ALTER TABLE pms_app.folio_entries DISABLE TRIGGER USER');
 await c.query('ALTER TABLE pms_app.shift_receipt_queue DISABLE TRIGGER USER');
 await c.query(`
  WITH src AS (
   SELECT tenant_id,property_id,reservation_id,room_id,room_type_id,actor_id,business_day
   FROM pms_app.folio_entries
   WHERE tenant_id=$1 AND property_id=$2 AND category='room_payment' AND cents=1
   ORDER BY id LIMIT 1
  ), ins AS (
   INSERT INTO pms_app.folio_entries(tenant_id,property_id,id,reservation_id,room_id,room_type_id,
     category,cents,method,actor_id,business_day,created_at)
   SELECT src.tenant_id,src.property_id,gen_random_uuid(),src.reservation_id,src.room_id,src.room_type_id,
     'room_payment',1,'cash',src.actor_id,src.business_day,clock_timestamp()
   FROM src, generate_series(1,1750) g
   RETURNING tenant_id,property_id,id
  )
  INSERT INTO pms_app.shift_receipt_queue(tenant_id,property_id,folio_id,waiting_at_capture,after_shift_id)
  SELECT tenant_id,property_id,id,true,NULL FROM ins`,[s.scope.tenantId,s.scope.propertyId]);
 await c.query('COMMIT');
 await c.query('ALTER TABLE pms_app.folio_entries ENABLE TRIGGER USER');
 await c.query('ALTER TABLE pms_app.shift_receipt_queue ENABLE TRIGGER USER');
 await c.query('ANALYZE pms_app.folio_entries; ANALYZE pms_app.shift_receipt_queue');
 started=Date.now();p=await preview();const preview2000ms=Date.now()-started;
 assert.equal(p.status,200,JSON.stringify(p));assert.equal(p.data.pendingCount,2000);assert.equal(p.data.pendingSummary.count,2000);
 assert.equal(p.data.pendingSummary.netCents,2000);assert.equal(p.data.pendingSummary.cashNetCents,2000);
 t.diagnostic('B05 preview after 2000 receipts: '+preview2000ms+'ms');

 // The 0022 read projection must still require the same live cashier scope:
 // no settings or a housekeeping working role is denied; the actual admin role
 // reads the same aggregate through the projection.
 const actor=(await c.query('SELECT id FROM pms_app.users WHERE account_name=$1',[s.owner])).rows[0].id;
 const auth=(await c.query('SELECT authorization_version FROM pms_app.tenant_memberships WHERE tenant_id=$1 AND user_id=$2',[s.scope.tenantId,actor])).rows[0].authorization_version;
 const prop=(await c.query('SELECT version FROM pms_identity.property_access WHERE tenant_id=$1 AND property_id=$2 AND user_id=$3',[s.scope.tenantId,s.scope.propertyId,actor])).rows[0].version;
 const rt=new pg.Client({connectionString:f.dbUrls.web});await rt.connect();
 try{
  await assert.rejects(rt.query('SELECT * FROM pms_app.b05_pending_totals(NULL)'),e=>e.code==='42501'&&/B05_SHIFT_READ_DENIED/.test(e.message));
  await rt.query(`SELECT set_config('pms.tenant_id',$1,false),set_config('pms.property_id',$2,false),
    set_config('pms.actor_id',$3,false),set_config('pms.authorization_version',$4,false),
    set_config('pms.property_version',$5,false),set_config('pms.active_role','housekeeping',false)`,[s.scope.tenantId,s.scope.propertyId,actor,String(auth),String(prop)]);
  await assert.rejects(rt.query('SELECT * FROM pms_app.b05_pending_totals(NULL)'),e=>e.code==='42501'&&/B05_SHIFT_READ_DENIED/.test(e.message));
  await rt.query("SELECT set_config('pms.active_role','admin',false)");
  const viaProjection=await rt.query('SELECT receipt_count FROM pms_app.b05_pending_totals(NULL)');
  assert.equal(Number(viaProjection.rows[0].receipt_count),2000);
  const plan=await rt.query('EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM pms_app.b05_pending_totals(NULL)');
  t.diagnostic(plan.rows.map(row=>row['QUERY PLAN']).join('\n'));
 }finally{await rt.end();}

 // A blocked business-day read reaches the database statement_timeout (57014).
 // It must no longer masquerade as IDENTITY_NOT_READY; business data is unchanged.
 await c.query('BEGIN');
 await c.query('LOCK TABLE pms_app.business_days IN ACCESS EXCLUSIVE MODE');
 try{
  started=Date.now();p=await preview();const timeoutMs=Date.now()-started;
  assert.equal(p.status,503,JSON.stringify(p));assert.equal(p.data.code,'REQUEST_TIMEOUT');
  assert.ok(timeoutMs>=1400&&timeoutMs<5000,'timeout response timing '+timeoutMs);
 }finally{await c.query('ROLLBACK');}
 p=await preview();assert.equal(p.status,200);assert.equal(p.data.pendingCount,2000);
 // Opening the shift exercises the active-shift allocation projection too.
 await begin(admin,0);p=await preview();
 assert.equal(p.status,200);assert.equal(p.data.state,'open');assert.equal(p.data.summary.count,2000);assert.equal(p.data.summary.netCents,2000);
 await artifact('B05-high-volume.json',{preview250ms,preview2000ms,pendingCounts:[250,2000],netCents:2000,timeoutCode:'REQUEST_TIMEOUT',postTimeoutPreview:200,activeSummaryCount:2000,note:'250 receipts via real API; +1750 set-based fixture rows for the read capacity check only'});
});
