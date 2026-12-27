import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {setup} from '../integration-s02/fixture.mjs';
import {openHotelBook,settleHotelBook} from '../integration-s01/hotel-evidence.mjs';
import {snapshot} from '../integration-b02/helpers.mjs';
import {PNG} from '../integration-b08/fixture.mjs';
import {hashPassword} from '../../dist/server/packages/identity/src/secrets.js';
import {clerkPass} from '../integration-s01/platform-fixture.mjs';
import {readIsolatedArchive} from '../../dist/server/packages/storage/src/s05-isolated-restore.js';
const admin={role:'admin'},base='recovery/',status=base+'status',backups=base+'backups',confirm=base+'exit/confirm';
const marker=kind=>'SYN-S05-'+kind+'-'+randomUUID().replaceAll('-','');
const ok=r=>{assert.equal(r.status,200,'unexpected recovery HTTP status '+r.status);return r.data;};
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const verifyPath=id=>backups+'/'+id+'/verify';
function metadata(r){
 const data=ok(r);
 assert.match(data.archiveId,/^[a-f0-9-]{36}$/i);assert.match(data.sha256,/^[a-f0-9]{64}$/);
 assert.ok(['backup','exit'].includes(data.kind));assert.ok(Number.isFinite(Date.parse(data.createdAt)));
 assert.ok(Number.isSafeInteger(data.attachmentCount)&&data.attachmentCount>=0);
 assert.ok(data.tableCounts&&typeof data.tableCounts==='object'&&Object.values(data.tableCounts).every(n=>Number.isSafeInteger(n)&&n>=0));
 for(const key of ['data','content','bytes','payload','credential','password','token'])assert.ok(!(key in data),'unexpected business payload in metadata');
 return data;
}
async function exported(f,a){const result=await readIsolatedArchive(f.root,{...f.S,archiveId:a.archiveId,sha256:a.sha256,kind:a.kind});assert.equal(result.sha256,a.sha256);assert.equal(typeof result.archiveText,'string');return result;}
function noMarkers(value,markers){const s=JSON.stringify(value);assert.ok(!markers.some(m=>s.includes(m)),'private synthetic marker exposed outside archive');}
async function archiveRow(f,archiveId){return (await f.root.query('SELECT * FROM pms_recovery.archives WHERE id=$1',[archiveId])).rows[0];}
test('S05 legal store admin creates a scoped backup, retains original operation identity, validates archive integrity, and leaves other stores untouched',{timeout:180000},async t=>{
 const f=await setup(t,'0030'),mark=marker('ATTACHMENT'),note=marker('NOTE');
 const book=await openHotelBook(f,f.a);
 const uploaded=await f.desk.post('attachments',{role:'frontdesk',originalName:mark+'.png',mimeType:'image/png',dataBase64:PNG});assert.equal(uploaded.status,201);const attachment=uploaded.data;
 const inv={...admin,revision:0,status:'issued',title:'合成账单',taxNumber:marker('ID'),note};
 ok(await f.a.post('reservations/'+book.id+'/invoice-note',inv));
 const initial=ok(await f.a.get(status,admin));assert.equal(initial.exitState,'none');assert.deepEqual(initial.backups,[]);
 const before=hash(await snapshot(f.root)),operation=randomUUID();
 const created=metadata(await f.a.post(backups,{...admin,kind:'backup'},operation));
 assert.ok(created.attachmentCount>=1,'unlinked existing attachment must not be omitted from backup');
 assert.equal(created.verified,false);assert.equal(created.exported,false);
 assert.deepEqual(metadata(await f.b.post(backups,{...admin,kind:'backup'},operation)),created);
 assert.ok([409,422].includes((await f.a.post(backups,{...admin,kind:'exit'},operation)).status));
 const seen=ok(await f.b.get(status,admin));assert.equal(seen.backups.length,1);
 noMarkers([created,seen],[mark,note,inv.taxNumber]);
 assert.deepEqual(ok(await f.sibling.get(status,admin)).backups,[]);
 assert.deepEqual(ok(await f.foreign.get(status,admin)).backups,[]);
 assert.equal((await f.desk.get(status,{role:'frontdesk'})).status,403);
 assert.equal((await f.desk.post(backups,{role:'frontdesk',authorizationVersion:0,kind:'backup'})).status,403);
 const verified=ok(await f.b.post(verifyPath(created.archiveId),{...admin,sha256:created.sha256}));
 assert.equal(verified.verified,true);assert.equal(verified.sha256,created.sha256);
 assert.equal(hash(await snapshot(f.root)),before,'backup changed source business rows');
 // Attachment exists with expected hash in the ordinary selected store database.
 const a=(await f.root.query('SELECT id,sha256 FROM pms_app.attachments WHERE id=$1',[attachment.id])).rows[0];
 assert.equal(a.id,attachment.id);assert.equal(a.sha256,createHash('sha256').update(Buffer.from(PNG,'base64')).digest('hex'));
 await settleHotelBook(f,f.a,f.b,book);
 t.diagnostic('authorized backup metadata, original request replay, current store scoping, source business rows and unlinked attachment checked');
});
test('S05 exit preparation requires verified exit package and explicit confirmation; ongoing stay remains safe and closes normally',{timeout:180000},async t=>{
 const f=await setup(t,'0030'),book=await openHotelBook(f,f.a);
 const backup=metadata(await f.a.post(backups,{...admin,kind:'backup'}));
 ok(await f.a.post(verifyPath(backup.archiveId),{...admin,sha256:backup.sha256}));await exported(f,backup);
 const ordinary=await f.a.post(confirm,{...admin,archiveId:backup.archiveId,sha256:backup.sha256});
 assert.ok([409,422].includes(ordinary.status));assert.equal(ok(await f.a.get(status,admin)).exitState,'none');
 let exit=metadata(await f.a.post(backups,{...admin,kind:'exit'}));
 assert.ok([409,422].includes((await f.a.post(confirm,{...admin,archiveId:exit.archiveId,sha256:exit.sha256})).status));
 assert.equal(ok(await f.a.get(status,admin)).exitState,'none');
 ok(await f.b.post(verifyPath(exit.archiveId),{...admin,sha256:exit.sha256}));
 const notExported=await f.a.post(confirm,{...admin,archiveId:exit.archiveId,sha256:exit.sha256});
 assert.deepEqual([notExported.status,notExported.data?.code],[409,'S05_EXIT_NOT_READY']);
 await exported(f,exit);
 const afterExport=ok(await f.a.get(status,admin)).backups.find(x=>x.archiveId===exit.archiveId);
 assert.equal(afterExport.exported,true);
 // A fresh legitimate business note changes the source point; the previously exported archive cannot confirm retention.
 ok(await f.a.post('reservations/'+book.id+'/invoice-note',{...admin,revision:0,status:'issued',title:'合成退出核对',taxNumber:marker('ID'),note:marker('NOTE')}));
 const stale=await f.b.post(confirm,{...admin,archiveId:exit.archiveId,sha256:exit.sha256});
 assert.deepEqual([stale.status,stale.data?.code],[409,'S05_ARCHIVE_STALE']);assert.equal(ok(await f.a.get(status,admin)).exitState,'none');
 exit=metadata(await f.a.post(backups,{...admin,kind:'exit'}));ok(await f.b.post(verifyPath(exit.archiveId),{...admin,sha256:exit.sha256}));await exported(f,exit);
 const before=hash(await snapshot(f.root)),key=randomUUID(),input={...admin,archiveId:exit.archiveId,sha256:exit.sha256};
 const result=ok(await f.a.post(confirm,input,key));assert.equal(result.state,'retention_pending');
 assert.deepEqual(ok(await f.b.post(confirm,input,key)),result);
 assert.equal(ok(await f.b.get(status,admin)).exitState,'retention_pending');
 assert.equal(ok(await f.sibling.get(status,admin)).exitState,'none');
 assert.equal(ok(await f.foreign.get(status,admin)).exitState,'none');
 assert.equal(hash(await snapshot(f.root)),before,'retention preparation changed existing hotel business');
 await settleHotelBook(f,f.a,f.b,book);
 t.diagnostic('verified exit artifact explicitly confirmed; retention preparation only, existing stay safely settled');
});

