import {randomUUID} from 'node:crypto';
import type {PoolClient} from 'pg';
import type {Database} from '../../storage/src/postgres.js';
import {withEmployeeScope} from '../../storage/src/scope.js';
import {session} from './sessions.js';
import {identityTransaction} from './transaction.js';
import {IdentityError,uid} from './types.js';

type Scope=Parameters<typeof withEmployeeScope>[1];
type Body=Record<string,unknown>;
const action='read_service_diagnostics',purpose='catalog_diagnosis';
const invalid=()=>new IdentityError(422,'INVALID_SUPPORT_INPUT');
const denied=()=>new IdentityError(403,'SUPPORT_ACCESS_DENIED');
const denyRole=()=>new IdentityError(403,'STORE_ADMIN_REQUIRED');
const conflict=()=>new IdentityError(409,'OPERATION_CONFLICT');
export function only(b:Body,allowed:string[]){if(Object.keys(b).some(k=>!allowed.includes(k)))throw invalid();}
export function cursor(v:unknown){
 if(v===undefined)return null;
 if(typeof v!=='string'||! /^[1-9]\d{0,18}$/.test(v)||BigInt(v)>9223372036854775807n)throw invalid();
 return v;
}
function expiry(v:unknown){
 if(typeof v!=='string'||! /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(v)||!Number.isFinite(Date.parse(v))||new Date(v).toISOString()!==v)throw invalid();
 return v;
}
const timeState="CASE WHEN revoked_at IS NOT NULL THEN 'revoked' WHEN expires_at<=clock_timestamp() THEN 'expired' ELSE 'active' END";
const grantProjection=`id AS "grantId",tenant_id AS "tenantId",property_id AS "propertyId",agent_id AS "operatorId",
 display_name AS "displayName",purpose,ARRAY[action] AS actions,expires_at AS "expiresAt",created_at AS "createdAt",${timeState} AS status`;
