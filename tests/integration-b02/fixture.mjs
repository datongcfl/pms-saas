import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import pg from 'pg';
import { chromium } from 'playwright';
import { api, freePort, migrations, nodeProcess, repo, worker } from '../helpers/process.mjs';
import {gracefulWorker} from './worker-process.mjs';

export const DAY = '2027-04-10', NIGHT2 = '2027-04-11', DEPARTURE = '2027-04-12', NEXT = '2027-04-13';
export const NS = '/api/saas/v1';
export const PASS = 'synthetic-b02-employee';

export function ok(reply) {
  assert.ok([200,201].includes(reply.status), JSON.stringify(reply));
  return reply.data;
}
export async function artifact(name, contents) {
  const folder = process.env.PMS_B02_EVIDENCE_DIR;
  if (!folder) return;
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, name), typeof contents === 'string' ? contents : JSON.stringify(contents, null, 2) + '\n');
}
export async function screenshot(page, name) {
  const folder = process.env.PMS_B02_EVIDENCE_DIR;
  if (!folder) return;
  await mkdir(folder, { recursive: true });
  await page.screenshot({path: join(folder, name + '.png'), animations: 'disabled'});
}
const privilegeGroups = {
  web: 'pms_web_runtime',
  worker: 'pms_worker_runtime',
  auth: 'pms_identity_runtime',
  operator: 'pms_identity_operator',
};
const roleText = {admin:'店长',manager:'值班经理',frontdesk:'前台',housekeeping:'客房'};
const dayPlus = (date, nights) => new Date(Date.parse(date + 'T00:00:00Z') + nights * 86400000).toISOString().slice(0,10);

function timeout(label, run, ms = 8000) {
  let timer;
  return Promise.race([Promise.resolve().then(run), new Promise((_, reject) => {
    timer=setTimeout(() => reject(new Error('B02 teardown timed out: ' + label)), ms);
  })]).finally(() => clearTimeout(timer));
}

async function stop(job, label) {
  let forced = false;
  const timer = setTimeout(() => {
    if (job.child.exitCode === null && job.child.signalCode === null) {
      forced = true;
      job.child.kill('SIGKILL');
    }
  }, 4000);
  try {
    const result = await job.stop();
    assert.equal(forced, false, label + ' needed forced stop');
    if (job.strictNatural || process.platform !== 'win32') {assert.equal(result.code, 0, label + ' did not exit naturally');assert.equal(result.signal,null,label+' was signal-terminated');}
    else assert.ok(result.code === 0 || result.signal === 'SIGTERM', label + ' unexpected Windows process exit');
  } finally { clearTimeout(timer); }
}

