import assert from 'node:assert/strict';
import test from 'node:test';
import {seed,DAY,NIGHT2,DEPARTURE,ok,artifact,screenshot,browserDesk,matches,rp,preview,changes,checkIn,account,signIn,choose,reject,stopWorker} from './helpers.mjs';
const button=(p,name)=>p.getByRole('button',{name,exact:true});
const submit=async(page,form,id,action,buttonId)=>{const [r]=await Promise.all([page.waitForResponse(x=>matches(x,'POST','/'+rp(id,action))),form.getByTestId(buttonId).click()]);assert.equal(r.status(),200,await r.text());return r.json();};

test('B02 actual C09 browser: original-order free move, explicit cancellation/refund allocation and responsive identity confirmation',{timeout:150000},async t=>{
 const f=await seed(t,{bootstrapEvidence:false}),[s]=f.stores,a=s.admin;const results=[];
 for(const [i,width]of [1440,1024,390].entries()){
  const room1=await s.makeRoom(String(110+i*2)),room2=await s.makeRoom(String(111+i*2)),id=await s.book(room1),oldNo=String(110+i*2),newNo=String(111+i*2);
  await checkIn(a,id,room1);
  const {context,page}=await browserDesk(f,s,{width,height:900});
  try{
   await page.getByTestId('c09-room-'+oldNo).click();await page.getByTestId('b02-move-open').click();const form=page.getByTestId('b02-stay-change');await form.waitFor();
   assert.equal(await form.getByLabel('换房计价',{exact:true}).inputValue(),'keep_rate');
   await form.getByLabel('换房目标房号',{exact:true}).selectOption(room2);
   assert.equal(await form.getByTestId('b02-change-submit').isDisabled(),true);
   await form.getByTestId('b02-preview').click();await form.getByText('变更后订单应收',{exact:true}).waitFor();
   assert.equal(await form.getByTestId('b02-change-submit').isDisabled(),true,'preview is not consent');
   await form.getByTestId('b02-change-confirm').check();assert.equal(await form.getByTestId('b02-change-submit').isDisabled(),true,'in-house move needs explicit offline identity check');
   await form.getByTestId('b02-identity-confirm').check();
   await screenshot(page,'B02-move-preview-'+width);
   const moved=await submit(page,form,id,'move','b02-change-submit');
   assert.equal((await account(a,id)).roomId,room2);
   assert.equal((await account(a,id)).plannedCents,s.first+s.second);
   results.push({width,id,moved,defaultKeepRate:true,explicitIdentity:true});
   const cancelRoom=await s.makeRoom(String(210+i)),cancelId=await s.book(cancelRoom);
   const deposit=ok(await a.post(rp(cancelId,'folio'),{category:'booking_deposit',method:'cash',cents:10000}));
   await page.reload();await page.getByTestId('c09-room-'+String(210+i)).click();await page.getByTestId('b02-cancel-open').click();const cancelled=page.getByTestId('b02-cancel');
   await cancelled.getByTestId('b02-preview').click();await cancelled.getByText('预订定金在押',{exact:true}).waitFor();
   assert.equal(await cancelled.getByTestId('b02-cancel-submit').isDisabled(),true);
   await cancelled.getByRole('checkbox',{name:new RegExp('原流水 '+deposit.id.slice(0,8))}).check();
   await cancelled.getByLabel('退款金额（元） '+deposit.id.slice(0,8),{exact:true}).fill('50');
   await cancelled.getByLabel('违约扣留定金（元，可填 0）',{exact:true}).fill('49.99');
   assert.equal(await cancelled.getByTestId('b02-cancel-confirm').isDisabled(),true,'one-fen mismatch must block');
   await cancelled.getByLabel('违约扣留定金（元，可填 0）',{exact:true}).fill('50');await cancelled.getByTestId('b02-cancel-confirm').check();
   await screenshot(page,'B02-cancel-reconciliation-'+width);
   const receipt=await submit(page,cancelled,cancelId,'cancel','b02-cancel-submit');const v=await account(a,cancelId);assert.equal(v.status,'cancelled');assert.equal(v.bookingDepositHeldCents,0);results.at(-1).cancelled=receipt;
   const overflow=await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1);assert.equal(overflow,false,'no horizontal page overflow at '+width);
  }finally{await page.unrouteAll({behavior:'wait'});await context.close();}
 }
 await artifact('B02-responsive-browser.json',{results,realWrites:true,syntheticOnly:true});
});

test('B02 browser uses precise Chinese backend errors and hides financial change controls from housekeeping',{timeout:120000},async t=>{
 const f=await seed(t,{bootstrapEvidence:false}),[s]=f.stores,a=s.admin;const room2=await s.makeRoom('102'),id=await s.book(),blocking=await s.book(room2);await checkIn(a,id,s.room);
 const {context,page}=await browserDesk(f,s);
 try{
  await page.getByTestId('c09-room-101').click();await page.getByTestId('b02-move-open').click();const form=page.getByTestId('b02-stay-change');await form.getByLabel('换房目标房号',{exact:true}).selectOption(room2);
  const [r]=await Promise.all([page.waitForResponse(x=>matches(x,'POST','/'+rp(id,'change-preview'))),form.getByTestId('b02-preview').click()]);assert.equal(r.status(),409);const payload=await r.json();
  await form.getByRole('alert').waitFor();const message=await form.getByRole('alert').innerText();assert.equal(message,'房间已被占用或锁定，请重新核对可售。');assert.equal(await form.getByTestId('b02-change-submit').isDisabled(),true);
  await screenshot(page,'B02-real-conflict-Chinese');await artifact('B02-error-message.json',{code:payload.code,message,blocked:true});
 }finally{await context.close();}
 await f.employee('b02-cleaner',[[s,'housekeeping']]);const cleaner=await f.client(f.secondApi,s.scope,'b02-cleaner');const denied=await cleaner.post(rp(id,'change-preview'),{action:'move',roomId:room2});reject(denied,403);
 const hc=await f.browser.newContext(),hp=await hc.newPage();try{await signIn(hp,s.api,'b02-cleaner');await choose(hp,s,'客房');
  for(const action of ['move','reschedule','extend','cancel','no-show'])assert.equal(await hp.getByTestId('b02-'+action+'-open').count(),0);
  assert.equal(await hp.getByTestId('b02-stay-change').count(),0);assert.equal(await hp.getByTestId('b02-cancel').count(),0);await screenshot(hp,'B02-housekeeping-no-financial-changes');
 }finally{await hc.close();}
});
