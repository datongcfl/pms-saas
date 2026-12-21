// Disposable tenant/store fixture; admin DDL is restricted to a new loopback database.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import pg from 'pg';
import {chromium} from 'playwright';
import {hashPassword} from '../../dist/server/packages/identity/src/secrets.js';
import {api,freePort,migrations,nodeProcess,sandbox} from '../helpers/process.mjs';

export async function makeFixture(t) {
  const url = new URL(process.env.PMS_C02_TEST_ADMIN_URL);
  assert.equal(url.hostname,'127.0.0.1');
  assert.ok(['postgres:','postgresql:'].includes(url.protocol));
  assert.equal(url.search + url.hash, '');
  assert.match(url.pathname,/^\/pms_c0[1234]_[a-z0-9_]+$/);
  const admin=new pg.Client({connectionString:url.href});
  await admin.connect();
  const suffix=process.pid+'_'+Date.now(),db='pms_2a_'+suffix;
  const makeRole=(x)=>'test_2a_'+x+'_'+suffix, [owner,web,auth]=['owner','web','auth'].map(makeRole);
  const groups=[],roles=[],jobs=[],password='synthetic-2a-employee';
  let root, made=false, browser;
  t.after(async()=>{
    try {if(browser) await browser.close();}
    finally {try {
      for (const j of jobs){if(j.child.exitCode===null&&j.child.signalCode===null)j.child.kill('SIGKILL');await j.exited;}
      if(root)await root.end();
      if(made)await admin.query('DROP DATABASE '+db);
      for(const r of roles.reverse())await admin.query('DROP ROLE '+r);
      for(const g of groups.reverse())await admin.query('DROP ROLE '+g);
    }finally{await admin.end();}}
  });
  for(const [file,n] of [['c02',['pms_web_runtime','pms_worker_runtime']],['c03',['pms_identity_runtime','pms_identity_operator']]]){
    const existing=await admin.query('SELECT rolname FROM pg_roles WHERE rolname=ANY($1::text[])',[n]);
    assert.ok([0,2].includes(existing.rowCount));
    if(!existing.rowCount){await admin.query(await readFile(new URL('../../ops/'+file+'-roles.example.sql',import.meta.url),'utf8'));groups.push(...n);}
  }
  for(const r of [owner,web,auth]) {await admin.query("CREATE ROLE "+r+" LOGIN PASSWORD 'synthetic_2a'");roles.push(r);}
  await admin.query('GRANT pms_web_runtime TO '+web);await admin.query('GRANT pms_identity_runtime TO '+auth);
  await admin.query('CREATE DATABASE '+db+' OWNER '+owner);made=true;
  function conn(role){const u=new URL(url.href);u.pathname='/'+db;if(role){u.username=role;u.password='synthetic_2a';}return u.href;}
  root=new pg.Client({connectionString:conn()});await root.connect();
  async function upgrade(version){const j=await nodeProcess(migrations,{cwd:process.cwd(),args:['up',version],env:{DATABASE_URL:conn(owner)}}).exited;assert.equal(j.code,0,'migration '+version+': '+j.stderr);}
  await upgrade('0011');
  assert.ok((await root.query("SELECT to_regclass('pms_app.c07_one_physical_stay_per_room')::text x")).rows[0].x);
  const actor=randomUUID(),tenant=randomUUID(),tenant2=randomUUID();
  const S={tenantId:tenant,propertyId:randomUUID()},T={tenantId:tenant,propertyId:randomUUID()},U={tenantId:tenant2,propertyId:randomUUID()};
  await root.query("INSERT INTO pms_app.users(id,account_name) VALUES ($1,'linked-fixture')",[actor]);
  await root.query('INSERT INTO pms_identity.credentials(user_id,password_digest) VALUES ($1,$2)',[actor,await hashPassword(password)]);
  for(const id of [tenant,tenant2]){
    await root.query("INSERT INTO pms_app.tenants VALUES ($1,'synthetic')",[id]);
    await root.query('INSERT INTO pms_app.tenant_memberships(tenant_id,user_id) VALUES ($1,$2)',[id,actor]);
  }
  for(const {tenantId:i,propertyId:p} of [S,T,U]){
    await root.query("INSERT INTO pms_app.properties VALUES ($1,$2,'synthetic')",[i,p]);
    await root.query("INSERT INTO pms_app.property_roles VALUES ($1,$2,$3,'admin')",[i,p,actor]);
    await root.query('INSERT INTO pms_identity.property_access(tenant_id,property_id,user_id) VALUES ($1,$2,$3)',[i,p,actor]);
  }
  const clerk=randomUUID();
  await root.query("INSERT INTO pms_app.users(id,account_name) VALUES ($1,'linked-clerk')",[clerk]);
  await root.query('INSERT INTO pms_identity.credentials(user_id,password_digest) VALUES ($1,$2)',[clerk,await hashPassword(password)]);
  await root.query('INSERT INTO pms_app.tenant_memberships(tenant_id,user_id) VALUES ($1,$2)',[tenant,clerk]);
  await root.query("INSERT INTO pms_app.property_roles VALUES ($1,$2,$3,'frontdesk')",[tenant,S.propertyId,clerk]);
  await root.query('INSERT INTO pms_identity.property_access(tenant_id,property_id,user_id) VALUES ($1,$2,$3)',[tenant,S.propertyId,clerk]);
  const cwd=await sandbox(t);
  browser=await chromium.launch({executablePath:process.env.PMS_C01_CHROMIUM_BINARY||undefined});
  async function open(entrypoint=api){
    const port=await freePort(),origin='http://127.0.0.1:'+port;
    const job=nodeProcess(entrypoint,{cwd,env:{DATABASE_URL:conn(web),PMS_IDENTITY_DATABASE_URL:conn(auth),PMS_HOST:'127.0.0.1',PMS_PORT:String(port),PMS_ORIGIN:origin}});
    jobs.push(job);await job.waitFor('PMS_API_LISTENING');return origin;
  }
  async function client(origin,scope,account='linked-fixture'){
    const page=await browser.newPage();await page.goto(origin);
    const call=(path,body,op)=>page.evaluate(async([path,body,op])=>{
      const init=body==null?{}:{method:'POST',headers:{'Content-Type':'application/json',...(op?{'Idempotency-Key':op}:{})},body:JSON.stringify(body)};
      const r=await fetch('/api/saas/v1'+path,init);
      return {status:r.status,data:r.status===204?null:await r.json()};
    },[path,body??null,op??null]);
    assert.equal((await call('/auth/login',{account,password})).status,204);
    const sel=await call('/me/properties/select',scope);assert.equal(sel.status,200);
    const selectionVersion=sel.data.selectionVersion, prefix='/properties/'+scope.propertyId+'/';
    const get=(endpoint,args={})=>call(prefix+endpoint+'?'+new URLSearchParams({...args,selectionVersion:String(selectionVersion)}));
    const post=(endpoint,body,key=randomUUID())=>call(prefix+endpoint,{...body,selectionVersion},key);
    const catalog=(action,input)=>call('/me/catalog',{action,...input,operationId:randomUUID(),selectionVersion});
    async function lose(path){let committedStatus;await page.route('**/'+path,async route=>{
      try{committedStatus=(await route.fetch()).status();} finally{await route.abort();}
    },{times:1});return ()=>committedStatus;}
    return {get,post,catalog,lose};
  }
  return {root,upgrade,open,client,S,T,U,actor,clerk,browserVersion:browser.version()};
}
