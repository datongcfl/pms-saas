import type {Router,Request,Response,RequestHandler} from 'express';
import type {PoolClient} from 'pg';
import type {Database} from '../../../packages/storage/src/postgres.js';
import {properties} from '../../../packages/identity/src/sessions.js';
import {choiceVersion,uid,type Role} from '../../../packages/identity/src/types.js';
import {reportError,reportRange,reportRoles,storeOperating,operatingResult,type ReportScope} from '../../../packages/storage/src/b06-reports.js';
import {channelReport,recordChannelExpected,recordChannelActual} from '../../../packages/storage/src/b06-channel.js';

type Access=<T>(req:Request,version:number,run:(scope:ReportScope&{propertyVersion:number},identity:PoolClient)=>Promise<T>,
 roles:readonly Role[],propertyId?:string,wrongPropertyStatus?:403|409)=>Promise<T>;
type Wrap=(fn:(req:Request,res:Response)=>Promise<void>)=>RequestHandler;
export function registerB06(router:Router,db:Database,wrap:Wrap,body:(req:Request)=>Record<string,unknown>,
 selected:(r:Request)=>number,access:Access){
 const root='/properties/:p/reports';
 router.get(root+'/operating',wrap(async(req,res)=>{
  res.json(await access(req,selected(req),async s=>{
   const range=reportRange(req.query),store=await storeOperating(db,s,range);
   return {...operatingResult(s.tenantId,range,'store',[store],s.activeRole==='admin'),
     propertyId:s.propertyId,selectionVersion:selected(req),authorizationVersion:s.authorizationVersion,propertyVersion:s.propertyVersion,role:s.activeRole,authorizedPropertyIds:[s.propertyId]};
  },reportRoles,uid(req.params.p),403));
 }));
 router.get('/me/reports/operating',wrap(async(req,res)=>{
  // The signed-in active role must be explicit. Enumerate the same authorized
  // admin store set as C09/C10, not all stores of a tenant or a user-supplied list.
  if(req.query.role!=='admin')throw reportError(403,'REPORT_ROLE_REQUIRED');
  res.json(await access(req,selected(req),async(s,tx)=>{
   const range=reportRange(req.query);
   const allowed=(await properties(tx,s.actorId)).filter(p=>p.tenant_id===s.tenantId&&p.roles.includes('admin'))
     .sort((a,b)=>a.property_id.localeCompare(b.property_id));
   if(!allowed.some(p=>p.property_id===s.propertyId&&p.property_version===s.propertyVersion&&p.membership_version===s.authorizationVersion))
    throw reportError(409,'STORE_SELECTION_CHANGED');
   const stores=[];
   for(const p of allowed){
    const held=await tx.query('SELECT 1 FROM pms_identity.property_access WHERE (tenant_id,property_id,user_id,version)=($1,$2,$3,$4) AND enabled FOR SHARE',
     [s.tenantId,p.property_id,s.actorId,p.property_version]);
    if(held.rowCount!==1)throw reportError(403,'SCOPE_DENIED');
    stores.push(await storeOperating(db,{...s,propertyId:p.property_id,propertyVersion:p.property_version,authorizationVersion:p.membership_version},range));
   }
   return {...operatingResult(s.tenantId,range,'group',stores,true),
    propertyId:s.propertyId,selectionVersion:selected(req),authorizationVersion:s.authorizationVersion,propertyVersion:s.propertyVersion,role:s.activeRole,authorizedPropertyIds:allowed.map(p=>p.property_id)};
  },['admin']));
 }));
 router.get(root+'/channel',wrap(async(req,res)=>{
  res.json(await access(req,selected(req),s=>channelReport(db,s,req.query,selected(req)),reportRoles,uid(req.params.p),403));
 }));
 for(const [suffix,fn] of [['expected',recordChannelExpected],['actual',recordChannelActual]] as const){
  router.post(root+'/channel/'+suffix,wrap(async(req,res)=>{
   const input=body(req),op=uid(req.get('Idempotency-Key'));
   res.json(await access(req,choiceVersion(input.selectionVersion),s=>fn(db,s,op,input),reportRoles,uid(req.params.p),403));
  }));
 }
}
