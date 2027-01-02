// UI measurements are independent of the 30-session HTTP run. Both are needed.
import assert from 'node:assert/strict';
import test from 'node:test';
import {chromium} from 'playwright';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';import {join} from 'node:path';
import {setup} from '../integration-s02/fixture.mjs';
import {day,hotel,ok} from '../integration-2b1/helpers.mjs';
import {clerkPass} from '../integration-s01/platform-fixture.mjs';
import {checkCurrentSchema,fillHistory} from './capacity-history.mjs';
const rnd=n=>Math.round(n*100)/100;
test('S06 A11 actual Chromium: first visible card 0 vs 10k, no unsolicited history, ten cross-instance prices reach screen',{timeout:240000},async t=>{
 const dir=await mkdtemp(join(tmpdir(),'pms-s06-browser-')),file=join(dir,'counts');
 await writeFile(file,'');
 const old=[process.env.NODE_OPTIONS,process.env.PMS_S06_COUNTER];
 process.env.NODE_OPTIONS=[old[0],'--import='+new URL('./capacity-probe.mjs',import.meta.url).href].filter(Boolean).join(' ');process.env.PMS_S06_COUNTER=file;
 let f;try{f=await setup(t,'0031');}finally{for(const [i,k] of ['NODE_OPTIONS','PMS_S06_COUNTER'].entries()){if(old[i]===undefined)delete process.env[k];else process.env[k]=old[i];}}
 const currentSchema=await checkCurrentSchema(f);
 t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:4}));
 const label='A11 合成前台';
 await f.root.query('update pms_app.properties set display_name=$1 where tenant_id=$2 and id=$3',[label,f.S.tenantId,f.S.propertyId]);
 ok(await f.a.post('business-day/initialize',{businessDay:day}));
 const h=await hotel(f.a),rooms=[];
 for(let i=0;i<100;i++)rooms.push(await h.room());
 const order=await h.book(rooms[0]);
 const browser=await chromium.launch({executablePath:process.env.PMS_C01_CHROMIUM_BINARY||undefined});
 try{
  const page=await browser.newPage(),boardPath='/api/saas/v1/properties/'+f.S.propertyId+'/workbench';
  const errors=[],historyReads=[];page.on('pageerror',()=>errors.push('pageerror'));
  page.on('request',r=>{if(new URL(r.url()).pathname.endsWith('/history'))historyReads.push(r.method());});
  await page.goto(f.first);
  const login=page.getByRole('form',{name:'员工登录'});
  await login.getByLabel('账号',{exact:true}).fill('linked-fixture');
  await login.getByLabel('密码',{exact:true}).fill(clerkPass);
  await login.getByRole('button',{name:'登录',exact:true}).click();
  await page.getByRole('button',{name:label,exact:true}).click();
  const card=page.getByTestId('c09-room-102');
  await card.waitFor();const live=page.getByTestId('b07-connection').getByText('已连接',{exact:true});await live.waitFor();
  async function cold(){
   const start=performance.now(),[r]=await Promise.all([page.waitForResponse(r=>new URL(r.url()).pathname===boardPath&&r.status()===200),page.reload({waitUntil:'domcontentloaded'})]);
   await card.waitFor();const ms=rnd(performance.now()-start),raw=await r.body(),v=JSON.parse(raw);
   assert.equal(v.reservations.length,1);assert.equal(v.reservations[0].id,order);assert.equal(v.rooms.length,100);assert.doesNotMatch(raw.toString(),/S06-HIST-/);
   const row=JSON.parse((await readFile(file,'utf8')).trim().split('\n').at(-1));assert.ok(row.calls>0);await live.waitFor();
   return {firstCardMs:ms,bytes:raw.length,queries:row.calls};
  }
  const zero=[],loaded=[],changes=[];
  for(let i=0;i<3;i++)zero.push(await cold());
  await fillHistory(f.root,{scope:f.S,h,rooms});await f.root.query('ANALYZE pms_app.reservations');
  for(let i=0;i<3;i++)loaded.push(await cold());
  for(let i=0;i<10;i++){
   const state=ok(await f.b.get('workbench',{role:'admin',days:1}));
   const rate=state.rates.find(r=>r.room_type_id===h.type&&r.stay_date===day);
   const cents=13100+i, target=(cents/100).toFixed(2);
   const start=performance.now();
   const [notice,res]=await Promise.all([
    page.waitForResponse(r=>new URL(r.url()).pathname===boardPath+'/changes'&&r.status()===200),
    page.waitForResponse(async r=>new URL(r.url()).pathname===boardPath&&r.status()===200&&(await r.json()).rates?.some(x=>x.room_type_id===h.type&&x.stay_date===day&&Number(x.cents)===cents)),
    f.b.post('daily-rates',{roomTypeId:h.type,date:day,cents,revision:rate.revision}).then(ok)
   ]);
   await card.getByText(new RegExp(target.replace('.','\\.'))).waitFor();
   const paintMs=rnd(performance.now()-start),v=await res.json();assert.notEqual(v.version,state.version);
   // Consumer may see intermediate notices from previous work, but must show each new price.
   assert.equal(typeof (await notice.json()).version,'string');
   changes.push({writeToVisibleMs:paintMs,bytes:(await res.body()).length});
  }
  assert.ok(loaded.every(x=>x.queries<=Math.max(...zero.map(v=>v.queries))&&x.bytes<=Math.max(...zero.map(v=>v.bytes))+128));
  assert.equal(historyReads.length,0);assert.deepEqual(errors,[]);
  const result={chromium:browser.version(),currentSchema,rooms:100,history:10000,zero,loaded,changes,unsolicitedHistoryRequests:historyReads.length,pageErrors:errors.length};
  const destination=process.env.PMS_S06_BROWSER_EVIDENCE;if(destination)await writeFile(destination,JSON.stringify(result,null,2)+'\n');
  t.diagnostic(JSON.stringify(result));
 }finally{await browser.close();}
});
