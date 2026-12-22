import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { browserDesk, DAY, NS, artifact, seed, eventual, ok } from './fixture.mjs';

const pageCount=10000;
const boardOf=(r,store)=>new URL(r.url()).pathname===NS+'/properties/'+store.scope.propertyId+'/workbench';
const queryCount=async path=>(await readFile(path,'utf8')).trim().split('\n').filter(Boolean).length;

test('2B-2 A11: actual SQL query count, bytes, browser time, 10000 cancelled orders, stable cursor and ten changes', {timeout:180000}, async t => {
  const probe=await mkdtemp(join(tmpdir(),'c09-perf-'));
  const countFile=join(probe,'counts.ndjson');
  await writeFile(countFile,'');
  // Only children launched by this isolated test inherit the instrumentation.
  const previous=process.env.NODE_OPTIONS, previousFile=process.env.PMS_2B2_SQL_COUNT_FILE;
  process.env.NODE_OPTIONS=(previous?previous+' ':'')+'--import='+new URL('./sql-probe.mjs',import.meta.url).href;
  process.env.PMS_2B2_SQL_COUNT_FILE=countFile;
  t.after(async()=>{if(previous===undefined)delete process.env.NODE_OPTIONS;else process.env.NODE_OPTIONS=previous;
    if(previousFile===undefined)delete process.env.PMS_2B2_SQL_COUNT_FILE;else process.env.PMS_2B2_SQL_COUNT_FILE=previousFile;});
  const f=await seed(t); t.after(()=>rm(probe,{recursive:true,force:true,maxRetries:4}));
  const store=f.stores[0], {page}=await browserDesk(f,store);
  const activeId=await store.book();
  const [ready]=await Promise.all([
    page.waitForResponse(r=>boardOf(r,store)&&r.status()===200),
    page.reload({waitUntil:'domcontentloaded'}),
  ]);
  const query = new URL(ready.url()).searchParams;
  assert.ok(query.get('selectionVersion'));
  const measure=async () => {
    const start=performance.now();
    const base=await queryCount(countFile);
    assert.ok(base>0,'SQL probe must actually capture the real API connection statements');
    const [actual]=await Promise.all([
      page.waitForResponse(r=>boardOf(r,store) && r.status()===200),
      page.reload({waitUntil:'domcontentloaded'}),
    ]);
    const data=await actual.body();
    await page.getByTestId('c09-room-101').waitFor();
    const shape=JSON.parse(data.toString('utf8'));
    assert.ok(shape.reservations.some(r=>r.id===activeId),'real active order must remain on bounded board');
    assert.doesNotMatch(data.toString('utf8'),/QA-HIST-/,'home must not include cancelled order data');
    return {sqlQueries:await queryCount(countFile)-base,bytes:data.length,firstCardMs:Math.round(performance.now()-start),version:shape.version};
  };
  const baseline=[];
  for(let i=0;i<3;i++) baseline.push(await measure());
  await f.root.query('BEGIN');
  try {
    // Seed terminal data without issuing 10000 live product commands; trigger checks remain enabled.
    await f.root.query("SELECT set_config('pms.reservation_write_version','0008',true),set_config('pms.pricing_write_version','0009',true)");
    await f.root.query(`INSERT INTO pms_app.reservations(
      tenant_id,property_id,id,room_type_id,held_room_id,assigned_room_id,begin_at,end_at,blocked_until,
      kind,channel,channel_order_no,status)
      SELECT $1,$2,gen_random_uuid(),$3,$4,$4,TIMESTAMPTZ '2026-03-01 04:00:00+00',
      TIMESTAMPTZ '2026-03-02 04:00:00+00',TIMESTAMPTZ '2026-03-02 04:00:00+00',
      'overnight','FIXTURE','QA-HIST-'||i,'cancelled' FROM generate_series(1,$5::int) n(i)`,
      [store.scope.tenantId,store.scope.propertyId,store.type,store.room,pageCount]);
    await f.root.query('COMMIT');
  } catch(e) {await f.root.query('ROLLBACK');throw e;}
  const loaded=[];
  for(let i=0;i<3;i++) loaded.push(await measure());
  assert.ok(loaded.every(x=>x.sqlQueries<=Math.max(...baseline.map(b=>b.sqlQueries))+20),'query work must remain bounded rather than per-row');
  assert.ok(loaded.every(x=>x.bytes<=Math.max(...baseline.map(b=>b.bytes))+1024),'homepage payload must not scale with historical rows');
  const ids=(await f.root.query("SELECT id FROM pms_app.reservations WHERE property_id=$1 AND status='cancelled'",[store.scope.propertyId])).rows.map(x=>x.id);
  assert.equal(ids.length,pageCount);
  await page.getByRole('button',{name:'历史订单',exact:true}).click();
  const next=page.getByTestId('c09-history-next');
  await next.waitFor();
  assert.ok(await next.isEnabled());
  const prior=await page.getByTestId('c09-history-list').getByRole('listitem').first().innerText();
  await next.click();
  await eventual(async()=> (await page.getByTestId('c09-history-list').getByRole('listitem').first().innerText())!==prior,
    'history UI did not advance cursor');
  await page.getByRole('button',{name:'今日房态',exact:true}).click();
  const history=await page.evaluate(async ({ path,selectionVersion, role })=>{
    const result=[];let cursor=null;let pages=0;
    do {
      const query=new URLSearchParams({selectionVersion,...(role?{role}:{}),...(cursor?{cursor}:{})});
      const res=await fetch(path+'?'+query);
      if(!res.ok)throw new Error('history page '+(pages+1)+' status '+res.status+' '+(await res.json()).code);
      const body=await res.json(), rows=body.reservations??body.items??body.rows;
      if(!Array.isArray(rows)||rows.length>50||++pages>250)throw new Error('unbounded historical page');
      result.push(...rows);
      const next=body.nextCursor??null;
      if(next&&next===cursor)throw new Error('cursor did not advance');
      cursor=next;
    } while(cursor);
    return {pages, rows:result};
  },{path:NS+'/properties/'+store.scope.propertyId+'/history',selectionVersion:query.get('selectionVersion'),role:query.get('role')});
  assert.deepEqual(history.rows.map(x=>x.id).sort(), ids.sort(), 'full actual history cursor traversal has no omissions/duplicates');
  assert.ok(history.rows.every(x=>x.status==='cancelled'));
  const second=await f.client(f.secondApi,store.scope,'qa-owner-a');
  const changes=[],noticeVersions=new Set();
  const changePath=NS+'/properties/'+store.scope.propertyId+'/workbench/changes';
  page.on('response',response=>{
    if(new URL(response.url()).pathname===changePath&&response.ok())
      void response.json().then(x=>noticeVersions.add(x.version)).catch(()=>{});
  });
  let lastVersion=loaded.at(-1).version;
  assert.match(lastVersion,/^[a-f0-9]{64}$/);
  for(let i=0;i<10;i++){
    const room=await store.makeRoom(String(201+i));
    const tag='QA-UPD-'+(i+1);
    const [updated,result]=await Promise.all([
      page.waitForResponse(async r=>boardOf(r,store)&&r.ok()&&
        (await r.json()).reservations.some(item=>item.channel_order_no===tag)),
      second.post('reservations',{kind:'overnight',channel:'FIXTURE',channelOrderNo:tag,
        roomId:room,roomTypeId:store.type,begin:DAY,end:'2027-04-11'}).then(ok),
    ]);
    const projected=await updated.json();
    assert.ok(projected.reservations.some(x=>x.id===result.id&&x.channel_order_no===tag));
    await eventual(()=>noticeVersions.has(projected.version),'fresh board lacked its corresponding change notice '+(i+1));
    assert.notEqual(projected.version,lastVersion);
    const card=page.getByTestId('c09-room-'+(201+i));
    await eventual(async()=>await card.isVisible() && (await card.innerText()).includes(tag),
      'receiving browser did not refresh for remote reservation '+(i+1),15000);
    changes.push({n:i+1,id:result.id,visibleRoom:201+i,previousVersion:lastVersion,notificationVersion:projected.version});
    lastVersion=projected.version;
  }
  assert.equal(new Set(changes.map(x=>x.id)).size,10);
  t.diagnostic(JSON.stringify({baseline,loaded,historyPages:history.pages,changeNotifications:changes.length}));
  await artifact('c09-a11.json',{baseline,loaded,historyPages:history.pages,historyCount:history.rows.length,changes,scope:'loopback isolated fixture, SQL statements counted by client in API processes; first card elapsed via browser automation'});
});