async function provision(dbUrl, input) {
  // Use npm's JS launcher rather than spawning npm.cmd on Windows.
  const npmCli = process.env.npm_execpath ||
    (process.platform === 'win32'
      ? join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
      : await import('node:fs/promises').then(fs => fs.realpath(join(dirname(process.execPath),'npm'))));
  const job = spawn(process.execPath, [npmCli, '--silent', 'run', 'identity:provision'], {
    cwd: repo,
    env: {...process.env, DATABASE_URL:'', PMS_IDENTITY_OPERATOR_URL:dbUrl},
    stdio:['pipe','pipe','pipe'],
  });
  let stdout = '', stderr = '';
  job.stdout.setEncoding('utf8').on('data', x => { stdout += x; });
  job.stderr.setEncoding('utf8').on('data', x => { stderr += x; });
  const closed = once(job,'close');
  job.stdin.end(JSON.stringify(input));
  const timer = setTimeout(() => job.kill('SIGKILL'),15000);
  try {
    const [code] = await closed;
    assert.equal(code,0, 'documented provisioning command failed: ' + stderr.trim().slice(0,500));
    return JSON.parse(stdout);
  } finally { clearTimeout(timer); }
}
async function issue(page, account, role) {
  const staff = page.getByRole('region',{name:'本店员工'});
  await staff.getByLabel('邀请账号').fill(account);
  await staff.getByLabel('邀请岗位').selectOption(role);
  const [response] = await Promise.all([
    page.waitForResponse(r=>matches(r,'POST','/me/staff/invite')),
    staff.getByRole('button',{name:'生成邀请码',exact:true}).click(),
  ]);
  assert.equal(response.status(),201,'dedicated admin must be allowed to invite staff');
  const code = (await response.json()).code;
  assert.equal(typeof code, 'string');
  await page.getByLabel('本次邀请码').waitFor();
  await eventual(async()=>(await page.getByLabel('本次邀请码').textContent()).trim()===code,
    'current invitation code was not shown');
  return code;
}
async function activate(page, origin, code, password) {
  await page.goto(origin);
  const form=page.getByRole('form',{name:'领取员工邀请'});
  const summary=page.locator('summary').filter({hasText:/^领取员工邀请$/});
  await summary.waitFor();
  if(!await form.isVisible()) await summary.click();
  await form.getByLabel('邀请码').fill(code);
  if(password!==undefined) await form.getByLabel('新账号密码').fill(password);
  const [response] = await Promise.all([
    page.waitForResponse(r=>matches(r,'POST','/auth/invitations/claim')),
    form.getByRole('button',{name:'领取邀请',exact:true}).click(),
  ]);
  assert.equal(response.status(),204,'official browser invitation activation');
  await page.getByRole('alert').getByText('邀请已领取，可登录或重新选店。',{exact:true}).waitFor();
}
export async function seed(t,{days=[DAY,DAY,DAY], bootstrapEvidence='B02-bootstrap.json', migrateBeyondB02}={}) {
  const local = new URL(process.env.PMS_C02_TEST_ADMIN_URL);
  assert.ok(['postgres:', 'postgresql:'].includes(local.protocol));
  assert.equal(local.hostname,'127.0.0.1','B02 requires disposable loopback PG');
  assert.equal(local.search+local.hash,'');
  assert.match(local.pathname,/^\/pms_c0[1234]_[a-z0-9_]+$/);
  assert.equal(days.length,3);
  const suffix=process.pid+'_'+randomUUID().replaceAll('-','').slice(0,12);
  const database='pms_b02_'+suffix;
  const accounts=Object.fromEntries(['owner','web','worker','auth','operator'].map(k=>[k,'b02_'+k+'_'+suffix]));
  const dbPass='synthetic_b02_'+randomUUID().replaceAll('-','');
  const dbUrls=Object.fromEntries(Object.entries(accounts).map(([k,v])=>{
    const u=new URL(local);u.pathname='/'+database;u.username=v;u.password=dbPass;return [k,u.href];
  }));
  const admin=new pg.Client({connectionString:local.href,connectionTimeoutMillis:5000});
  const resources={jobs:[],dbRoles:[],dbGroups:[],beforeClose:[]};
  let cwd, browser, root;
  // One hook guarantees strict order, including when a preceding cleanup fails.
  t.after(async()=>{
    const errors=[];
    const cleanup=async(label,run)=>{try{await timeout(label,run);}catch(e){errors.push(e);}};
    for(const finalize of resources.beforeClose) await cleanup('release browser gate',finalize);
    if(browser) await cleanup('Chromium close',()=>browser.close());
    for(const [job,label] of resources.jobs.reverse()) await cleanup(label,()=>stop(job,label));
    if(root) await cleanup('root connection close',()=>root.end());
    if(resources.database) await cleanup('drop temporary database',()=>admin.query('DROP DATABASE '+database));
    for(const role of resources.dbRoles.reverse()) await cleanup('drop role',()=>admin.query('DROP ROLE '+role));
    for(const group of resources.dbGroups.reverse()) await cleanup('drop role group',()=>admin.query('DROP ROLE '+group));
    if(resources.admin) await cleanup('admin connection close',()=>admin.end());
    if(cwd) await cleanup('empty process directory',()=>rm(cwd,{recursive:true,force:true,maxRetries:4,retryDelay:100}));
    if(errors.length) throw new AggregateError(errors,'B02 cleanup: '+errors.map(e=>e.message).join('; '));
  });
  await admin.connect();
  resources.admin=true;
  cwd=await mkdtemp(join(tmpdir(),'pms-b02-'));
  const groupNames=Object.values(privilegeGroups);
  const readRoles=(a)=>admin.query(
    'SELECT rolname,rolcanlogin,rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls FROM pg_roles WHERE rolname=ANY($1::text[]) ORDER BY rolname',[a],
  ).then(r=>r.rows);
  for(const [file,groups] of [
    ['c02',['pms_web_runtime','pms_worker_runtime']],
    ['c03',['pms_identity_runtime','pms_identity_operator']],
  ]) {
    const existing=await readRoles(groups);
    assert.ok([0,2].includes(existing.length),'partial documented privilege groups');
    if(!existing.length) {
      await admin.query(await readFile(new URL('../../ops/'+file+'-roles.example.sql',import.meta.url),'utf8'));
      resources.dbGroups.push(...groups);
    }
  }
  for (const [k,role] of Object.entries(accounts)) {
    assert.match(role,/^[a-z0-9_]+$/);
    await admin.query("CREATE ROLE "+role+" LOGIN NOSUPERUSER INHERIT NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '"+dbPass+"'");
    resources.dbRoles.push(role);
    if(privilegeGroups[k]) await admin.query('GRANT '+privilegeGroups[k]+' TO '+role);
  }
  const memberships = (await admin.query(
    'SELECT member.rolname AS member, group_role.rolname AS granted FROM pg_auth_members m JOIN pg_roles member ON member.oid=m.member JOIN pg_roles group_role ON group_role.oid=m.roleid WHERE member.rolname=ANY($1::text[])',[Object.values(accounts)],
  )).rows;
  const groups=await readRoles(groupNames);
  const logins=await readRoles(Object.values(accounts));
  for(const r of [...groups,...logins]) {
    assert.equal(r.rolcanlogin,!groupNames.includes(r.rolname));
    for(const permission of ['rolsuper','rolcreatedb','rolcreaterole','rolreplication','rolbypassrls']) assert.equal(r[permission],false);
  }
  assert.equal(groups.length,4);assert.equal(logins.length,5);
  assert.deepEqual(Object.fromEntries(memberships.map(row=>[row.member,row.granted])),
    Object.fromEntries(Object.entries(privilegeGroups).map(([k,g])=>[accounts[k],g])));
  const dbNameAdmin=new URL(local);dbNameAdmin.pathname='/'+database;
  await admin.query('CREATE DATABASE '+database+' OWNER '+accounts.owner);
  resources.database=true;
  root=new pg.Client({connectionString:dbNameAdmin.href,connectionTimeoutMillis:5000});await root.connect();
  const pgVersion=(await root.query('SHOW server_version')).rows[0].server_version;
  assert.match(pgVersion,/^17\./);
  assert.equal((await root.query("SELECT to_regnamespace('pms_app') AS ns")).rows[0].ns,null,'must start with an empty application database');
  const migration=await nodeProcess(migrations,{cwd,args:['up','0016'],env:{DATABASE_URL:dbUrls.owner}}).exited;
  assert.equal(migration.code,0,'documented migration failed: '+migration.stderr);
  const versions=(await root.query('SELECT version FROM pms_meta.schema_migrations ORDER BY version')).rows.map(r=>r.version);
  assert.deepEqual(versions,Array.from({length:16},(_,i)=>String(i+1).padStart(4,'0')));
  // Keep the B02 fixture on its original 0016 contract. Later suites can explicitly
  // upgrade the same synthetic store before starting either API or the worker.
  if(migrateBeyondB02) await migrateBeyondB02({root,ownerUrl:dbUrls.owner,cwd});
  const stores = [
    {label:'甲一店',owner:'b02-owner-a',first:12050,second:12050,cash:10000,alipay:14100},
    {label:'甲二店',owner:'b02-owner-a',first:11000,second:13001,cash:8000,alipay:16001},
    {label:'乙一店',owner:'b02-owner-b',first:15030,second:15100,cash:11000,alipay:19130},
  ];
  for(const [i,s] of stores.entries()) {
    s.scope = await provision(dbUrls.operator,{
      propertyName:s.label, account:s.owner,
      ...(i===1?{tenantId:stores[0].scope.tenantId}:{tenantName:i===0?'甲客户':'乙客户',password:PASS}),
    });
    s.day=days[i];s.desk='b02-desk-'+i;s.manager='b02-manager-'+i;
  }
  const S=stores[0].scope,T=stores[1].scope,U=stores[2].scope;
  assert.equal(S.tenantId,T.tenantId);
  assert.notEqual(S.tenantId,U.tenantId);
  assert.equal(new Set(stores.map(s=>s.scope.propertyId)).size,3);
  const apiJobs = new Map();
  async function open(entrypoint=api) {
    const port=await freePort(),origin='http://127.0.0.1:'+port;
    const job=nodeProcess(entrypoint,{cwd,env:{DATABASE_URL:dbUrls.web,PMS_IDENTITY_DATABASE_URL:dbUrls.auth,PMS_HOST:'127.0.0.1',PMS_PORT:String(port),PMS_ORIGIN:origin}});
    resources.jobs.push([job,'API']);
    apiJobs.set(origin,job);
    await job.waitForPage(origin,'栖云智宿 PMS · 工程底座');
    return origin;
  }
  const firstApi=await open(),secondApi=await open();
  assert.notEqual(firstApi,secondApi);
  const workerProcess=gracefulWorker(worker,{cwd,env:{
    DATABASE_URL:dbUrls.worker,
    PMS_WORKER_PROPERTY_SCOPES:stores.map(({scope:s})=>s.tenantId+'/'+s.propertyId).join(','),
  }});
  resources.jobs.push([workerProcess,'worker']);
  await workerProcess.waitFor('PMS_WORKER_READY');
  const stopRealWorker=workerProcess.stop;let workerStopEvidence;
  workerProcess.stop=()=>{
    if(!workerStopEvidence)workerStopEvidence=(async()=>{
      const deadline=Date.now()+4000;
      const connectionCount=()=>root.query('SELECT count(*)::int n FROM pg_stat_activity WHERE datname=current_database() AND usename=$1',[accounts.worker]).then(r=>r.rows[0].n);
      const before=await connectionCount();assert.ok(before>0,'ready worker must have an actual PostgreSQL connection');
      const result=await stopRealWorker();let after;
      do {after=await connectionCount();if(after===0)break;await new Promise(resolve=>setTimeout(resolve,25));} while(Date.now()<deadline);
      assert.equal(after,0,'graceful worker stop must close its actual PostgreSQL connections');
      await artifact('B02-worker-graceful-'+workerProcess.child.pid+'.json',{pid:workerProcess.child.pid,postgres:pgVersion,code:result.code,signal:result.signal,...result.graceful,connectionsBefore:before,connectionsAfter:after,markers:result.stdout.split(/\r?\n/).filter(line=>line.startsWith('PMS_B02_TEST_'))});
      return result;
    })();
    return workerStopEvidence;
  };
  browser=await chromium.launch({executablePath:process.env.PMS_C01_CHROMIUM_BINARY||undefined});
  const enrolled=[];
  const count=(table)=>root.query('select count(*)::int n from '+table).then(r=>r.rows[0].n);
  assert.equal(await count('pms_app.tenants'),2);
  assert.equal(await count('pms_app.properties'),3);
  async function employee(account,memberships) {
    const ownerPages = new Map();
    try {
      for(const [i,[store,role]] of memberships.entries()) {
        const origin=firstApi, key=store.owner;
        if(!ownerPages.has(key)) {
          const context=await browser.newContext(), page=await context.newPage();
          ownerPages.set(key,{context,page});
          await signIn(page,origin,store.owner);
        }
        const {page} = ownerPages.get(key);
        await choose(page,store,roleText.admin);
        const invitation=await issue(page,account,role);
        // Each independent invitation starts with an empty browser session.
        // Returning accounts still sign in and accept via the official UI.
        const applicant=await browser.newContext();
        try {
          const application=await applicant.newPage();
          if(i>0) await signIn(application,origin,account);
          await activate(application,origin,invitation,i===0?PASS:undefined);
        } finally { await applicant.close(); }
        enrolled.push({store:store.label,role,via:'official Chromium invitation and claim'});
      }
      return (await root.query('SELECT id FROM pms_app.users WHERE account_name=$1',[account])).rows[0].id;
    } finally {
      for(const {context} of ownerPages.values()) await context.close();
    }
  }
  async function navigate(page,origin) {
    try {
      await page.goto(origin);
    } catch (cause) {
      // A browser navigation failure after HTTP readiness is not necessarily an
      // API exit. Take one independent HTTP observation without replaying the
      // navigation, logging response bodies, or extending the test deadline.
      const job=apiJobs.get(origin);
      const childState=()=>({pid:job?.child.pid??null,exitCode:job?.child.exitCode??null,signalCode:job?.child.signalCode??null});
      const before=childState();
      let http;
      try {
        const response=await fetch(origin,{redirect:'error',signal:AbortSignal.timeout(700)});
        http={status:response.status,contentType:response.headers.get('content-type')?.split(';')[0]??null};
        await response.body?.cancel();
      } catch (error) {
        http={error:error?.cause?.code??error?.name??'HTTP request failed'};
      }
      const evidence={apiKnown:!!job,...before,afterProbe:childState(),http,browserConnected:browser.isConnected(),pageClosed:page.isClosed(),
        contexts:browser.contexts().length,pages:browser.contexts().reduce((n,c)=>n+c.pages().length,0)};
      t.diagnostic('B02 navigation failed: '+JSON.stringify(evidence));
      if(cause instanceof Error)Object.defineProperty(cause,'navigationEvidence',{value:evidence});
      throw cause;
    }
  }
  async function client(origin,scope,account=stores.find(s=>s.scope.propertyId===scope.propertyId)?.owner) {
    const page=await browser.newPage();
    await navigate(page,origin);
    const call=(path,body,op)=>page.evaluate(async([path,body,op])=>{
      const init=body===null?{}:{method:'POST',headers:{'Content-Type':'application/json',...(op?{'Idempotency-Key':op}:{})},body:JSON.stringify(body)};
      const r=await fetch('/api/saas/v1'+path,init);
      return {status:r.status,data:r.status===204?null:await r.json()};
    },[path,body??null,op??null]);
    assert.equal((await call('/auth/login',{account,password:PASS})).status,204);
    const sel=await call('/me/properties/select',{tenantId:scope.tenantId,propertyId:scope.propertyId});
    assert.equal(sel.status,200);
    const selectionVersion=sel.data.selectionVersion,prefix='/properties/'+scope.propertyId+'/';
    const get=(endpoint,args={})=>call(prefix+endpoint+'?'+new URLSearchParams({...args,selectionVersion:String(selectionVersion)}));
    const post=(endpoint,body,key=randomUUID())=>call(prefix+endpoint,{...body,selectionVersion},key);
    const catalog=(action,input)=>call('/me/catalog',{action,...input,operationId:randomUUID(),selectionVersion});
    async function lose(path){let committedStatus;await page.route('**/'+path,async route=>{
      try{committedStatus=(await route.fetch()).status();} finally{await route.abort();}
    },{times:1});return ()=>committedStatus;}
    return {get,post,catalog,lose,call,page,selectionVersion,prefix};
  }
  for (const [i,s] of stores.entries()) {
    s.api=i%2?secondApi:firstApi;
    s.admin=await client(s.api,s.scope,s.owner);
    ok(await s.admin.post('business-day/initialize',{businessDay:s.day}));
    s.floor=ok(await s.admin.catalog('floor.create',{code:'F1',displayName:'一楼'})).id;
    s.type=ok(await s.admin.catalog('room_type.create',{code:'STD',displayName:'标准房'})).id;
    const dates = new Map([[DAY,s.first],[NIGHT2,s.second],[DEPARTURE,s.second]]);
    [s.day,dayPlus(s.day,1),dayPlus(s.day,2)].forEach((d,j)=>{if(!dates.has(d))dates.set(d,j?s.second:s.first);});
    for(const [date,cents] of dates) ok(await s.admin.post('daily-rates',{roomTypeId:s.type,date,cents,revision:null}));
    s.makeRoom=async (roomNo,roomTypeId=s.type)=>ok(await s.admin.catalog('room.create',{roomNo,floorId:s.floor,roomTypeId})).id;
    s.room=await s.makeRoom('101');
    s.book=async (roomId=s.room,begin=s.day,end=dayPlus(s.day,2),marker)=>ok(await s.admin.post('reservations',{
      kind:'overnight',begin,end,channel:'FIXTURE',roomId,roomTypeId:s.type,...(marker?{channelOrderNo:marker}:{}),
    })).id;
    s.managerId=await employee(s.manager,[[s,'manager']]);
    s.deskId=await employee(s.desk,[[s,'frontdesk']]);
  }
  t.diagnostic('B02: PostgreSQL '+pgVersion+'; Chromium '+browser.version()+'; Node '+process.version+'; 2 API + 1 independent worker');
  if(bootstrapEvidence) await artifact(bootstrapEvidence,{
    postgres:pgVersion, node:process.version, chromium:browser.version(), platform:process.platform,
    migrationVersions:versions, roleGroups:groups,
    runtimeRoles:Object.fromEntries(Object.entries(accounts).map(([k,role])=>[k,{
      ...Object.fromEntries(Object.entries(logins.find(x=>x.rolname===role)).filter(([field])=>field!=='rolname')),
      group:privilegeGroups[k]??null,
    }])),
    topology:{apiInstances:2,workerProcesses:1,workerReady:true},
    stores:stores.map(s=>({label:s.label,businessDay:s.day,roomsConfiguredVia:'official catalog API'})),
    tenants:2, provisionedVia:'npm run identity:provision', enrolled,
  });
  return {root,browser,firstApi,secondApi,firstApiPid:resources.jobs[0][0].child.pid,stores,S,T,U,client,navigate,employee,dbUrls,
    worker:workerProcess, beforeBrowserClose:finalize=>resources.beforeClose.push(finalize)};
}

