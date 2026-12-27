import type {Request,Response,RequestHandler,Router} from 'express';
import type {PoolClient} from 'pg';
import type {Database} from '../../../packages/storage/src/postgres.js';
import {withEmployeeScope} from '../../../packages/storage/src/scope.js';
import {IdentityError,uid,choiceVersion,type Role} from '../../../packages/identity/src/types.js';
type Wrap=(fn:(req:Request,res:Response)=>Promise<void>)=>RequestHandler;
type Scope=Parameters<typeof withEmployeeScope>[1]&{propertyVersion:number};
type Access=<T>(req:Request,version:number,fn:(s:Scope,tx:PoolClient)=>Promise<T>,roles:readonly Role[],pid?:string,wrong?:403|409)=>Promise<T>;
type Body=Record<string,unknown>;
const base='/properties/:p/recovery';
function only(b:Body,keys:string[]){if(Object.keys(b).some(k=>!keys.includes(k)))throw new IdentityError(422,'S05_INVALID');}
function digest(v:unknown){if(typeof v!=='string'||!/^[0-9a-f]{64}$/.test(v))throw new IdentityError(422,'S05_INVALID');return v;}
function kind(v:unknown){if(v!=='backup'&&v!=='exit')throw new IdentityError(422,'S05_INVALID');return v;}
const safeErrors=new Map<string,number>([['S05_SCOPE_DENIED',403],['S05_ARCHIVE_NOT_FOUND',404],['S05_INVALID',422],['S05_OPERATION_CONFLICT',409],['S05_ARCHIVE_LIMIT',409],['S05_ATTACHMENT_INTEGRITY',409],['S05_ARCHIVE_INTEGRITY',409],['S05_ARCHIVE_STALE',409],['S05_EXIT_NOT_READY',409],['S05_GRANT_CHANGED',409],['S05_GRANT_TARGET_INVALID',422]]);
function safe(error:unknown):never {
 if(error instanceof IdentityError)throw error;
 if(typeof error==='object'&&error!==null&&'message' in error&&typeof error.message==='string'&&safeErrors.has(error.message))throw new IdentityError(safeErrors.get(error.message)!,error.message);
 if(typeof error==='object'&&error!==null&&'code' in error&&['40001','23505'].includes(String(error.code)))throw new IdentityError(409,'S05_RETRY_ORIGINAL');
 throw error;
}
export function registerRecoveryRoutes(router:Router,db:Database,wrap:Wrap,body:(r:Request)=>Body,selected:(r:Request)=>number,access:Access){
 function scoped<T>(req:Request,fn:(tx:PoolClient,s:Scope)=>Promise<T>,adminOnly=false){
  const write=req.method==='POST',b=write?body(req):req.query;
  if(b.role!=='admin'&&(adminOnly||b.role!=='manager'))throw new IdentityError(403,'STORE_ADMIN_REQUIRED');
  return access(req,write?choiceVersion(b.selectionVersion):selected(req),s=>withEmployeeScope(db,s,async(tx,roles)=>{
   if(!s.activeRole||!roles.includes(s.activeRole)||s.activeRole!==b.role)throw new IdentityError(403,'STORE_ADMIN_REQUIRED');
   await tx.query("SELECT set_config('pms.active_role',$1,true),set_config('pms.recovery_write_version','0030',true)",[s.activeRole]);
   if(!(await tx.query('SELECT pms_recovery.allowed($1,$2) AS allowed',[s.tenantId,s.propertyId])).rows[0].allowed)throw new IdentityError(403,'S05_SCOPE_DENIED');
   return fn(tx,s);
  },true),adminOnly?['admin']:['admin','manager'],uid(req.params.p),403);
 }
 router.get(base+'/status',wrap(async(q,r)=>{
  only(q.query,['role','selectionVersion']);
  r.json(await scoped(q,async(tx,s)=>{
   const args=[s.tenantId,s.propertyId];
   const a=await tx.query(`SELECT id AS "archiveId",kind,created_at AS "createdAt",sha256,table_counts AS "tableCounts",attachment_count AS "attachmentCount",verified_at IS NOT NULL AS verified,exported_at IS NOT NULL AS exported FROM pms_recovery.archives WHERE tenant_id=$1 AND property_id=$2 ORDER BY created_at DESC,id DESC LIMIT 50`,args);
   const e=await tx.query('SELECT archive_id FROM pms_recovery.exit_intents WHERE tenant_id=$1 AND property_id=$2',args);
   const v=(await tx.query('SELECT pms_recovery.grant_version($1,$2) AS version',args)).rows[0].version;
   return {authorizationVersion:v,backups:a.rows,exitState:e.rowCount?'retention_pending':'none'};
  }));
 }));
 async function operation(q:Request, action:'create'|'verify'|'confirm',archive:string|null,k:string|null,sha:string|null){
  const op=uid(q.get('Idempotency-Key')),b=body(q);
  const v=b.authorizationVersion??(b.role==='admin'?0:null);
  if(typeof v!=='number'||!Number.isSafeInteger(v)||v<0||v>=2147483647)throw new IdentityError(422,'S05_INVALID');
  try{return await scoped(q,async(tx,s)=>(await tx.query('SELECT pms_recovery.perform($1,$2,$3,$4,$5,$6,$7,$8,$9) AS result',[s.tenantId,s.propertyId,s.actorId,op,action,archive,k,sha,v])).rows[0].result);}
  catch(error){safe(error);}
 }
 const common=['role','selectionVersion'];
 router.get(base+'/grants',wrap(async(q,r)=>{
  only(q.query,common);
  r.json(await scoped(q,async(tx,s)=>({items:(await tx.query('SELECT pms_recovery.grant_list($1,$2) AS items',[s.tenantId,s.propertyId])).rows[0].items}),true));
 }));
 router.post(base+'/grants',wrap(async(q,r)=>{
  only(q.query,[]);const b=body(q);only(b,[...common,'userId','enabled','expectedVersion']);
  if(typeof b.enabled!=='boolean'||typeof b.expectedVersion!=='number'||!Number.isSafeInteger(b.expectedVersion)||b.expectedVersion<0||b.expectedVersion>=2147483647)throw new IdentityError(422,'S05_INVALID');
  try{r.json(await scoped(q,async(tx,s)=>(await tx.query('SELECT pms_recovery.set_grant($1,$2,$3,$4,$5,$6,$7) AS result',[s.tenantId,s.propertyId,s.actorId,uid(q.get('Idempotency-Key')),uid(b.userId),b.enabled,b.expectedVersion])).rows[0].result,true));}catch(error){safe(error);}
 }));

 router.post(base+'/backups',wrap(async(q,r)=>{only(q.query,[]);const b=body(q);only(b,[...common,'authorizationVersion','kind']);r.json(await operation(q,'create',null,kind(b.kind),null));}));
 router.post(base+'/backups/:id/verify',wrap(async(q,r)=>{only(q.query,[]);const b=body(q);only(b,[...common,'authorizationVersion','sha256']);r.json(await operation(q,'verify',uid(q.params.id),null,digest(b.sha256)));}));
 router.post(base+'/exit/confirm',wrap(async(q,r)=>{only(q.query,[]);const b=body(q);only(b,[...common,'authorizationVersion','archiveId','sha256']);r.json(await operation(q,'confirm',uid(b.archiveId),null,digest(b.sha256)));}));
}
