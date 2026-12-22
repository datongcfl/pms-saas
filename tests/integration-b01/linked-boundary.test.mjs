import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {seed,DAY,NIGHT2,DEPARTURE,ok,artifact,browserDesk,screenshot,matches} from './pricing-fixture.mjs';

const rpath=(id,action)=>'reservations/'+id+'/'+action;
const button=(p,n)=>p.getByRole('button',{name:n,exact:true});
const checkin=(s,room,amount)=>({roomId:room,revision:1,quotedCents:amount,
 depositWaived:true,depositCents:0,depositMethod:null,roomPaymentCents:0,roomPaymentMethod:null});

test('B01 checkout form classifies each quote independently (UI-only defensive response fixture, no checkout write)',{timeout:120000},async t=>{
 const f=await seed(t,{bootstrapEvidence:false}),[s]=f.stores,a=s.admin;
 const rooms=[s.room,await s.makeRoom('102')],ids=[],total=s.first+s.second;
 for(const room of rooms){
  const id=await s.book(room);ids.push(id);
  ok(await a.post(rpath(id,'check-in'),checkin(s,room,total)));
 }
 const group=ok(await a.post('linked-groups',{reservationIds:ids,payerReservationId:ids[0]}));
 const {context,page}=await browserDesk(f,s);
 try{
  await page.getByTestId('c09-room-101').click();await button(page,'联房办理').click();
  await page.getByRole('checkbox',{name:'101 房',exact:true}).check();
  await page.getByRole('checkbox',{name:'102 房',exact:true}).check();
  const pattern='**/linked-groups/'+group.id+'/checkout-preview?*';
  let intercepted=false;
  // Actual group has two normal overnight orders. Only the read response is
  // altered to independently exercise rendering against a historical hourly
  // quote; this is not evidence of mixed-group creation or checkout.
  await page.route(pattern,async route=>{
   const response=await route.fetch();assert.equal(response.status(),200);
   const json=await response.json();
   assert.equal(json.quotes.length,2);
   assert.ok(json.quotes.every(q=>q.kind==='overnight'));
   json.quotes.find(q=>q.id===ids[1]).kind='hourly';
   intercepted=true;
   await route.fulfill({response,json});
  });
  const posts=[];page.on('request',r=>{if(r.method()==='POST'&&r.url().includes('/linked-groups/'+group.id+'/checkout'))posts.push(r.url());});
  await button(page,'合并退房预览').click();
  const form=page.getByTestId('c09-group-checkout');await form.waitFor();
  await form.getByRole('heading',{name:'101 房 · 提前离店',exact:true}).waitFor();
  await form.getByRole('heading',{name:'102 房 · 钟点退房',exact:true}).waitFor();
  assert.equal(await form.getByLabel('提前退房违约金（元，可填 0）',{exact:true}).count(),1);
  const hourly=form.locator('section').filter({has:form.getByRole('heading',{name:'102 房 · 钟点退房',exact:true})});
  assert.equal(await hourly.getByLabel('提前退房违约金（元，可填 0）',{exact:true}).count(),0);
  assert.ok(intercepted);assert.deepEqual(posts,[]);
  await screenshot(page,'B01-linked-quote-per-member-fixture');
  // UI-only authorization-failure probe while the cached group is visible:
  // trigger a read refresh via the normal board polling path, without
  // mutating any stored business record.
  await page.route('**/workbench/changes?*',route=>route.fulfill({status:200,json:{version:'p1-scope-probe'}}));
  await page.route('**/workbench?*',async route=>{
   const response=await route.fetch();assert.equal(response.status(),200);
   await route.fulfill({response,json:{...await response.json(),version:'p1-scope-probe'}});
  });
  await page.route('**/linked-groups/'+group.id+'?*',route=>route.fulfill({status:403,json:{code:'STORE_SELECTION_CHANGED'}}));
  await page.getByText('联房账务未确认，暂不显示旧账务。',{exact:true}).waitFor();
  assert.equal(await page.getByTestId('c09-group-folio').count(),0);
  assert.equal(await page.getByRole('heading',{name:'成员与原交易',exact:true}).count(),0);
  assert.equal(await form.count(),0);
  const groupRoute='**/linked-groups/'+group.id+'?*';
  await page.unroute(groupRoute);
  let unblock,seen;
  const held=new Promise(r=>{unblock=r;}),requested=new Promise(r=>{seen=r;});
  await page.route(groupRoute,async route=>{seen();await held;await route.fulfill({status:403,json:{code:'STORE_SELECTION_CHANGED'}});});
  try{
   await button(page,'重新读取联房').click();await requested;
   assert.equal(await page.getByTestId('c09-group-folio').count(),0,'retry must not resurrect a previously denied group');
   assert.equal(await page.getByRole('heading',{name:'成员与原交易',exact:true}).count(),0);
  }finally{unblock();}
  await page.getByText('联房账务未确认，暂不显示旧账务。',{exact:true}).waitFor();
  assert.deepEqual(posts,[]);
  await artifact('B01-linked-quote-per-member.json',{fixture:'UI-only altered kind in real overnight preview; no business write',originalKinds:['overnight','overnight'],displayKinds:['early overnight','hourly'],earlyFeeControls:1,checkoutPosts:posts,authorizationResponseFixture:403,oldGroupDomCleared:true,retryDidNotResurrect:true});
 }finally{try{await page.unrouteAll({behavior:'wait'});}finally{await context.close();}}
});