test('S05 corrupted synthetic isolated archive never becomes verified or permits retention preparation; current business rows are retained',{timeout:180000},async t=>{
 const f=await setup(t,'0030'),book=await openHotelBook(f,f.a);
 assert.equal((await f.desk.post('attachments',{role:'frontdesk',originalName:'synthetic-s05-evidence.png',mimeType:'image/png',dataBase64:PNG})).status,201);
 const before=hash(await snapshot(f.root));
 const missing=metadata(await f.a.post(backups,{...admin,kind:'exit'}));
 // Test-only change of the disposable backup copy; never touch the hotel's original attachment.
 const missingRow=await archiveRow(f,missing.archiveId);
 assert.ok(missingRow?.data?.tables?.attachments?.length);
 const incomplete=structuredClone(missingRow.data);incomplete.tables.attachments=[];
 await f.root.query('UPDATE pms_recovery.archives SET data=$1::jsonb WHERE id=$2',[JSON.stringify(incomplete),missing.archiveId]);
 const refused=await f.a.post(verifyPath(missing.archiveId),{...admin,sha256:missing.sha256});
 assert.deepEqual([refused.status,refused.data?.code],[409,'S05_ARCHIVE_INTEGRITY']);
 assert.equal((await archiveRow(f,missing.archiveId)).verified_at,null);
 assert.equal((await f.a.post(confirm,{...admin,archiveId:missing.archiveId,sha256:missing.sha256})).status,409);
 const changed=metadata(await f.a.post(backups,{...admin,kind:'exit'}));
 const row=await archiveRow(f,changed.archiveId);
 const off=structuredClone(row.data);const line=off.tables.folio_entries.find(x=>x.reservation_id===book.id);
 assert.ok(line,'the actual archived order must include its ledger entries');line.cents=typeof line.cents==='string'?String(BigInt(line.cents)+1n):line.cents+1;
 await f.root.query('UPDATE pms_recovery.archives SET data=$1::jsonb WHERE id=$2',[JSON.stringify(off),changed.archiveId]);
 const diff=await f.b.post(verifyPath(changed.archiveId),{...admin,sha256:changed.sha256});
 assert.deepEqual([diff.status,diff.data?.code],[409,'S05_ARCHIVE_INTEGRITY']);
 assert.equal((await archiveRow(f,changed.archiveId)).verified_at,null);
 assert.equal(ok(await f.a.get(status,admin)).exitState,'none');assert.equal(hash(await snapshot(f.root)),before);
 await settleHotelBook(f,f.a,f.b,book);
 t.diagnostic('real temporary archive missing attachment and one-cent discrepancy blocked; original ledger preserved');
});

