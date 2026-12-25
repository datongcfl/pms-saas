import type {Request,Response,RequestHandler,Router} from 'express';
import type {PoolClient} from 'pg';
import type {Database} from '../../../packages/storage/src/postgres.js';
import type {withEmployeeScope} from '../../../packages/storage/src/scope.js';
import {choiceVersion,uid,type Role} from '../../../packages/identity/src/types.js';
import {tokenDigest} from '../../../packages/identity/src/secrets.js';
import {InventoryError} from '../../../packages/storage/src/inventory.js';
import {approvalPreview,approvalRoles,createApproval,decideApproval,listApprovals,parseAction,type Principal} from '../../../packages/storage/src/b07-approvals.js';
export {approvalRoles};

type Scope=Parameters<typeof withEmployeeScope>[1]&{propertyVersion:number};
type Access=<T>(req:Request,v:number,run:(s:Scope,identity:PoolClient)=>Promise<T>,roles:readonly Role[],propertyId:string,wrong?:403|409)=>Promise<T>;
type Wrap=(fn:(req:Request,res:Response)=>Promise<void>)=>RequestHandler;
function liveApplicant(tx:PoolClient,s:Scope){return async(p:Principal)=>{
 // The non-secret session binding disambiguates two browsers logged in as
 // the same employee. The selected store, epoch and grant must still be the
 // exact ones under which the preview was requested. Do not persist cookies.
 try {
  const valid=await tx.query(`SELECT 1 FROM pms_identity.sessions ss
  JOIN pms_identity.credentials c ON c.user_id=ss.user_id AND c.credential_version=ss.credential_version
  JOIN pms_app.users u ON u.id=ss.user_id AND u.enabled
  JOIN pms_app.tenant_memberships m ON (m.tenant_id,m.user_id)=(ss.tenant_id,ss.user_id) AND m.enabled AND m.authorization_version=ss.membership_version
  JOIN pms_identity.property_access a ON (a.tenant_id,a.property_id,a.user_id)=(ss.tenant_id,ss.property_id,ss.user_id)
    AND a.enabled AND a.version=ss.property_version
  JOIN pms_app.property_roles r ON (r.tenant_id,r.property_id,r.user_id)=(a.tenant_id,a.property_id,a.user_id) AND r.role=$8
  WHERE (ss.binding_id,ss.user_id,ss.tenant_id,ss.property_id,ss.selection_version,ss.membership_version,ss.property_version)=($1,$2,$3,$4,$5,$6,$7)
    AND ss.expires_at>clock_timestamp() FOR SHARE OF a,ss,c NOWAIT`,[p.sessionId,p.actorId,s.tenantId,s.propertyId,p.selectionVersion,p.membershipVersion,p.grantVersion,p.role]);
  if(!valid.rowCount)throw new InventoryError(409,'APPROVAL_REQUESTER_STALE');
 }catch(e){if((e as {code?:string}).code==='55P03')throw new InventoryError(409,'APPROVAL_REQUESTER_BUSY');throw e;}
};}
export function registerApprovalRoutes(router:Router,db:Database,wrap:Wrap,body:(r:Request)=>Record<string,unknown>,selected:(r:Request)=>number,access:Access,cookie:(r:Request)=>string|undefined){
 const base='/properties/:p/approvals', roles=approvalRoles['approval.request'];
 const binding=async(tx:PoolClient,req:Request,v:number)=>{
  const {rows:[r]}=await tx.query('SELECT binding_id AS id FROM pms_identity.sessions WHERE token_digest=$1',[tokenDigest(cookie(req))]);
  if(!r)throw new InventoryError(403,'APPROVAL_SESSION_REQUIRED');return {sessionId:r.id as string,selectionVersion:v};
 };
 router.get(base,wrap(async(req,res)=>{res.json(await access(req,selected(req),s=>listApprovals(db,s,req.query.cursor),roles,uid(req.params.p),403));}));
 router.get(base+'/preview',wrap(async(req,res)=>{const v=selected(req);res.json(await access(req,v,async(s,tx)=>
  approvalPreview(db,s,await binding(tx,req,v),parseAction(req.query,true)),roles,uid(req.params.p),403));}));
 router.post(base,wrap(async(req,res)=>{const b=body(req),v=choiceVersion(b.selectionVersion);res.json(await access(req,v,async(s,tx)=>
  createApproval(db,s,uid(req.get('Idempotency-Key')),await binding(tx,req,v),b),roles,uid(req.params.p),403));}));
 for(const decision of ['approve','reject'] as const)router.post(base+'/:id/'+decision,wrap(async(req,res)=>{const b=body(req);
  res.json(await access(req,choiceVersion(b.selectionVersion),(s,tx)=>decideApproval(db,s,uid(req.get('Idempotency-Key')),uid(req.params.id),decision,b,liveApplicant(tx,s)),approvalRoles['approval.approve'],uid(req.params.p),403));
 }));
}
