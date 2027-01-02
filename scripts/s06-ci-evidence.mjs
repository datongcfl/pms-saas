// Project only public measurements from private runner files. Never publish TAP or arbitrary values.
import {lstatSync,readFileSync,mkdirSync,writeFileSync,appendFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
const reject=()=>{throw new Error('S06 evidence rejected (source suppressed)');};
function source(path){const s=lstatSync(path);if(!s.isFile()||s.size>8*1024*1024)reject();return readFileSync(path,'utf8');}
const forbidden=/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----|(?:postgres(?:ql)?|https?):\/\/[^\s/]+:[^\s/]+@|s03_[a-f0-9]{64}|SYN-S0[45]-(?:PHONE|ID|NOTE|ATTACHMENT|SECRET)-[a-f0-9]{32}|synthetic[-_]s0[1-6][-_](?:platform-password|pass-[0-9]+|employee|[a-f0-9]{20,})|synthetic[-_]2a[-_]employee|synthetic-unused-key|00000019990101000X/i;
const num=x=>typeof x==='number'&&Number.isFinite(x)&&x>=0&&x<=Number.MAX_SAFE_INTEGER?x:reject();
const integer=x=>Number.isSafeInteger(x)?num(x):reject();
const fields=(o,keys,read=num)=>Object.fromEntries(keys.split(' ').map(k=>[k,read(o[k])]));
const array=(xs,n,f)=>Array.isArray(xs)&&xs.length===n?xs.map(f):reject();
const bool=x=>typeof x==='boolean'?x:reject();
const kinds=['roomStatus','posting','postingReplay','reservation','dailyPreview','export','historyFirst','receiptRead','dailyClose','exportDownloadVerify'];
function capacity(x,sha){
 if(x.checkoutSHA!==sha||x.currentSchema!=='0031')reject();
 const v={currentSchema:'0031',...fields(x,'requestedSeconds actualSeconds intervalPerSessionMs peakInFlight tenants stores sessions availableCPUs memoryBytes errorCount businessConflictCount')};
 if(v.requestedSeconds!==900||v.actualSeconds<900||v.sessions!==30||v.stores!==3||v.tenants!==2)reject();
 const samples=xs=>array(xs,5,s=>fields(s,'queries bytes ms'));
 v.os=/^win32 /.test(x.platform)?'windows':/^linux /.test(x.platform)?'linux':'other';
 const cpu=/^(max|[0-9]+) ([0-9]+)$/.exec(String(x.cpuCgroup).trim());
 if(cpu)v.cgroupCpu={quota:cpu[1]==='max'?null:integer(+cpu[1]),period:integer(+cpu[2])};
 if(/^[0-9]+$/.test(String(x.memoryCgroup).trim()))v.cgroupMemoryCap=integer(Number(x.memoryCgroup));
 for(const k of ['node','postgres']){const m=/^v?(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(x[k]));if(m)v[k]=m.slice(1).filter(s=>s!==undefined).map(n=>integer(+n)).join('.');}
 v.comparison=array(x.comparison,3,o=>({zero:samples(o.zero),loaded:samples(o.loaded),history:fields(o.history,'rows pages bodyBytes',integer)}));
 v.tenNotificationMs=array(x.tenNotificationMs,10,num);
 for(const k of ['counts','postedCents','booked'])v[k]=array(x[k],3,integer);
 for(const k of ['successfulDailyClose','successfulExports'])v[k]=array(x[k],3,bool);
 v.requests=integer(x.requests);v.httpStatuses={};
 for(const [status,n] of Object.entries(x.httpStatuses)){if(!/^[1-5][0-9][0-9]$/.test(status))reject();v.httpStatuses[status]=integer(n);}
 v.recommendedOnly={...fields(x.recommendedOnly,'roomStatusP95Ms postingP95Ms',integer),...fields(x.recommendedOnly,'roomStatusWithin postingWithin',bool)};
 v.identities=fields(x.identities,'employees sessionsPerEmployee eachEmployeeGrantedStores checkedOtherStoreDenials',integer);
 if(v.identities.employees!==3||v.identities.sessionsPerEmployee!==10||v.identities.eachEmployeeGrantedStores!==1||v.identities.checkedOtherStoreDenials!==3)reject();
 const topics=['business_day.initialized','business_day.closed','catalog.changed','inventory.changed','folio.changed','pricing.daily.changed','rate.changed','export.created','other'];
 const state=o=>({...fields(o,'total done pending failed unavailable attempts',integer),handlerFailed:integer(o.handlerfailed)});
 const queue=o=>{
  const v={...state(o),receipts:integer(o.receipts),byTopic:{}};
  for(const [topic,row] of Object.entries(o.byTopic)){if(!topics.includes(topic))reject();v.byTopic[topic]=state(row);}
  for(const k of Object.keys(state(o)))if(Object.values(v.byTopic).reduce((sum,row)=>sum+row[k],0)!==v[k])reject();
  return v;
 };
 v.workerBefore=array(x.workerBefore,3,queue);v.workerAfter=array(x.workerAfter,3,queue);
 v.exported=array(x.exported,3,o=>({...fields(o,'bytes httpStatus worksheets',integer),...fields(o,'validArchiveAndDigest correctProperty',bool)}));
 const profile=x=>Object.fromEntries(['serverMs','sqlMs','identitySqlMs','inventorySqlMs','otherSqlMs','poolWaitMs','poolCheckouts','calls'].map(k=>[k,fields(x[k],'p50 p95')]));
 v.roomStatusServerProfile={...fields(x.roomStatusServerProfile,'allN slowest5pctN apiProcesses',integer),slowCutMs:num(x.roomStatusServerProfile.slowCutMs),all:profile(x.roomStatusServerProfile.all),slowest5pct:profile(x.roomStatusServerProfile.slowest5pct)};
 v.latency={};for(const k of kinds)if(Object.hasOwn(x.latency,k))v.latency[k]=fields(x.latency[k],'n p50Ms p95Ms maxMs');
 if(!v.latency.roomStatus||!v.latency.posting||!v.latency.reservation||!v.latency.export||!v.latency.dailyClose||!v.latency.exportDownloadVerify)reject();
 return v;
}
export function previewReport(log,sha){
 if(!log)return null;
 if(forbidden.test(log))reject();
 const lines=log.split(/\r?\n/).filter(l=>l.startsWith('PREVIEW_READY '));if(lines.length!==1)return null;
 const x=JSON.parse(lines[0].slice(14));
 if(x.candidate!==sha||!/^([a-f0-9]{40})$/.test(x.tree)||x.synthetic!==true||x.apis!==2||x.workers!==1||x.tenants!==2||x.platformCustomers!==2||!/^\d+(?:\.\d+){0,3}$/.test(x.browser))reject();
 return {tree:x.tree,synthetic:true,apis:2,workers:1,customers:2,browser:x.browser,stores:array(x.stores,3,r=>fields(r,'rooms reservations',integer))};
}
export function previewStages(log){
 if(!log)return [];
 if(forbidden.test(log))reject();
 const allowed=/^PREVIEW_STAGE (archive|dependencies|build|initdb|pg-start|pg-start-success|pg-start-exit|pg-start-timeout|pg-start-error|pg-start-unconfirmed|lab|bootstrap-db|migrate|provision|api-ready|worker-ready|employee-api|platform-api|browser-login|ready|lab-timeout|service-stop|service-stopped|pg-stop|pg-stop-success|pg-stop-exit|pg-stop-timeout|pg-stop-error|pg-stop-unconfirmed|cleanup|cleanup-done)$/;
 return log.split(/\r?\n/).flatMap(line=>{const m=allowed.exec(line);return m?[m[1]]:[];});
}
function browserMetrics(o){
 if(!/^\d+(?:\.\d+){0,3}$/.test(o.chromium)||o.currentSchema!=='0031')reject();
 const samples=x=>array(x,3,r=>fields(r,'firstCardMs bytes queries'));
 return {chromium:o.chromium,rooms:integer(o.rooms),history:integer(o.history),zero:samples(o.zero),loaded:samples(o.loaded),changes:array(o.changes,10,c=>fields(c,'writeToVisibleMs bytes')),unsolicitedHistoryRequests:integer(o.unsolicitedHistoryRequests),pageErrors:integer(o.pageErrors)};
}
export function project(tap,rawCapacity,sha){
 if(typeof sha!=='string'||!/^[a-f\d]{40}$/.test(sha)||typeof tap!=='string'||forbidden.test(tap)||(rawCapacity!=null&&forbidden.test(rawCapacity)))reject();
 const totals={},failed=[],locations=[],runtime=[],recovery=[],rotationFailures=[],sharedReads=[],maintenance=[],maintenanceControls=[];let browserCapacity=null;
 for(const line of tap.replace(/^\uFEFF/,'').split(/\r?\n/)){
  const t=/^# (tests|suites|pass|fail|cancelled|skipped|todo) (\d+)$/.exec(line);
  if(t){if(Object.hasOwn(totals,t[1]))reject();totals[t[1]]=integer(Number(t[2]));}
  const f=/^not ok ([0-9]+) - /.exec(line);if(f)failed.push(integer(Number(f[1])));
  const l=/location: ['"][^'"]*[\\/]tests[\\/]integration-s06[\\/](capacity-browser|capacity|desk-s06|recovery|runtime|runtime-workbench|maintenance|maintenance-browser)\.test\.mjs:([0-9]+):([0-9]+)['"]/.exec(line);
  if(l)locations.push({file:l[1]+'.test.mjs',line:integer(Number(l[2])),column:integer(Number(l[3]))});
  if(line.startsWith('# {')){let o;try{o=JSON.parse(line.slice(2));}catch{continue;}
   if(o.unsolicitedHistoryRequests!==undefined)browserCapacity=browserMetrics(o);
   if(o.peersSucceeded!==undefined)runtime.push(fields(o,'peersSucceeded peerFailures peerBatchMs disconnectReplayMs workerEndToEndMs attempts deliveryReceipts quarantined'));
   if(o.degradedReplicas!==undefined)runtime.push(fields(o,'degradedReplicas liveReplicas degradedDetectionMs postReleaseReadyMs'));
   if(o.attachmentJobsDone!==undefined)runtime.push(fields(o,'attachmentJobsDone attachmentJobsFailed attachmentJobsPeerPending attachmentJobsRepeated pendingReceiptDeduplicated preservedAfterRestart firstWorkerCompletionMs restartedWorkerCompletionMs'));
   if(o.attachmentWaitingStores!==undefined)runtime.push(fields(o,'attachmentWaitingStores attachmentPeerJobsDoneWhileWaiting peerWorkMs'));
  }
  if(line==='# Cleaning/invoice revocation commands and receipts preserved; new grants denied. S01 tenant contract preserved; S02 authorized diagnostic and revocation preserved, fresh grant denied; S03 REST/MCP writes denied, old receipt and authorized audit preserved, revoked credential denied; target room unchanged.')maintenanceControls.push({test:'permissions',revocationRetained:true,grantDenied:true,originalReceiptRetained:true,newWritesDenied:true});
  if(line==='# Real loopback simulator only: two admitted responses retained; pause conflict leaves state unchanged; fresh paused call absent, disable retained, resume permits one new call.')maintenanceControls.push({test:'syntheticAI',admittedResponses:2,freshCallsWhilePaused:0,resumedNewCalls:1,disableRetained:true});
  if(line==='# 0030 old process fenced; maintenance BUSY until real audit commit; all target business facts frozen; other stores +101/+202 cents once each; old operation and control replays did not reactivate or duplicate work')maintenance.push({test:'businessControl',inflightBusy:true,oldWriterFenced:true,targetFactsFrozen:true,peerCommittedCents:[101,202],originalReplayPreserved:true});
  if(line==='# old 0030 Worker made no attempt on 0031; all three real B08 attachment jobs completed once; paused target data unchanged during other-store processing, resumed after explicit admin control; no paused outbox retry attempts')maintenance.push({test:'worker',oldWorkerAttempts:0,completedAttachmentJobs:3,pausedOutboxAttempts:0,resumedOnlyAfterConfirm:true});
  const read=/^# (subscription|support\/operators\/:o|support\/grants|support\/audit|integrations\/grants|integrations\/approvals|ai\/status|ai\/config|ai\/usage): selected store retained; desk (200|403); overlapping shared check ok$/.exec(line);
  if(read){if(sharedReads.some(v=>v.route===read[1]))reject();sharedReads.push({route:read[1],deskStatus:integer(+read[2])});}
  const full=/^# pre-upgrade full logical restore \+ fixed row reconciliation ms=(\d+); backup bytes=(\d+); verified PMS tables=(\d+), rows=(\d+); live database remained at (0030|0031); rollback target never served$/.exec(line);
  if(full)recovery.push({type:'fullRestore',schema:full[5],ms:integer(+full[1]),bytes:integer(+full[2]),tables:integer(+full[3]),rows:integer(+full[4])});
  const property= /^# source schema=(0030|0031); (maintained store stays paused on failure and successful rehearsal, explicit admin resumes; 49 unchanged inert facts \+ attachment bytes; )?inert retry restore \+ ledger check ms=(\d+); two other stores committed exactly 101 and 202 cents during interrupted restore; scoped exit pending and 12050-cent stay closed independently$/.exec(line);
  if(property){if((property[1]==='0031')!==Boolean(property[2]))reject();recovery.push({type:'propertyRestore',schema:property[1],ms:integer(+property[3]),maintainedAndExplicitResume:!!property[2],peerCommittedCents:[101,202]});}
  const rf=/^# rotation failure schema=(0030|0031) stage=(fixture|upgrade|lab|reject-wrong|old-login|old-ready|password-change|reject-old|new-login|old-stop|old-drain|new-ready|new-stop|new-drain)$/.exec(line);
  if(rf)rotationFailures.push({schema:rf[1],stage:rf[2]});
  const rotation=/^# schema=(0030|0031); worker old auth denied on new connection, both workers drained naturally, replacement readiness and final zero sessions verified; rotation rehearsal ms=(\d+)$/.exec(line);
  if(rotation)recovery.push({type:'rotateWorker',schema:rotation[1],ms:integer(+rotation[2])});

 }
 if(!Object.hasOwn(totals,'tests')||Object.keys(totals).length!==7)reject();
 const complete=totals.tests>0&&totals.tests===totals.pass&&['fail','cancelled','skipped','todo'].every(k=>totals[k]===0);
 if(complete&&rawCapacity==null)reject();
 return {candidate:sha,complete,totals,failedTestOrdinals:failed,locations,runtime,recovery,rotationFailures,sharedReads,maintenance,maintenanceControls,browserCapacity,capacity:rawCapacity==null?null:capacity(JSON.parse(rawCapacity),sha)};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 try{
  const [tap,cap,out,sha,preview,browser,stages]=process.argv.slice(2);
  let raw=null;try{raw=source(cap);}catch(e){if(e.code!=='ENOENT')throw e;}
  const result=project(source(tap),raw,sha);
  let log=null;try{log=source(preview);}catch(e){if(e.code!=='ENOENT')throw e;}
  result.preview=previewReport(log,sha);
  if(stages){let trace=null;try{trace=source(stages);}catch(e){if(e.code!=='ENOENT')throw e;}result.previewStages=previewStages(trace);}
  let b=null;try{b=source(browser);}catch(e){if(e.code!=='ENOENT')throw e;}
  if(b!=null){if(forbidden.test(b))reject();const metrics=browserMetrics(JSON.parse(b));if(JSON.stringify(metrics)!==JSON.stringify(result.browserCapacity))reject();}
  result.complete=result.complete&&result.preview!==null&&(!stages||result.previewStages.at(-1)==='cleanup-done'&&result.previewStages.includes('service-stopped')&&result.previewStages.includes('pg-start-success')&&result.previewStages.includes('pg-stop-success')&&!result.previewStages.includes('lab-timeout'))&&b!=null&&result.maintenance.length===2&&result.maintenanceControls.length===2
    &&result.recovery.length===6&&['0030','0031'].every(schema=>['fullRestore','propertyRestore','rotateWorker'].every(type=>result.recovery.some(x=>x.schema===schema&&x.type===type)));
  mkdirSync(out,{mode:0o700});writeFileSync(join(out,'summary.json'),JSON.stringify(result,null,2)+'\n',{flag:'wx',mode:0o600});
  if(process.env.GITHUB_OUTPUT)appendFileSync(process.env.GITHUB_OUTPUT,'safe=1\n');
  console.log(JSON.stringify(result.totals));if(!result.complete)process.exitCode=1;
 }catch{console.error('S06 evidence unavailable or unsafe; no upload.');process.exitCode=1;}
}
