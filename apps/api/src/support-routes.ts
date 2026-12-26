import type {Request,Response,RequestHandler,Router} from 'express';
import type {PoolClient} from 'pg';
import type {Database} from '../../../packages/storage/src/postgres.js';
import {withEmployeeScope} from '../../../packages/storage/src/scope.js';
import {IdentityError,uid,choiceVersion,type Role} from '../../../packages/identity/src/types.js';
import {asStoreAdmin,cursor,only,lookupOperator,storeAudit,storeGrants,storeCommand,supportRead,supportGrants,supportStatus} from '../../../packages/identity/src/support-access.js';

type Wrap=(fn:(req:Request,res:Response)=>Promise<void>)=>RequestHandler;
type Scope=Parameters<typeof withEmployeeScope>[1]&{propertyVersion:number};
type Access=<T>(req:Request,version:number,fn:(s:Scope,tx:PoolClient)=>Promise<T>,roles:readonly Role[],pid?:string,wrong?:403|409)=>Promise<T>;
export function registerSupportRoutes(router:Router,identity:Database,hotel:Database,wrap:Wrap,body:(r:Request)=>Record<string,unknown>,selected:(r:Request)=>number,access:Access,cookie:(r:Request)=>unknown){
 const store='/properties/:p/support',platform='/platform/support';
 function admin<T>(req:Request,fn:(db:PoolClient,s:Scope)=>Promise<T>){
  const write=req.method==='POST',b=write?body(req):req.query;
  if(b.role!=='admin')throw new IdentityError(403,'STORE_ADMIN_REQUIRED');
  return access(req,write?choiceVersion(b.selectionVersion):selected(req),s=>asStoreAdmin(hotel,s,tx=>fn(tx,s)),['admin'],uid(req.params.p),403);
 }
 router.get(store+'/operators/:o',wrap(async(req,res)=>{
  only(req.query,['selectionVersion','role']);
  res.json(await admin(req,tx=>lookupOperator(tx,uid(req.params.o))));
 }));
 router.get(store+'/grants',wrap(async(req,res)=>{
  only(req.query,['selectionVersion','role','before']);
  res.json(await admin(req,(tx,s)=>storeGrants(tx,s,cursor(req.query.before))));
 }));
 router.get(store+'/audit',wrap(async(req,res)=>{
  only(req.query,['selectionVersion','role','before']);
  res.json(await admin(req,(tx,s)=>storeAudit(tx,s,cursor(req.query.before))));
 }));
 router.post(store+'/grants',wrap(async(req,res)=>{
  res.json(await admin(req,(tx,s)=>storeCommand(tx,s,uid(req.get('Idempotency-Key')),null,body(req))));
 }));
 router.post(store+'/grants/:g/revoke',wrap(async(req,res)=>{
  res.json(await admin(req,(tx,s)=>storeCommand(tx,s,uid(req.get('Idempotency-Key')),uid(req.params.g),body(req))));
 }));
 router.get(platform+'/status/:t',wrap(async(req,res)=>{
  only(req.query,[]);res.json(await supportStatus(identity,cookie(req),uid(req.params.t)));
 }));
 router.get(platform+'/grants',wrap(async(req,res)=>{
  only(req.query,['before']);res.json(await supportGrants(identity,cookie(req),cursor(req.query.before)));
 }));
 router.post(platform+'/grants/:g/read',wrap(async(req,res)=>{
  only(req.query,[]);res.json(await supportRead(identity,cookie(req),uid(req.params.g),body(req)));
 }));
}
