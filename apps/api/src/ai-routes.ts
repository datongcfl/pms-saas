import type {Request,Response,RequestHandler,Router} from 'express';
import type {PoolClient} from 'pg';
import type {Database} from '../../../packages/storage/src/postgres.js';
import {withEmployeeScope} from '../../../packages/storage/src/scope.js';
import {asStoreAdmin} from '../../../packages/identity/src/support-access.js';
import {IdentityError,uid,choiceVersion,type Role} from '../../../packages/identity/src/types.js';
import {only,readConfig,saveConfig,usage,askInput,sessionScope,reserve,finish,simulate,simulatorPort} from '../../../packages/identity/src/model-governance.js';
type Wrap=(fn:(req:Request,res:Response)=>Promise<void>)=>RequestHandler;
type Scope=Parameters<typeof withEmployeeScope>[1]&{propertyVersion:number};
type Access=<T>(req:Request,version:number,fn:(s:Scope,tx:PoolClient)=>Promise<T>,roles:readonly Role[],pid?:string,wrong?:403|409)=>Promise<T>;
type Body=Record<string,unknown>;
export function registerAIRoutes(router:Router,db:Database,wrap:Wrap,body:(r:Request)=>Body,selected:(r:Request)=>number,access:Access,cookie:(r:Request)=>unknown){
 const root='/properties/:p/ai',port=simulatorPort(),useRoles=['admin','frontdesk','manager'] as const;
 function admin<T>(req:Request,fn:(tx:PoolClient,s:Scope)=>Promise<T>){
  const write=req.method==='POST',b=write?body(req):req.query;
  if(b.role!=='admin')throw new IdentityError(403,'STORE_ADMIN_REQUIRED');
  return access(req,write?choiceVersion(b.selectionVersion):selected(req),s=>asStoreAdmin(db,s,async tx=>{if(s.recoveryReady)await tx.query("SELECT set_config('pms.recovery_write_version','0030',true)");return fn(tx,s);}),['admin'],uid(req.params.p),403);
 }
 function permitted<T>(req:Request,fn:(tx:PoolClient,s:Scope)=>Promise<T>){
  const write=req.method==='POST',b=write?body(req):req.query;
  if(!useRoles.includes(b.role as typeof useRoles[number]))throw new IdentityError(403,'AI_SCOPE_DENIED');
  return access(req,write?choiceVersion(b.selectionVersion):selected(req),s=>withEmployeeScope(db,s,async(tx,roles)=>{
   if(!s.activeRole||!useRoles.includes(s.activeRole as typeof useRoles[number])||!roles.includes(s.activeRole))throw new IdentityError(403,'AI_SCOPE_DENIED');
   await tx.query("SELECT set_config('pms.active_role',$1,true)",[s.activeRole]);
   if(s.recoveryReady)await tx.query("SELECT set_config('pms.recovery_write_version','0030',true)");
   return fn(tx,s);
  }),useRoles,uid(req.params.p),403);
 }
 router.get(root+'/status',wrap(async(q,r)=>{
  only(q.query,['role','selectionVersion']);
  r.json(await permitted(q,async(tx,s)=>{
   const cfg=await readConfig(tx,s,port),u=await usage(tx,s);
   return {enabled:cfg.enabled,configured:cfg.configured,available:cfg.enabled&&cfg.configured?Math.max(0,u.limit-u.attempted):0,version:cfg.version};
  }));
 }));
 router.get(root+'/config',wrap(async(q,r)=>{only(q.query,['role','selectionVersion']);r.json(await admin(q,(tx,s)=>readConfig(tx,s,port)));}));
 router.post(root+'/config',wrap(async(q,r)=>{only(q.query,[]);r.json(await admin(q,(tx,s)=>saveConfig(tx,s,uid(q.get('Idempotency-Key')),body(q),port)));}));
 router.get(root+'/usage',wrap(async(q,r)=>{only(q.query,['role','selectionVersion']);r.json(await admin(q,(tx,s)=>usage(tx,s)));}));
 router.post(root+'/ask',wrap(async(q,r)=>{
  only(q.query,[]);const b=body(q),request=askInput(b),id=uid(q.get('Idempotency-Key')),session=sessionScope(cookie(q)),v=choiceVersion(b.selectionVersion);
  const admitted=await permitted(q,(tx,s)=>reserve(tx,s,session,v,id,request,port));
  if('response' in admitted){r.json(admitted.response);return;}
  if(port===null)throw new IdentityError(409,'AI_MODEL_NOT_CONFIGURED');
  // No session/store locks or database connection held during model wait.
  const reserved=admitted.reservation;
  const result=await simulate(port,reserved);
  // Renew the chosen role/session and scope; a late result is not emitted
  // into a different location, session or selected role.
  r.json(await permitted(q,(tx,s)=>finish(tx,s,session,v,id,reserved.version,result)));
 }));
}
