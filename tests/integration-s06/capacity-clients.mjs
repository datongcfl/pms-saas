// Three ordinary staff invitations, ten real login sessions per staff member.
// No fixtures/logs contain live accounts, session or download tokens.
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import ExcelJS from 'exceljs';
import {clerkPass,session} from '../integration-s01/platform-fixture.mjs';
import {ok} from '../integration-2b1/helpers.mjs';
const prefix='/api/saas/v1';
const opts={role:'admin'};
export async function provisionStaff(origin,scope,name){
 const admin=await session(origin,'linked-fixture',clerkPass);
 const select=ok(await admin.post('/me/properties/select',scope));
 const invitation=ok(await admin.post('/me/staff/invite',{account:name,role:'admin',selectionVersion:select.selectionVersion}));
 const r=await fetch(origin+prefix+'/auth/invitations/claim',{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify({code:invitation.code,password:clerkPass})});
 assert.equal(r.status,204);await r.arrayBuffer();
}
export async function scopedClient(origin,scope,name,wrong){
 let cookie='';
 async function http(path,body,key){
  const r=await fetch(origin+prefix+path,{method:body===undefined?'GET':'POST',headers:{origin,cookie,...(body===undefined?{}:{'content-type':'application/json'}),...(key?{'idempotency-key':key}:{})},...(body===undefined?{}:{body:JSON.stringify(body)})});
  const next=r.headers.getSetCookie()[0];if(next)cookie=next.split(';')[0];return r;
 }
 async function json(path,body,key){const r=await http(path,body,key);return {status:r.status,data:r.status===204?null:await r.json()};}
 assert.equal((await json('/auth/login',{account:name,password:clerkPass})).status,204);
 if(wrong){const r=await json('/me/properties/select',wrong);assert.deepEqual([r.status,r.data?.code],[404,'STORE_NOT_AVAILABLE'],'store-specific employee cannot select the control property');}
 const {selectionVersion}=ok(await json('/me/properties/select',scope)),p='/properties/'+scope.propertyId+'/';
 return {get:(path,args={})=>json(p+path+'?'+new URLSearchParams({...args,selectionVersion})),
  post:(path,body,key=randomUUID())=>json(p+path,{...body,selectionVersion},key),
  async download(ticket){const r=await http(p+'attachments/download/'+encodeURIComponent(ticket)+'?'+new URLSearchParams({...opts,selectionVersion}));
   assert.equal(r.status,200,'ordinary file download must succeed');return {status:r.status,mime:r.headers.get('content-type'),bytes:Buffer.from(await r.arrayBuffer())};}};
}
export async function checkExport(client,result,scope,otherScopes){
 assert.equal(result.kind,'operating');assert.ok(result.attachmentId&&result.exportId);
 const ticket=ok(await client.post('attachments/'+result.attachmentId+'/download-tickets',opts));
 const file=await client.download(ticket.ticket);
 assert.match(file.mime,/application\/vnd\.openxmlformats-officedocument\.spreadsheetml\.sheet/);
 assert.equal(file.bytes.length,result.bytes);assert.equal(createHash('sha256').update(file.bytes).digest('hex'),result.sha256);
 const wb=new ExcelJS.Workbook();await wb.xlsx.load(file.bytes);
 assert.equal(wb.worksheets.length,1);const sheet=wb.getWorksheet('经营报表');assert.ok(sheet);
 const title=String(sheet.getCell('A2').value);assert.ok(title.includes(scope.propertyId));
 for(const s of otherScopes)assert.equal(title.includes(s.propertyId),false);
 return {bytes:file.bytes.length,httpStatus:file.status,worksheets:wb.worksheets.length,validArchiveAndDigest:true,correctProperty:true};
}
// Fixed enumerated business facts only; unknown topics are intentionally collapsed.
// Counts share one MVCC statement with receipts while the real worker is running.
const eventClasses=Object.freeze(['business_day.initialized','business_day.closed','catalog.changed','inventory.changed','folio.changed','pricing.daily.changed','rate.changed','export.created']);
export async function workerStats(db,scope){
 const v=(await db.query(`with scoped as materialized (select * from pms_app.outbox where (tenant_id,property_id)=($1,$2)),
 classes as(select case when topic=any($3::text[]) then topic else 'other' end as topic_class,
 count(*)::int total,count(*) filter(where status='done')::int done,count(*) filter(where status='pending')::int pending,
 count(*) filter(where status='failed')::int failed,count(*) filter(where last_error='HANDLER_UNAVAILABLE')::int unavailable,
 count(*) filter(where last_error='HANDLER_FAILED')::int handlerfailed,coalesce(sum(attempts),0)::int attempts from scoped group by 1)
 select count(*)::int total,count(*) filter(where status='done')::int done,
 count(*) filter(where status='pending')::int pending,count(*) filter(where status='failed')::int failed,
 count(*) filter(where last_error='HANDLER_UNAVAILABLE')::int unavailable,
 count(*) filter(where last_error='HANDLER_FAILED')::int handlerfailed,
 coalesce(sum(attempts),0)::int attempts,
 (select count(*)::int from pms_app.job_receipts where (tenant_id,property_id)=($1,$2)) receipts,
 coalesce((select jsonb_object_agg(topic_class,to_jsonb(classes)-'topic_class') from classes),'{}') "byTopic"
 from scoped`,[scope.tenantId,scope.propertyId,eventClasses])).rows[0];
 assert.equal(v.done+v.pending+v.failed,v.total);
 for(const key of ['total','done','pending','failed','unavailable','handlerfailed','attempts'])
  assert.equal(Object.values(v.byTopic).reduce((sum,row)=>sum+row[key],0),v[key]);
 return v;
}
