import test from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';
import {clerkPass,reject,session} from '../integration-s01/platform-fixture.mjs';
import {audit,check,day,next,last,hotel,makeFixture,ok,rp} from '../integration-2b1/helpers.mjs';

const entry=fileURLToPath(new URL('../../dist/desk/server/apps/api/src/main.js',import.meta.url));
const button=(page,name)=>page.getByRole('button',{name,exact:true});
const room101=page=>page.locator('[data-room="101"]');
const marker='A02-PRIVATE-CHANNEL';

async function setup(t){
 const f=await makeFixture(t,{transport:'http'});
 await f.upgrade('0030');
 const [first,second]=await Promise.all([f.open(entry),f.open(entry)]);
 const admin=await f.client(second,f.S);
 ok(await admin.post('business-day/initialize',{businessDay:day}));
 const h=await hotel(admin);
 const desk=await f.client(first,f.S,'linked-clerk');
 const browser=await chromium.launch({executablePath:process.env.PMS_C01_CHROMIUM_BINARY||undefined});
 t.after(()=>browser.close());
 const errors=[];
 const page=async(origin,viewport)=>{
   const p=await browser.newPage({viewport,timezoneId:'America/Los_Angeles'});
   p.on('pageerror',e=>errors.push(e.name));
   p.setDefaultTimeout(12000);
   await p.goto(origin);
   return p;
 };
 t.diagnostic('Chromium '+browser.version()+' / two desk API processes / PostgreSQL '+(await f.root.query('SHOW server_version')).rows[0].server_version);
 const front=await page(first,{width:1440,height:900});
 async function cleaner(){
   const actor=await session(first,'linked-fixture',clerkPass);
   const {selectionVersion}=ok(await actor.post('/me/properties/select',f.S));
   const account='desk-cleaner';
   const {code}=ok(await actor.post('/me/staff/invite',{account,role:'housekeeping',selectionVersion}));
   const mobile=await page(second,{width:390,height:844});
   await button(mobile,'接受邀请').click();
   await mobile.locator('input[name=code]').fill(code);
   await mobile.locator('input[name=password]').fill(clerkPass);
   await button(mobile,'接受邀请').click();
   await mobile.getByRole('status').filter({hasText:'验证已完成'}).waitFor();
   const response=mobile.waitForResponse(r=>new URL(r.url()).pathname.endsWith('/workbench'));
   await signIn(mobile,account,/客房/);
   return {mobile,initial:await (await response).json(),api:await f.client(second,f.S,account)};
 }
 return {admin,desk,h,front,cleaner,errors};
}

async function signIn(page,account='linked-clerk',role=/前台/){
 await page.locator('input[name=account]').fill(account);
 await page.locator('input[name=password]').fill(clerkPass);
 await button(page,'登录').click();
 await page.locator('.property').getByRole('button',{name:role}).click();
 await room101(page).waitFor();
}

async function startHourly(front,time){
 await front.getByRole('button',{name:/新建预订/}).click();
 await front.getByLabel('入住类型').selectOption('hourly');
 await front.getByLabel('开始时间').fill(time);
}

async function confirm101(front){
 await button(front.getByRole('dialog'),'101').click();
 const write=front.waitForResponse(r=>r.request().method()==='POST'&&r.url().endsWith('/reservations'));
 await button(front,'确认预订').click();
 const response=await write;
 assert.equal(response.status(),201);
 const result=await response.json();
 assert.ok(result.id);
 await front.getByRole('heading',{name:/订单办理.*101/}).waitFor();
 return result;
}

function anonymous(board,...ids){
 assert.equal(board.role,'housekeeping');
 const text=JSON.stringify(board);
 for(const secret of [marker,...ids])assert.equal(text.includes(secret),false);
 assert.doesNotMatch(text,/"[^"]*(?:guest|reservation|channel|price|rate|cents|balance|folio|phone|blocked_until)[^"]*"\s*:/i);
 for(const block of board.blocks)assert.deepEqual(Object.keys(block).sort(),['begin','end','kind','roomId']);
 return board.blocks;
}

