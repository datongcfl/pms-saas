import assert from 'node:assert/strict';
import test from 'node:test';
import pg from 'pg';
import {randomUUID,createHash} from 'node:crypto';
import {setup,ok} from '../integration-s02/fixture.mjs';
import {openHotelBook} from '../integration-s01/hotel-evidence.mjs';
import {folio,rp} from '../integration-2b1/helpers.mjs';
import {nodeProcess,migrations} from '../helpers/process.mjs';
import {PNG} from '../integration-b08/fixture.mjs';
import {readIsolatedArchive,restoreIsolatedArchive} from '../../dist/server/packages/storage/src/s05-isolated-restore.js';

async function emptyTarget(f,t){
 const url=new URL(process.env.PMS_C02_TEST_ADMIN_URL);
 assert.equal(url.hostname,'127.0.0.1');assert.match(url.pathname,/^\/pms_c0[1234]_[a-z0-9_]+$/);assert.equal(url.search+url.hash,'');
 const suffix=randomUUID().replaceAll('-',''),name='pms_s05_restore_'+suffix,owner='s05_restore_owner_'+suffix;
 await f.root.query("CREATE ROLE "+owner+" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD 'synthetic_s05_restore'");
 await f.root.query('CREATE DATABASE '+name+' OWNER '+owner);
 url.pathname='/'+name;const target=new pg.Client({connectionString:url.href});await target.connect();
 const ownerUrl=new URL(url);ownerUrl.username=owner;ownerUrl.password='synthetic_s05_restore';
 const dispose=async()=>{await target.end();await f.root.query('DROP DATABASE '+name);await f.root.query('DROP ROLE '+owner);}; // disposed in finally before fixture cleanup
 try{const run=await nodeProcess(migrations,{cwd:process.cwd(),args:['up','0030'],env:{DATABASE_URL:ownerUrl.href}}).exited;assert.equal(run.code,0,'isolated target migration failed');}
 catch(error){await dispose();throw error;}
 return {target,dispose};
}
const digest=rows=>createHash('sha256').update(JSON.stringify(rows)).digest('hex');
const facts=async(db)=>Object.fromEntries((await db.query("SELECT category,sum(cents)::text AS total FROM pms_s05_restore.folio_entries GROUP BY category ORDER BY category")).rows.map(r=>[r.category,r.total]));
const plain=async(db,scope)=>Object.fromEntries((await db.query("SELECT category,sum(cents)::text AS total FROM pms_app.folio_entries WHERE tenant_id=$1 AND property_id=$2 GROUP BY category ORDER BY category",[scope.tenantId,scope.propertyId])).rows.map(r=>[r.category,r.total]));
test('S05 A14 actual isolated PostgreSQL restores one store facts and attachment bytes, concurrent other-store receipts preserved and invalid copy cannot cut over',{timeout:180000},async t=>{
 const f=await setup(t,'0030'),a=await openHotelBook(f,f.a),b=await openHotelBook(f,f.sibling),c=await openHotelBook(f,f.foreign);
 const attachmentResponse=await f.desk.post('attachments',{role:'frontdesk',originalName:'synthetic-s05-restore.png',mimeType:'image/png',dataBase64:PNG});
 assert.equal(attachmentResponse.status,201);const attachment=attachmentResponse.data;
 const backup=ok(await f.a.post('recovery/backups',{role:'admin',kind:'backup'}));
 ok(await f.a.post('recovery/backups/'+backup.archiveId+'/verify',{role:'admin',sha256:backup.sha256}));
 const source=await readIsolatedArchive(f.root,{...f.S,archiveId:backup.archiveId,sha256:backup.sha256,kind:'backup'});assert.equal(source.sha256,backup.sha256);
 const expected=await plain(f.root,f.S);assert.deepEqual(expected,{room_payment:'2150',stay_deposit:'10000'});
 const sourceId=await f.root.query('SELECT id,reservation_id,category,cents::text,method FROM pms_app.folio_entries WHERE property_id=$1 ORDER BY id',[f.S.propertyId]);
 const expectedRows=digest(sourceId.rows);
 const expectedNights=digest((await f.root.query('SELECT reservation_id,stay_date::text,cents::text,version::text,active FROM pms_app.reservation_nightly_price_versions WHERE property_id=$1 ORDER BY reservation_id,stay_date,version',[f.S.propertyId])).rows);
 const {target,dispose}=await emptyTarget(f,t);
 try{
  const absent=await f.root.query("SELECT jsonb_set(data,'{tables,attachments}','[]'::jsonb)::text AS archive FROM pms_recovery.archives WHERE id=$1",[backup.archiveId]);
  await assert.rejects(restoreIsolatedArchive(target,absent.rows[0].archive,backup.sha256),e=>e?.code==='S05_ARCHIVE_INTEGRITY');
  assert.equal((await target.query("SELECT to_regnamespace('pms_s05_restore') IS NULL AS empty")).rows[0].empty,true);
  const changed=await f.root.query("SELECT jsonb_set(data,'{tables,folio_entries,0,cents}',to_jsonb(((data#>>'{tables,folio_entries,0,cents}')::bigint)+1))::text AS archive FROM pms_recovery.archives WHERE id=$1",[backup.archiveId]);
  await assert.rejects(restoreIsolatedArchive(target,changed.rows[0].archive,backup.sha256),e=>e?.code==='S05_ARCHIVE_INTEGRITY');
  assert.equal((await target.query("SELECT to_regnamespace('pms_s05_restore') IS NULL AS empty")).rows[0].empty,true);
  let during=false;
  const one={category:'room_payment',cents:100,method:'cash'},two={category:'room_payment',cents:200,method:'cash'},firstKey=randomUUID(),secondKey=randomUUID();
  const rem=await restoreIsolatedArchive(target,source.archiveText,source.sha256,async()=>{
   const p=await target.query('SELECT id FROM pms_s05_restore.properties');
   assert.deepEqual(p.rows.map(r=>r.id),[f.S.propertyId]); // restore transaction in progress, before subsequent fact tables
   const [r1,r2]=await Promise.all([f.sibling.post(rp(b.id)+'folio',one,firstKey),f.foreign.post(rp(c.id)+'folio',two,secondKey)]);
   const receipts=[ok(r1),ok(r2)];
   assert.deepEqual([ok(await f.sibling.post(rp(b.id)+'folio',one,firstKey)),ok(await f.foreign.post(rp(c.id)+'folio',two,secondKey))],receipts);
   during=true;
  });
  assert.equal(during,true);assert.equal(rem.sha256,backup.sha256);assert.deepEqual(rem.tableCounts,backup.tableCounts);
  assert.deepEqual(await facts(target),expected);
  assert.equal(digest((await target.query('SELECT id,reservation_id,category,cents::text,method FROM pms_s05_restore.folio_entries ORDER BY id')).rows),expectedRows);
  const image=(await target.query('SELECT id,bytes,sha256,content FROM pms_s05_restore.attachments WHERE id=$1',[attachment.id])).rows[0];
  assert.equal(image.id,attachment.id);assert.equal(image.sha256,createHash('sha256').update(Buffer.from(PNG,'base64')).digest('hex'));
  assert.equal(Buffer.compare(image.content,Buffer.from(PNG,'base64')),0);
  assert.deepEqual((await target.query('SELECT id,property_id,assigned_room_id AS room_id,status FROM pms_s05_restore.reservations')).rows,[{id:a.id,property_id:f.S.propertyId,room_id:a.room,status:'checked_in'}]);
  assert.equal(digest((await target.query('SELECT reservation_id,stay_date::text,cents::text,version::text,active FROM pms_s05_restore.reservation_nightly_price_versions ORDER BY reservation_id,stay_date,version')).rows),expectedNights);
  for(const table of ['pms_app.reservations','pms_app.operations','pms_app.outbox','pms_identity.sessions','pms_identity.credentials'])assert.equal((await target.query('SELECT count(*)::int AS n FROM '+table)).rows[0].n,0,'actual business/identity runtime must not be populated');
  const schemaNames=(await target.query("SELECT tablename FROM pg_tables WHERE schemaname='pms_s05_restore'")).rows.map(r=>r.tablename);
  for(const bad of ['sessions','credentials','property_access','property_roles','grants','attachment_tickets'])assert.ok(!schemaNames.includes(bad));
  assert.equal(digest((await f.root.query('SELECT id,reservation_id,category,cents::text,method FROM pms_app.folio_entries WHERE property_id=$1 ORDER BY id',[f.S.propertyId])).rows),expectedRows);
  assert.equal((await plain(f.root,f.T)).room_payment,'2250');assert.equal((await plain(f.root,f.U)).room_payment,'2350');
  assert.equal((await folio(f.sibling,b.id)).filter(x=>Number(x.cents)===100&&x.method==='cash').length,1);
  assert.equal((await folio(f.foreign,c.id)).filter(x=>Number(x.cents)===200&&x.method==='cash').length,1);
  // Newly committed source transactions stay outside the old isolated archive.
  assert.equal((await folio(f.a,a.id)).filter(x=>x.category==='room_payment').length,1);
  t.diagnostic('isolated PostgreSQL typed rows and exact byte hashes independently checked; other two stores committed once while restore was in flight; invalid copies left target untouched');
 }finally{await dispose();}
});
