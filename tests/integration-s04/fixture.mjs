import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {randomUUID} from 'node:crypto';
import {setTimeout as pause} from 'node:timers/promises';
import {setup as base} from '../integration-s02/fixture.mjs';
export const admin={role:'admin'},config='ai/config',ask='ai/ask',usage='ai/usage';
export const enabled=(dailyLimit=10)=>({...admin,enabled:true,endpointId:'local-synthetic',dailyLimit,expectedVersion:0});
export const marker=()=>['PHONE','ID','NOTE'].map(x=>'SYN-S04-'+x+'-'+randomUUID().replaceAll('-',''));
export function ok(r){assert.equal(r.status,200,'unexpected S04 HTTP status '+r.status);return r.data;}
export function noMarkers(value,marks,label){const data=JSON.stringify(value);assert.ok(!marks.some(m=>data?.includes(m)),label+' contains synthetic sensitive marker');}
export async function mock(t,{model=true,response}={}){
 const frames=[],waiters=[];
 const server=createServer(async(req,res)=>{
  try{
   let body='';for await(const chunk of req){body+=chunk;if(body.length>32768){res.writeHead(413).end();return;}}
   const wire=JSON.parse(body);
   const request={path:req.url,method:req.method,headers:req.headers,wire,body:JSON.parse(wire.messages[0].content)};
   frames.push(request);for(const fn of waiters.splice(0))fn();
   const output=await (response?response(request,frames.length):defaultResponse(request));
   if(res.destroyed)return;res.writeHead(output.status??200,{'content-type':'application/json',...output.headers}).end(JSON.stringify(output.body));
  }catch{if(!res.destroyed)res.writeHead(500).end();}
 });
 function defaultResponse(request){const answerCode={room_status:'room_status_help',shift_guidance:'shift_help',night_audit_guidance:'night_audit_help'}[request.body.action];return reply(answerCode);}
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
 const previous=process.env.PMS_S04_SIMULATOR_PORT;
 if(model)process.env.PMS_S04_SIMULATOR_PORT=String(server.address().port);else delete process.env.PMS_S04_SIMULATOR_PORT;
 t.after(async()=>{if(previous===undefined)delete process.env.PMS_S04_SIMULATOR_PORT;else process.env.PMS_S04_SIMULATOR_PORT=previous;server.closeAllConnections();await new Promise(r=>server.close(r));});
 async function waitFrames(n){for(let i=0;i<300;i++){if(frames.length>=n)return;await pause(20);}assert.fail('mock model did not receive expected ordinary request');}
 return {frames,waitFrames,server,defaultResponse};
}
export async function setup(t,options){const m=await mock(t,options),f=await base(t,'0029');return {...f,...m};}
export function request(actor,action='room_status',extra={},op=randomUUID()){
 return actor.post(ask,{...admin,action,...extra},op);
}
export function deferred(){let resolve;const promise=new Promise(fn=>resolve=fn);return {promise,resolve};}

export const reply=(answerCode,extra={})=>({body:{choices:[{message:{role:'assistant',content:JSON.stringify({answerCode,...extra})}}]}});

// Same legitimate login/session is sent to two replicas; no new identity is manufactured.
export async function sharedSession(f,scope,account='linked-fixture'){
 let cookie='',version;
 async function send(origin,path,body,key){
  const response=await fetch(origin+'/api/saas/v1'+path,{method:body===undefined?'GET':'POST',headers:{origin,cookie,...(body!==undefined?{'Content-Type':'application/json'}:{}),...(key?{'Idempotency-Key':key}:{})},...(body===undefined?{}:{body:JSON.stringify(body)})});
  const next=response.headers.getSetCookie()[0];if(next)cookie=next.split(';',1)[0];
  const raw=await response.text();return {status:response.status,data:raw?JSON.parse(raw):null};
 }
 assert.equal((await send(f.first,'/auth/login',{account,password:'synthetic-2a-employee'})).status,204);
 const selected=async(next)=>{const r=await send(f.first,'/me/properties/select',next);version=ok(r).selectionVersion;scope=next;};
 await selected(scope);
 const client=origin=>({get:(p,args={})=>send(origin,'/properties/'+scope.propertyId+'/'+p+'?'+new URLSearchParams({...args,selectionVersion:String(version)})),post:(p,body,key=randomUUID())=>send(origin,'/properties/'+scope.propertyId+'/'+p,{...body,selectionVersion:version},key)});
 return {a:client(f.first),b:client(f.second),select:selected};
}
