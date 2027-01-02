import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,open,stat,rm,writeFile,access} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {nodeProcess,migrations,freePort} from '../helpers/process.mjs';
import {seed,stopWorker,ok,checkIn,audit,account,preview,changes,rp,snapshot,eventual,signIn,choose} from '../integration-b02/helpers.mjs';
import {uri,charge,adjust} from '../integration-b04/fixture.mjs';
const plus=(d,n)=>new Date(Date.parse(d+'T00:00:00Z')+n*86400000).toISOString().slice(0,10);
const p95=values=>[...values].sort((a,b)=>a-b)[Math.ceil(values.length*.95)-1];
const summaryKeys=['activeTotal','arrivalsCount','businessDay','departuresCount','pendingRefundTotal','unsettledTotal'].sort();
const rounded=n=>Math.round(n*100)/100;
const exists=path=>access(path).then(()=>true,()=>false);
const bootProbe=new URL('./overview-capacity-probe.mjs',import.meta.url).href;

// The list intentionally disappears while its current-scope read is invalidated.
// Capture the first completed projection atomically, without polling for the
// expected order ID. A wrong/empty completed list must still fail the assertion.
function completedUnsettledPanel(root=document) {
 const panel=root.querySelector('[data-testid="b09-frontdesk"]');
 if(!panel||panel.querySelector('[role="alert"]'))return false;
 const list=panel.querySelector('[data-testid="b09-unsettled-list"]');
 const empty=panel.querySelector('[data-testid="b09-unsettled-empty"]');
 if(!list&&!empty)return false;
 return {
   ids:list?[...list.querySelectorAll('li')].map(x=>x.dataset.testid.replace('b09-order-','')):[],
   truncated:panel.querySelectorAll('[data-testid="b09-unsettled-truncated"]').length,
 };
}


test('B09 fixture captures the entire first completed panel instead of waiting for the expected ID',()=>{
 let state='pending', ids=[];
 const list={querySelectorAll:()=>ids.map(id=>({dataset:{testid:'b09-order-'+id}}))};
 const panel={querySelector:s=>s.includes('list')&&state==='list'?list:s.includes('empty')&&state==='empty'?{}:null,
   querySelectorAll:()=>state==='list'&&ids.length>1?[{}]:[]};
 const root={querySelector:()=>panel};
 assert.equal(completedUnsettledPanel(root),false);
 state='list';ids=['other-store'];assert.deepEqual(completedUnsettledPanel(root),{ids:['other-store'],truncated:0});
 ids=['target','extra'];assert.deepEqual(completedUnsettledPanel(root),{ids:['target','extra'],truncated:1});
 ids=['target'];const captured=completedUnsettledPanel(root);state='pending';ids=[];
 assert.deepEqual(captured,{ids:['target'],truncated:0});assert.equal(completedUnsettledPanel(root),false);
 state='empty';assert.deepEqual(completedUnsettledPanel(root),{ids:[],truncated:0});
});

