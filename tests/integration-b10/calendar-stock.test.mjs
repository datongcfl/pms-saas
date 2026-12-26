import assert from 'node:assert/strict';
import test from 'node:test';
import {migrations,nodeProcess} from '../helpers/process.mjs';
import {seed,stopWorker,ok,checkIn,audit,signIn,choose,type} from '../integration-b02/helpers.mjs';
import {checkout} from '../integration-b03/fixture.mjs';
import {calendarInventory} from '../../apps/web/src/calendar-inventory.ts';

const plus=(d,n)=>new Date(Date.parse(d+'T00:00Z')+n*86400000).toISOString().slice(0,10);
const button=(p,n)=>p.getByRole('button',{name:n,exact:true});
const key='calendar-property-stock';
const calendar=async p=>{await button(p,'远期排房').click();await p.getByLabel('7天排房表',{exact:true}).waitFor();};
// The underlying authorized read is genuine. Delay delivery to React after
// scope change even if the original AbortSignal has since fired.
async function installReadGate(page){
  await page.addInitScript(()=>{
    const original=window.fetch.bind(window);let trap;
    window.stockHold=(property,role)=>{const gate=Promise.withResolvers();trap={property,role,gate,captured:false,taken:false};};
    window.stockCaptured=()=>trap?.captured===true;
    window.stockRelease=()=>trap?.gate.resolve();
    window.fetch=async(input,init)=>{
      const url=new URL(typeof input==='string'?input:input.url,location.href),current=trap;
      if(!current||current.taken||!url.pathname.endsWith('/properties/'+current.property+'/workbench')||
        url.searchParams.get('days')!=='30'||url.searchParams.get('role')!==current.role)return original(input,init);
      current.taken=true;const response=await original(input,{...init,signal:undefined});
      current.captured=response.ok;await current.gate.promise;return response;
    };
  });
}
async function hold30(page,id,role){
  await page.evaluate(([id,role])=>window.stockHold(id,role),[id,role]);
  await page.getByTestId('c09-calendar-30').click();
  await page.waitForFunction(()=>window.stockCaptured());
}
async function release(page){await page.evaluate(async()=>{window.stockRelease();await new Promise(requestAnimationFrame);await new Promise(requestAnimationFrame);});}
async function totals(p){return (await p.getByTestId(key).getByRole('cell').allTextContents()).map(Number);}
async function assertCalendarHeaders(page,day,days,roomTypes){
  const table=page.getByLabel(days+'天排房表',{exact:true});
  const dates=Array.from({length:days},(_,i)=>plus(day,i));
  const expected=['房号',...dates.map(d=>d.slice(5).replace('-','/'))];
  assert.deepEqual(await table.getByRole('columnheader').allTextContents(),expected);
  const sticky=cell=>cell.evaluate(node=>{const style=getComputedStyle(node);return [style.position,style.top];});
  assert.deepEqual(await sticky(table.getByRole('columnheader').nth(1)),['sticky','0px']);
  const all=page.getByTestId(key);
  assert.equal(await all.getByRole('rowheader',{name:'全店余房',exact:true}).count(),1);
  for(const row of [all,...roomTypes.map(id=>page.getByTestId('calendar-stock-'+id))]){
    assert.equal(await row.getByRole('columnheader').count(),0,'inventory values must be data, not date headings');
    assert.equal(await row.getByRole('rowheader').count(),1);
    const cells=row.getByRole('cell');
    assert.equal(await cells.count(),days);
    assert.deepEqual(await sticky(cells.first()),['sticky',row===all?'38px':'70px']);
    for(let i=0;i<days;i++)assert.ok((await cells.nth(i).getAttribute('aria-label')).startsWith(dates[i]+' '),'inventory date binding');
  }
}

