import {createHash,randomUUID} from 'node:crypto';
import type {PoolClient} from 'pg';
import type {Database} from '../../storage/src/postgres.js';
import {assign} from '../../storage/src/inventory.js';
import {withEmployeeScope,type ApplicationScope} from '../../storage/src/scope.js';
import {identityTransaction} from './transaction.js';
import {IdentityError,uid} from './types.js';

type Scope=Parameters<typeof withEmployeeScope>[1];
type Body=Record<string,unknown>;
type Row={id:string,grant_id:string,tenant_id:string,property_id:string,operation_id:string,business_op:string,reservation_id:string,room_id:string,revision:number,approved_by:string|null,membership_version:number,property_version:number,result:Body|null};
type Grant={id:string,tenant_id:string,property_id:string,can_assign:boolean};
const bad=()=>new IdentityError(422,'INVALID_INTEGRATION_INPUT');
export const forbidden=()=>new IdentityError(403,'INTEGRATION_ACCESS_DENIED');
const conflict=()=>new IdentityError(409,'OPERATION_CONFLICT');
export const tokenError=()=>new IdentityError(401,'INTEGRATION_TOKEN_REQUIRED');
export const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
export function only(b:Body,fields:string[]){if(Object.keys(b).some(k=>!fields.includes(k)))throw bad();}
export function tokenHash(header:unknown){
 if(typeof header!=='string'||!/^Bearer s03_[a-f0-9]{64}$/.test(header))throw tokenError();
 return hash(header.slice(7));
}
const lock=async(tx:PoolClient,id:string)=>{await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('s03/'||$1,0))",[id]);};
const setHash=async(tx:PoolClient,digest:string)=>{await tx.query("SELECT set_config('pms.integration_digest',$1,true)",[digest]);};
const status=(r:Row)=>r.result?'executed':r.approved_by?'approved':'pending';
const projection=(r:Row)=>({approvalId:r.id,operationId:r.operation_id,status:status(r),...(r.result?{result:r.result}:{})});
const typeList=(g:Grant)=>g.can_assign?['list_rooms','assign_room']:['list_rooms'];
const log=async(tx:PoolClient,g:Grant,event:string,request:string|null=null,actor:string|null=null,op:string|null=null,digest:string|null=null)=>{
 await tx.query('INSERT INTO pms_integration.audit(tenant_id,property_id,grant_id,request_id,employee_id,event,admin_op,input_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',[g.tenant_id,g.property_id,g.id,request,actor,event,op,digest]);};