function page(rows:(Record<string,unknown>&{seq:string})[]){
 const slice=rows.slice(0,50);
 return {items:slice.map(({seq,...item})=>item),nextBefore:rows.length>50?slice[49].seq:null};
}
export function asStoreAdmin<T>(db:Database,s:Scope,fn:(tx:PoolClient)=>Promise<T>){
 if(s.activeRole!=='admin')throw denyRole();
 return withEmployeeScope(db,s,async(tx,roles)=>{
  if(!roles.includes('admin'))throw denyRole();
  await tx.query("SELECT set_config('pms.active_role','admin',true)");
  return fn(tx);
 });
}
export async function lookupOperator(tx:PoolClient,operatorId:string){
 const r=(await tx.query<{name:string|null}>('SELECT pms_support.agent_name($1) AS name',[operatorId])).rows[0];
 if(!r?.name)throw new IdentityError(404,'SUPPORT_OPERATOR_NOT_FOUND');
 return {operatorId,displayName:r.name};
}
const lock=async(tx:PoolClient,key:string)=>{await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('s02/'||$1,0))",[key]);};
export async function storeGrants(tx:PoolClient,s:Scope,before:string|null){
 return page((await tx.query(`SELECT seq::text,${grantProjection} FROM pms_support.grants WHERE tenant_id=$1 AND property_id=$2 AND ($3::bigint IS NULL OR seq<$3) ORDER BY grants.seq DESC LIMIT 51`,[s.tenantId,s.propertyId,before])).rows);
}
export async function storeAudit(tx:PoolClient,s:Scope,before:string|null){
 return page((await tx.query(`SELECT id::text AS seq,id::text AS id,grant_id AS "grantId",tenant_id AS "tenantId",property_id AS "propertyId",actor_id AS "actorId",event,action,created_at AS "createdAt",operation_id AS "operationId" FROM pms_support.audit WHERE tenant_id=$1 AND property_id=$2 AND ($3::bigint IS NULL OR id<$3) ORDER BY audit.id DESC LIMIT 51`,[s.tenantId,s.propertyId,before])).rows);
}
export async function storeCommand(tx:PoolClient,s:Scope,operationId:string,grantId:string|null,b:Body){
 const common=['role','selectionVersion'],event=grantId?'revoked':'granted';
 only(b,grantId?common:[...common,'operatorId','purpose','expiresAt','actions']);
 let normalized:Record<string,string|string[]>={event};
 if(grantId)normalized.grantId=grantId;
 else{
  if(b.purpose!==purpose||!Array.isArray(b.actions)||b.actions.length!==1||b.actions[0]!==action)throw invalid();
  normalized={event,operatorId:uid(b.operatorId),purpose,actions:[action],expiresAt:expiry(b.expiresAt)};
 }
 const {tenantId,propertyId,actorId}=s,encoded=JSON.stringify(normalized);
 // Serialize all support commands & reads in one store, including different sessions/instances.
 // No hotel-side finance/day/availability locks are acquired.
 await lock(tx,tenantId+'/'+propertyId);
 const prior=(await tx.query(`SELECT grant_id AS "grantId",actor_id=$4 AND command_input=$5::jsonb AS same FROM pms_support.audit
 WHERE tenant_id=$1 AND property_id=$2 AND operation_id=$3`,[tenantId,propertyId,operationId,actorId,encoded])).rows[0];
 if(prior){if(!prior.same)throw conflict();return {grantId:prior.grantId,operationId,tenantId,propertyId,event};}
 if(s.recoveryReady) await tx.query("SELECT set_config('pms.recovery_write_version','0030',true)");
 if(s.aiReady) await tx.query("SELECT set_config('pms.ai_write_version','0029',true)");
 if(s.integrationReady) await tx.query("SELECT set_config('pms.integration_write_version','0028',true)");
 const gid=grantId??randomUUID();
 if(!grantId){
  const op=await lookupOperator(tx,normalized.operatorId as string);
  // Recompute expiry with the DATABASE clock AFTER taking the property lock (and after replay).
  const inserted=await tx.query(`INSERT INTO pms_support.grants(id,tenant_id,property_id,agent_id,display_name,purpose,action,created_at,expires_at)
   SELECT $1,$2,$3,$4,$5,$6,$7,ts,$8 FROM (SELECT clock_timestamp() ts) c WHERE $8::timestamptz>ts`,[gid,tenantId,propertyId,op.operatorId,op.displayName,purpose,action,normalized.expiresAt]);
  if(inserted.rowCount!==1)throw invalid();
 }else{
  const existing=(await tx.query(`SELECT revoked_at FROM pms_support.grants WHERE id=$1 AND tenant_id=$2 AND property_id=$3`,[gid,tenantId,propertyId])).rows[0];
  if(!existing)throw new IdentityError(404,'SUPPORT_GRANT_NOT_FOUND');
  if(existing.revoked_at!==null)throw new IdentityError(409,'SUPPORT_ALREADY_REVOKED');
  await tx.query('UPDATE pms_support.grants SET revoked_at=clock_timestamp() WHERE id=$1 AND tenant_id=$2 AND property_id=$3',[gid,tenantId,propertyId]);
 }
 await tx.query('INSERT INTO pms_support.audit(tenant_id,property_id,grant_id,actor_id,event,operation_id,command_input) VALUES($1,$2,$3,$4,$5,$6,$7::jsonb)',[tenantId,propertyId,gid,actorId,event,operationId,encoded]);
 return {grantId:gid,operationId,tenantId,propertyId,event};
}
async function asSupport<T>(db:Database,token:unknown,fn:(tx:PoolClient,actorId:string)=>Promise<T>){
 return identityTransaction(db,async tx=>{
  const s=await session(tx,token,'share');
  if(s.tenant_id||s.property_id||!(await tx.query('SELECT FROM pms_support.agents WHERE user_id=$1',[s.user_id])).rowCount)throw denied();
  await tx.query("SELECT set_config('pms.support_actor',$1,true)",[s.user_id]);
  return fn(tx,s.user_id);
 });
}
export function supportStatus(db:Database,token:unknown,t:string){
 return asSupport(db,token,async tx=>{
  const r=(await tx.query('SELECT pms_support.service_status($1) AS status',[t])).rows[0];
  if(!r?.status)throw new IdentityError(404,'SUPPORT_SERVICE_NOT_FOUND');return {status:r.status};
 });
}
export function supportGrants(db:Database,token:unknown,before:string|null){
 return asSupport(db,token,async(tx,who)=>page((await tx.query(`SELECT seq::text,${grantProjection} FROM pms_support.grants
 WHERE agent_id=$1 AND revoked_at IS NULL AND expires_at>clock_timestamp() AND ($2::bigint IS NULL OR seq<$2) ORDER BY grants.seq DESC LIMIT 51`,[who,before])).rows));
}
export async function supportRead(db:Database,token:unknown,gid:string,b:Body){
 only(b,['tenantId','propertyId','action']);
 if(b.action!==action)throw invalid();
 const tenantId=uid(b.tenantId),propertyId=uid(b.propertyId);
 const result=await asSupport(db,token,async(tx,actorId)=>{
  await lock(tx,tenantId+'/'+propertyId);
  const known=(await tx.query(`SELECT 1 FROM pms_support.grants WHERE id=$1 AND tenant_id=$2 AND property_id=$3 AND agent_id=$4`,[gid,tenantId,propertyId,actorId])).rowCount;
  // A guessed id/tenant is not a verifiable customer event; never inject an audit row into someone else's book.
  if(!known)return null;
  const value=(await tx.query('SELECT pms_support.room_count($1,$2,$3) AS n',[gid,tenantId,propertyId])).rows[0].n;
  const current=value!==null&&(await tx.query(`SELECT 1 FROM pms_support.grants WHERE id=$1 AND revoked_at IS NULL AND expires_at>clock_timestamp()`,[gid])).rowCount===1;
  await tx.query('INSERT INTO pms_support.audit(tenant_id,property_id,grant_id,actor_id,event,action) VALUES($1,$2,$3,$4,$5,$6)',[tenantId,propertyId,gid,actorId,current?'read':'read_denied',action]);
  if(!current)return null;
  const roomCount=Number(value);if(!Number.isSafeInteger(roomCount)||roomCount<0)throw new IdentityError(503,'DIAGNOSTIC_UNAVAILABLE');
  return {grantId:gid,tenantId,propertyId,action,diagnostics:{roomCount}};
 });
 // No data leaves the transaction until audit INSERT and COMMIT succeed. A known denial commits its audit.
 if(result===null)throw denied();return result;
}