test('desk inventory: cross-midnight hourly buffer, anonymous housekeeping, check-in and release',{timeout:90000},async t=>{
 const {admin,desk,h,front,cleaner,errors}=await setup(t);
 const roomId=await h.room(),roomTypeId=h.type;
 const rule=ok(await admin.post('hourly-rules',{roomTypeId,baseMinutes:90,bufferMinutes:30,graceMinutes:7,cents:7200,revision:null}));
 const window=(date,begin,end)=>({kind:'hourly',roomTypeId,begin:date+'T'+begin,end:date+'T'+end});
 const book=range=>desk.post('reservations',{...range,roomId,channel:'DIRECT',expectedPriceCents:7200,expectedHourlyRuleRevision:rule.revision});
 await signIn(front);
 await startHourly(front,'22:20');
 await front.getByLabel('渠道订单号').fill(marker);
 await front.locator('.booking .quote').filter({hasText:next+' 00:20'}).waitFor();
 const original=await confirm101(front);
 assert.equal(original.blockedUntil,'2027-04-10T16:20:00.000Z');
 await button(front,'关闭').click();
 // Another stay in the same room, on the same civil date, must not be extended.
 const earlier=ok(await book(window(day,'20:00','21:30')));
 await button(front,'7 天').click();
 await front.locator('.calendar').getByRole('button',{name:'缓冲至 00:20',exact:true}).waitFor();
 await button(front,'今日').click();
 assert.equal((await audit(admin)).businessDay,next);
 await button(front,'刷新').click();
 await front.locator('.top strong').filter({hasText:next}).waitFor();
 await room101(front).filter({hasText:'缓冲至 00:20'}).click();
 await button(front,'原单办理入住').click();
 await front.getByTestId('c09-check-in').getByText(/不是订单到店营业日/).waitFor();
 assert.equal(await button(front,'确认入住').isEnabled(),false);
 await button(front,'关闭').click();
 const checkIn=check(roomId,{quotedCents:7200,depositWaived:true});
 reject(await desk.post(rp(original.id)+'check-in',checkIn),409,'ARRIVAL_BUSINESS_DAY_MISMATCH');
 assert.deepEqual(ok(await desk.get(rp(original.id)+'folio')).entries,[]);

 const {mobile,initial,api}=await cleaner();
 assert.equal(initial.businessDay,next);
 const reserved={roomId,begin:day,end:last,kind:'reserved'};
 assert.deepEqual(anonymous(initial,original.id,earlier.id),[reserved]);
 assert.match(await room101(mobile).innerText(),/预订占用/);
 assert.doesNotMatch(await room101(mobile).innerText(),/空净/);
 assert.doesNotMatch(await mobile.locator('body').innerText(),/¥|房价|渠道|新建预订|应收|欠费|业务审批|A02-PRIVATE/);
 const hk=(begin,days)=>api.get('workbench',{role:'housekeeping',begin,days}).then(ok);
 for(const days of [7,30]){
   const board=await hk(day,days);
   assert.deepEqual(anonymous(board,original.id,earlier.id),[{...reserved,end:next},reserved]);
   const change=ok(await api.get('workbench/changes',{role:'housekeeping',begin:day,days}));
   assert.deepEqual(change,{version:board.version});
 }
 assert.deepEqual(anonymous(await hk(last,1),original.id,earlier.id),[]);
 for(const [path,query] of [['workbench',{role:'frontdesk'}],['reservations',{}],
   [rp(original.id)+'account',{}],['price-preview',{roomTypeId,kind:'hourly',begin:next+'T00:20'}]]){
   reject(await api.get(path,query),403);
 }

 // [22:20, 00:20) is still protected at 00:19. Exactly 00:20 is legal.
 const blocked=window(next,'00:19','01:49'),released=window(next,'00:20','01:50');
 assert.deepEqual(ok(await desk.get('availability',blocked)).rooms,[]);
 reject(await book(blocked),409,'INVENTORY_CONFLICT');
 assert.deepEqual(ok(await desk.get('availability',released)).rooms.map(r=>r.id),[roomId]);
 const following=ok(await book(window(next,'02:20','03:50')));
 await startHourly(front,'00:19');
 await front.locator('.booking .quote').filter({hasText:'没有全程可用的房间'}).waitFor();
 assert.equal(await button(front,'确认预订').isEnabled(),false);
 await front.getByLabel('开始时间').fill('00:20');
 await front.locator('.booking .quote').filter({hasText:next+' 01:50'}).waitFor();
 const admitted=await confirm101(front);
 await button(front,'原单办理入住').click();
 await front.getByLabel('免押金入住').check();
 const checkResponse=front.waitForResponse(r=>r.url().endsWith('/'+rp(admitted.id)+'check-in'));
 await button(front,'确认入住').click();
 assert.equal((await checkResponse).status(),200);
 await front.getByText(/已入住，请勿重复收取/).waitFor();
 // The guest is still in-house even at a non-overlapping later time.
 reject(await desk.post(rp(following.id)+'check-in',checkIn),409,'FOLIO_CONFLICT');
 assert.deepEqual(ok(await desk.get(rp(following.id)+'folio')).entries,[]);
 assert.deepEqual(ok(await desk.get('availability',window(last,'00:20','01:50'))).rooms,[]);
 const occupied=await hk(last,1);
 assert.deepEqual(anonymous(occupied,original.id,earlier.id,following.id,admitted.id),
   [{roomId,kind:'occupied',begin:next,end:'2027-04-13'}]);
 await button(mobile,'刷新').click();
 await room101(mobile).filter({hasText:'在住'}).waitFor();
 assert.doesNotMatch(await mobile.locator('body').innerText(),/¥|渠道|客账|订单号|A02-PRIVATE/);
 assert.deepEqual(errors,[]);
});

