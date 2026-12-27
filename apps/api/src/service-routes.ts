import type {Router,Request,Response,RequestHandler} from 'express';
import type {PoolClient} from 'pg';
import type {Database} from '../../../packages/storage/src/postgres.js';
import {withEmployeeScope} from '../../../packages/storage/src/scope.js';
import {uid,choiceVersion,ROLES,type Role} from '../../../packages/identity/src/types.js';
import {listSubscriptions,getSubscription,changeSubscription,storeSubscription} from '../../../packages/identity/src/service-subscriptions.js';

type Wrap=(fn:(req:Request,res:Response)=>Promise<void>)=>RequestHandler;
type Scope=Parameters<typeof withEmployeeScope>[1]&{propertyVersion:number};
type Access=<T>(req:Request,version:number,fn:(scope:Scope,tx:PoolClient)=>Promise<T>,roles:readonly Role[],pid?:string,wrong?:403|409)=>Promise<T>;
export function registerServiceRoutes(router:Router,identity:Database,hotel:Database,wrap:Wrap,
 body:(req:Request)=>Record<string,unknown>,selected:(req:Request)=>number,access:Access,cookie:(req:Request)=>unknown,supportReady=false,integrationReady=false,aiReady=false,recoveryReady=false){
 const root='/platform/subscriptions';
 router.get(root,wrap(async(req,res)=>{res.json(await listSubscriptions(identity,cookie(req),req.query.after===undefined?undefined:uid(req.query.after)));}));
 router.get(root+'/:t',wrap(async(req,res)=>{const v=req.query.beforeVersion;
  res.json(await getSubscription(identity,cookie(req),uid(req.params.t),v===undefined?null:choiceVersion(typeof v==='string'&&/^\d+$/.test(v)?Number(v):0)));}));
 router.post(root+'/:t/commands',wrap(async(req,res)=>{res.json(await changeSubscription(identity,cookie(req),uid(req.params.t),uid(req.get('Idempotency-Key')),body(req),supportReady,integrationReady,aiReady,recoveryReady));}));
 router.get('/properties/:p/subscription',wrap(async(req,res)=>{res.json(await access(req,selected(req),s=>storeSubscription(hotel,s),ROLES,uid(req.params.p),403));}));
}