const fresh=async(tx:PoolClient,g:{id:string})=>{if(!(await tx.query('SELECT FROM pms_integration.grants WHERE id=$1 AND revoked_at IS NULL AND expires_at>clock_timestamp()',[g.id])).rowCount)throw forbidden();};
async function authenticated(tx:PoolClient,digest:string,p:string,write=false):Promise<Grant>{
 await setHash(tx,digest);
 const before=(await tx.query<Grant>('SELECT id,tenant_id,property_id,can_assign FROM pms_integration.grants WHERE credential_hash=$1 AND property_id=$2',[digest,p])).rows[0];
 if(!before)throw forbidden();
 await lock(tx,before.id);
 await fresh(tx,before); if(write&&!before.can_assign)throw forbidden();
 return before;
}
async function getRequest(tx:PoolClient,g:Grant,id:string){const r=(await tx.query<Row>('SELECT * FROM pms_integration.requests WHERE id=$1 AND grant_id=$2 AND tenant_id=$3 AND property_id=$4',[id,g.id,g.tenant_id,g.property_id])).rows[0];if(!r)throw forbidden();return r;}
const active="CASE WHEN revoked_at IS NOT NULL THEN 'revoked' WHEN expires_at<=clock_timestamp() THEN 'expired' ELSE 'active' END";
export async function adminList(tx:PoolClient,s:Scope,what:'grants'|'approvals',after:string|null=null){
 const args=[s.tenantId,s.propertyId,after];
 const {rows}= what==='grants'?await tx.query(`SELECT id AS "grantId",display_name AS "displayName",expires_at AS "expiresAt",created_at AS "createdAt",${active} status,
 CASE WHEN can_assign THEN ARRAY['list_rooms','assign_room'] ELSE ARRAY['list_rooms'] END tools
 FROM pms_integration.grants WHERE tenant_id=$1 AND property_id=$2 AND ($3::uuid IS NULL OR id>$3) ORDER BY id LIMIT 51`,args):
 await tx.query(`SELECT r.id AS "approvalId",r.grant_id AS "grantId",g.display_name AS "displayName",g.expires_at AS "grantExpiresAt",operation_id AS "operationId",'assign_room' AS tool,
 r.reservation_id AS "reservationId",r.room_id AS "roomId",revision,r.created_at AS "createdAt",
 CASE WHEN r.result IS NOT NULL THEN 'executed' WHEN r.approved_by IS NULL THEN 'pending' ELSE 'approved' END status,
 CASE WHEN g.revoked_at IS NOT NULL THEN 'revoked' WHEN g.expires_at<=clock_timestamp() THEN 'expired' ELSE 'active' END AS "grantStatus"
 FROM pms_integration.requests r JOIN pms_integration.grants g ON r.grant_id=g.id WHERE r.tenant_id=$1 AND r.property_id=$2 AND ($3::uuid IS NULL OR r.id>$3) ORDER BY r.id LIMIT 51`,args);
 return {items:rows.slice(0,50),nextBefore:rows.length>50?rows[49][what==='grants'?'grantId':'approvalId']:null};
}
export async function adminChange(tx:PoolClient,s:Scope,kind:'granted'|'revoked'|'approved',target:string|null,op:string,b:Body){
 const common=['role','selectionVersion']; let data:Body={kind,target};
 if(kind==='granted'){
  only(b,[...common,'displayName','tools','expiresAt','credentialHash']);
  const {displayName,credentialHash,tools,expiresAt}=b;
  if(typeof displayName!=='string'||!displayName.trim()||displayName.length>64||/[\x00-\x1f\x7f]/.test(displayName)||typeof credentialHash!=='string'||!/^[a-f0-9]{64}$/.test(credentialHash)
  ||!Array.isArray(tools)||!tools.includes('list_rooms')||tools.some(v=>!['list_rooms','assign_room'].includes(v))||new Set(tools).size!==tools.length
  ||typeof expiresAt!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(expiresAt)||!Number.isFinite(Date.parse(expiresAt))||new Date(expiresAt).toISOString()!==expiresAt)throw bad();
  data={...data,displayName:displayName.trim(),credentialHash,canAssign:tools.includes('assign_room'),expiresAt};
 }else only(b,common);
 if(s.recoveryReady)await tx.query("SELECT set_config('pms.recovery_write_version','0030',true)");
 if(s.aiReady)await tx.query("SELECT set_config('pms.ai_write_version','0029',true)");
 const digest=hash(JSON.stringify(data));await lock(tx,s.tenantId+'/'+s.propertyId+'/'+op);
 const prior=(await tx.query('SELECT * FROM pms_integration.audit WHERE tenant_id=$1 AND property_id=$2 AND admin_op=$3',[s.tenantId,s.propertyId,op])).rows[0];
 if(prior){if(prior.employee_id!==s.actorId||prior.input_hash!==digest||prior.event!==kind)throw conflict();
  if(kind==='approved'){await lock(tx,prior.grant_id);await fresh(tx,{id:prior.grant_id});}
  return kind==='approved'?{approvalId:prior.request_id,operationId:op,status:'approved'}:{grantId:prior.grant_id,operationId:op,event:kind};}
 let g:Grant,req:string|null=null;
 if(kind==='granted'){
  const id=randomUUID();const inserted=await tx.query<Grant>(`INSERT INTO pms_integration.grants(id,tenant_id,property_id,display_name,credential_hash,can_assign,expires_at,issued_by,created_at)
  SELECT $1,$2,$3,$4,$5,$6,$7,$8,ts FROM (SELECT clock_timestamp() ts) q WHERE $7::timestamptz>ts ON CONFLICT DO NOTHING RETURNING id,tenant_id,property_id,can_assign`,[id,s.tenantId,s.propertyId,data.displayName,data.credentialHash,data.canAssign,data.expiresAt,s.actorId]);
  if(!inserted.rowCount)throw new IdentityError(409,'INTEGRATION_GRANT_CONFLICT');g=inserted.rows[0];
 }else{
  const gid=kind==='revoked'?target:(await tx.query('SELECT grant_id FROM pms_integration.requests WHERE id=$1 AND tenant_id=$2 AND property_id=$3',[target,s.tenantId,s.propertyId])).rows[0]?.grant_id;
  if(!gid)throw forbidden();await lock(tx,gid);
  g=(await tx.query<Grant>('SELECT id,tenant_id,property_id,can_assign FROM pms_integration.grants WHERE id=$1 AND tenant_id=$2 AND property_id=$3',[gid,s.tenantId,s.propertyId])).rows[0];if(!g)throw forbidden();
  if(kind==='revoked'){if(!(await tx.query('UPDATE pms_integration.grants SET revoked_at=clock_timestamp() WHERE id=$1 AND revoked_at IS NULL',[gid])).rowCount)throw conflict();}
  else{await fresh(tx,g);if(!g.can_assign)throw forbidden();req=target;
   if(!(await tx.query('UPDATE pms_integration.requests SET approved_by=$2,approved_at=clock_timestamp(),membership_version=$3,property_version=$4 WHERE id=$1 AND grant_id=$5 AND approved_by IS NULL',[target,s.actorId,s.authorizationVersion,s.propertyVersion,gid])).rowCount)throw conflict();}
 }
 await log(tx,g,kind,req,s.actorId,op,digest);return kind==='approved'?{approvalId:req,operationId:op,status:'approved'}:{grantId:g.id,operationId:op,event:kind};
}
export function appTools(db:Database,h:string,p:string){return identityTransaction(db,async tx=>typeList(await authenticated(tx,h,p)));}
export function roomList(db:Database,h:string,p:string,b:Body){
 only(b,['before']);const after=b.before===undefined?null:uid(b.before);
 return identityTransaction(db,async tx=>{const g=await authenticated(tx,h,p);const r=(await tx.query('SELECT room_id AS "roomId",room_no AS "roomNo",type_id AS "roomTypeId",state FROM pms_integration.room_page($1,$2,$3)',[g.tenant_id,p,after])).rows;
 await fresh(tx,g);await log(tx,g,'rooms_read');return {items:r.slice(0,50),nextBefore:r.length>50?r[49].roomId:null};});
}
export function submit(db:Database,h:string,p:string,op:string,b:Body,aiReady=false,recoveryReady=false){
 only(b,['reservationId','roomId','revision']);const order=uid(b.reservationId),room=uid(b.roomId),rev=b.revision;
 if(typeof rev!=='number'||!Number.isSafeInteger(rev)||rev<1||rev>=2147483647)throw bad();
 return identityTransaction(db,async tx=>{const g=await authenticated(tx,h,p,true);const prior=(await tx.query<Row>('SELECT * FROM pms_integration.requests WHERE grant_id=$1 AND operation_id=$2',[g.id,op])).rows[0];
 if(prior){if(prior.reservation_id!==order||prior.room_id!==room||prior.revision!==rev)throw conflict();return projection(prior);}
 if(recoveryReady)await tx.query("SELECT set_config('pms.recovery_write_version','0030',true)");
 if(aiReady)await tx.query("SELECT set_config('pms.ai_write_version','0029',true)");
 const target=await tx.query('SELECT pms_integration.assignment_target($1,$2,$3,$4,$5,$6) AS valid',[g.id,g.tenant_id,p,order,room,rev]);
 if(!target.rows[0]?.valid)throw forbidden();
 const r=(await tx.query<Row>('INSERT INTO pms_integration.requests(id,grant_id,tenant_id,property_id,operation_id,business_op,reservation_id,room_id,revision) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *',[randomUUID(),g.id,g.tenant_id,p,op,randomUUID(),order,room,rev])).rows[0];
 await log(tx,g,'requested',r.id);return projection(r);});
}
export function appResult(db:Database,h:string,p:string,id:string){return identityTransaction(db,async tx=>{
 const g=await authenticated(tx,h,p,true);const r=await getRequest(tx,g,id);await log(tx,g,'result_read',id);return projection(r);});}
