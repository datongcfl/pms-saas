// Same legal HTTPS topology as B07's sealed two-replica-origin fixture.
// One native browser session, no cookie editing or sharing between ports.
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createServer} from 'node:https';
import {request as forward} from 'node:http';
import {execFileSync} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {api,freePort,migrations,nodeProcess,sandbox} from '../helpers/process.mjs';
import {seed,PASS} from '../integration-b02/fixture.mjs';
import {mock,ok,admin,enabled} from './fixture.mjs';

test('S04 real same-origin browser session: context continues on other healthy replica, original receipt replays once and ordinary store switch invalidates context',{timeout:180000},async t=>{
 const m=await mock(t);
 const f=await seed(t,{bootstrapEvidence:false,migrateBeyondB02:async({cwd,ownerUrl})=>{
  const result=await nodeProcess(migrations,{cwd,args:['up','0029'],env:{DATABASE_URL:ownerUrl}}).exited;
  assert.equal(result.code,0,'S04 migration failed');
 }});
 const cwd=await sandbox(t),key=join(cwd,'test.key'),cert=join(cwd,'test.crt');
 execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=127.0.0.1','-addext','subjectAltName=IP:127.0.0.1','-keyout',key,'-out',cert],{stdio:'ignore'});
 const ports=[await freePort(),await freePort()],counts=[0,0],jobs=[];
 let replica=0,context;
 const proxy=createServer({key:await readFile(key),cert:await readFile(cert)},(req,res)=>{
  const target=replica;counts[target]++;
  const upstream=forward({host:'127.0.0.1',port:ports[target],method:req.method,path:req.url,headers:req.headers},reply=>{res.writeHead(reply.statusCode,reply.headers);reply.pipe(res);});
  upstream.on('error',()=>{if(!res.headersSent)res.writeHead(502);res.end();});
  res.on('close',()=>upstream.destroy());req.pipe(upstream);
 });
 // Register cleanup before any API is opened, following the existing B07 fixture.
 f.beforeBrowserClose(async()=>{if(context)await context.close();const closed=new Promise(r=>proxy.close(r));proxy.closeAllConnections();await closed;for(const j of jobs)await j.stop();});
 await new Promise((resolve,reject)=>proxy.once('error',reject).listen(0,'127.0.0.1',resolve));
 const origin='https://127.0.0.1:'+proxy.address().port;
 for(const port of ports){
  const j=nodeProcess(api,{cwd,env:{DATABASE_URL:f.dbUrls.web,PMS_IDENTITY_DATABASE_URL:f.dbUrls.auth,PMS_HOST:'127.0.0.1',PMS_PORT:String(port),PMS_ORIGIN:origin}});
  jobs.push(j);await j.waitFor('PMS_API_LISTENING');
 }
 assert.notEqual(jobs[0].child.pid,jobs[1].child.pid);
 context=await f.browser.newContext({ignoreHTTPSErrors:true});const page=await context.newPage();await page.goto(origin+'/api/saas/v1/health');
 let scope,selectionVersion;
 const call=(path,body,operation)=>page.evaluate(async({path,body,operation})=>{
  const r=await fetch('/api/saas/v1'+path,{method:'POST',headers:{'Content-Type':'application/json',...(operation?{'Idempotency-Key':operation}:{})},body:JSON.stringify(body)});
  return {status:r.status,data:r.status===204?null:await r.json()};
 },{path,body,operation});
 assert.equal((await call('/auth/login',{account:f.stores[0].owner,password:PASS})).status,204);
 async function select(s){scope=s;selectionVersion=ok(await call('/me/properties/select',s)).selectionVersion;}
 const post=(route,body,op=randomUUID())=>call('/properties/'+scope.propertyId+'/ai/'+route,{...body,selectionVersion},op);
 await select(f.S);ok(await post('config',enabled(6)));
 const original=randomUUID(),first=ok(await post('ask',{...admin,action:'room_status'},original));assert.equal(first.status,'ok');
 replica=1;const second=ok(await post('ask',{...admin,action:'room_status',context:first.requestId}));
 assert.equal(second.status,'ok');assert.deepEqual(m.frames[1].body.context,{action:'room_status',answerCode:'room_status_help'});
 assert.deepEqual(ok(await post('ask',{...admin,action:'room_status'},original)),first);
 assert.equal(m.frames.length,2);
 assert.ok(counts.every(n=>n>0),'both healthy replicas must receive requests');
 await select(f.T);ok(await post('config',enabled(6)));
 assert.equal((await post('ask',{...admin,action:'room_status',context:first.requestId})).status,403);
 replica=0;await select(f.S);
 assert.equal((await post('ask',{...admin,action:'room_status',context:first.requestId})).status,403);
 assert.equal(m.frames.length,2);
 t.diagnostic('Real HTTPS native browser cookie, two independently listening API processes, same-session cross-instance context verified. No credential or sensitive value recorded.');
});
