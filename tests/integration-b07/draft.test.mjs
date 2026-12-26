import test from 'node:test';
import assert from 'node:assert/strict';
import {full,ok,checkIn,signIn,choose,eventual,artifact} from './fixture.mjs';
import {commit,account,DEPARTURE,NEXT} from '../integration-b02/helpers.mjs';
const button=(p,name)=>p.getByRole('button',{name,exact:true});

test('B07 live refresh retains an unsent folio draft only within its room and scope; unknown receipt never generates a replacement; later payment invalidates checkout confirmation',{timeout:180000},async t=>{
 const f=await full(t),[s,other]=f.stores,id=await s.book(),peer=await f.client(f.secondApi,s.scope,s.manager);
 await checkIn(s.admin,id,s.room);const ctx=await f.browser.newContext(),page=await ctx.newPage();
 page.setDefaultTimeout(12000);
 const path='/reservations/'+id+'/folio',form=page.getByTestId('c09-folio'),amount=form.getByLabel('金额（元）',{exact:true});
 const amounts=async()=> (await f.root.query("select cents::int amount from pms_app.folio_entries where reservation_id=$1 and category='room_payment' order by cents",[id])).rows.map(r=>r.amount);
 const room=()=>page.getByTestId('c09-room-101').click();
 const open=async()=>{await room();await button(page,'客账收退款').click();await amount.waitFor();};
 const pay=cents=>peer.post('reservations/'+id+'/folio',{category:'room_payment',method:'cash',cents}).then(ok);
 const isAccount=r=>r.request().method()==='GET'&&new URL(r.url()).pathname.endsWith('/reservations/'+id+'/account')&&r.status()===200;
 const remoteRead=async cents=>{const [after]=await Promise.all([page.waitForResponse(isAccount),pay(cents)]);await after.finished();};
 // Capture only synthetic projection status/geometry, never customer data.
 const projectionResponses=[];
 page.on('response',r=>{const p=new URL(r.url()).pathname;
   if(r.request().method()==='GET'&&p.includes('/reservations/'+id))projectionResponses.push({path:p.split('/').at(-1),status:r.status(),at:Date.now()});});
 const drawerGeometry=()=>page.evaluate(()=>{
   const dialog=document.querySelector('dialog.c09-panel[open]');
   const head=dialog?.querySelector('.c09-panel-head'),body=dialog?.querySelector('.c09-panel-body');
   const action=[...dialog?.querySelectorAll('button')??[]].find(e=>e.textContent==='退房预览');
   const box=e=>{const r=e?.getBoundingClientRect();return r?{top:r.top,bottom:r.bottom,height:r.height}:null;};
   const r=action?.getBoundingClientRect(),hit=r?document.elementFromPoint(r.left+r.width/2,r.top+r.height/2):null;
   return {viewport:{width:innerWidth,height:innerHeight},mediaPrint:matchMedia('print').matches,
     head:box(head),body:box(body),action:box(action),outerScroll:dialog?.scrollTop??null,
     bodyScroll:body?.scrollTop??null,bodyHeight:body?.clientHeight??null,bodyScrollHeight:body?.scrollHeight??null,
     actionDisabled:action?.disabled??null,busy:action?.closest('[aria-busy]')?.getAttribute('aria-busy')??null,
     inert:!!action?.closest('[inert]'),hit:hit?{tag:hit.tagName,classes:hit.className,actual:action?.contains(hit)??false}:null};
 });
 const sent=[],lookups=[],checkoutWrites=[];page.on('request',r=>{const p=new URL(r.url()).pathname;
  if(r.method()==='POST'&&p.endsWith(path))sent.push(r.headers()['idempotency-key']);
  if(r.method()==='GET'&&p.includes('/operations/'))lookups.push(p.split('/').at(-1));
  if(r.method()==='POST'&&p.endsWith('/'+id+'/check-out'))checkoutWrites.push(p);});
 try{
  await signIn(page,f.firstApi,s.owner);await choose(page,s,'店长');
  await eventual(async()=>await page.getByTestId('b07-connection').innerText()==='已连接','B07 notification connected');
  await open();await amount.fill('9.74');await form.getByLabel('支付渠道',{exact:true}).selectOption('cash');
  await remoteRead(311);await eventual(async()=>await button(form,'确认收款').isEnabled(),'draft re-enabled after authoritative refresh');
  assert.equal(await amount.inputValue(),'9.74');assert.equal(await form.getByLabel('支付渠道',{exact:true}).inputValue(),'cash');
  assert.deepEqual(await amounts(),[311]);assert.deepEqual(sent,[]);
  await Promise.all([page.waitForEvent('dialog').then(async x=>{assert.match(x.message(),/草稿/);await x.accept();}),button(page.getByRole('dialog'),other.label).click()]);
  await page.getByText(other.label+' · 店长',{exact:true}).waitFor();assert.equal(await form.count(),0);
  await choose(page,s,'店长');await open();assert.equal(await amount.inputValue(),'');assert.equal(await form.getByLabel('支付渠道',{exact:true}).inputValue(),'');
  await amount.fill('7.71');await form.getByLabel('支付渠道',{exact:true}).selectOption('cash');
  let committed=false;const pattern='**'+path;
  await page.route(pattern,async r=>{if(r.request().method()!=='POST')return r.continue();
    try{const resp=await r.fetch();committed=resp.status()===200;}finally{await r.abort();}});
  await button(form,'确认收款').click();const pending=page.getByTestId('c09-pending');await pending.waitFor();
  await eventual(()=>committed,'first payment committed before dropped response');assert.equal(sent.length,1);
  const original=sent[0];assert.match(original,/^[0-9a-f-]{36}$/);assert.ok((await pending.innerText()).includes(original));
  await page.unroute(pattern);await page.reload();await pending.waitFor();await button(pending,'查原操作号').click();
  await page.getByText('已查回原操作成功回执。',{exact:true}).waitFor();
  assert.deepEqual(lookups,[original]);assert.deepEqual(sent,[original]);assert.deepEqual(await amounts(),[311,771]);
  // The first read after reopening is intentionally held, not timed with a sleep.
  // A real disabled state must reflect the existing inert safety fence while data is unconfirmed.
  const geometry=[];let releaseRead,signalRead;
  const fetched=new Promise(r=>{signalRead=r;}),released=new Promise(r=>{releaseRead=r;});
  const accountPattern='**/reservations/'+id+'/account?**';
  const hold=async route=>{const response=await route.fetch();signalRead(response.status());await released;
    await route.fulfill({response}).catch(()=>{});};
  await page.route(accountPattern,hold);
  try{
    await room();assert.equal(await fetched,200);
    const action=page.getByTestId('c09-order-actions').locator('button').filter({hasText:'退房预览'});
    await action.waitFor({state:'attached'});
    const pendingGeometry=await drawerGeometry();geometry.push({phase:'pending',...pendingGeometry});
    assert.equal(pendingGeometry.busy,'true');assert.equal(pendingGeometry.inert,true);
    assert.equal(pendingGeometry.actionDisabled,true,'an unconfirmed financial action must be disabled, not just visually present');
  }finally{releaseRead();await page.unroute(accountPattern,hold);}
  // Use the actual browser scrollport and hit testing, never force a click through the heading.
  const checkoutButton=button(page,'退房预览');
  await eventual(async()=>await checkoutButton.isEnabled(),'checkout control becomes available after authoritative reads');
  const originalViewport=page.viewportSize();
  for(const width of [1440,1024,390]){
    await page.setViewportSize({width,height:720});
    await checkoutButton.evaluate(e=>e.scrollIntoView({block:'start',inline:'nearest'}));
    const g=await drawerGeometry();geometry.push({phase:'ready',...g});
    assert.equal(g.outerScroll,0,'drawer header must not participate in body scrolling');
    assert.ok(g.body.top>=g.head.bottom-1,'heading must not overlap the scrolling content area');
    assert.equal(g.inert,false);assert.equal(g.actionDisabled,false);
    assert.equal(g.hit?.actual,true,'checkout button must receive real pointer events at '+width+'px');
  }
  if(originalViewport)await page.setViewportSize(originalViewport);
  await artifact('B07-drawer-geometry',{geometry,projectionResponses});
  await checkoutButton.click();const checkout=page.getByTestId('c09-checkout');
  const fee=checkout.getByLabel(/提前退房违约金/),checked=checkout.getByLabel('确认本次收退已核对，退房后房间转待清扫',{exact:true}),submit=button(checkout,'确认退房');
  await fee.fill('10.82');await checked.check();assert.ok(await submit.isEnabled(),'balanced prepayment + confirmed quote');
  await remoteRead(13);
  await checkout.getByTestId('b07-checkout-quote-stale').waitFor();
  assert.equal(await checked.isChecked(),false,'old attestation must be cleared');
  await eventual(async()=>await submit.isDisabled(),'changed account must no longer submit earlier quote');
  assert.equal(await fee.inputValue(),'10.82','employee input survives but is not authority to use a stale quote');
  await button(checkout,'重新预览结账').click();
  await checkout.getByTestId('b07-checkout-quote-stale').waitFor({state:'hidden'});
  assert.equal(await fee.inputValue(),'10.82','reviewing updated figures must not silently erase the typed fee');assert.equal(await checked.isChecked(),false);
  await fee.fill('10.95');await checked.check();assert.ok(await submit.isEnabled(),'reviewed exact current balance may now be confirmed');
  assert.deepEqual(checkoutWrites,[]);assert.deepEqual(sent,[original]);assert.deepEqual(await amounts(),[13,311,771]);
  await artifact('B07-draft',{sameRoomAmountAndMethodRetained:true,switchRemovedDraft:true,realOriginalReceiptRecovered:true,storePaymentRowsCents:[13,311,771],checkoutAfterNewPayment:'old quote disabled; no checkout POST',browserPaymentPosts:sent.length});
 }catch(e){
  await artifact('B07-drawer-failure',{geometry:await drawerGeometry().catch(()=>null),projectionResponses});
  throw e;
 }finally{await ctx.close();}
});

