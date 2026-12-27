import test from 'node:test';
import assert from 'node:assert/strict';
import {project} from '../../scripts/s06-ci-evidence.mjs';
const sha='f'.repeat(40),counts=good=>['tests 1','suites 0','pass '+Number(good),'fail '+Number(!good),'cancelled 0','skipped 0','todo 0'].map(x=>'# '+x).join('\n');
const triple=v=>[v,v,v],stats={n:1,p50Ms:8,p95Ms:9,maxMs:10},samples=Array.from({length:5},()=>({queries:2,bytes:999,ms:7}));
const state={total:7,done:1,pending:3,failed:3,unavailable:3,handlerfailed:0,attempts:17};
const queue=triple({...state,receipts:1,byTopic:{other:state}});
const profile=Object.fromEntries(['serverMs','sqlMs','identitySqlMs','inventorySqlMs','otherSqlMs','poolWaitMs','poolCheckouts','calls'].map(k=>[k,{p50:5,p95:8}]));
const data={currentSchema:"0031",identities:{employees:3,sessionsPerEmployee:10,eachEmployeeGrantedStores:1,checkedOtherStoreDenials:3},workerBefore:queue,workerAfter:queue,exported:triple({bytes:9000,httpStatus:200,worksheets:1,correctProperty:true,validArchiveAndDigest:true}),roomStatusServerProfile:{allN:30,slowest5pctN:2,slowCutMs:900,all:profile,slowest5pct:profile,apiProcesses:2},checkoutSHA:sha,requests:500,httpStatuses:{200:499,201:1},recommendedOnly:{roomStatusP95Ms:800,postingP95Ms:1000,roomStatusWithin:true,postingWithin:true},requestedSeconds:900,actualSeconds:901,intervalPerSessionMs:5000,peakInFlight:30,stores:3,tenants:2,sessions:30,availableCPUs:2,memoryBytes:10000,errorCount:0,businessConflictCount:0,comparison:triple({zero:samples,loaded:samples,history:{rows:10000,pages:200,bodyBytes:999}}),tenNotificationMs:Array(10).fill(2),counts:triple(3),postedCents:triple(1),booked:triple(4),successfulDailyClose:triple(true),successfulExports:triple(true),latency:Object.fromEntries(['roomStatus','posting','export','reservation','dailyClose','exportDownloadVerify'].map(k=>[k,stats]))};
test('safe evidence extracts numbers; ignores unrecognized rows, names, hardware free text and user text',()=>{
 const marker='DO_NOT_EXPORT_CLIENT_NOTE';const cap={...data,cpu:marker,errors:[{message:marker}],latency:{...data.latency,[marker]:stats}};
 const x=project('# '+marker+'\n'+counts(true),JSON.stringify(cap),sha);assert.ok(x.complete);assert.equal(x.capacity.comparison[2].history.rows,10000);
 assert.equal(x.capacity.latency.posting.p95Ms,9);assert.equal(x.capacity.workerAfter[0].receipts,1);assert.equal(x.capacity.roomStatusServerProfile.all.calls.p95,8);assert.ok(!JSON.stringify(x).includes(marker));
});
test('retain test ordinal and source coordinates on assertion failure; do not copy failure text',()=>{
 const x=project("not ok 1 - secret-free-text\n  location: '/private/tests/integration-s06/recovery.test.mjs:2:4'\n"+counts(false),null,sha);
 assert.equal(x.complete,false);assert.deepEqual(x.failedTestOrdinals,[1]);assert.equal(x.locations[0].line,2);assert.ok(!JSON.stringify(x).includes('/private'));
});
test('incomplete, short or malformed evidence cannot be certified; explicit credential markers suppress upload',()=>{
 for(const [tap,raw] of [[counts(true),null],[counts(true),'{'],[counts(true),JSON.stringify({...data,actualSeconds:899})],[counts(true),JSON.stringify({...data,checkoutSHA:'a'.repeat(40)})],[counts(true),JSON.stringify({...data,currentSchema:'0030'})],[counts(true),JSON.stringify({...data,errorCount:'0'})],[counts(true)+'\n# pass 1',JSON.stringify(data)],['# Please see postgres://agent:dummy@localhost\n'+counts(false),null],[counts(false),JSON.stringify({...data,cpu:'-----BEGIN PRIVATE KEY-----'})]])assert.throws(()=>project(tap,raw,sha));
});
test('fixed URL evidence binds a synthetic, real-browser readiness assertion to the same commit',async()=>{
 const {previewReport}=await import('../../scripts/s06-ci-evidence.mjs');
 const x={candidate:sha,tree:sha,synthetic:true,apis:2,workers:1,tenants:2,platformCustomers:2,browser:'145.0.1.22',stores:triple({rooms:2,reservations:1})};
 assert.equal(previewReport('junk output',sha),null);
 assert.equal(previewReport('PREVIEW_READY '+JSON.stringify(x),sha).browser,'145.0.1.22');
 assert.throws(()=>previewReport('PREVIEW_READY '+JSON.stringify({...x,candidate:'a'.repeat(40)}),sha));
 assert.throws(()=>previewReport('PREVIEW_READY '+JSON.stringify({...x,browser:null}),sha));
});
test('runtime shared-read proof lists only fixed route labels and the allowed status',()=>{
 const good='# subscription: selected store retained; desk 200; overlapping shared check ok';
 const denied='# ai/config: selected store retained; desk 403; overlapping shared check ok';
 const arbitrary='# /other/store-private/42: selected store retained; desk 200; overlapping shared check ok';
 const x=project([good,denied,arbitrary,counts(false)].join('\n'),null,sha);
 assert.deepEqual(x.sharedReads,[{route:'subscription',deskStatus:200},{route:'ai/config',deskStatus:403}]);
 assert.throws(()=>project([denied,denied,counts(false)].join('\n'),null,sha));
 assert.ok(!JSON.stringify(x).includes('/other/'));
});
test('runtime projects successful B08 completion evidence and slow-store counts, never task payload',()=>{
 const attachment={attachmentJobsDone:2,attachmentJobsFailed:0,attachmentJobsPeerPending:1,attachmentJobsRepeated:0,pendingReceiptDeduplicated:1,preservedAfterRestart:1,firstWorkerCompletionMs:1260.2,restartedWorkerCompletionMs:1244.5,note:'do not upload'};
 const slow={attachmentWaitingStores:1,attachmentPeerJobsDoneWhileWaiting:2,peerWorkMs:15.7};
 const x=project(['# '+JSON.stringify(attachment),'# '+JSON.stringify(slow),counts(false)].join('\n'),null,sha);
 assert.equal(x.runtime[0].attachmentJobsDone,2);assert.equal(x.runtime[1].peerWorkMs,15.7);assert.ok(!JSON.stringify(x).includes('do not upload'));
});
test('capacity topic projection rejects unknown topics and inconsistent counts',()=>{
 const x=project(counts(true),JSON.stringify(data),sha);
 assert.deepEqual(Object.keys(x.capacity.workerAfter[0].byTopic),['other']);
 const bad={...data,workerAfter:triple({...state,receipts:1,byTopic:{'private-topic':state}})};
 assert.throws(()=>project(counts(true),JSON.stringify(bad),sha));
 assert.throws(()=>project(counts(true),JSON.stringify({...data,workerAfter:triple({...state,receipts:1,byTopic:{other:{...state,total:1}}})}),sha));
});

