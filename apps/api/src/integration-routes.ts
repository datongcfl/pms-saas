import type {Request,Response,RequestHandler,Router} from 'express';
import type {PoolClient} from 'pg';
import type {Database} from '../../../packages/storage/src/postgres.js';
import {InventoryError} from '../../../packages/storage/src/inventory.js';
import {CommandError} from '../../../packages/storage/src/command.js';
import {PropertyScopeError,withEmployeeScope} from '../../../packages/storage/src/scope.js';
import {IdentityError,uid,choiceVersion,type Role} from '../../../packages/identity/src/types.js';
import {asStoreAdmin} from '../../../packages/identity/src/support-access.js';
import {adminChange,adminList,appResult,appTools,execute,only,roomList,submit,tokenHash} from '../../../packages/identity/src/application-access.js';
import {descriptions,disabledTools} from '../../../packages/contracts/src/integration-tools.js';
type Body=Record<string,unknown>;
type Wrap=(fn:(req:Request,res:Response)=>Promise<void>)=>RequestHandler;
type Scope=Parameters<typeof withEmployeeScope>[1]&{propertyVersion:number};
type Access=<T>(req:Request,version:number,fn:(s:Scope,tx:PoolClient)=>Promise<T>,roles:readonly Role[],pid?:string,wrong?:403|409)=>Promise<T>;
function object(x:unknown):x is Body{return x!==null&&typeof x==='object'&&!Array.isArray(x);}
export function registerIntegrationRoutes(r:Router,db:Database,wrap:Wrap,body:(r:Request)=>Body,selected:(r:Request)=>number,access:Access,ready:Partial<Scope>){
 const mg='/properties/:p/integrations',open='/open/properties/:p';
 const key=(q:Request)=>uid(q.get('Idempotency-Key')),pid=(q:Request)=>uid(q.params.p),hash=(q:Request)=>tokenHash(q.get('Authorization'));
 function admin<T>(req:Request,fn:(tx:PoolClient,s:Scope)=>Promise<T>){
  const write=req.method==='POST',b=write?body(req):req.query;
  if(b.role!=='admin')throw new IdentityError(403,'STORE_ADMIN_REQUIRED');
  return access(req,write?choiceVersion(b.selectionVersion):selected(req),s=>asStoreAdmin(db,s,tx=>fn(tx,s)),['admin'],pid(req),403);
 }
 for(const what of ['grants','approvals'] as const)r.get(mg+'/'+what,wrap(async(q,s)=>{
  only(q.query,['selectionVersion','role','before']);s.json(await admin(q,(tx,scope)=>adminList(tx,scope,what,q.query.before===undefined?null:uid(q.query.before))));
 }));
 for(const [path,kind] of [['/grants','granted'],['/grants/:id/revoke','revoked'],['/approvals/:id/approve','approved']] as const){
  r.post(mg+path,wrap(async(q,s)=>{only(q.query,[]);s.json(await admin(q,(tx,scope)=>adminChange(tx,scope,kind,kind==='granted'?null:uid(q.params.id),key(q),body(q))));}));
 }
 async function call(q:Request,name:unknown,b:Body,rpc=false){
  const h=hash(q),p=pid(q);
  if(name==='list_rooms')return roomList(db,h,p,b);
  if(name==='assign_room'){
   if(rpc&&b.phase!==undefined){only(b,['phase','approvalId']);const id=uid(b.approvalId);
    if(b.phase==='status')return appResult(db,h,p,id);
    if(b.phase==='execute')return execute(db,h,p,id,key(q),ready);
    throw new IdentityError(422,'INVALID_INTEGRATION_INPUT');}
   return submit(db,h,p,key(q),b,ready.aiReady,ready.recoveryReady);
  }
  await appTools(db,h,p);
  if(typeof name==='string'&&Object.hasOwn(disabledTools,name))throw new IdentityError(403,'INTEGRATION_TOOL_DISABLED');
  throw new IdentityError(404,'INTEGRATION_TOOL_UNKNOWN');
 }
 r.post(open+'/tools/:name',wrap(async(q,s)=>{only(q.query,[]);s.json(await call(q,q.params.name,body(q)));}));
 r.get(open+'/approvals/:id',wrap(async(q,s)=>{only(q.query,[]);s.json(await appResult(db,hash(q),pid(q),uid(q.params.id)));}));
 r.post(open+'/approvals/:id/execute',wrap(async(q,s)=>{only(q.query,[]);only(body(q),[]);s.json(await execute(db,hash(q),pid(q),uid(q.params.id),key(q),ready));}));
 r.post(open+'/mcp',wrap(async(q,s)=>{
  only(q.query,[]);const b=body(q),names=await appTools(db,hash(q),pid(q));
  const id=typeof b.id==='string'||(typeof b.id==='number'&&Number.isSafeInteger(b.id))?b.id:null;
  const fail=(code:number,message:string)=>s.json({jsonrpc:'2.0',id,error:{code,message}});
  if(b.jsonrpc!=='2.0'||typeof b.method!=='string'){fail(-32600,'Invalid Request');return;}
  if(b.method==='notifications/initialized'&&b.id===undefined){s.status(202).end();return;}
  if(id===null){fail(-32600,'Invalid Request');return;}
  const params=b.params??{};
  if(!object(params)){fail(-32602,'Invalid params');return;}
  const result=(value:unknown)=>s.json({jsonrpc:'2.0',id,result:value});
  if(b.method==='initialize'){
   if(typeof params.protocolVersion!=='string'||!object(params.capabilities)||!object(params.clientInfo)){fail(-32602,'Invalid params');return;}
   result({protocolVersion:'2025-03-26',capabilities:{tools:{}},serverInfo:{name:'pms-s03-local',version:'1'}});return;}
  if(b.method==='ping'){result({});return;}
  if(b.method==='tools/list'){result({tools:names.map(n=>descriptions[n as keyof typeof descriptions])});return;}
  if(b.method==='tools/call'){
   const args=params.arguments??{};if(!object(args)||typeof params.name!=='string'){fail(-32602,'Invalid params');return;}
   try{const output=await call(q,params.name,args,true); result({content:[{type:'text',text:JSON.stringify(output)}]});}
   catch(e){if(e&&typeof e==='object'&&'code' in e&&(e.code==='P7530'||e.code==='P7507')){result({isError:true,content:[{type:'text',text:e.code==='P7530'?'STORE_MAINTENANCE_ACTIVE':'DATABASE_WRITE_VERSION_MISMATCH'}]});return;}if(e instanceof IdentityError||e instanceof InventoryError||e instanceof CommandError||e instanceof PropertyScopeError){result({isError:true,content:[{type:'text',text:e.code}]});return;}throw e;}return;
  }
  fail(-32601,'Method not found');
 }));
}