test('daily gantt stock comes from the same scoped overnight holds; dirty is not an arrival permit, pending is not a second deduction', {timeout:240000},async t=>{
  const f=await seed(t,{bootstrapEvidence:false,migrateBeyondB02:async({cwd,ownerUrl,root})=>{
    const run=await nodeProcess(migrations,{cwd,args:['up','0024'],env:{DATABASE_URL:ownerUrl}}).exited;
    assert.equal(run.code,0,run.stderr);assert.equal((await root.query('SELECT max(version) v FROM pms_meta.schema_migrations')).rows[0].v,'0024');
  }});await stopWorker(f);
  const [s,other]=f.stores, day=s.day,n1=plus(day,1),n2=plus(day,2);
  const a=s.admin,b=await f.client(f.secondApi,s.scope,s.owner);
  const alt=await type(s,'TWIN',12050);
  const r102=await s.makeRoom('102'),r103=await s.makeRoom('103'),r201=await s.makeRoom('201',alt);
  // 101 reserved by an unassigned booking; 102 carries the alternate night's block;
  // 103 is disabled. 201 is dirty after a real checkout; it can be booked but not checked in yet.
  const stay=ok(await a.post('reservations',{kind:'overnight',begin:day,end:n1,channel:'FIXTURE',roomId:r201,roomTypeId:alt})).id;
  await checkIn(a,stay,r201);await checkout(a,stay);
  ok(await a.catalog('room.enabled',{roomId:r103,revision:1,enabled:false}));
  await s.book(r102,n1,n2);
  const held=await s.book(null,day,n1);
  assert.equal(ok(await b.get('reservations/'+held)).assigned_room_id,null);
  ok(await b.post('maintenance',{roomId:r201,begin:n1+'T00:00',end:n2+'T00:00'}));
  const apiCount=async(typeId,from,to)=>ok(await b.get('availability',{kind:'overnight',roomTypeId:typeId,begin:from,end:to})).rooms.length;
  const apiExpected=await Promise.all([day,n1,n2].map(async date=>(await apiCount(s.type,date,plus(date,1)))+(await apiCount(alt,date,plus(date,1)))));
  assert.deepEqual(apiExpected,[2,1,3]); assert.equal(await apiCount(s.type,day,n2),0,'daily room counts are not continuous availability');
  const page=await f.browser.newPage({viewport:{width:1024,height:900}});
  await installReadGate(page);await signIn(page,s.api,s.owner);await choose(page,s,'店长');await calendar(page);
  assert.deepEqual((await totals(page)).slice(0,3),apiExpected);
  await assertCalendarHeaders(page,day,7,[s.type,alt]);
  const byType=page.getByTestId('calendar-stock-'+s.type);
  assert.deepEqual((await byType.locator('td:not(:first-child)').allTextContents()).slice(0,3),['1 / 1','1 / 0','2 / 0']);
  assert.equal(await page.locator('tbody tr').filter({has:page.getByRole('rowheader',{name:'201',exact:true})}).locator('td').first().innerText(),'待扫');
  await page.getByTestId('c10-roomtype-filter').selectOption(alt);
  assert.deepEqual((await totals(page)).slice(0,3),apiExpected,'全店余房 is not the filtered subset');
  await page.getByTestId('c09-calendar-30').click();await page.getByLabel('30天排房表',{exact:true}).waitFor();
  assert.equal((await totals(page)).length,30);
  await assertCalendarHeaders(page,day,30,[alt]);
  await page.getByTestId('c10-roomtype-filter').selectOption('all');
  await page.getByTestId('calendar-stock-'+s.type).waitFor();
  await assertCalendarHeaders(page,day,30,[s.type,alt]);
  // Refuse a successful but incomplete projection. A private held room or a missing
  // assignment flag must never turn into a fake available room or zero pending orders.
  const match=url=>url.pathname.endsWith('/workbench')&&url.searchParams.get('days')==='7';
  await page.route(match,async route=>{const resp=await route.fetch(),data=await resp.json();delete data.reservations[0].assigned_room_id;await route.fulfill({json:data});});
  await page.getByTestId('c09-calendar-7').click();await page.getByText('暂时无法确认数据，请重试。',{exact:false}).waitFor();
  assert.equal(await page.getByTestId(key).count(),0);
  await page.unroute(match);await button(page,'重试').click();await page.getByTestId(key).waitFor();
  assert.deepEqual((await totals(page)).slice(0,3),apiExpected);
  // Keep an old store read in flight, then switch stores. Do not make up a stale
  // 30-day projection: hold and release a real response, only changing its arrival order.
  await hold30(page,s.scope.propertyId,'admin');
  try {
    await page.getByLabel('门店切换').getByRole('button',{name:other.label,exact:true}).click();
    await page.getByTestId('c09-room-101').waitFor();await calendar(page);
    await release(page);
    assert.deepEqual(await totals(page),[1,1,1,1,1,1,1]);assert.equal(await page.getByTestId('calendar-stock-'+s.type).count(),0);
  } finally {await page.close();}

  // A checked-in room stays held after the planned departure until a real checkout.
  const stay2=await other.book(other.room,day,n1);await checkIn(other.admin,stay2,other.room);await audit(other.admin);
  const second=await f.browser.newPage({viewport:{width:390,height:844}});
  await signIn(second,other.api,other.owner);await choose(second,other,'店长');await calendar(second);
  assert.deepEqual(await totals(second),[0,0,0,0,0,0,0]);
  assert.equal(ok(await other.admin.get('availability',{kind:'overnight',roomTypeId:other.type,begin:n2,end:plus(n2,1)})).available,0);
  const full=ok(await other.admin.get('workbench',{role:'admin',days:30}));
  assert.deepEqual(calendarInventory(full).available,Array(30).fill(0));
  // Corrupt a real, well-shaped authorized response: shortening an in-house hold
  // must not present later dates as available, nor render a mismatched range.
  const long=url=>url.pathname.endsWith('/workbench')&&url.searchParams.get('days')==='30';
  for(const alter of [
    data=>{data.blocks.find(b=>b.reservationId===stay2).end=plus(data.begin,1);},
    data=>{data.begin=plus(data.begin,1);}
  ]){
    await second.route(long,async route=>{const response=await route.fetch(),data=await response.json();alter(data);await route.fulfill({json:data});});
    await second.getByTestId('c09-calendar-30').click();
    await second.getByText('暂时无法确认数据，请重试。',{exact:false}).waitFor();
    assert.equal(await second.getByTestId(key).count(),0);
    await second.unroute(long);await button(second,'重试').click();
    await second.getByTestId(key).waitFor();
    assert.deepEqual(await totals(second),Array(30).fill(0));
    await second.getByTestId('c09-calendar-7').click();
    await second.getByLabel('7天排房表',{exact:true}).waitFor();
  }
  await second.close();

  // A real hourly reservation whose cleaning buffer crosses midnight must block
  // both dates. Neither a shortened end nor an omitted blocked_until may pass.
  const third=f.stores[2],thirdNext=plus(third.day,1);
  ok(await third.admin.post('hourly-rules',{roomTypeId:third.type,baseMinutes:120,bufferMinutes:120,graceMinutes:0,cents:5200,revision:null}));
  const hour=ok(await third.admin.post('reservations',{kind:'hourly',roomTypeId:third.type,roomId:third.room,begin:third.day+'T21:00',end:third.day+'T23:00',channel:'FIXTURE'})).id;
  const hourlyBoard=ok(await third.admin.get('workbench',{role:'admin',days:7}));
  assert.deepEqual(calendarInventory(hourlyBoard).available,[0,0,1,1,1,1,1]);
  assert.equal(hourlyBoard.blocks.find(b=>b.reservationId===hour).end,plus(thirdNext,1));
  for(const alter of [data=>{data.blocks.find(b=>b.reservationId===hour).end=thirdNext;},data=>{delete data.reservations.find(r=>r.id===hour).blocked_until;}]){
    const malformed=structuredClone(hourlyBoard);alter(malformed);assert.throws(()=>calendarInventory(malformed),/INVALID_CALENDAR_INVENTORY/);
  }
  const employee='batch3-synthetic-desk-clean';await f.employee(employee,[[s,'frontdesk'],[s,'housekeeping']]);
  const dual=await f.browser.newPage();await installReadGate(dual);await signIn(dual,s.api,employee);
  await button(dual,s.label).click();await dual.getByTestId('c09-room-101').waitFor();
  await calendar(dual);await dual.getByTestId(key).waitFor();await hold30(dual,s.scope.propertyId,'frontdesk');
  await dual.getByLabel('切换岗位',{exact:true}).selectOption('housekeeping');
  await dual.getByTestId('c09-room-101').waitFor();await calendar(dual);await release(dual);
  assert.equal(await dual.getByTestId(key).count(),0);assert.equal(await dual.getByTestId('calendar-stock-'+s.type).count(),0);
  await dual.close();
});