test('rotation failures record only enumerated stage and schema, not arbitrary detail',()=>{
 const x=project(['# rotation failure schema=0031 stage=password-change',
 '# rotation failure schema=0031 stage=old-ready private-failure',
 '# rotation failure schema=0030 stage=private-failure',counts(false)].join('\n'),null,sha);
 assert.deepEqual(x.rotationFailures,[{schema:'0031',stage:'password-change'}]);
 assert.ok(!JSON.stringify(x).includes('private-failure'));
});

test('Windows preview diagnostics project only exact fixed stages, no arbitrary output',async()=>{
 const {previewStages}=await import('../../scripts/s06-ci-evidence.mjs');
 assert.deepEqual(previewStages('PREVIEW_STAGE pg-start\nPREVIEW_STAGE browser-login\nPREVIEW_STAGE unsafe-data\nPREVIEW_STAGE ready arbitrary-user-text\nPREVIEW_STAGE lab-timeout\n'),['pg-start','browser-login','lab-timeout']);
 assert.throws(()=>previewStages('postgres://agent:dummy@localhost'));
});

test('Windows workflow supplies the stage path to CLI even when the smoke times out',async()=>{
 const {readFileSync,writeFileSync,mkdtempSync,rmSync}=await import('node:fs');
 const {tmpdir}=await import('node:os');
 const {join}=await import('node:path');
 const {spawnSync}=await import('node:child_process');
 const workflow=readFileSync(new URL('../../.github/workflows/c01-ci.yml',import.meta.url),'utf8');
 const windows=workflow.slice(workflow.indexOf('\n  windows-s06:'));
 const stagesEnv=/^\s+S06_PREVIEW_STAGE: (.+)$/m.exec(windows)?.[1];
 const producer=/^\s+PMS_PREVIEW_STAGE_FILE: (.+)$/m.exec(windows)?.[1];
 assert.ok(stagesEnv&&producer,'Windows producer and projection must both specify the stage path');
 assert.equal(stagesEnv,producer);
 assert.match(windows,/node scripts\/s06-ci-evidence\.mjs [^\n]+ "\$S06_PREVIEW_STAGE"\s*$/m);
 const dir=mkdtempSync(join(tmpdir(),'s06 projection '));
 try{
  const tap=join(dir,'test.tap'),cap=join(dir,'missing-cap.json'),out=join(dir,'out'),preview=join(dir,'missing-preview.log'),browser=join(dir,'missing-browser.json'),stage=join(dir,'stage trace.log');
  writeFileSync(tap,counts(false));writeFileSync(stage,'PREVIEW_STAGE archive\nPREVIEW_STAGE initdb\nPREVIEW_STAGE private-payload\n');
  const result=spawnSync(process.execPath,['scripts/s06-ci-evidence.mjs',tap,cap,out,sha,preview,browser,stage],{cwd:new URL('../../',import.meta.url),encoding:'utf8'});
  assert.equal(result.status,1,'missing preview and failed suite may not certify');
  const evidence=JSON.parse(readFileSync(join(out,'summary.json'),'utf8'));
  assert.equal(evidence.complete,false);assert.equal(evidence.preview,null);
  assert.deepEqual(evidence.previewStages,['archive','initdb']);
  assert.ok(!JSON.stringify(evidence).includes('private-payload'));
 }finally{rmSync(dir,{recursive:true,force:true});}
});
