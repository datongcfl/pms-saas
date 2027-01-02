// Dedicated disposable loopback PG17 cluster only. No external load target is accepted.
import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {cpus,totalmem,availableParallelism,platform,release,tmpdir} from 'node:os';
import {join} from 'node:path';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {setTimeout as wait} from 'node:timers/promises';
import {setup} from '../integration-s02/fixture.mjs';
import {day,next,last,hotel,ok,rp} from '../integration-2b1/helpers.mjs';
import {checkIn} from '../integration-b02/helpers.mjs';
import {provisionStaff,scopedClient,checkExport,workerStats} from './capacity-clients.mjs';
import {checkCurrentSchema,fillHistory} from './capacity-history.mjs';
import {worker} from '../helpers/process.mjs';
import {gracefulWorker} from '../integration-b02/worker-process.mjs';

const round=x=>Math.round(x*100)/100;
const percentile=(s,p)=>s.length?[...s].sort((a,b)=>a-b)[Math.ceil(p*s.length)-1]:null;
const opts={role:'admin'},historyN=10000,paceMs=5000;
const readText=p=>readFile(p,'utf8').then(s=>s.trim(),()=>null);
async function withWorker(f,cwd,run){
 // Dedicated least-privilege fixture identity, scoped exactly to these three synthetic properties.
 const name='s06cap_'+randomUUID().replaceAll('-',''),pw=randomUUID();
 const url=new URL(process.env.PMS_C02_TEST_ADMIN_URL);assert.equal(url.hostname,'127.0.0.1');
 url.pathname='/'+(await f.root.query('select current_database() db')).rows[0].db;
 assert.match(url.pathname,/^\/pms_2a_[0-9_]+$/);
 await f.root.query("CREATE ROLE "+name+" LOGIN PASSWORD '"+pw+"'");
 let w;
 try{
  await f.root.query('GRANT pms_worker_runtime TO '+name);url.username=name;url.password=pw;
  w=gracefulWorker(worker,{cwd,env:{DATABASE_URL:url.href,PMS_WORKER_PROPERTY_SCOPES:[f.S,f.T,f.U].map(v=>v.tenantId+'/'+v.propertyId).join(',')}});
  await w.waitFor('PMS_WORKER_READY');await run(w);
 }finally{try{if(w)await w.stop();}finally{await f.root.query('DROP ROLE '+name);}}
}
async function walk(db,s){
 const ids=(await db.query("SELECT id FROM pms_app.reservations WHERE tenant_id=$1 AND property_id=$2 AND status='cancelled' ORDER BY id",[s.scope.tenantId,s.scope.propertyId])).rows.map(x=>x.id);
 const seen=[];let cursor=null,pages=0,bytes=0;
 do{const data=ok(await s.a.get('history',{...opts,...(cursor?{cursor}:{})}));
  const rows=data.reservations;assert.ok(Array.isArray(rows)&&rows.length<=50);
  assert.ok(rows.every(r=>r.status==='cancelled'));seen.push(...rows.map(r=>r.id));
  bytes+=Buffer.byteLength(JSON.stringify(data));pages++;assert.ok(pages<=200);cursor=data.nextCursor;
 }while(cursor);
 assert.deepEqual(seen,ids);assert.equal(seen.length,historyN);return {rows:seen.length,pages,bodyBytes:bytes};
}
async function board(s,client=s.a){
 const v=ok(await client.get('workbench',opts));assert.equal(v.rooms.length,100);assert.equal(v.rooms[0].room_type_id,s.h.type);
 assert.ok(v.reservations.some(r=>r.id===s.stay));assert.ok(v.reservations.every(r=>r.status!=='cancelled'));
 assert.ok(v.rooms.every(r=>s.roomSet.has(r.id)));return v;
}
function stats(values){return {n:values.length,p50Ms:round(percentile(values,.50)),p95Ms:round(percentile(values,.95)),maxMs:round(Math.max(...values))};}
test('S06 A11: actual 30 sessions, 3 × 100 rooms, 3 × 10,000 terminal orders, 2 APIs and live worker',{timeout:1500000},async t=>{
 const seconds=Number(process.env.PMS_S06_CAPACITY_SECONDS??900);
 assert.ok(Number.isInteger(seconds)&&seconds>=5&&seconds<=900);
 const dir=await mkdtemp(join(tmpdir(),'pms-s06-cap-')),file=join(dir,'counts');
 await writeFile(file,'');
 const original=[process.env.NODE_OPTIONS,process.env.PMS_S06_COUNTER];
 process.env.NODE_OPTIONS=[original[0],'--import='+new URL('./capacity-probe.mjs',import.meta.url).href].filter(Boolean).join(' ');
 process.env.PMS_S06_COUNTER=file;
 let f;try{f=await setup(t,'0031');}finally{for(const [i,k] of ['NODE_OPTIONS','PMS_S06_COUNTER'].entries()){if(original[i]===undefined)delete process.env[k];else process.env[k]=original[i];}}
 const currentSchema=await checkCurrentSchema(f);
 t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:4}));
 await withWorker(f,dir,async w=>{
 const pg=(await f.root.query('SHOW server_version')).rows[0].server_version;assert.match(pg,/^17\./);
 const stores=[];for(const [scope,a] of [[f.S,f.a],[f.T,f.sibling],[f.U,f.foreign]]){
  ok(await a.post('business-day/initialize',{businessDay:day}));const h=await hotel(a),rooms=[];
  for(let n=0;n<100;n++)rooms.push(await h.room());
  const stay=await h.book(rooms[0],day,last);await checkIn(a,stay,rooms[0]);
  const staff='synthetic-s06-capacity-'+stores.length;
  await provisionStaff(stores.length%2?f.first:f.second,scope,staff);
  stores.push({scope,a,h,rooms,roomSet:new Set(rooms),stay,staff});
 }
 const obs=async s=>{
  const samples=[];for(let i=0;i<5;i++){const start=performance.now(),v=await board(s);
   const bytes=Buffer.byteLength(JSON.stringify(v)),lines=(await readText(file)).split('\n').filter(Boolean);
   const x=JSON.parse(lines.at(-1));assert.equal(x.status,200);assert.ok(x.calls>0);samples.push({queries:x.calls,bytes,ms:round(performance.now()-start)});
  }return samples;
 };
 const comparison=[];for(const s of stores)comparison.push({zero:await obs(s)});
 for(const s of stores)await fillHistory(f.root,s);await f.root.query('ANALYZE pms_app.reservations');
 for(const [i,s] of stores.entries()){
  comparison[i].loaded=await obs(s);comparison[i].history=await walk(f.root,s);
  assert.ok(comparison[i].loaded.every(v=>v.queries<=Math.max(...comparison[i].zero.map(r=>r.queries)) && v.bytes<=Math.max(...comparison[i].zero.map(r=>r.bytes))+128));
 }
 // Thirty distinct logins/selections; both API origins serve requests to all 3 stores.
 const sessions=[];for(let i=0;i<30;i++)sessions.push(await scopedClient(i%2?f.first:f.second,stores[i%3].scope,stores[i%3].staff,i<3?stores[(i+1)%3].scope:null));
 const notifications=[];for(let i=0;i<10;i++){
  const s=stores[0],prev=await board(s),prior=prev.rates.find(r=>r.room_type_id===s.h.type&&r.stay_date===day);
  const begin=performance.now();ok(await sessions[0].post('daily-rates',{roomTypeId:s.h.type,date:day,cents:12100+i,revision:prior.revision}));
  const notice=ok(await sessions[3].get('workbench/changes',opts)),updated=await board(s,sessions[3]);
  assert.notEqual(notice.version,prev.version);assert.equal(notice.version,updated.version);
  assert.equal(Number(updated.rates.find(r=>r.room_type_id===s.h.type&&r.stay_date===day).cents),12100+i);
  notifications.push(round(performance.now()-begin));
 }
 const values={},errors=[],conflicts=[],counts=[0,0,0],posted=[0,0,0],booked=[0,0,0],daily=[false,false,false],exports=[false,false,false];
 function measure(kind,elapsed){(values[kind]??=[]).push(elapsed);}
 await Promise.all(sessions.map((a,i)=>board(stores[i%3],a))); // unmeasured warmup
 const workerBefore=await Promise.all(stores.map(s=>workerStats(f.root,s.scope)));
 const exported=[null,null,null],closes=stores.map(()=>Promise.withResolvers());
 let inFlight=0,peak=0,requests=0;const httpStatuses={};
 const observed=sessions.map(a=>Object.fromEntries(['get','post','download'].map(k=>[k,async(...args)=>{
  inFlight++;requests++;peak=Math.max(peak,inFlight);
  try{const r=await a[k](...args);httpStatuses[r.status]=(httpStatuses[r.status]??0)+1;return r;}finally{inFlight--;}
 }])));
 const beforeTrace=(await readText(file)).split("\n").length;
 const started=performance.now();
 // A measured common wave proves simultaneous outstanding HTTP requests, not just 30 logical lanes.
 await Promise.all(observed.map(async(a,i)=>{const start=performance.now();await board(stores[i%3],a);measure('roomStatus',performance.now()-start);}));

 async function lane(a,i){
  const si=i%3,j=Math.floor(i/3),s=stores[si];let cycle=0;
  do{let start=performance.now();
   let kind='roomStatus';
   try{let result;
    if(j===0){await closes[si].promise;kind='posting';const key=randomUUID(),input={category:'room_payment',cents:1,method:'cash'};
     const postStart=performance.now(),r=await a.post(rp(s.stay)+'folio',input,key);result=r;
     if(r.status===200){posted[si]++;measure(kind,performance.now()-postStart);kind='postingReplay';start=performance.now();const again=await a.post(rp(s.stay)+'folio',input,key);assert.deepEqual(again,r);}
    }else if(j===1&&cycle<5){kind='reservation';result=await a.post('reservations',{kind:'overnight',begin:next,end:last,channel:'S06',roomTypeId:s.h.type,roomId:s.rooms[cycle+1]});if(result.status===201)booked[si]++;}
    else if(j===2&&cycle===0){
     kind='dailyPreview';const p=ok(await a.get('night-audit/preview',opts));assert.equal(p.ready,true);measure(kind,performance.now()-start);
     kind='dailyClose';start=performance.now();result=await a.post('night-audit/run',p);daily[si]=result.status===200;
    }
    else if(j===3&&cycle===0){await closes[si].promise;kind='export';start=performance.now();result=await a.post('exports/operating',{...opts,from:day,to:day});exports[si]=result.status===201;
     if(exports[si]){measure(kind,performance.now()-start);kind='exportDownloadVerify';start=performance.now();
      exported[si]=await checkExport(a,result.data,s.scope,stores.filter(x=>x!==s).map(x=>x.scope));}
    }
    else if(j===4){kind='historyFirst';result=await a.get('history',opts);if(result.status===200)assert.equal(result.data.reservations.length,50);}
    else if(j===5){kind='receiptRead';result=await a.get(rp(s.stay)+'account',opts);}
    else{await board(s,a);}
    if(result&&![200,201].includes(result.status)){const e={kind,store:si,status:result.status,code:result.data?.code};(result.status===409?conflicts:errors).push(e);}
    else{measure(kind,performance.now()-start);counts[si]++;}
   }catch(e){errors.push({kind,store:si,error:e.message.slice(0,160)});}
   finally{if(j===2&&cycle===0)closes[si].resolve();}cycle++;
   const remaining=started+seconds*1000-performance.now();if(remaining>0)await wait(Math.min(remaining,Math.max(0,paceMs-(performance.now()-start))));
  }while(performance.now()<started+seconds*1000);
 }
 await Promise.all(observed.map(lane));const actualSeconds=round((performance.now()-started)/1000);
 for(const [i,s] of stores.entries()){
  const overlap=await f.root.query(`select count(*)::int n from pms_app.reservations a join pms_app.reservations b
    on (a.tenant_id,a.property_id,a.held_room_id)=(b.tenant_id,b.property_id,b.held_room_id) and a.id<b.id
    and a.begin_at<b.blocked_until and b.begin_at<a.blocked_until where a.tenant_id=$1 and a.property_id=$2 and a.status in ('checked_in','confirmed') and b.status in ('checked_in','confirmed')`,[s.scope.tenantId,s.scope.propertyId]);
  assert.equal(overlap.rows[0].n,0,'overlapping active orders on same physical room');
  const row=(await f.root.query("SELECT count(*)::int n,coalesce(sum(cents),0)::int amount FROM pms_app.folio_entries WHERE tenant_id=$1 AND property_id=$2 AND reservation_id=$3 AND category='room_payment' AND method='cash'",[s.scope.tenantId,s.scope.propertyId,s.stay])).rows[0];
  assert.deepEqual([row.n,row.amount],[posted[i],posted[i]]);
  assert.equal((await f.root.query("SELECT count(*)::int n FROM pms_app.reservations WHERE tenant_id=$1 AND property_id=$2 AND channel='S06' AND status='confirmed'",[s.scope.tenantId,s.scope.propertyId])).rows[0].n,booked[i]);

 }
 assert.equal(w.child.exitCode,null);assert.equal(w.child.signalCode,null);
 const traces=(await readText(file)).split('\n').slice(beforeTrace).filter(Boolean).map(row=>JSON.parse(row));
 const slowCut=percentile(traces.map(x=>x.serverMs),.95),slow=traces.filter(x=>x.serverMs>=slowCut);
 const profile=rows=>Object.fromEntries(['serverMs','sqlMs','identitySqlMs','inventorySqlMs','otherSqlMs','poolWaitMs','poolCheckouts','calls'].map(k=>[k,{p50:round(percentile(rows.map(r=>r[k]),.5)),p95:round(percentile(rows.map(r=>r[k]),.95))}]));
 assert.ok(traces.length>0&&traces.every(v=>v.calls>0&&v.serverMs>0&&v.sqlMs>0));
 const v={currentSchema,roomStatusServerProfile:{allN:traces.length,slowest5pctN:slow.length,slowCutMs:slowCut,all:profile(traces),slowest5pct:profile(slow),apiProcesses:new Set(traces.map(r=>r.pid)).size},
  mode:seconds===900?'15-minute acceptance':'SHORT DIAGNOSTIC ONLY',requestedSeconds:seconds,actualSeconds,intervalPerSessionMs:paceMs,peakInFlight:peak,stores:3,tenants:2,sessions:30,
  workerBefore,workerAfter:await Promise.all(stores.map(s=>workerStats(f.root,s.scope))),exported,identities:{employees:3,sessionsPerEmployee:10,eachEmployeeGrantedStores:1,checkedOtherStoreDenials:3},
  workload:'room state, posting, replay and reads recur; reservations limited to first five per store, one close and one export+download per store. See real sample counts.',
  checkoutSHA:execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),requests,httpStatuses,
  recommendedOnly:{roomStatusP95Ms:800,postingP95Ms:1000,roomStatusWithin:percentile(values.roomStatus,.95)<=800,postingWithin:percentile(values.posting??[],.95)!==null&&percentile(values.posting,.95)<=1000},
  platform:platform()+' '+release(),cpu:cpus()[0]?.model,availableCPUs:availableParallelism(),memoryBytes:totalmem(),cpuCgroup:await readText('/sys/fs/cgroup/cpu.max'),memoryCgroup:await readText('/sys/fs/cgroup/memory.max'),node:process.version,postgres:pg,
  comparison,notificationMethod:'cross-process HTTP committed rate → changes version → current board; not browser paint or long-lived SSE',tenNotificationMs:notifications,
  counts,postedCents:posted,booked,successfulDailyClose:daily,successfulExports:exports,errors:errors.slice(0,8),errorCount:errors.length,conflicts:conflicts.slice(0,8),businessConflictCount:conflicts.length,latency:Object.fromEntries(Object.entries(values).map(([k,v])=>[k,stats(v)]))};
 if(process.env.PMS_S06_CAPACITY_EVIDENCE)await writeFile(process.env.PMS_S06_CAPACITY_EVIDENCE,JSON.stringify(v,null,2)+'\n');
 t.diagnostic(JSON.stringify(v));
 assert.equal(errors.length,0);assert.equal(conflicts.length,0);assert.equal(peak,30);
 assert.ok(posted.every(x=>x>0)&&booked.every(x=>x>0)&&exports.every(Boolean)&&daily.every(Boolean));
 });
});
