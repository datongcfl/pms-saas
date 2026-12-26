import assert from 'node:assert/strict';
import test from 'node:test';
import {full,ok} from '../integration-b08/fixture.mjs';
import {DAY,NIGHT2,DEPARTURE,NEXT,checkIn,audit,signIn,choose,eventual} from '../integration-b02/helpers.mjs';
import {uri,charge,adjust} from '../integration-b04/fixture.mjs';

const rp=(id,action)=>`reservations/${id}/${action}`;
const overview=(client,role='admin',summary=false)=>client.get('shifts/overview',{role,day:DEPARTURE,...(summary?{summary:1}:{})}).then(ok);
const historical=async db=>{
 const tables=['stay_settlements','reservations','cleaning_orders','folio_entries','day_audits','nightly_postings','reservation_nightly_prices','rooms'];
 return Object.fromEntries(await Promise.all(tables.map(async n=>[n,(await db.query('SELECT to_jsonb(t)::text v FROM pms_app.'+n+' t ORDER BY v')).rows])));
};

test('0023 B09: closed reduction appears as pending refund, not payment or re-opened stay; zero and separate stores are omitted; summary contains counts only',{timeout:240000},async t=>{
 const f=await full(t);
 const closed=[];
 for(const [i,s] of f.stores.entries()){
   const a=s.admin;
   const pendingId=await s.book(s.room,DAY,DEPARTURE,'B09-REFUND-'+i);
   await checkIn(a,pendingId,s.room,{roomPaymentCents:s.first+s.second+3000,roomPaymentMethod:'alipay'});
   const original=ok(await a.post(uri(pendingId),charge(DAY,3000)));
   let zeroId,zeroOriginal;
   if(i===0){
     const room2=await s.makeRoom('102');
     zeroId=await s.book(room2,DAY,DEPARTURE,'B09-ZERO');
     await checkIn(a,zeroId,room2,{roomPaymentCents:s.first+s.second,roomPaymentMethod:'alipay'});
     zeroOriginal=ok(await a.post(uri(zeroId),charge(DAY,3000)));
   }
   await audit(a);
   if(zeroId){
     const reduced=ok(await a.post(uri(zeroId)+'/'+zeroOriginal.id+'/reduce',adjust(NIGHT2,3000)));
     assert.equal(reduced.afterCheckout,false);assert.equal(reduced.pendingRefundCents,0);
   }
   await audit(a);
   for(const id of [pendingId,...(zeroId?[zeroId]:[])]){
     const quote=ok(await a.get(rp(id,'checkout-preview')));assert.equal(quote.balanceCents,0);
     ok(await a.post(rp(id,'check-out'),{quoteVersion:quote.quoteVersion}));
   }
   closed.push({s,pendingId,original:original.id,zeroId,credit:[1201,13,250][i]});
 }
 const before=await historical(f.root);
 for(const [i,obj] of closed.entries()){
   const {s,pendingId,original,credit}=obj;
   const amounts=i===0?[1200,1]:[credit];
   for(const amount of amounts){const r=ok(await s.admin.post(uri(pendingId)+'/'+original+'/reduce',adjust(DEPARTURE,amount)));assert.equal(r.afterCheckout,true);}
   const account=ok(await s.admin.get(rp(pendingId,'account')));
   assert.equal(account.pendingRefundCents,credit);
   assert.equal(account.externalCents,s.first+s.second+3000);
   assert.equal(account.settlementClosed,true);
 }
 assert.deepEqual(await historical(f.root),before,'after-checkout reduction cannot alter historical postings, cash, settlements, physical room or cleaning');
 const s=closed[0].s,activeRoom=await s.makeRoom('103');
 const active=await s.book(activeRoom,DEPARTURE,NEXT,'B09-ACTIVE');
 await checkIn(s.admin,active,activeRoom);
 // Legitimate historical room disable must not make the original pending-refund order inaccessible.
 const room=(ok(await s.admin.call('/me/catalog?selectionVersion='+s.admin.selectionVersion))).rooms.find(r=>r.id===s.room);
 assert.ok(room);
 ok(await s.admin.catalog('room.enabled',{roomId:s.room,revision:room.revision,enabled:false}));
 const viewBefore=await historical(f.root);
 for(const [i,obj] of closed.entries()){
   const {s,pendingId,credit,zeroId}=obj,detail=await overview(s.admin);
   const expectedIds=i===0?[pendingId,active]:[pendingId];
   assert.deepEqual(detail.unsettled.map(r=>r.reservationId),expectedIds);
   assert.equal(detail.pendingRefundTotal,1);assert.equal(detail.activeTotal,i===0?1:0);
   assert.equal(detail.unsettledTotal,expectedIds.length);assert.equal(detail.unsettledTruncated,false);
   assert.equal(detail.departuresCount,i===0?2:1);
   assert.equal(detail.arrivalsCount,i===0?1:0);
   const pending=detail.unsettled[0];
   assert.deepEqual([pending.status,pending.settlementClosed,pending.pendingRefundCents,pending.postedBalanceCents,pending.plannedBalanceCents],['checked_out',true,credit,null,null]);
   const summary=await overview(s.admin,'admin',true);
   assert.deepEqual(summary,{businessDay:DEPARTURE,arrivalsCount:detail.arrivalsCount,departuresCount:detail.departuresCount,
     activeTotal:detail.activeTotal,pendingRefundTotal:1,unsettledTotal:expectedIds.length});
   const desk=await f.client(s.api,s.scope,s.desk);
   assert.deepEqual((await overview(desk,'frontdesk')).unsettled.map(r=>r.reservationId),expectedIds);
   if(i===0){
     assert.ok(!detail.unsettled.some(r=>r.reservationId===zeroId));
     const zero=ok(await s.admin.get(rp(zeroId,'account')));assert.equal(zero.pendingRefundCents,0);
     const live=detail.unsettled[1];assert.deepEqual([live.status,live.settlementClosed,live.pendingRefundCents,live.postedBalanceCents,live.plannedBalanceCents],['checked_in',false,0,0,s.second]);
   }
 }
 const context=await f.browser.newContext({viewport:{width:1440,height:900}}),page=await context.newPage();page.setDefaultTimeout(8000);
 let release;const gate=new Promise(r=>{release=r;});
 let captured=null,firstFailure=null,overviewReads=0;
 page.on('request',r=>{if(new URL(r.url()).pathname.endsWith('/shifts/overview'))overviewReads++;});
 try{
   await page.route('**/workbench?**',async route=>{
     try{captured=await route.fetch();await gate;await route.fulfill({response:captured});}
     catch(e){firstFailure=e;await route.abort().catch(()=>{});}
   },{times:1});
   await signIn(page,s.api,s.desk);await choose(page,s,'前台');
   await eventual(()=>captured!==null||firstFailure!==null,'first board response not captured');
   assert.ifError(firstFailure);assert.equal(captured.status(),200);
   await page.getByTestId('b09-unsettled-open').click();
   await page.getByRole('dialog',{name:'未结清订单',exact:true}).waitFor();
   await page.getByText('营业日未确认，暂不能统计。',{exact:true}).waitFor();
   assert.equal(overviewReads,0,'do not request overview before day is confirmed');
   release();
   await page.getByTestId('b09-frontdesk').waitFor();
   const automatic=page.getByTestId('b09-pending-refund-'+closed[0].pendingId);
   await automatic.waitFor();assert.match(await automatic.innerText(),/12\.01/);
   assert.ifError(firstFailure);
   await page.getByRole('button',{name:'关闭操作',exact:true}).click();

   // A mounted shell is not yet a confirmed business-day/room projection.
   await page.waitForFunction(day=>document.querySelector('[data-testid="c09-day"]')?.textContent==='营业日 '+day &&
     document.querySelector('[data-testid="b07-connection"]')?.textContent==='已连接' &&
     document.querySelector('[data-testid="c09-room-103"]')?.getAttribute('data-kind')==='stay',DEPARTURE);
   await page.getByTestId('b09-unsettled-open').click();
   await page.getByRole('dialog',{name:'未结清订单',exact:true}).waitFor();
   const panel=page.getByTestId('b09-frontdesk');await panel.waitFor();
   const counts=panel.getByTestId('b09-unsettled-counts');await counts.waitFor();assert.match(await counts.innerText(),/在住未结账 1 单 · 已退房待退款 1 单/);
   const pending=panel.getByTestId('b09-pending-refund-'+closed[0].pendingId);
   await pending.waitFor();assert.match(await pending.innerText(),/12\.01/);
   assert.match(await panel.getByTestId('b09-order-'+closed[0].pendingId).innerText(),/尚未退款/);
   assert.equal(await panel.getByTestId('b09-open-'+closed[0].zeroId).count(),0);
   assert.equal(await panel.getByTestId('b09-open-'+closed[1].pendingId).count(),0);
   await panel.getByTestId('b09-open-'+closed[0].pendingId).click();
   await page.getByTestId('b04-misc-open').click();
   const original=page.getByTestId('b04-pending-refund');await original.waitFor();assert.match(await original.innerText(),/12\.01/);
   assert.equal(await page.getByTestId('b04-adjust-'+closed[0].original).count(),0,'frontdesk cannot perform an admin-only correction');
 }catch(error){
   const observed=await page.evaluate(()=>({
     day:document.querySelector('[data-testid="c09-day"]')?.textContent??null,
     connection:document.querySelector('[data-testid="b07-connection"]')?.textContent??null,
     room103:document.querySelector('[data-testid="c09-room-103"]')?.getAttribute('data-kind')??null,
     dialogOpen:!!document.querySelector('dialog[open]'),
     hasOverview:!!document.querySelector('[data-testid="b09-frontdesk"]')
   })).catch(()=>null);
   t.diagnostic('B09 board and drawer readiness: '+JSON.stringify(observed));
   throw error;
 }finally{release();await context.close();}
 assert.deepEqual(await historical(f.root),viewBefore,'list, summaries and viewing original order make no financial/room mutations');
});