test('0024 B09 bounded actual 0/1/10/100/102 unsettled orders; historical refunds, scoped amounts and snapshot reads',{timeout:600000},async t=>{
 const oldEntry=process.env.PMS_B09_CAPACITY_BASE_API_ENTRYPOINT;assert.ok(oldEntry,'fixed 44e74cb compiled 0024 API entrypoint required');
 const tmp=await mkdtemp(join(tmpdir(),'b09-overview-')),counter=join(tmp,'count');
 const originalEnv={NODE_OPTIONS:process.env.NODE_OPTIONS,PMS_B09_CAPACITY_PROBE:process.env.PMS_B09_CAPACITY_PROBE};
 const nodeOptions=[originalEnv.NODE_OPTIONS,'--import='+bootProbe].filter(Boolean).join(' ');
 process.env.NODE_OPTIONS=nodeOptions;process.env.PMS_B09_CAPACITY_PROBE=counter;
 let f;try{
   f=await seed(t,{bootstrapEvidence:false,migrateBeyondB02:async({cwd,ownerUrl,root})=>{
     const run=await nodeProcess(migrations,{cwd,args:['up','0024'],env:{DATABASE_URL:ownerUrl}}).exited;
     assert.equal(run.code,0,run.stderr);assert.equal((await root.query('select max(version) v from pms_meta.schema_migrations')).rows[0].v,'0024');
   }});
 }finally{
   for(const [k,v] of Object.entries(originalEnv))if(v===undefined)delete process.env[k];else process.env[k]=v;
   t.after(()=>rm(tmp,{recursive:true,force:true,maxRetries:4}));
 }
 await stopWorker(f);
 const [s,s2,s3]=f.stores,a=s.admin,db=f.root,currentPid=f.firstApiPid;
 const port=await freePort(),oldOrigin='http://127.0.0.1:'+port;
 const oldProcess=nodeProcess(oldEntry,{cwd:process.cwd(),env:{DATABASE_URL:f.dbUrls.web,PMS_IDENTITY_DATABASE_URL:f.dbUrls.auth,PMS_HOST:'127.0.0.1',PMS_PORT:String(port),PMS_ORIGIN:oldOrigin,NODE_OPTIONS:nodeOptions,PMS_B09_CAPACITY_PROBE:counter}});
 let baseline;
 const probeOffset=async pid=>(await stat(counter+'.'+pid)).size;
 async function probeSince(pid,offset){
   const file=await open(counter+'.'+pid,'r');
   try{
     const bytes=Buffer.alloc((await file.stat()).size-offset);
     let read=0;while(read<bytes.length){const part=await file.read(bytes,read,bytes.length-read,offset+read);assert.ok(part.bytesRead>0,'probe append ended early');read+=part.bytesRead;}
     return bytes.toString('utf8').split('\n').filter(Boolean).map(line=>JSON.parse(line));
   }finally{await file.close();}
 }
 const payload=async(client,day,summary=false,role='admin')=>client.page.evaluate(async url=>{
   const start=performance.now();try{
     const response=await fetch(url,{signal:AbortSignal.timeout(45000)}),raw=await response.text();
     return {status:response.status,elapsedMs:performance.now()-start,bytes:new TextEncoder().encode(raw).byteLength,body:JSON.parse(raw)};
   }catch(e){return {status:0,elapsedMs:performance.now()-start,bytes:0,error:e?.name??'unknown'};}
 },'/api/saas/v1'+client.prefix+'shifts/overview?'+new URLSearchParams({role,day,selectionVersion:String(client.selectionVersion),...(summary?{summary:1}:{})}));
 const measure=async(client,pid,day,summary)=>{
   const before=await probeOffset(pid),r=await payload(client,day,summary);
   const added=await probeSince(pid,before);
   const phases=Object.fromEntries(['count','candidates','batch','single-account'].map(k=>[k,added.filter(x=>x.kind===k).length]));
   const phaseTimings={};
   for(const x of added){const entry=phaseTimings[x.phase]??={calls:0,totalMs:0,maxMs:0};entry.calls++;entry.totalMs=rounded(entry.totalMs+x.elapsedMs);entry.maxMs=Math.max(entry.maxMs,x.elapsedMs);}
   const failedQueries=added.filter(x=>x.outcome==='error');
   const slowest=[...added].sort((a,b)=>b.elapsedMs-a.elapsedMs).slice(0,3);
   return {...r,queries:added.length,phases,elapsedMs:rounded(r.elapsedMs),phaseTimings,failedQueries,slowest};
 };
 function checkedMeasurement(stage,sample,endpoint,metric){
   if(metric.status!==200||metric.failedQueries.length){
     const {body,...details}=metric;
     t.diagnostic('B09 capacity read diagnosis '+JSON.stringify({stage,sample,endpoint,...details,
       responseCode:body?.code??null,requestId:body?.request_id??null}));
   }
 }
 const observations=[];
 async function stage(name,day,expected){
   const [active,pending,arrivals,departures]=expected,total=active+pending;
   let body;const detail=[],summary=[],oldDetail=[],oldSummary=[];
   for(let i=0;i<5;i++){
     const now=await measure(a,currentPid,day,false);checkedMeasurement(name,i+1,'candidate-detail',now);assert.equal(now.status,200,JSON.stringify(now.body));assert.ok(now.queries>0);assert.deepEqual(now.phases,{count:1,candidates:1,batch:active>0?9:0,'single-account':0});body=now.body;
     assert.deepEqual([body.activeTotal,body.pendingRefundTotal,body.arrivalsCount,body.departuresCount,body.unsettledTotal,body.unsettled.length,body.unsettledTruncated],[active,pending,arrivals,departures,total,Math.min(total,100),total>100]);
     const report=await measure(a,currentPid,day,true);checkedMeasurement(name,i+1,'candidate-summary',report);assert.equal(report.status,200);assert.ok(report.queries>0);assert.deepEqual(report.phases,{count:1,candidates:0,batch:0,'single-account':0});
     assert.deepEqual(Object.keys(report.body).sort(),summaryKeys);assert.deepEqual(report.body,Object.fromEntries(summaryKeys.map(k=>[k,body[k]])));
     const old=await measure(baseline,oldProcess.child.pid,day,false);checkedMeasurement(name,i+1,'baseline-detail',old);
     const oldS=await measure(baseline,oldProcess.child.pid,day,true);checkedMeasurement(name,i+1,'baseline-summary',oldS);
     assert.equal(old.status,200,'fixed baseline read failed at '+name+' '+JSON.stringify({status:old.status,error:old.error??old.body?.code??null,elapsedMs:old.elapsedMs,queries:old.queries}));assert.deepEqual(old.body,body,'old and new return same business facts');
     assert.equal(oldS.status,200);assert.deepEqual(oldS.body,report.body);
     const strip=({body:_body,phaseTimings:_timings,failedQueries:_failed,slowest:_slowest,...metric})=>metric;detail.push(strip(now));summary.push(strip(report));oldDetail.push(strip(old));oldSummary.push(strip(oldS));
   }
   observations.push({stage:name,active,pending,total,detail,summary,oldDetail,oldSummary,p95Ms:{detail:p95(detail.map(x=>x.elapsedMs)),summary:p95(summary.map(x=>x.elapsedMs)),oldDetail:p95(oldDetail.map(x=>x.elapsedMs)),oldSummary:p95(oldSummary.map(x=>x.elapsedMs))}});
   t.diagnostic('B09 capacity observation '+JSON.stringify(observations.at(-1)));
   return body;
 }
 const history=[];
 try{
   await oldProcess.waitFor('PMS_API_LISTENING');await oldProcess.waitForPage(oldOrigin,'栖云智宿 PMS · 工程底座');baseline=await f.client(oldOrigin,s.scope,s.owner);
   const day=s.day,d2=plus(day,2),today=plus(day,3),end=plus(day,4);
   await stage('0',day,[0,0,0,0]);
   const rooms=[];
   for(let i=0;i<4;i++){
     const room=i===0?s.room:await s.makeRoom(String(101+i));rooms.push(room);
     const id=await s.book(room,day,d2,'CAP-HIST-'+i);
     await checkIn(a,id,room,{roomPaymentCents:s.first+s.second+3000,roomPaymentMethod:'bank_transfer'});
     const original=ok(await a.post(uri(id),charge(day,3000)));history.push({id,room,original:original.id,credit:1201+i});
     if(i===0){const one=await stage('1',day,[1,0,1,0]);const v=await account(a,id);assert.deepEqual([one.unsettled[0].postedBalanceCents,one.unsettled[0].plannedBalanceCents],[v.postedBalanceCents,v.plannedBalanceCents]);}
   }
   const zeroRoom=await s.makeRoom('105');rooms.push(zeroRoom);const zeroId=await s.book(zeroRoom,day,d2,'CAP-ZERO');await checkIn(a,zeroId,zeroRoom,{roomPaymentCents:s.first+s.second,roomPaymentMethod:'bank_transfer'});
   await audit(a);await audit(a);
   for(const item of history){const quote=ok(await a.get(rp(item.id,'checkout-preview')));assert.equal(quote.balanceCents,0);ok(await a.post(rp(item.id,'check-out'),{quoteVersion:quote.quoteVersion}));
     const reduced=ok(await a.post(uri(item.id)+'/'+item.original+'/reduce',adjust(d2,item.credit)));assert.equal(reduced.pendingRefundCents,item.credit);
     const board=ok(await a.get('workbench',{role:'admin',days:1})),task=board.cleaningOrders.find(x=>x.roomId===item.room);assert.ok(task);ok(await a.post('cleaning-orders/'+task.id+'/confirm',{role:'admin'}));
   }
   const zeroQuote=ok(await a.get(rp(zeroId,'checkout-preview')));assert.equal(zeroQuote.balanceCents,0);ok(await a.post(rp(zeroId,'check-out'),{quoteVersion:zeroQuote.quoteVersion}));const zboard=ok(await a.get('workbench',{role:'admin',days:1}));const ztask=zboard.cleaningOrders.find(x=>x.roomId===zeroRoom);assert.ok(ztask);ok(await a.post('cleaning-orders/'+ztask.id+'/confirm',{role:'admin'}));assert.equal((await account(a,zeroId)).pendingRefundCents,0);
   const catalog=ok(await a.call('/me/catalog?selectionVersion='+a.selectionVersion)),retired=catalog.rooms.find(x=>x.id===rooms[0]);assert.ok(retired);
   ok(await a.catalog('room.enabled',{roomId:rooms[0],revision:retired.revision,enabled:false}));
   for(const d of [today,end])ok(await a.post('daily-rates',{roomTypeId:s.type,date:d,cents:s.second,revision:null}));
   const special=await s.book(rooms[1],d2,today,'CAP-SPECIAL');
   await checkIn(a,special,rooms[1],{depositWaived:false,depositCents:10000,depositMethod:'pos_card',roomPaymentCents:1000,roomPaymentMethod:'bank_transfer'});
   const extend={newEnd:end};const eq=await preview(a,special,'extend',extend);ok(await a.post(rp(special,'extend'),changes(eq,extend)));
   ok(await a.post(rp(special,'price-adjustments'),{role:'admin',deltaCents:200,reason:'合成容量核对改价'}));
   ok(await a.post(uri(special),charge(d2,100)));
   const paid=ok(await a.get(rp(special,'folio'))).entries.find(x=>x.category==='room_payment'&&x.method==='bank_transfer');assert.ok(paid);
   await audit(a);
   ok(await a.post(rp(special,'folio'),{category:'room_payment',method:'bank_transfer',cents:100,originalId:paid.id}));
   const specialAccount=await account(a,special);
   assert.deepEqual([specialAccount.plannedCents,specialAccount.postedBalanceCents,specialAccount.plannedBalanceCents],[s.second*2+200,s.second+100+100-900,s.second*2+200+100-900-10000]);
   ok(await a.post('hourly-rules',{roomTypeId:s.type,baseMinutes:90,bufferMinutes:17,graceMinutes:0,cents:7200,revision:null}));
   const hourly=ok(await a.post('reservations',{kind:'hourly',roomTypeId:s.type,roomId:rooms[2],begin:today+'T09:00',end:today+'T10:30',channel:'FIXTURE',channelOrderNo:'CAP-HOURLY'})).id;
   await checkIn(a,hourly,rooms[2],{depositWaived:false,depositCents:1200,depositMethod:'pos_card',roomPaymentCents:6000,roomPaymentMethod:'bank_transfer'});
   const generic=new Set();
   async function add(n){for(let i=generic.size;i<n;i++){
     const room=i<2?rooms[3+i]:await s.makeRoom(String(200+i));const id=await s.book(room,today,end,'CAP-ACTIVE-'+i);await checkIn(a,id,room);generic.add(id);
   }}
   await add(4);await stage('10',today,[6,4,5,0]);
   await add(94);
   const hundred=await stage('100',today,[96,4,95,0]);
   assert.ok(hundred.unsettled.some(x=>x.reservationId===hourly));
   // On this isolated fixture only, hold the actual ledger table to prove a
   // PostgreSQL statement timeout is classified before the HTTP assertion.
   // This is a diagnostic control, not a reproduction of the Windows root cause.
   let blocked;
   await db.query('BEGIN');
   try{
     await db.query('LOCK TABLE pms_app.folio_entries IN ACCESS EXCLUSIVE MODE');
     blocked=await measure(a,currentPid,today,false);
     checkedMeasurement('100-controlled-ledger-wait',1,'candidate-detail',blocked);
   }finally{await db.query('ROLLBACK');}
   assert.equal(blocked.status,503);assert.equal(blocked.body.code,'REQUEST_TIMEOUT');
   assert.ok(blocked.failedQueries.some(x=>x.kind==='batch'&&x.phase==='folio'&&x.sqlState==='57014'),
     'genuine PostgreSQL timeout must identify the failed phase, not infer it from a 503');
   const restored=await measure(a,currentPid,today,false);
   checkedMeasurement('100-after-ledger-release',1,'candidate-detail',restored);
   assert.equal(restored.status,200);assert.deepEqual(restored.body,hundred);
   assert.deepEqual(restored.phases,{count:1,candidates:1,batch:9,'single-account':0});
   await add(96);
   const loaded=await stage('102',today,[98,4,97,0]);
   const ordered=(await db.query("SELECT id FROM pms_app.reservations WHERE (tenant_id,property_id)=($1,$2) AND status='checked_in' ORDER BY begin_at,id",[s.scope.tenantId,s.scope.propertyId])).rows.map(x=>x.id);
   const pendingIds=history.map(x=>x.id).sort();
   for(const result of [hundred,loaded]){
     assert.deepEqual(result.unsettled.slice(0,4).map(x=>x.reservationId),pendingIds);
     for(const item of result.unsettled){
       const closed=history.find(x=>x.id===item.reservationId);
       if(closed)assert.deepEqual([item.status,item.settlementClosed,item.postedBalanceCents,item.plannedBalanceCents,item.pendingRefundCents],['checked_out',true,null,null,closed.credit]);
       else if(item.reservationId===special)assert.deepEqual([item.postedBalanceCents,item.plannedBalanceCents],[specialAccount.postedBalanceCents,specialAccount.plannedBalanceCents]);
       else if(item.reservationId===hourly)assert.deepEqual([item.postedBalanceCents,item.plannedBalanceCents],[1200,0]);
       else {assert.ok(generic.has(item.reservationId));assert.deepEqual([item.status,item.settlementClosed,item.postedBalanceCents,item.plannedBalanceCents,item.pendingRefundCents],['checked_in',false,0,s.second,0]);}
     }
   }
   assert.deepEqual(loaded.unsettled.map(x=>x.reservationId),[...pendingIds,...ordered].slice(0,100));
   assert.equal(new Set(loaded.unsettled.map(x=>x.reservationId)).size,100);assert.ok(!loaded.unsettled.some(x=>x.reservationId===zeroId));
   const physical=(await db.query('SELECT count(*)::int n FROM pms_app.rooms WHERE (tenant_id,property_id)=($1,$2)',[s.scope.tenantId,s.scope.propertyId])).rows[0].n;assert.ok(physical<100);
   const base=observations.find(x=>x.stage==='1'),zero=observations[0];
   for(const obs of observations.filter(x=>['10','100','102'].includes(x.stage))){
     assert.ok(obs.detail.every(x=>x.queries<=Math.max(...base.detail.map(y=>y.queries))+3),'detail SQL calls must remain bounded, not scale per order');
     assert.ok(obs.summary.every(x=>x.queries<=Math.max(...zero.summary.map(y=>y.queries))+2),'summary SQL calls remain constant');
     assert.ok(obs.oldDetail.every(x=>x.queries>Math.max(...obs.detail.map(y=>y.queries))),'fixed old baseline must show more queries for multiple active orders');
   }
   const desk=await f.client(f.secondApi,s.scope,s.desk);
   const gate=counter+'.'+currentPid;await writeFile(gate+'.arm','one legitimate read');
   const reading=payload(a,today);let written;
   try{
     await eventual(()=>exists(gate+'.seen'),'count query did not enter controlled read phase',15000);
     written=ok(await desk.post(rp(special,'folio'),{role:'frontdesk',category:'room_payment',method:'bank_transfer',cents:1}));assert.ok(written.id);
   }finally{await writeFile(gate+'.release','resume real query');}
   const coherent=await reading;assert.equal(coherent.status,200);
   const oldBalance=loaded.unsettled.find(x=>x.reservationId===special),same=coherent.body.unsettled.find(x=>x.reservationId===special);
   assert.deepEqual(same,oldBalance,'one response must keep the original read snapshot across concurrent payment');
   const after=(await payload(a,today)).body.unsettled.find(x=>x.reservationId===special);
   assert.deepEqual([after.postedBalanceCents,after.plannedBalanceCents],[oldBalance.postedBalanceCents-1,oldBalance.plannedBalanceCents-1]);
   await rm(gate+'.seen',{force:true});await rm(gate+'.release',{force:true});await writeFile(gate+'.arm','refund during read');
   const refundRead=payload(a,today);try{await eventual(()=>exists(gate+'.seen'),'refund count query phase',15000);ok(await desk.post(rp(special,'folio'),{role:'frontdesk',category:'room_payment',method:'bank_transfer',cents:1,originalId:written.id}));}finally{await writeFile(gate+'.release','resume');}
   const refundSnapshot=await refundRead;assert.equal(refundSnapshot.status,200);assert.deepEqual(refundSnapshot.body.unsettled.find(x=>x.reservationId===special),after);assert.deepEqual((await payload(a,today)).body.unsettled.find(x=>x.reservationId===special),oldBalance);
   assert.deepEqual(ok(await desk.get('shifts/overview',{role:'frontdesk',day:today})).unsettled,(await payload(a,today)).body.unsettled);
   const other=[];for(const x of [s2,s3]){const id=await x.book();await checkIn(x.admin,id,x.room);other.push(id);}
   const housekeeping='capacity-cleaner';await f.employee(housekeeping,[[s,'housekeeping']]);const hk=await f.client(f.secondApi,s.scope,housekeeping);
   const beforeReads=await snapshot(db);
   assert.equal((await hk.get('shifts/overview',{role:'housekeeping',day:today})).status,403);
   assert.equal((await a.get('shifts/overview',{day:today})).status,403);
   for(const [i,x] of [s2,s3].entries())assert.deepEqual(ok(await x.admin.get('shifts/overview',{role:'admin',day:x.day})).unsettled.map(r=>r.reservationId),[other[i]]);
   const page=await f.browser.newPage({viewport:{width:1440,height:900}}),requests=[],trace=[];
   const observe=url=>{const u=new URL(url);return /\/(workbench|shifts\/overview)$/.test(u.pathname)?{path:u.pathname,day:u.searchParams.get('day'),days:u.searchParams.get('days'),role:u.searchParams.get('role'),summary:u.searchParams.get('summary')}:null;};
   page.on('request',r=>{const u=new URL(r.url());if(u.pathname.endsWith('/shifts/overview'))requests.push({path:u.pathname,summary:u.searchParams.get('summary')});});
   page.on('response',r=>{const o=observe(r.url());if(o&&r.request().method()==='GET')trace.push({...o,status:r.status()});});
   page.on('requestfailed',r=>{const o=observe(r.url());if(o&&r.method()==='GET')trace.push({...o,failed:r.failure()?.errorText??'unknown'});});
   const ready=(store,roomNo)=>page.waitForFunction(({label,day,roomNo})=>document.querySelector('[data-testid="c09-store"]')?.textContent===label&&document.querySelector('[data-testid="c09-day"]')?.textContent==='营业日 '+day&&document.querySelector('[data-testid="b07-connection"]')?.textContent==='已连接'&&document.querySelector('[data-testid="c09-role"]')?.textContent==='老板 / 管理员'&&document.querySelector('[data-testid="c09-room-'+roomNo+'"]')?.getAttribute('data-kind')==='stay',{label:store.label,day:store===s?today:store.day,roomNo});
   try{
     await signIn(page,s.api,s.owner);await choose(page,s,'店长');await ready(s,'102');
     await eventual(async()=>await page.getByTestId('c10-owner-kpi').locator('.c09-kpi-value strong').last().innerText()==='102','owner total');
     assert.ok(requests.length>0&&requests.every(r=>r.summary==='1'),'owner KPI only asks for counts');
     await page.getByTestId('b09-unsettled-open').click();const panel=page.getByTestId('b09-frontdesk'),truncated=panel.getByTestId('b09-unsettled-truncated');await truncated.waitFor();
     assert.match(await truncated.innerText(),/前 100 条，共 102 条.*待退款优先/);
     assert.deepEqual(await panel.getByTestId('b09-unsettled-list').locator('li').evaluateAll(xs=>xs.slice(0,4).map(x=>x.dataset.testid.replace('b09-order-',''))),pendingIds);
     await page.getByRole('dialog').getByRole('button',{name:'关闭操作',exact:true}).click();
     await choose(page,s2,'店长');
     await ready(s2,'101');
     await eventual(async()=>await page.getByTestId('c10-owner-kpi').locator('.c09-kpi-value strong').last().innerText()==='1','normal switched owner total');
     assert.equal(await page.getByTestId('b09-frontdesk').count(),0);
     await page.getByTestId('b09-unsettled-open').click();
     await page.getByRole('dialog',{name:'未结清订单',exact:true}).waitFor();
     const completed=await page.waitForFunction(completedUnsettledPanel);
     const otherSnapshot=await completed.jsonValue();await completed.dispose();
     assert.deepEqual(otherSnapshot.ids,[other[0]]);
     assert.equal(otherSnapshot.truncated,0);
     assert.equal(otherSnapshot.ids.filter(id=>id===pendingIds[0]).length,0);
   }catch(error){
     const state=await page.evaluate(()=>({store:document.querySelector('[data-testid="c09-store"]')?.textContent??null,day:document.querySelector('[data-testid="c09-day"]')?.textContent??null,role:document.querySelector('[data-testid="c09-role"]')?.textContent??null,connection:document.querySelector('[data-testid="b07-connection"]')?.textContent??null,room101:document.querySelector('[data-testid="c09-room-101"]')?.getAttribute('data-kind')??null,dialog:document.querySelector('[role="dialog"]')?.getAttribute('aria-label')??null,panel:document.querySelector('[data-testid="b09-frontdesk"]')?.textContent?.slice(0,300)??null})).catch(()=>null);
     t.diagnostic('B09 capacity store switch not confirmed '+JSON.stringify({state,trace:trace.slice(-30)}));
     throw error;
   }finally{await page.close();}
   assert.deepEqual(await snapshot(db),beforeReads,'reads, role-denied requests and UI store switches never rewrite business history');
   // A real same-day early checkout changes the selected set; the already
   // started response must still match the original count and candidates.
   const closing=loaded.unsettled.find(x=>generic.has(x.reservationId)).reservationId;
   const closeQuote=ok(await desk.get(rp(closing,'checkout-preview')));
   await rm(gate+'.seen',{force:true});await rm(gate+'.release',{force:true});
   await writeFile(gate+'.arm','checkout during read');const closingRead=payload(a,today);
   try{
     await eventual(()=>exists(gate+'.seen'),'checkout count query phase',15000);
     ok(await desk.post(rp(closing,'check-out'),{role:'frontdesk',quoteVersion:closeQuote.quoteVersion,earlyCheckoutFeeCents:0}));
   }finally{await writeFile(gate+'.release','resume');}
   const closingSnapshot=await closingRead;assert.equal(closingSnapshot.status,200);assert.deepEqual(closingSnapshot.body,loaded);
   const closedProjection=await payload(a,today);assert.equal(closedProjection.status,200);assert.equal(closedProjection.body.unsettledTotal,101);
   assert.equal(closedProjection.body.activeTotal,97);assert.ok(!closedProjection.body.unsettled.some(x=>x.reservationId===closing));

   // Extra synthetic stress: exactly 100 currently occupied rooms, no
   // history-refund rows to reduce the number of account projections.
   // This is a stress fixture, not a new limit or target-hotel policy.
   const stress=await f.client(f.firstApi,s2.scope,s2.owner),oldStress=await f.client(oldOrigin,s2.scope,s2.owner);
   const stressIds=[other[0]];
   for(let i=1;i<100;i++){const room=await s2.makeRoom(String(400+i));const id=await s2.book(room);await checkIn(s2.admin,id,room);stressIds.push(id);}
   const stressSamples=[];
   try{
     for(let i=0;i<5;i++){
       const next=await measure(stress,currentPid,s2.day,false);checkedMeasurement('pure-100',i+1,'candidate-detail',next);
       const old=await measure(oldStress,oldProcess.child.pid,s2.day,false);checkedMeasurement('pure-100',i+1,'baseline-detail',old);
       assert.equal(next.status,200);assert.equal(old.status,200,'fixed baseline pure 100 read '+JSON.stringify({status:old.status,error:old.error??old.body?.code??null,elapsedMs:old.elapsedMs,queries:old.queries}));
       assert.equal(next.body.activeTotal,100);assert.equal(next.body.pendingRefundTotal,0);assert.equal(next.body.unsettledTotal,100);assert.equal(next.body.unsettledTruncated,false);
       assert.deepEqual(next.body,old.body);assert.deepEqual(next.body.unsettled.map(x=>x.reservationId).sort(),stressIds.sort());
       assert.ok(next.body.unsettled.every(x=>x.postedBalanceCents===0&&x.plannedBalanceCents===s2.first+s2.second));
       assert.deepEqual(next.phases,{count:1,candidates:1,batch:9,'single-account':0});
       assert.equal(old.phases['single-account'],100);assert.ok(old.queries>next.queries);
       const strip=({body:_body,phaseTimings:_timings,failedQueries:_failed,slowest:_slowest,...metric})=>metric;stressSamples.push({new:strip(next),old:strip(old)});
     }
     t.diagnostic('B09 pure 100 active '+JSON.stringify({samples:stressSamples,newP95Ms:p95(stressSamples.map(x=>x.new.elapsedMs)),oldP95Ms:p95(stressSamples.map(x=>x.old.elapsedMs))}));
   }finally{await stress.page.close();await oldStress.page.close();}

   t.diagnostic(JSON.stringify({physicalRooms:physical,capacity:102,samples:5,latency:'observed p95 of 5 samples only, probe overhead included, not SLA',queryCount:'all actual pg Client calls including authentication, role/scope, transaction begin/commit/cleanup and SQL',sameSnapshotRace:true}));
 }finally{
   await baseline?.page.close();const outcome=await oldProcess.stop();assert.ok(outcome.code===0||process.platform==='win32'&&outcome.signal==='SIGTERM');
 }
});