const marks=async(db,key)=>(await db.query(`SELECT
 (SELECT count(*)::int FROM pms_app.operations WHERE operation_id=$1) AS receipt,
 (SELECT count(*)::int FROM pms_app.audit_events WHERE operation_id=$1) AS audit,
 (SELECT count(*)::int FROM pms_app.outbox o JOIN pms_app.audit_events a ON (o.tenant_id,o.property_id,o.audit_id)=(a.tenant_id,a.property_id,a.id) WHERE a.operation_id=$1) AS event`,[key])).rows[0];
const none={receipt:0,audit:0,event:0};
const memberLinks=async(db,propertyId)=>(await db.query(`SELECT group_id,reservation_id FROM pms_app.linked_group_members WHERE property_id=$1 ORDER BY group_id,reservation_id`,[propertyId])).rows;
test('B01 linked boundary: hourly join refused, overnight member reprice and ledger/split/checkout consistent in real browser and PostgreSQL',{timeout:120000},async t=>{
 const f=await seed(t,{bootstrapEvidence:false,days:[DAY,'2024-04-10',DAY]}),[s,past]=f.stores,a=s.admin,b=await f.client(f.secondApi,s.scope,s.owner);
 const rooms=[s.room,await s.makeRoom('102'),await s.makeRoom('103'),await s.makeRoom('104')],total=s.first+s.second;
 ok(await a.post('hourly-rules',{roomTypeId:s.type,baseMinutes:120,bufferMinutes:17,graceMinutes:0,cents:7200,revision:null}));
 const overnight=[await s.book(rooms[0]),await s.book(rooms[2])],hourly=[];
 for(const roomId of [rooms[1],rooms[3]])hourly.push(ok(await a.post('reservations',{
   kind:'hourly',roomTypeId:s.type,roomId,begin:DAY+'T23:00',end:NIGHT2+'T01:00',channel:'FIXTURE'
 })).id);
 for(const [i,id] of overnight.entries())ok(await a.post(rpath(id,'check-in'),checkin(s,rooms[i*2],total)));
 ok(await a.post(rpath(hourly[0],'check-in'),{...checkin(s,rooms[1],7200),roomPaymentCents:7200,roomPaymentMethod:'cash'}));
 const refusals=[];
 // Converted reservations become eligible through the ordinary actual
 // conversion command; the very same order is refused before conversion.
 const oldHour=await past.makeRoom('102');
 ok(await past.admin.post('hourly-rules',{roomTypeId:past.type,baseMinutes:90,bufferMinutes:17,graceMinutes:0,cents:7200,revision:null}));
 const convertedOrder=ok(await past.admin.post('reservations',{kind:'hourly',roomTypeId:past.type,roomId:oldHour,
  begin:past.day+'T09:00',end:past.day+'T10:30',channel:'FIXTURE'})).id;
 const overnightPeer=await past.book(past.room);
 ok(await past.admin.post(rpath(convertedOrder,'check-in'),checkin(past,oldHour,7200)));
 const convBefore=await past.admin.post('linked-groups',{reservationIds:[convertedOrder,overnightPeer],payerReservationId:overnightPeer});
 assert.deepEqual([convBefore.status,convBefore.data.code],[409,'LINKED_HOURLY_NOT_SUPPORTED']);
 const converted=ok(await past.admin.post(rpath(convertedOrder,'convert-overnight'),{}));
 assert.equal(converted.kind,'overnight');
 const conversionGroup=ok(await past.admin.post('linked-groups',{reservationIds:[convertedOrder,overnightPeer],payerReservationId:overnightPeer}));
 assert.equal(conversionGroup.memberCount,2);
 const before=await memberLinks(f.root,s.scope.propertyId);
 for(const [idx,ids] of [[overnight[0],hourly[0]],[overnight[0],hourly[1]],hourly].entries()){
   const key=randomUUID(),r=await (idx%2?b:a).post('linked-groups',{reservationIds:ids,payerReservationId:ids[0]},key);
   assert.deepEqual([r.status,r.data.code],[409,'LINKED_HOURLY_NOT_SUPPORTED']);
   assert.deepEqual(await marks(f.root,key),none);refusals.push({status:r.status,code:r.data.code,operation:key});
 }
 assert.deepEqual(await memberLinks(f.root,s.scope.propertyId),before);
 ok(await a.post('price-limits',{role:'frontdesk',limitCents:3000,revision:null}));
 const {context,page}=await browserDesk(f,s);
 try{
   const open=async no=>{await page.reload();await page.getByTestId('c09-room-'+no).click();};
   const reveal=async()=>{await open('101');await button(page,'联房办理').click();const form=page.getByTestId('c09-group-folio');await form.waitFor();return form;};
   const submit=async(node,name,path)=>{const [response]=await Promise.all([
     page.waitForResponse(r=>matches(r,'POST',path)),button(node,name).click()]);assert.equal(response.status(),200,await response.text());return response.json();};
   await open('102');await page.getByTestId('b01-price-adjust-open').waitFor();
   assert.equal(await button(page,'联房办理').count(),0);
   await open('101');await button(page,'联房办理').click();
   const options=page.getByLabel('选择联房订单',{exact:true});
   assert.equal(await options.locator('option[value="'+hourly[0]+'"]').count(),0);
   assert.equal(await options.locator('option[value="'+hourly[1]+'"]').count(),0);
   assert.equal(await options.locator('option[value="'+overnight[1]+'"]').count(),1);
   await options.selectOption(overnight);
   const created=await submit(page,'确认建立联房组','/linked-groups');
   const gp='linked-groups/'+created.id;
   const payment=ok(await a.post(gp+'/folio',{category:'room_payment',method:'cash',cents:200,allocations:overnight.map(reservationId=>({reservationId,cents:100}))}));
   const firstReceipt=ok(await a.get(gp)).transactions.find(tx=>tx.id===payment.id);
   let form=await reveal();
   await form.getByLabel('实收总额（元）',{exact:true}).fill('2');
   assert.deepEqual(await Promise.all(['101','103'].map(no=>form.getByLabel(no+' 房分摊（元）',{exact:true}).inputValue())),['1','1']);
   page.on('dialog',d=>void d.accept());
   await page.getByTestId('b01-price-adjust-open').click();
   const adjust=page.getByTestId('b01-price-adjust');
   await adjust.getByText('本岗免批额度',{exact:true}).waitFor();
   await adjust.getByLabel('差额（元）',{exact:true}).fill('1');
   await adjust.getByLabel('改价原因',{exact:true}).fill('合成联房成员单独调价');
   const changed=await submit(adjust,'确认改价','/'+rpath(overnight[0],'price-adjustments'));
   assert.deepEqual([changed.beforeCents,changed.afterCents],[total,total+100]);
   assert.deepEqual(ok(await b.get(gp)).transactions.find(tx=>tx.id===payment.id),firstReceipt,'existing receipt allocation is immutable');
   const current=await Promise.all(overnight.map(id=>b.get(rpath(id,'account')).then(ok)));
   assert.deepEqual(current.map(x=>x.plannedCents),[total+100,total]);
   assert.deepEqual(current.map(x=>x.roomPaymentCents),[100,100]);
   // No page reload: switch back to group in the same drawer and use newly
   // loaded member balances to derive the default split.
   await button(page,'联房办理').click();form=page.getByTestId('c09-group-folio');await form.waitFor();
   await form.getByLabel('联房支付渠道',{exact:true}).selectOption('alipay');
   const oldDue=[total,total-100],oldCollected=oldDue.reduce((x,y)=>x+y,0);
   await form.getByLabel('实收总额（元）',{exact:true}).fill(String(oldCollected/100));
   const parts=()=>Promise.all(['101','103'].map(no=>form.getByLabel(no+' 房分摊（元）',{exact:true}).inputValue()));
   assert.deepEqual((await parts()).map(x=>Math.round(Number(x)*100)),oldDue);
   // Set a manual draft then reprice on the second API with this group drawer
   // still open. The actual workbench poll must invalidate its member totals.
   await form.getByLabel('101 房分摊（元）',{exact:true}).fill('100');
   await form.getByLabel('103 房分摊（元）',{exact:true}).fill(String((oldCollected-10000)/100));
   const manual=await parts();
   const remoteChanged=ok(await b.post(rpath(overnight[1],'price-adjustments'),{deltaCents:200,reason:'合成第二实例调价'}));
   assert.deepEqual([remoteChanged.beforeCents,remoteChanged.afterCents],[total,total+200]);
   await form.getByRole('button',{name:'确认沿用当前分摊',exact:true}).waitFor();
   assert.deepEqual(await parts(),manual,'cross-instance refresh preserves manual draft');
   assert.equal(await button(form,'确认联房收款').isDisabled(),true,'unreconciled draft cannot submit');
   const due=[total,total+100],collected=due.reduce((x,y)=>x+y,0);
   await form.getByLabel('实收总额（元）',{exact:true}).fill(String(collected/100));
   assert.deepEqual((await parts()).map(x=>Math.round(Number(x)*100)),due);
   await screenshot(page,'B01-linked-repriced-default-allocation');
   const receipt=await submit(form,'确认联房收款','/'+gp+'/folio');
   const groupAfter=ok(await b.get(gp)),allocation=groupAfter.transactions.find(tx=>tx.id===receipt.id).allocations;
   assert.deepEqual(overnight.map(id=>Number(allocation.find(x=>x.reservationId===id).cents)),due);
   assert.deepEqual(groupAfter.transactions.find(tx=>tx.id===payment.id),firstReceipt);
   // Settle hourly separately via the actual approved route; no night-audit bypass.
   const hq=ok(await a.get(rpath(hourly[0],'checkout-preview')));
   ok(await b.post(rpath(hourly[0],'check-out'),{quoteVersion:hq.quoteVersion}));
   for(const day of [DAY,NIGHT2]){
     const draft=ok(await b.get('night-audit/preview'));assert.equal(draft.businessDay,day);
     ok(await a.post('night-audit/run',draft));
     if(day===DAY){
       const key=randomUUID(),denied=await a.post(rpath(overnight[0],'price-adjustments'),{deltaCents:1,reason:'夜审后不得直接调价'},key);
       assert.deepEqual([denied.status,denied.data.code],[409,'PRICE_ADJUSTMENT_NOT_AVAILABLE']);
       assert.deepEqual(await marks(f.root,key),none);
     }
   }
   const q=ok(await b.get(gp+'/checkout-preview',{reservationIds:overnight.join(',')}));
   assert.equal(q.businessDay,DEPARTURE);
   assert.ok(q.quotes.every(x=>x.kind==='overnight'&&x.balanceCents===0&&!x.missingNights));
   await open('101');await button(page,'联房办理').click();
   for(const no of ['101','103'])await page.getByRole('checkbox',{name:no+' 房',exact:true}).check();
   await button(page,'合并退房预览').click();const close=page.getByTestId('c09-group-checkout');await close.waitFor();
   assert.equal(await close.getByLabel('提前退房违约金（元，可填 0）',{exact:true}).count(),0);
   await close.getByRole('checkbox',{name:'确认本次收退已核对，退房后房间转待清扫',exact:true}).check();
   const closed=await submit(close,'确认本批退房','/'+gp+'/checkout');
   assert.equal(closed.checkedOutCount,2);
   const ledger=await Promise.all(overnight.map(id=>a.get(rpath(id,'account')).then(ok)));
   assert.deepEqual(ledger.map(x=>[x.status,x.chargedCents,x.externalCents,x.postedBalanceCents,x.stayDepositHeldCents]),
    [['checked_out',total+100,total+100,0,0],['checked_out',total+200,total+200,0,0]]);
   const cleaning=(await f.root.query('SELECT reservation_id FROM pms_app.cleaning_orders WHERE reservation_id=ANY($1::uuid[]) ORDER BY reservation_id',[overnight])).rows;
   assert.deepEqual(cleaning,overnight.slice().sort().map(reservation_id=>({reservation_id})));
   await artifact('B01-linked-reprice-actual.json',{refusals,conversionGroup,converted,group:created,firstReceipt,changed,remoteChanged,manual,due,allocation,closed,ledger,cleaning});
 }finally{await context.close();}
});