export async function execute(db:Database,h:string,p:string,id:string,op:string,ready:Partial<Scope>){
 const r=await identityTransaction(db,async tx=>{const g=await authenticated(tx,h,p,true);return getRequest(tx,g,id);});
 if(r.operation_id!==op)throw conflict();if(!r.approved_by)throw new IdentityError(409,'INTEGRATION_APPROVAL_REQUIRED');
 if(r.result)return appResult(db,h,p,id);
 // The app executes. The legacy operation key retains the approving employee
 // as accountable party; the actual caller is stamped in both core records.
 // Only feature gates cross this boundary; never an employee session or role.
 const s:ApplicationScope={caller:'application',tenantId:r.tenant_id,propertyId:p,grantId:r.grant_id,approvalId:r.id,
  approvedBy:r.approved_by,credentialDigest:h,externalOperationId:op,b01Ready:ready.b01Ready,b02Ready:ready.b02Ready,
  b03Ready:ready.b03Ready,b04Ready:ready.b04Ready,b05Ready:ready.b05Ready,b06Ready:ready.b06Ready,b07Ready:ready.b07Ready,
  b08Ready:ready.b08Ready,paymentChannelsReady:ready.paymentChannelsReady,invoiceReady:ready.invoiceReady,subscriptionReady:ready.subscriptionReady,
  supportReady:ready.supportReady,integrationReady:ready.integrationReady,aiReady:ready.aiReady,recoveryReady:ready.recoveryReady};
 await assign(db,s,r.business_op,r.reservation_id,{roomId:r.room_id,revision:r.revision},true,{
  complete:async(tx,receipt)=>{const g=await authenticated(tx,h,p,true);
   if(ready.recoveryReady)await tx.query("SELECT set_config('pms.recovery_write_version','0030',true)");
   if(ready.aiReady)await tx.query("SELECT set_config('pms.ai_write_version','0029',true)");
   const updated=await tx.query('UPDATE pms_integration.requests SET result=$3::jsonb WHERE id=$1 AND grant_id=$2 AND result IS NULL',[id,g.id,JSON.stringify(receipt)]);
   if(updated.rowCount!==1)throw conflict();await log(tx,g,'executed',id,s.approvedBy);}
 });
 return appResult(db,h,p,id);
}
