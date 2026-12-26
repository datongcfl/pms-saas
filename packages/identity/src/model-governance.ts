import type {PoolClient} from 'pg';
import {createHash} from 'node:crypto';
import {request as localRequest,Agent} from 'node:http';
import {IdentityError,uid} from './types.js';
import type {withEmployeeScope} from '../../storage/src/scope.js';

type Scope=Parameters<typeof withEmployeeScope>[1];
type Body=Record<string,unknown>;
const invalid=()=>new IdentityError(422,'INVALID_AI_INPUT');
const changed=()=>new IdentityError(409,'AI_CONFIG_CHANGED');
const denied=()=>new IdentityError(403,'AI_SCOPE_DENIED');
export const actions={room_status:'room_status_help',shift_guidance:'shift_help',night_audit_guidance:'night_audit_help'} as const;
type Action=keyof typeof actions;type Answer=typeof actions[Action];
type Context={action:Action,answerCode:Answer};
type Input={action:Action,context:string|null,note:string};
type Result={status:'ok'|'timeout'|'unavailable'|'invalid_response',answerCode?:Answer};
type Settings={enabled:boolean,endpoint_id:string|null,daily_limit:number,version:number};
type Reservation={id:string,version:number,request:Input,history:Context|null};
type Row={request_id:string,actor_id:string,session_scope:string,role:string,selection_version:number,config_version:number,action:Action,context_id:string|null,note_code:string,state:string,answer_code:Answer|null,elapsed:boolean};
export function only(b:Body,fields:string[]){if(Object.keys(b).some(k=>!fields.includes(k)))throw invalid();}
export function simulatorPort():number|null{
 const x=process.env.PMS_S04_SIMULATOR_PORT;
 return typeof x==='string'&&/^[1-9][0-9]{3,4}$/.test(x)&&Number(x)>=1024&&Number(x)<=65535?Number(x):null;
}
const fields=(s:Scope)=>[s.tenantId,s.propertyId];
const lock=(tx:PoolClient,s:Scope)=>tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['s04/'+s.tenantId+'/'+s.propertyId]);
export function sessionScope(cookie:unknown){
 if(typeof cookie!=='string'||!cookie)throw denied();
 return createHash('sha256').update('s04-session/').update(cookie).digest('hex');
}
async function settings(tx:PoolClient,s:Scope):Promise<Settings>{
 return (await tx.query('SELECT enabled,endpoint_id,daily_limit,version FROM pms_ai.settings WHERE tenant_id=$1 AND property_id=$2',fields(s))).rows[0]??{enabled:false,endpoint_id:null,daily_limit:0,version:0};
}
export async function readConfig(tx:PoolClient,s:Scope,port:number|null){
 const v=await settings(tx,s);
 return {enabled:v.enabled,endpointId:v.endpoint_id,dailyLimit:v.daily_limit,version:v.version,configured:port!==null,secretRef:port!==null?'synthetic-local':null};
}
export async function saveConfig(tx:PoolClient,s:Scope,op:string,b:Body,port:number|null){
 only(b,['role','selectionVersion','enabled','endpointId','dailyLimit','expectedVersion']);
 if(typeof b.enabled!=='boolean'||(b.endpointId!==null&&b.endpointId!=='local-synthetic')||(b.enabled&&b.endpointId===null)
 ||typeof b.dailyLimit!=='number'||!Number.isSafeInteger(b.dailyLimit)||b.dailyLimit<0||b.dailyLimit>100000
 ||typeof b.expectedVersion!=='number'||!Number.isSafeInteger(b.expectedVersion)||b.expectedVersion<0||b.expectedVersion>=2147483647)throw invalid();
 const input={enabled:b.enabled,endpointId:b.endpointId,dailyLimit:b.dailyLimit,expectedVersion:b.expectedVersion};
 await lock(tx,s);
 const old=(await tx.query('SELECT actor_id,input=$4::jsonb AS same,result FROM pms_ai.configuration_receipts WHERE tenant_id=$1 AND property_id=$2 AND operation_id=$3',[...fields(s),op,JSON.stringify(input)])).rows[0];
 if(old){if(old.actor_id!==s.actorId||!old.same)throw new IdentityError(409,'OPERATION_CONFLICT');return {...old.result,configured:port!==null,secretRef:port!==null?'synthetic-local':null};}
 const before=await settings(tx,s);
 if(before.version!==input.expectedVersion)throw changed();
 if(input.enabled&&port===null)throw new IdentityError(409,'AI_MODEL_NOT_CONFIGURED');
 await tx.query('INSERT INTO pms_ai.settings(tenant_id,property_id,enabled,endpoint_id,daily_limit,version) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(tenant_id,property_id) DO UPDATE SET enabled=EXCLUDED.enabled,endpoint_id=EXCLUDED.endpoint_id,daily_limit=EXCLUDED.daily_limit,version=EXCLUDED.version',[...fields(s),input.enabled,input.endpointId,input.dailyLimit,before.version+1]);
 const result={enabled:input.enabled,endpointId:input.endpointId,dailyLimit:input.dailyLimit,version:before.version+1};
 await tx.query('INSERT INTO pms_ai.configuration_receipts(tenant_id,property_id,operation_id,actor_id,input,result) VALUES($1,$2,$3,$4,$5::jsonb,$6::jsonb)',[...fields(s),op,s.actorId,JSON.stringify(input),JSON.stringify(result)]);
 return {...result,configured:port!==null,secretRef:port!==null?'synthetic-local':null};
}
export async function usage(tx:PoolClient,s:Scope){
 const v=await settings(tx,s);
 const {rows:[r]}=await tx.query(`SELECT to_char((clock_timestamp() AT TIME ZONE 'UTC')::date,'YYYY-MM-DD') AS "businessDate",
 count(*) FILTER(WHERE state='ok')::int success,
 count(*) FILTER(WHERE state IN('unavailable','invalid_response'))::int failed,
 count(*) FILTER(WHERE state='timeout')::int "timedOut",
 count(*) FILTER(WHERE state='pending' AND deadline<=clock_timestamp())::int unresolved,
 count(*) FILTER(WHERE state='pending' AND deadline>clock_timestamp())::int held FROM pms_ai.requests
 WHERE tenant_id=$1 AND property_id=$2 AND quota_date=(clock_timestamp() AT TIME ZONE 'UTC')::date`,fields(s));
 const used=r.success+r.failed+r.timedOut+r.unresolved;return {...r,used,attempted:used+r.held,limit:v.daily_limit};
}
export function askInput(b:Body):Input{
 only(b,['role','selectionVersion','action','context','note']);
 if(typeof b.action!=='string'||!Object.hasOwn(actions,b.action)||(b.note!==undefined&&(typeof b.note!=='string'||b.note.length>160)))throw invalid();
 // Do not guess which tokens are PII. All untrusted note content becomes
 // a constant placeholder (including arbitrary names and merchant secrets).
 return {action:b.action as Action,context:b.context===undefined?null:uid(b.context),note:b.note===undefined||b.note===''?'':'[redacted]'};
}
function sameScope(r:Row,s:Scope,session:string,selection:number,v:number){
 return r.actor_id===s.actorId&&r.session_scope===session&&r.role===s.activeRole&&r.selection_version===selection&&r.config_version===v;
}
const project=(r:Row)=>({requestId:r.request_id,status:r.state==='pending'&&r.elapsed?'unknown':r.state,...(r.state==='ok'?{answer:{answerCode:r.answer_code}}:{})});
async function find(tx:PoolClient,s:Scope,id:string):Promise<Row|undefined>{
 return (await tx.query('SELECT *,deadline<=clock_timestamp() AS elapsed FROM pms_ai.requests WHERE tenant_id=$1 AND property_id=$2 AND request_id=$3',[...fields(s),id])).rows[0];
}
export async function reserve(tx:PoolClient,s:Scope,session:string,selection:number,id:string,input:Input,port:number|null){
 await lock(tx,s);const v=await settings(tx,s);
 const response=(status:string)=>({response:{requestId:id,status}});
 if(!v.enabled)return response('disabled');
 if(port===null)return response('unavailable');
 const old=await find(tx,s,id);
 if(old){
  if(!sameScope(old,s,session,selection,v.version))throw denied();
  if(old.action!==input.action||old.context_id!==input.context||old.note_code!==input.note)throw new IdentityError(409,'OPERATION_CONFLICT');
  return {response:project(old)};
 }
 let history:Context|null=null;
 if(input.context){
  const row=await find(tx,s,input.context);
  if(!row||!sameScope(row,s,session,selection,v.version)||row.state!=='ok'||!row.answer_code)throw denied();
  history={action:row.action,answerCode:row.answer_code};
 }
 const daily=await usage(tx,s);
 if(daily.attempted>=v.daily_limit)return response('quota');
 await tx.query(`INSERT INTO pms_ai.requests(tenant_id,property_id,request_id,actor_id,session_scope,role,selection_version,config_version,action,context_id,note_code,quota_date,deadline)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::date,clock_timestamp()+interval '10 seconds')`,
 [...fields(s),id,s.actorId,session,s.activeRole,selection,v.version,input.action,input.context,input.note,daily.businessDate]);
 return {reservation:{id,version:v.version,request:input,history} satisfies Reservation};
}
export async function finish(tx:PoolClient,s:Scope,session:string,selection:number,id:string,version:number,result:Result){
 await lock(tx,s);const v=await settings(tx,s);const row=await find(tx,s,id);
 if(!row||!sameScope(row,s,session,selection,version))throw denied();
 if(row.state==='pending'){
  const current=result; // Actual simulator outcome; version changes suppress display, not accounting.
  await tx.query('UPDATE pms_ai.requests SET state=$4,answer_code=$5 WHERE tenant_id=$1 AND property_id=$2 AND request_id=$3 AND state=\'pending\'',[...fields(s),id,current.status,current.answerCode??null]);
 }
 if(!v.enabled||v.version!==version)return {requestId:id,status:'disabled'};
 return project((await find(tx,s,id))!);
}
// Only the finite safe projection crosses the outbound boundary. No real URL,
// key, user, reservation or store identity is accepted. Response bodies are
// bounded and never logged; unrecognized structure is never rendered or stored.
export async function simulate(port:number,request:Reservation):Promise<Result>{
 const payload={model:'local-synthetic',messages:[{role:'user',content:JSON.stringify({action:request.request.action,context:request.history,note:request.request.note})}]};
 // An explicitly local, non-proxy agent avoids inheriting process-wide HTTP
 // proxy configuration. The numeric loopback address needs no DNS.
 const signal=AbortSignal.timeout(2200),agent=new Agent({keepAlive:false});
 try{
  const wire=JSON.stringify(payload);
  const received=await new Promise<{status:number,body:Buffer}|null>((resolve,reject)=>{
   const req=localRequest({hostname:'127.0.0.1',port,path:'/s04/simulate',method:'POST',agent,signal,
    headers:{'content-type':'application/json','content-length':Buffer.byteLength(wire)}},res=>{
     if(res.statusCode!==200){res.destroy();resolve({status:res.statusCode??0,body:Buffer.alloc(0)});return;}
     const chunks:Buffer[]=[];let size=0;
     res.on('data',(chunk:Buffer)=>{size+=chunk.length;if(size>4096){resolve(null);res.destroy();}else chunks.push(chunk);});
     res.on('end',()=>resolve({status:200,body:Buffer.concat(chunks)}));
     res.on('error',reject);
     res.on('aborted',()=>reject(new Error('model response incomplete')));
    });
   req.on('error',reject);req.end(wire);
  });
  if(!received)return {status:'invalid_response'};
  if(received.status!==200)return {status:'unavailable'};
  try{
   const outer=JSON.parse(received.body.toString('utf8'));
   if(!outer||Object.keys(outer).length!==1||!Array.isArray(outer.choices)||outer.choices.length!==1||!outer.choices[0]||Object.keys(outer.choices[0]).length!==1)return {status:'invalid_response'};
   const m=outer.choices[0].message;
   if(!m||m.role!=='assistant'||typeof m.content!=='string'||Object.keys(m).length!==2)return {status:'invalid_response'};
   const inner=JSON.parse(m.content);
   if(!inner||Object.keys(inner).length!==1||inner.answerCode!==actions[request.request.action])return {status:'invalid_response'};
   return {status:'ok',answerCode:inner.answerCode};
  }catch{return {status:'invalid_response'};}
 }catch{return {status:signal.aborted?'timeout':'unavailable'};}finally{agent.destroy();}
}