test('desk inventory: nightly vacancies do not supply one continuous room',{timeout:90000},async t=>{
 const {desk,h,front,errors}=await setup(t);
 const a=await h.room(),b=await h.room();
 const period=(begin,end)=>({roomTypeId:h.type,kind:'overnight',begin,end});
 const first=period(day,next),second=period(next,last),both=period(day,last);
 const one=ok(await desk.post('reservations',{...first,channel:'DIRECT',roomId:a,roomLocked:true}));
 const two=ok(await desk.post('reservations',{...second,channel:'DIRECT',roomId:b}));
 const vacancies=async range=>ok(await desk.get('availability',range)).rooms.map(r=>r.id);
 assert.deepEqual(await vacancies(first),[b]);
 assert.deepEqual(await vacancies(second),[a]);
 assert.deepEqual(await vacancies(both),[]);
 await signIn(front);
 await button(front,'7 天').click();
 const counts=front.locator('.calendar thead tr').nth(1).locator('th');
 await counts.nth(2).waitFor();
 assert.deepEqual((await counts.allTextContents()).slice(1,3),['1','1']);
 await front.getByRole('button',{name:/新建预订/}).click();
 await front.getByLabel('离店日期').fill(last);
 await front.locator('.booking .quote').filter({hasText:'没有全程可用的房间'}).waitFor();
 assert.equal(await button(front,'确认预订').isEnabled(),false);
 reject(await desk.post('reservations',{...both,channel:'DIRECT',roomId:null}),409,'INVENTORY_CONFLICT');
 const after=ok(await desk.get('workbench',{role:'frontdesk',days:7}));
 assert.deepEqual(after.reservations.map(r=>[r.id,r.held_room_id,r.assigned_room_id,r.room_locked]),
   [[one.id,a,a,true],[two.id,b,b,false]]);
 assert.deepEqual(errors,[]);
});

test('desk inventory: multi-day buffer spans the start of a housekeeping window',{timeout:90000},async t=>{
 const {admin,desk,h,cleaner,errors}=await setup(t);
 const roomId=await h.room(),roomTypeId=h.type;
 const rule=ok(await admin.post('hourly-rules',{roomTypeId,baseMinutes:90,bufferMinutes:2910,graceMinutes:7,cents:7200,revision:null}));
 const result=ok(await desk.post('reservations',{kind:'hourly',roomTypeId,roomId,channel:'DIRECT',channelOrderNo:marker,
   expectedPriceCents:7200,expectedHourlyRuleRevision:rule.revision,begin:day+'T22:20',end:day+'T23:50'}));
 assert.equal(result.blockedUntil,'2027-04-12T16:20:00.000Z');
 const {api}=await cleaner();
 const blocks=async(begin,days)=>anonymous(ok(await api.get('workbench',{role:'housekeeping',begin,days})),result.id);
 const reserved={roomId,begin:day,end:'2027-04-14',kind:'reserved'};
 for(const start of [day,next,last,'2027-04-13']){
   assert.deepEqual(await blocks(start,7),[reserved]);
   assert.deepEqual(await blocks(start,30),[reserved]);
   assert.equal((await blocks(start,1)).length,1);
 }
 assert.deepEqual(await blocks('2027-04-14',1),[]);
 assert.deepEqual(errors,[]);
});

test('desk inventory: 29 distinct late buffers stay anonymous across housekeeping batches',
  {timeout:90000},async t=>{
 const {admin,desk,h,cleaner,errors}=await setup(t);
 const roomTypeId=h.type,ids=[],expected=[];
 const date=n=>new Date(Date.parse(day)+n*86400000).toISOString().slice(0,10);
 const rule=ok(await admin.post('hourly-rules',{roomTypeId,baseMinutes:90,bufferMinutes:30,graceMinutes:7,cents:7200,revision:null}));
 for(let i=0;i<29;i++){
   const roomId=await h.room(),begin=date(i);
   const booked=ok(await desk.post('reservations',{kind:'hourly',roomTypeId,roomId,channel:'DIRECT',
     expectedPriceCents:7200,expectedHourlyRuleRevision:rule.revision,begin:begin+'T22:20',end:begin+'T23:50'}));
   ids.push(booked.id);
   expected.push({roomId,begin,end:date(i+2),kind:'reserved'});
 }
 const {api}=await cleaner();
 for(const days of [1,7,30]){
   const blocks=anonymous(ok(await api.get('workbench',{role:'housekeeping',days})),...ids);
   const windowEnd=date(days);
   const visible=expected.slice(0,days).map(b=>({...b,end:b.end>windowEnd?windowEnd:b.end}));
   assert.deepEqual(blocks.sort((a,b)=>a.begin.localeCompare(b.begin)),visible);
 }
 assert.deepEqual(errors,[]);
});
