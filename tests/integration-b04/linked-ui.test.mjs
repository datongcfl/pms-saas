import assert from 'node:assert/strict';
import test from 'node:test';
import {chromium} from 'playwright';
import {ledgerSeed,ok,DAY,uri,rp,checkIn,charge,artifact,eventual} from './fixture.mjs';

test('real linked desk allocation: unapplied deposit is not a room payment; room paid in full with only misc outstanding is still allocated',{timeout:120000},async t=>{
 const f=await ledgerSeed(t),s=f.stores[0],a=s.admin,room2=await s.makeRoom('102');
 ok(await a.post('daily-rates',{roomTypeId:s.type,date:DAY,cents:10000,revision:1}));
 const r1=await s.book(s.room,DAY,'2027-04-11'),r2=await s.book(room2,DAY,'2027-04-11');
 ok(await a.post('linked-groups',{payerReservationId:r1,reservationIds:[r1,r2]}));
 await checkIn(a,r1,s.room,{depositWaived:false,depositCents:10000,depositMethod:'cash'});await checkIn(a,r2,room2);
 const br=await chromium.launch({executablePath:process.env.PMS_C01_CHROMIUM_BINARY||undefined});const page=await br.newPage({viewport:{width:1024,height:800}});page.setDefaultTimeout(10000);
 try{
  await page.goto(f.firstApi);
  // Auth and store selection through the same two supported HTTP endpoints as the login page.
  async function sameOrigin(path,body){return page.evaluate(async([p,data])=>(await fetch('/api/saas/v1'+p,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)})).status,[path,body]);}
  assert.equal(await sameOrigin('/auth/login',{account:'linked-fixture',password:'synthetic-2a-employee'}),204);
  assert.equal(await sameOrigin('/me/properties/select',f.S),200);
  async function allocations(total){
   await page.reload();await page.getByTestId('c09-room-101').click();await page.getByRole('button',{name:'联房办理',exact:true}).click();
   const form=page.getByTestId('c09-group-folio');
   await form.getByLabel('联房款项').selectOption('room_payment');
   const ratio=form.getByRole('button',{name:'按待收比例'});await eventual(()=>ratio.isEnabled(),'group accounts never loaded');
   await form.getByLabel('实收总额（元）').fill(total);await ratio.click();
   return Promise.all(['101','102'].map(no=>form.getByLabel(no+' 房分摊（元）',{exact:true}).inputValue().then(Number)));
  }
  assert.deepEqual(await allocations('100'),[50,50],'a held deposit must not bias collection weights');
  const b=await f.client(f.secondApi,s.scope,s.owner);
  for(const id of [r1,r2])ok(await b.post(rp(id,'folio'),{category:'room_payment',method:'alipay',cents:10000}));
  ok(await b.post(uri(r2),charge(DAY,3000,'合成特色茶')));
  assert.deepEqual(await allocations('30'),[0,30],'the room owing only a manual charge must receive the entire payment allocation');
 }finally{await br.close();}
 await artifact('B04-linked-weights.json',{unpaidRoomCents:[10000,10000],held:[10000,0],draft100Yuan:[50,50],thenRoomPayments:[10000,10000],misc:[0,3000],draft30Yuan:[0,30],principal:'real selected admin, real DOM amounts'});
});
