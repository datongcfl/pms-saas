import type {Request,Response,RequestHandler,Router} from 'express';
import type {PoolClient} from 'pg';
import type {Database} from '../../../packages/storage/src/postgres.js';
import {withEmployeeScope} from '../../../packages/storage/src/scope.js';
import {IdentityError,uid,choiceVersion,type Role} from '../../../packages/identity/src/types.js';
type Scope=Parameters<typeof withEmployeeScope>[1]&{propertyVersion:number};
type Access=<T>(req:Request,version:number,fn:(s:Scope,tx:PoolClient)=>Promise<T>,roles:readonly Role[],pid?:string,wrong?:403|409)=>Promise<T>;
type Wrap=(fn:(req:Request,res:Response)=>Promise<void>)=>RequestHandler;
const roles=['admin','manager','frontdesk','housekeeping'] as const;
const invalid=()=>new IdentityError(422,'INVALID_MAINTENANCE_INPUT');
export function registerMaintenance(router:Router,db:Database,wrap:Wrap,body:(r:Request)=>Record<string,unknown>,selected:(r:Request)=>number,access:Access){
 const path='/properties/:p/store-maintenance';
 router.get(path,wrap(async(q,r)=>{
  if(Object.keys(q.query).some(k=>!['role','selectionVersion'].includes(k)))throw invalid();
  if(!roles.includes(q.query.role as Role))throw new IdentityError(403,'STORE_ROLE_REQUIRED');
  r.json(await access(q,selected(q),s=>withEmployeeScope(db,s,async(tx)=>{
   await tx.query("SELECT set_config('pms.active_role',$1,true)",[s.activeRole]);
   return (await tx.query('SELECT pms_maintenance.status($1,$2) result',[s.tenantId,s.propertyId])).rows[0].result;
  }),roles,uid(q.params.p),403));
 }));
 router.post(path,wrap(async(q,r)=>{
  const b=body(q);
  if(b.role!=='admin')throw new IdentityError(403,'STORE_ADMIN_REQUIRED');
  if(Object.keys(b).some(k=>!['role','selectionVersion','enabled','expectedVersion','confirmed'].includes(k))||
     Object.keys(q.query).length!==0||typeof b.enabled!=='boolean'||b.confirmed!==true||
     typeof b.expectedVersion!=='number'||!Number.isSafeInteger(b.expectedVersion)||b.expectedVersion<0||b.expectedVersion>=2147483647)throw invalid();
  const op=uid(q.get('Idempotency-Key'));
  r.json(await access(q,choiceVersion(b.selectionVersion),s=>withEmployeeScope(db,s,async(tx)=>{
   await tx.query("SELECT set_config('pms.active_role','admin',true)");
   return (await tx.query('SELECT pms_maintenance.change($1,$2,$3,$4,$5,$6) result',
      [s.tenantId,s.propertyId,s.actorId,op,b.enabled,b.expectedVersion])).rows[0].result;
  }),['admin'],uid(q.params.p),403));
 }));
}
