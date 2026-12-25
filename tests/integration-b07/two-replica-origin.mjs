// Real local HTTPS origin in front of two independent API processes. Chromium
// manages one native Secure cookie. Never copy/change a cookie between ports.
import assert from 'node:assert/strict';
import {createServer} from 'node:https';
import {request} from 'node:http';
import {execFileSync} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {api,freePort,nodeProcess,sandbox} from '../helpers/process.mjs';
import {PASS,NS} from '../integration-b02/fixture.mjs';

export async function replicas(t,f){
 const cwd=await sandbox(t),key=join(cwd,'temporary-test.key'),cert=join(cwd,'temporary-test.crt');
 execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=127.0.0.1','-addext','subjectAltName=IP:127.0.0.1','-keyout',key,'-out',cert],{stdio:'ignore'});
 const ports=[await freePort(),await freePort()],pid=[],count=[{tickets:0,streams:0},{tickets:0,streams:0}];
 const proxy=createServer({key:await readFile(key),cert:await readFile(cert)},(req,res)=>{
  const idx=req.url.endsWith('/realtime/stream')?1:0;
  if(req.url.endsWith('/realtime/tickets'))count[idx].tickets++;if(req.url.endsWith('/realtime/stream'))count[idx].streams++;
  const upstream=request({host:'127.0.0.1',port:ports[idx],method:req.method,path:req.url,headers:req.headers},reply=>{
   res.writeHead(reply.statusCode,reply.headers);res.flushHeaders();reply.pipe(res);
  });
  res.on('close',()=>upstream.destroy());upstream.on('error',()=>{if(!res.headersSent)res.writeHead(502);res.end();});req.pipe(upstream);
 });
 await new Promise((yes,no)=>proxy.once('error',no).listen(0,'127.0.0.1',yes));
 const origin='https://127.0.0.1:'+proxy.address().port, jobs=[],contexts=[];
 // Teardown all live streams before closing Chromium or the scratch database.
 f.beforeBrowserClose(async()=>{for(const ctx of contexts)await ctx.close();const close=new Promise(r=>proxy.close(r));proxy.closeAllConnections();await close;
  for(const j of jobs){await j.stop();}});
 for(const port of ports){const j=nodeProcess(api,{cwd,env:{DATABASE_URL:f.dbUrls.web,PMS_IDENTITY_DATABASE_URL:f.dbUrls.auth,PMS_HOST:'127.0.0.1',PMS_PORT:String(port),PMS_ORIGIN:origin}});
  jobs.push(j);await j.waitFor('PMS_API_LISTENING');pid.push(j.child.pid);}
 assert.notEqual(pid[0],pid[1]);
 async function login(s,name){
  const ctx=await f.browser.newContext({ignoreHTTPSErrors:true});contexts.push(ctx);const page=await ctx.newPage();await page.goto(origin+NS+'/health');
  const call=(path,body)=>page.evaluate(async([path,body])=>{const r=await fetch(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
   return {status:r.status,data:r.status===204?null:await r.json()};},[NS+path,body]);
  assert.equal((await call('/auth/login',{account:name,password:PASS})).status,204);
  const result=await call('/me/properties/select',s.scope);assert.equal(result.status,200);
  const selectionVersion=result.data.selectionVersion,prefix='/properties/'+s.scope.propertyId+'/';
  return {page,selectionVersion,prefix,call,post:(p,input)=>call(prefix+p,{selectionVersion,...input})};
 }
 return {origin,login,count,pid};
}
