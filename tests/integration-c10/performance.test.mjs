import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {artifact,browserDesk,DAY,eventual,NS,ok,screenshot,seed} from './fixture.mjs';
import {plans,reservationScans} from './performance-plans.mjs';

const historyCount=10000, expectedPages=200;
const elapsed=start=>Math.round((performance.now()-start)*100)/100;
const median=nums=>[...nums].sort((a,b)=>a-b)[Math.floor(nums.length/2)];

test('C10 A11: 0 vs 10,000 history, 200 pages, two ten-notification rounds, measured query plans', {timeout:180000}, async t=>{
  const tmp=await mkdtemp(join(tmpdir(),'c10-a11-'));
  const countFile=join(tmp,'counts.ndjson');
  const env={NODE_OPTIONS:process.env.NODE_OPTIONS,PMS_C10_A11_PROBE:process.env.PMS_C10_A11_PROBE};
  process.env.NODE_OPTIONS=[env.NODE_OPTIONS,'--import='+new URL('./performance-probe.mjs',import.meta.url).href].filter(Boolean).join(' ');
  process.env.PMS_C10_A11_PROBE=countFile;
  const restore=()=>{for(const [key,val] of Object.entries(env))if(val===undefined)delete process.env[key];else process.env[key]=val;};
  let f;
  try { f=await seed(t,{bootstrapEvidence:'C10-A11-bootstrap.json'}); } finally {
    restore();
    // C10 fixture's t.after owns browser/process/PG cleanup, registered first.
    t.after(()=>rm(tmp,{recursive:true,force:true,maxRetries:4}));
  }
  const store=f.stores[0],{page}=await browserDesk(f,store);
  const boardPath=NS+'/properties/'+store.scope.propertyId+'/workbench';
  const historyPath=NS+'/properties/'+store.scope.propertyId+'/history';
  const changesPath=boardPath+'/changes';
  const boardMatches=r=>new URL(r.url()).pathname===boardPath;
  const frontLines=async()=> (await readFile(countFile+'.'+f.firstApiPid,'utf8')).trim().split('\n').filter(Boolean);
  const sqlCount=async()=> (await frontLines()).length;
  const captured=async()=> (await frontLines()).findLast(line=>line!=='null');
  const parseBoard=async()=>JSON.parse(await captured());
  const rateRoom='102';
  await store.makeRoom(rateRoom);
  const activeId=await store.book();
  const activeCard=page.getByTestId('c09-room-101');
  const rateCard=page.getByTestId('c09-room-'+rateRoom);
  const observations=new Map(),browserTrace=[];
  function trace(event) {
    browserTrace.push(event);
    if(browserTrace.length>32)browserTrace.shift();
  }
  page.on('response',res=>{
    const pathname=new URL(res.url()).pathname;
    if(pathname!==changesPath&&pathname!==boardPath)return;
    const kind=pathname===changesPath?'notice':'board';
    if(!res.ok()){trace({kind,status:res.status()});return;}
    void res.json().then(body=>{
      if(kind==='notice')observations.set(body.version,performance.now());
      const rate=body.rates?.find(v=>v.room_type_id===store.type&&v.stay_date===DAY);
      trace({kind,status:res.status(),version:body.version,rate:rate?.cents});
    }).catch(()=>trace({kind,status:res.status(),bodyUnavailable:true}));
  });
  page.on('requestfailed',req=>{
    const pathname=new URL(req.url()).pathname;
    if(pathname===changesPath||pathname===boardPath)
      trace({kind:pathname===changesPath?'notice':'board',failure:req.failure()?.errorText??'unknown'});
  });
  function validate(shape,raw) {
    assert.ok(shape.reservations.some(r=>r.id===activeId),'active order missing from bounded board');
    assert.equal(shape.reservations.length,1);
    assert.doesNotMatch(raw,/QA-HIST-/);
  }
  async function cold() {
    const before=await sqlCount(),start=performance.now();
    const [response]=await Promise.all([page.waitForResponse(r=>boardMatches(r)&&r.ok()),page.reload({waitUntil:'domcontentloaded'})]);
    const body=await response.text(),shape=JSON.parse(body);
    await activeCard.waitFor();
    const firstCardMs=elapsed(start);validate(shape,body);
    const query=new URL(response.url()).searchParams;
    assert.ok(query.get('selectionVersion'));
    const queries=await sqlCount()-before;
    assert.ok(queries>0,'test probe must observe the first API querying PG17');
    return {metrics:{sqlQueries:queries,responseBytes:Buffer.byteLength(body),firstCardMs},shape,query:{selectionVersion:query.get('selectionVersion'),role:query.get('role')}};
  }
  async function visitHistory(query,traverse) {
    const before=await sqlCount(),start=performance.now();
    const out=await page.evaluate(async({path,query,traverse})=>{
      const pages=[];let cursor=null;
      do {
        const begin=performance.now();
        const params=new URLSearchParams({...query,...(cursor?{cursor}:{})});
        const response=await fetch(path+'?'+params);
        if(!response.ok)throw new Error('history page '+(pages.length+1)+' status '+response.status);
        const bytes=await response.arrayBuffer(),body=JSON.parse(new TextDecoder().decode(bytes));
        const rows=body.reservations,next=body.nextCursor;
        if(!Array.isArray(rows)||rows.length>50||pages.length>=201||
          (next!==null&&(typeof next!=='string'||next===cursor)))throw new Error('bad history window');
        pages.push({ids:rows.map(x=>x.id),statuses:rows.map(x=>x.status),bytes:bytes.byteLength,elapsedMs:performance.now()-begin,cursor,next});
        cursor=next;
      } while(traverse&&cursor);
      return pages;
    },{path:historyPath,query,traverse});
    return {sqlQueries:await sqlCount()-before,bytes:out.reduce((a,r)=>a+r.bytes,0),elapsedMs:elapsed(start),pages:out};
  }
  async function openHistory(expectedHasNext) {
    const before=await sqlCount(),start=performance.now();
    const [response]=await Promise.all([
      page.waitForResponse(r=>new URL(r.url()).pathname===historyPath&&r.ok()),
      page.getByRole('button',{name:'历史订单',exact:true}).click(),
    ]);
    const next=page.getByTestId('c09-history-next');
    await next.waitFor();
    assert.equal(await next.isEnabled(),expectedHasNext);
    const listReadyMs=elapsed(start),raw=await response.body();
    return {listReadyMs,sqlQueries:await sqlCount()-before,responseBytes:raw.byteLength};
  }
  // Drive notifications from the second API with the same update shape in both
  // runs. 102 remains available and visibly shows the exact new daily rate.
  const mutator=await f.client(f.secondApi,store.scope,store.owner);
  async function notifyRound(initial,startCents) {
    const samples=[];
    let state=initial;
    for(let i=0;i<10;i++){
      const cents=startCents+i,start=performance.now(),before=await sqlCount();
      const previous=state.version;
      const priorRate=state.rates.find(r=>r.room_type_id===store.type&&r.stay_date===DAY);
      assert.ok(priorRate);
      let response;
      try {
        // Real poll cadence is 3.5s. Allow four intervals under scheduler
        // contention, and retain request evidence if no matching result arrives.
        [response]=await Promise.all([
          page.waitForResponse(async r=>boardMatches(r)&&r.ok()&&(await r.json().catch(()=>null))?.rates.some(v=>v.room_type_id===store.type&&v.stay_date===DAY&&v.cents===cents),{timeout:15000}),
          mutator.post('daily-rates',{roomTypeId:store.type,date:DAY,cents,revision:priorRate.revision}).then(ok),
        ]);
      } catch(error) {
        await artifact('c10-a11-notification-error.json',{attempt:i+1,cents,previousVersion:previous,browserTrace});
        throw error;
      }
      const body=await response.text();state=JSON.parse(body);validate(state,body);
      assert.notEqual(state.version,previous);
      await eventual(()=>observations.has(state.version),'changed projection was not preceded by matching notice');
      await eventual(async()=> (await rateCard.innerText()).includes((cents/100).toFixed(2)), 'price did not reach visible room card');
      const count=await sqlCount()-before;
      assert.ok(count>0);
      samples.push({n:i+1,cents,version:state.version,sqlQueries:count,responseBytes:Buffer.byteLength(body),
        notificationToCardMs:Math.round((performance.now()-observations.get(state.version))*100)/100,remoteWriteThroughCardMs:elapsed(start)});
    }
    assert.equal(new Set(samples.map(r=>r.version)).size,10);
    return samples;
  }
  const baseline=[]; // Keep browser reload samples serial, not overlapping.
  for(let i=0;i<3;i++)baseline.push(await cold());
  const baselinePlans=await plans(f.root,store.scope,store.desk,await parseBoard());
  const baselineHistory=await visitHistory(baseline.at(-1).query,true);
  assert.deepEqual(baselineHistory.pages.map(p=>p.ids.length),[0]);
  const baselineHistoryUi=await openHistory(false);
  await page.getByRole('button',{name:'今日房态',exact:true}).click();
  await activeCard.waitFor();
  const baselineNotifications=await notifyRound(baseline.at(-1).shape,12100);
  const baselinePost=await cold();
  const baselinePostHistory=await visitHistory(baselinePost.query,false);
  assert.deepEqual(baselinePostHistory.pages.map(p=>p.ids.length),[0]);
  const baselinePostHistoryUi=await openHistory(false);
  await page.getByRole('button',{name:'今日房态',exact:true}).click();
  await activeCard.waitFor();

  await f.root.query('BEGIN');
  try {
    // Isolated volume fixture only (B02 cancellation endpoint not opened).
    // No credentials, roles, rooms, room types, or rates are inserted directly.
    await f.root.query("SELECT set_config('pms.reservation_write_version','0008',true),set_config('pms.pricing_write_version','0009',true)");
    await f.root.query(`INSERT INTO pms_app.reservations(
      tenant_id,property_id,id,room_type_id,held_room_id,assigned_room_id,begin_at,end_at,blocked_until,
      kind,channel,channel_order_no,status)
      SELECT $1,$2,gen_random_uuid(),$3,$4,$4,TIMESTAMPTZ '2026-03-01 04:00:00+00',
      TIMESTAMPTZ '2026-03-02 04:00:00+00',TIMESTAMPTZ '2026-03-02 04:00:00+00',
      'overnight','FIXTURE','QA-HIST-'||i,'cancelled' FROM generate_series(1,$5::int) n(i)`,
      [store.scope.tenantId,store.scope.propertyId,store.type,store.room,historyCount]);
    await f.root.query('COMMIT');
  }catch(error){await f.root.query('ROLLBACK');throw error;}
  await f.root.query('ANALYZE pms_app.reservations');
  const ids=(await f.root.query("SELECT id FROM pms_app.reservations WHERE tenant_id=$1 AND property_id=$2 AND status='cancelled' ORDER BY id",[store.scope.tenantId,store.scope.propertyId])).rows.map(r=>r.id);
  assert.equal(ids.length,historyCount);
  const loaded=[];
  for(let i=0;i<3;i++)loaded.push(await cold());
  const loadedHistoryUi=await openHistory(true);
  const list=page.getByTestId('c09-history-list'), first=list.getByRole('listitem').first();
  await first.waitFor();
  const firstText=await first.innerText();
  await screenshot(page,'c10-a11-history-page-1');
  const nextHistoryStarted=performance.now();
  await page.getByTestId('c09-history-next').click();
  await eventual(async()=> (await first.innerText())!==firstText,'browser next page did not advance');
  const nextHistoryListMs=elapsed(nextHistoryStarted);
  await screenshot(page,'c10-a11-history-page-2');
  await page.getByRole('button',{name:'今日房态',exact:true}).click();
  await activeCard.waitFor();
  const history=await visitHistory(loaded.at(-1).query,true);
  assert.equal(history.pages.length,expectedPages);
  assert.ok(history.pages.every(p=>p.ids.length===50&&p.statuses.every(s=>s==='cancelled')));
  assert.deepEqual(history.pages.flatMap(p=>p.ids),ids,'exact ordered history cursor traversal, without duplicates or holes');
  const latest=await cold();
  const notifications=await notifyRound(latest.shape,12110);
  const after=await cold();
  const postHistory=await visitHistory(after.query,true);
  const loadedPostHistoryUi=await openHistory(true);
  assert.equal(postHistory.pages.length,expectedPages);
  assert.deepEqual(postHistory.pages.flatMap(p=>p.ids),ids,'cursor coverage after 10 more remote changes');

  const loadedPlans=await plans(f.root,store.scope,store.desk,await parseBoard(),ids[49]);
  const metrics=rows=>rows.map(r=>r.metrics);
  const comparison={baseline:metrics(baseline),loaded:metrics(loaded),postBaseline:baselinePost.metrics,postLoaded:after.metrics,
    baselineHistory,baselinePostHistory,history,postHistory,baselineNotifications,notifications,
    historyUi:{baseline:baselineHistoryUi,afterBaselineNotifications:baselinePostHistoryUi,loaded:loadedHistoryUi,afterLoadedNotifications:loadedPostHistoryUi}};
  const summary={historyUi:comparison.historyUi,nextHistoryListMs,historyOrders:ids.length,historyPages:history.pages.length,postNotificationPages:postHistory.pages.length,
    baselineColdMedianMs:median(comparison.baseline.map(x=>x.firstCardMs)),loadedColdMedianMs:median(comparison.loaded.map(x=>x.firstCardMs)),
    baselineNotifications:baselineNotifications.length,loadedNotifications:notifications.length,
    baselineScans:Object.fromEntries(Object.entries(baselinePlans).filter(([,v])=>v).map(([k,v])=>[k,reservationScans(v)])),
    loadedPlanRows:Object.fromEntries(Object.entries(loadedPlans).map(([k,v])=>[k,v.Plan['Actual Rows']])),
    loadedScans:Object.fromEntries(Object.entries(loadedPlans).map(([k,v])=>[k,reservationScans(v)]))};
  await artifact('c10-a11-measurement.json',{scope:{
    syntheticHistorySeed:'terminal test volume only; all active setup through provision, invite, catalog and reservation paths',
    sqlCounter:'first API process only; exact PG client calls counted, background change notices may be included',
    planScope:'exact captured board SQL and deployed history projection inner SELECT; EXPLAIN ANALYZE BUFFERS with normal settings, read-only as projection owner; separately tested actual RLS-restricted API and browser',
    latency:'recorded observations only, not SLA', platform:process.platform, chromium:f.browser.version(),
  },summary,comparison,plans:{baseline:baselinePlans,loaded:loadedPlans}});
  t.diagnostic(JSON.stringify({summary,cold:{baseline:comparison.baseline,loaded:comparison.loaded},
    post:[baselinePost.metrics,after.metrics],history:{before:{sqlQueries:history.sqlQueries,elapsedMs:history.elapsedMs,bytes:history.bytes},after:{sqlQueries:postHistory.sqlQueries,elapsedMs:postHistory.elapsedMs,bytes:postHistory.bytes}}}));
  // SQL and transfer are bounded despite 10k historical terminal records. A
  // small fixed allowance accounts for concurrent read-only browser notices.
  assert.ok(comparison.loaded.every(x=>x.sqlQueries<=Math.max(...comparison.baseline.map(b=>b.sqlQueries))+20));
  assert.ok(comparison.loaded.every(x=>x.responseBytes<=Math.max(...comparison.baseline.map(b=>b.responseBytes))+128));
  assert.ok(after.metrics.sqlQueries<=baselinePost.metrics.sqlQueries+20);
  assert.ok(after.metrics.responseBytes<=baselinePost.metrics.responseBytes+128);
  assert.ok(notifications.every(n=>n.responseBytes<=Math.max(...baselineNotifications.map(b=>b.responseBytes))+128));
  assert.ok(notifications.every(n=>n.sqlQueries<=Math.max(...baselineNotifications.map(b=>b.sqlQueries))+40));
  assert.deepEqual(summary.loadedPlanRows,{board:1,historyFirst:51,historyAfter:51},'query plans must have observed actual matching rows');
  for(const [key,expectedIndex] of [['board','c09_active_board'],['historyFirst','c09_terminal_history'],['historyAfter','c09_terminal_history']]){
    const scans=summary.loadedScans[key];
    assert.ok(scans.some(s=>s.index===expectedIndex)&&!scans.some(s=>s.relation==='reservations'&&s.node==='Seq Scan'),
      `${key} did not use expected bounded reservation index: ${JSON.stringify(scans)}`);
  }
});
