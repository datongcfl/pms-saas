// Deliberately replace a *response* to a normal, authorized browser read. No request,
// identity or account changes; the actual trading state is not touched.
import test from 'node:test';
import assert from 'node:assert/strict';
import {full,DAY,NIGHT2,checkIn,audit,signIn,choose,ok,artifact} from './fixture.mjs';
test('browser rejects omitted shops/subtotals, a one-cent discrepancy, false complete and mismatched channel envelopes; authentic empty and complete controls recover',{timeout:175000},async t=>{
 const f=await full(t),[one,two]=f.stores;
 const id=await one.book();await checkIn(one.admin,id,one.room);await audit(one.admin);await audit(two.admin);
 const marker='SYNTH-RETURN-009';
 ok(await one.admin.post('reports/channel/actual',{role:'admin',channel:'OTA',channelOrderNo:marker,actualRef:'SYNTH-REC-001',actualCents:1701,departureDay:DAY,settledDay:DAY}));
 const page=await f.browser.newPage(),rejected=[];page.setDefaultTimeout(7500);
 await signIn(page,f.firstApi,one.owner);await choose(page,one,'店长');await page.getByTestId('b06-open').click();
 const find=id=>page.getByTestId(id),query=find('b06-query'),result=find('b06-result');await find('b06-from').fill(DAY);await find('b06-to').fill(DAY);
 await query.click();await find('b06-scope').selectOption('group');await result.getByText(/2 家门店/).waitFor();
 const op='**/me/reports/operating?**',ch='**/properties/*/reports/channel?**';
 async function changed({name,pattern,change,click=query,check}){
   let finish;const completed=new Promise(resolve=>{finish=resolve;});const handler=async route=>{try{const response=await route.fetch();assert.equal(response.status(),200);const original=await response.json();const altered=structuredClone(original);
     change(altered);assert.notDeepEqual(original,altered,'fault not applied: '+name);await route.fulfill({response,json:altered});finish(null);}
     catch(error){finish(error);await route.abort().catch(()=>{});}};
   await page.route(pattern,handler,{times:1});
   try{await click.click();const err=await completed;if(err)throw err;await check();rejected.push(name);}
   finally{await page.unroute(pattern,handler);}
 }
 async function operatingBlocked(){await find('b06-report').getByRole('alert').waitFor();assert.equal(await result.count(),0);assert.equal(await find('b06-total').count(),0);}
 async function channelBlocked(){await find('b06-channel').getByRole('alert').waitFor();assert.equal(await find('b06-channel').getByRole('row').count(),0);}
 for(const [name,change]of [
  ['missing authorized shop',r=>{assert.equal(r.stores.length,2);r.stores.pop();}],
  ['missing shop in echo and facts',r=>{const gone=r.stores.pop();r.authorizedPropertyIds=r.authorizedPropertyIds.filter(id=>id!==gone.propertyId);}],
  ['missing final date or daily row',r=>{r.stores[0].days=[];}],
  ['missing store subtotal',r=>{r.stores[0].totals=null;}],
  ['one-cent store subtotal',r=>{r.stores.find(s=>s.totals.roomRevenueCents>0).totals.roomRevenueCents--;}],
  ['one-cent group subtotal',r=>{r.totals.roomRevenueCents--;}],
  ['false occupancy ratio',r=>{r.totals.occupancyBps++;}],
  ['missing group subtotal',r=>{r.totals=null;}],
  ['wrong selected property',r=>{r.propertyId=two.scope.propertyId;}],
  ['another group property stale grant',r=>{r.stores.find(s=>s.propertyId===two.scope.propertyId).propertyVersion--;}],
 ]){await changed({name,pattern:op,change,check:operatingBlocked});}
 await query.click();await result.getByText(/2 家门店/).waitFor();assert.match(await find('b06-total').innerText(),/120\.50/);
 // Actual unclosed business day: no archived metrics at all, never a complete total.
 await find('b06-from').fill(NIGHT2);await find('b06-to').fill(NIGHT2);
 await changed({name:'unclosed falsely marked complete',pattern:op,change:r=>{assert.equal(r.complete,false);r.complete=true;},check:operatingBlocked});
 await query.click();await result.getByText(/这个区间没有可比的已结记录/).waitFor();assert.match(await find('b06-days').innerText(),/未夜审|未结/);
 await find('b06-from').fill(DAY);await find('b06-to').fill(DAY);await query.click();await result.waitFor();await find('b06-channel-open').click();
 const panel=find('b06-channel');await panel.getByRole('row').filter({hasText:marker}).waitFor();
 for(const [name,change]of [
   ['wrong tenant',r=>{r.tenantId=f.U.tenantId;}],['wrong property',r=>{r.propertyId=two.scope.propertyId;}],
   ['old selection',r=>{r.selectionVersion--;}],['wrong role',r=>{r.role='manager';}],['old membership',r=>{r.authorizationVersion--;}],['old property grant',r=>{r.propertyVersion--;}],
   ['wrong starting date',r=>{r.from=NIGHT2;}],['wrong ending date',r=>{r.to=NIGHT2;}],
   ['wrong filter',r=>{r.channel='OTHER';}],['wrong cursor',r=>{r.cursor='other-page';}],
 ]){await changed({name,pattern:ch,change,check:channelBlocked});}
 await query.click();await panel.getByRole('row').filter({hasText:marker}).waitFor();assert.match(await panel.innerText(),/17\.01/);
 await artifact('B06-incomplete-response',{archivedShops:2,uncorruptedOvernightCents:12050,uncorruptedSubmittedCents:1701,rejected,originalScopeRecovered:true});
});