// No monetary field changes: staff must nevertheless re-confirm the selected
// member's changed stay; an unrelated room must not discard this group's work.
test('B07 group checkout keys the quote to the selected rooms, including a zero-price extension',{timeout:180000},async t=>{
 const f=await full(t),[s]=f.stores,peer=await f.client(f.secondApi,s.scope,s.manager);
 ok(await s.admin.post('daily-rates',{roomTypeId:s.type,date:DEPARTURE,cents:0,revision:1}));
 const rooms=[s.room,await s.makeRoom('102'),await s.makeRoom('103')],ids=[];
 for(const room of rooms){const id=await s.book(room);await checkIn(s.admin,id,room);ids.push(id);}
 const group=ok(await s.admin.post('linked-groups',{payerReservationId:ids[0],reservationIds:ids}));
 const ctx=await f.browser.newContext(),page=await ctx.newPage();page.setDefaultTimeout(12000);let posts=0;
 page.on('request',r=>{if(r.method()==='POST'&&new URL(r.url()).pathname.endsWith('/linked-groups/'+group.id+'/checkout'))posts++;});
 const extend=async id=>{
   const before=(await account(peer,id)).plannedCents;
   const response=page.waitForResponse(r=>r.request().method()==='GET'&&new URL(r.url()).pathname.endsWith('/reservations/'+ids[0]+'/account')&&r.status()===200);
   const [result,r]=await Promise.all([commit(peer,id,'extend',{newEnd:NEXT}),response]);await r.finished();
   assert.equal(result.result.end,NEXT);assert.equal((await account(peer,id)).plannedCents,before,'zero extra night must not change total');
 };
 try{await signIn(page,f.firstApi,s.owner);await choose(page,s,'店长');await eventual(async()=>await page.getByTestId('b07-connection').innerText()==='已连接','linked notification connection');
  await page.getByTestId('c09-room-101').click();await button(page,'联房办理').click();
  for(const no of ['101','102'])await page.getByRole('checkbox',{name:no+' 房',exact:true}).check();
  await button(page,'合并退房预览').click();const form=page.getByTestId('c09-group-checkout');
  const fees=form.getByLabel('提前退房违约金（元，可填 0）',{exact:true}),confirm=form.getByLabel('确认本次收退已核对，退房后房间转待清扫',{exact:true});
  await fees.first().waitFor();assert.equal(await fees.count(),2);for(const x of await fees.all())await x.fill('0');
  await confirm.check();assert.ok(await button(form,'确认本批退房').isEnabled());
  await extend(ids[2]);await eventual(async()=>await button(form,'确认本批退房').isEnabled(),'unselected extension must preserve still-valid confirmation');
  assert.ok(await confirm.isChecked());assert.equal(await form.getByTestId('b07-checkout-quote-stale').count(),0);
  await extend(ids[1]);await form.getByTestId('b07-checkout-quote-stale').waitFor();
  assert.equal(await confirm.isChecked(),false);assert.ok(await button(form,'确认本批退房').isDisabled());
  assert.deepEqual(await fees.evaluateAll(xs=>xs.map(x=>x.value)),['0','0']);assert.equal(posts,0);
  await button(form,'重新预览结账').click();await form.getByTestId('b07-checkout-quote-stale').waitFor({state:'hidden'});
  await confirm.check();assert.ok(await button(form,'确认本批退房').isEnabled());assert.equal(posts,0);
  await artifact('B07-group-draft',{roomsInGroup:3,selectedRooms:2,unselectedFreeNightKeptApproval:true,selectedFreeNightInvalidatedApproval:true,earlyFeesRetained:true,checkoutPosts:posts});
 }finally{await ctx.close();}
});