export async function signIn(page, origin, account) {
  await page.goto(origin);
  const form = page.getByRole('form',{name:'员工登录'});
  await form.getByLabel('账号',{exact:true}).fill(account);
  await form.getByLabel('密码',{exact:true}).fill(PASS);
  await form.getByRole('button',{name:'登录',exact:true}).click();
  await page.getByText('当前账号：'+account,{exact:true}).waitFor();
}
export async function choose(page, store, role='前台') {
  await page.getByRole('button',{name:store.label,exact:true}).click();
  await page.getByText(store.label+' · '+role,{exact:true}).waitFor();
  await page.getByTestId('c09-workbench').waitFor();
}
export async function browserDesk(f, store, viewport={width:1440,height:900}) {
  const context=await f.browser.newContext({viewport});
  const page=await context.newPage();page.setDefaultTimeout(8000);
  await signIn(page,store.api,store.desk);await choose(page,store);
  return {context,page};
}
export function matches(response, method, path) {
  return response.request().method()===method && new URL(response.url()).pathname.endsWith(path);
}
export async function action(page, selector, path, expected=200) {
  const [r] = await Promise.all([
    page.waitForResponse(response=>matches(response,'POST',path)),
    page.getByTestId(selector).click(),
  ]);
  assert.equal(r.status(), expected, await r.text());
  return r.json();
}
export async function eventual(fn, message, timeout=10000) {
  const end=Date.now()+timeout;
  let last;
  do {
    try {if(await fn())return;} catch(e){last=e;}
    await new Promise(resolve=>setTimeout(resolve,50));
  } while (Date.now()<end);
  assert.fail(message + (last ? ': '+last.message : ''));
}