test('S05 current administrator explicitly grants and revokes a named manager; ordinary manager has no recovery authority and permission does not follow another store',{timeout:180000},async t=>{
 const f=await setup(t,'0030'),manager=randomUUID(),account='synthetic-s05-manager';
 await f.root.query('INSERT INTO pms_app.users(id,account_name) VALUES ($1,$2)',[manager,account]);
 await f.root.query('INSERT INTO pms_identity.credentials(user_id,password_digest) VALUES ($1,$2)',[manager,await hashPassword(clerkPass)]);
 await f.root.query('INSERT INTO pms_app.tenant_memberships(tenant_id,user_id) VALUES ($1,$2)',[f.S.tenantId,manager]);
 for(const s of [f.S,f.T]){
  await f.root.query("INSERT INTO pms_app.property_roles VALUES ($1,$2,$3,'manager')",[s.tenantId,s.propertyId,manager]);
  await f.root.query('INSERT INTO pms_identity.property_access(tenant_id,property_id,user_id) VALUES ($1,$2,$3)',[s.tenantId,s.propertyId,manager]);
 }
 const [m,m2,sibling]=await Promise.all([f.client(f.first,f.S,account),f.client(f.second,f.S,account),f.client(f.second,f.T,account)]);
 const mgr={role:'manager'},grants=base+'grants',input={...admin,userId:manager,enabled:true,expectedVersion:0},key=randomUUID();
 assert.equal((await m.get(status,mgr)).status,403);assert.equal((await m.post(backups,{...mgr,authorizationVersion:0,kind:'backup'})).status,403);
 assert.equal((await m.get(grants,mgr)).status,403);
 const grant=ok(await f.a.post(grants,input,key));assert.deepEqual([grant.userId,grant.status,grant.version],[manager,'active',1]);
 assert.deepEqual(ok(await f.b.post(grants,input,key)),grant);
 assert.equal((await f.a.post(grants,input)).status,409);
 const state=ok(await m.get(status,mgr));assert.equal(state.exitState,'none');assert.equal(state.authorizationVersion,1);const authorized={...mgr,authorizationVersion:state.authorizationVersion};
 assert.equal((await sibling.get(status,mgr)).status,403);
 assert.equal((await m.post(grants,{...input,role:'manager',expectedVersion:1,enabled:false})).status,403);
 const operation=randomUUID(),archive=metadata(await m.post(backups,{...authorized,kind:'exit'},operation));
 assert.deepEqual(metadata(await m2.post(backups,{...authorized,kind:'exit'},operation)),archive);
 ok(await m2.post(verifyPath(archive.archiveId),{...authorized,sha256:archive.sha256}));
 const rows=ok(await f.a.get(grants,admin)).items;
 assert.equal(rows.find(row=>row.userId===manager).status,'active');
 const revokeInput={...input,enabled:false,expectedVersion:1},revokeKey=randomUUID();
 const revoked=ok(await f.b.post(grants,revokeInput,revokeKey));assert.deepEqual([revoked.userId,revoked.status,revoked.version],[manager,'revoked',2]);
 assert.deepEqual(ok(await f.a.post(grants,revokeInput,revokeKey)),revoked);
 assert.equal((await m.get(status,mgr)).status,403);
 assert.equal((await m.post(backups,{...authorized,kind:'exit'},operation)).status,403,'previous successful recovery receipt must not revive revoked access');
 assert.equal((await m2.post(confirm,{...authorized,archiveId:archive.archiveId,sha256:archive.sha256})).status,403);
 assert.equal(ok(await f.a.get(status,admin)).exitState,'none');
 assert.equal(ok(await f.a.get(grants,admin)).items.find(row=>row.userId===manager).status,'revoked');
 const regrant=ok(await f.a.post(grants,{...input,expectedVersion:2}));assert.equal(regrant.version,3);
 const fresh=ok(await m.get(status,mgr));assert.equal(fresh.authorizationVersion,3);
 assert.ok([403,409].includes((await m.post(backups,{...authorized,kind:'exit'},operation)).status));
 assert.ok([403,409].includes((await m.post(backups,{...mgr,authorizationVersion:3,kind:'exit'},operation)).status));
 t.diagnostic('admin delegation, original operation, same-staff different store and revoked manager permission checked via real sessions');
});
