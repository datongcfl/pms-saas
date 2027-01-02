// Called by run.sh against its newly initialized cluster and freshly built archive only.
import {spawn,spawnSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {appendFileSync} from 'node:fs';
import {readFile,writeFile,unlink} from 'node:fs/promises';
import {createServer} from 'node:net';
import {join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import assert from 'node:assert/strict';
import pg from 'pg';
import {createStores,seedAndReadBack,platformReadBack} from './seed.mjs';

const [dir,pgPort,sha,tree]=process.argv.slice(2),host='127.0.0.1',port=4178;
assert.equal(resolve(dir,'src'),process.cwd());assert.match(pgPort,/^\d+$/);
assert.match(sha,/^[a-f0-9]{40}$/);assert.match(tree,/^[a-f0-9]{40}$/);
const stage=label=>{if(process.env.PMS_PREVIEW_STAGE_FILE)appendFileSync(process.env.PMS_PREVIEW_STAGE_FILE,'PREVIEW_STAGE '+label+'\n');};
const secret=()=>randomBytes(28).toString('hex'), jobs=[];
const env=Object.fromEntries(['PATH','SystemRoot','TEMP','TMP','TMPDIR','LD_LIBRARY_PATH','LANG'].filter(k=>process.env[k]).map(k=>[k,process.env[k]]));
function node(script,args,extra,input) {
  const r=spawnSync(process.execPath,['dist/server/'+script,...args],{env:{...env,...extra},input,encoding:'utf8',timeout:30000});
  if(r.status!==0)throw new Error(script+' failed: '+(r.stderr||'timed out').slice(-500));
  return r.stdout;
}
let stopping=false;
async function stop(){
  if(stopping)return;stopping=true;
  for(const {child} of jobs)if(child.exitCode===null&&child.signalCode===null)child.kill('SIGTERM');
  const until=Date.now()+5000;while(Date.now()<until&&jobs.some(({child:c})=>c.exitCode===null&&c.signalCode===null))await delay(50);
  for(const {child} of jobs)if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');
  // Failure to drain is a failure, never a successful smoke result.
  await Promise.race([Promise.all(jobs.map(j=>j.closed)),delay(5000,undefined,{ref:false}).then(()=>{throw new Error('preview service shutdown timeout');})]);
}
for(const sig of ['SIGTERM','SIGINT','SIGHUP'])process.once(sig,()=>{void stop().finally(()=>process.exit(0));});
async function start(script,extra,marker) {
  const child=spawn(process.execPath,[resolve(script)],{cwd:dir,env:{...env,...extra},stdio:['ignore','pipe','pipe']});
  const closed=once(child,'close');const job={child,closed,marker};jobs.push(job);
  let out='',err='';child.stdout.on('data',s=>out=(out+s).slice(-2048));child.stderr.on('data',s=>err=(err+s).slice(-2048));
  const until=Date.now()+20000;
  while(!out.includes(marker)){if(Date.now()>until||child.exitCode!==null||child.signalCode!==null)throw new Error(marker+' not ready: '+err);await delay(30);}
}
async function unusedPort(){const server=createServer();server.listen(0,host);await once(server,'listening');const port=server.address().port;await new Promise(resolve=>server.close(resolve));return port;}
async function run(){
  const master=(await readFile(join(dir,'bootstrap-password'),'utf8')).trim();
  await unlink(join(dir,'bootstrap-password'));
  const url=(user,pass,db='preview')=>'postgresql://'+user+':'+pass+'@'+host+':'+pgPort+'/'+db;
  const root=new pg.Client({connectionString:url('preview_bootstrap',master,'postgres'),connectionTimeoutMillis:15000,query_timeout:15000});
  const roles={owner:null,api:'pms_web_runtime',identity:'pms_identity_runtime',ops:'pms_identity_operator',worker:'pms_worker_runtime'};
  const urls={};let pgVersion;
  stage('bootstrap-db');
  await root.connect();
  try{
    pgVersion=(await root.query('SHOW server_version')).rows[0].server_version;assert.match(pgVersion,/^17\./);
    for(const n of ['c02','c03'])await root.query(await readFile('ops/'+n+'-roles.example.sql','utf8'));
    for(const [key,group] of Object.entries(roles)){
      const role='preview_'+key,p=secret();urls[key]=url(role,p);await root.query("CREATE ROLE "+role+" LOGIN PASSWORD '"+p+"'");
      if(group)await root.query('GRANT '+group+' TO '+role);
    }
    await root.query('CREATE DATABASE preview OWNER preview_owner');
  }finally{await root.end();}
  stage('migrate');
  node('db/migrate.js',['up'],{DATABASE_URL:urls.owner});
  stage('provision');
  const {stores,credentials}=await createStores(body=>JSON.parse(node('packages/identity/src/operator.js',['provision'],{PMS_IDENTITY_OPERATOR_URL:urls.ops},JSON.stringify(body))),secret);
  const platform={account:'preview-platform',password:secret()};
  node('packages/identity/src/operator.js',['platform-provision'],{PMS_IDENTITY_OPERATOR_URL:urls.ops},JSON.stringify(platform));
  const origin='http://'+host+':'+port, second=await unusedPort();assert.notEqual(second,port);
  const origins=[origin,'http://'+host+':'+second];
  const file='dist/desk/web/index.html';
  const index=await readFile(file,'utf8');assert.ok(index.includes('<div id="root"></div>'));
  // Staging-only mark on generated HTML, after the app: no overlap/fixed-position overlay.
  await writeFile(file,index.replace('</body>','<footer aria-label="预发布版本">合成测试 · 版本 <code>'+sha+'</code></footer></body>'));
  const version={candidate:sha,tree,synthetic:true};await writeFile('dist/desk/web/staging-version.json',JSON.stringify(version));
  stage('api-ready');
  const get=url=>fetch(url,{signal:AbortSignal.timeout(15000)});
  for(const [i,p] of [port,second].entries()){
    await start('dist/desk/server/apps/api/src/main.js',{DATABASE_URL:urls.api,PMS_IDENTITY_DATABASE_URL:urls.identity,PMS_HOST:host,PMS_ORIGIN:origins[i],PMS_PORT:String(p)},'PMS_API_LISTENING');
    for(const path of ['/health','/ready'])assert.equal((await get(origins[i]+'/api/saas/v1'+path)).status,200);
    const res=await get(origins[i]);assert.equal(res.status,200);const html=await res.text();
    assert.ok(html.includes(sha));const asset=html.match(/src="(\/assets\/[^"]+\.js)"/)?.[1];assert.ok(asset);
    const js=await get(origins[i]+asset);assert.equal(js.status,200);assert.match(js.headers.get('content-type'),/javascript/);await js.body.cancel();
    assert.deepEqual(await (await get(origins[i]+'/staging-version.json')).json(),version);
    assert.equal((await get(origins[i]+'/api/saas/v1/me/properties')).status,401);
  }
  const scopes=stores.map(s=>s.tenantId+'/'+s.propertyId).join(',');
  stage('worker-ready');
  await start('dist/server/apps/worker/src/main.js',{DATABASE_URL:urls.worker,PMS_WORKER_PROPERTY_SCOPES:scopes},'PMS_WORKER_READY');
  stage('employee-api');
  const sample=await seedAndReadBack(origins,stores,credentials);
  stage('platform-api');
  await platformReadBack(origins[1],platform,stores);
  let browser=null;
  stage('browser-login');
  if(process.env.PMS_PREVIEW_BROWSER==='1')browser=await (await import('./browser.mjs')).checkBrowser(origin,credentials[0],platform,sha);
  assert.ok(jobs.length===3&&jobs.every(j=>j.child.exitCode===null&&j.child.signalCode===null),'all three actual services must still be running');
  const creds=join(dir,'preview-login.json');await writeFile(creds,JSON.stringify([...credentials,platform],null,2),{flag:'wx',mode:0o600});
  stage('ready');
  console.log('PREVIEW_READY '+JSON.stringify({...version,origin,postgres:pgVersion,apis:2,workers:1,tenants:2,platformCustomers:2,browser,...sample}));
  if(process.env.PMS_PREVIEW_SMOKE_ONLY==='1')return;
  console.log('演示账户文件（仅本机本人可读，请勿分享）：'+creds+'\n按 Ctrl+C 关闭并清除此演示环境。');
  const which=await Promise.race(jobs.map(j=>j.closed.then(()=>j.marker)));
  if(!stopping)throw new Error('preview service exited: '+which);
}
// In CI only, bound the complete real login sequence independently of individual calls.
const deadline=process.env.PMS_PREVIEW_SMOKE_ONLY==='1'?setTimeout(()=>{
  stage('lab-timeout');
  // Fail the smoke; allow the enclosing script to stop its disposable database.
  void stop().finally(()=>process.exit(1)).catch(()=>process.exit(1));
},180000):null;
try{await run();}catch(error){console.error('预览未就绪:',error.message);process.exitCode=1;}
finally{stage('service-stop');try{await stop();stage('service-stopped');}catch{process.exitCode=1;throw new Error('preview service cleanup failed');}finally{clearTimeout(deadline);}}
