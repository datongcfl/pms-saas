import assert from 'node:assert/strict';
import test from 'node:test';
import {seed,DAY,NIGHT2,DEPARTURE,ok,artifact,screenshot,browserDesk,rp,checkIn,audit,rows,account,preview,changes,noWrite,stopWorker,snapshot,eventual,reservation} from './helpers.mjs';

test('B02 browser clearing a reschedule date remains recoverable without a RangeError, blank workbench or business write',{timeout:120000},async t=>{
 const f=await seed(t,{bootstrapEvidence:false}),[s]=f.stores,a=s.admin,id=await s.book();await stopWorker(f);const {context,page}=await browserDesk(f,s),errors=[],requests=[];
 try{
  page.on('pageerror',e=>errors.push(e.message));page.on('request',r=>{if(r.method()==='POST'&&new URL(r.url()).pathname.endsWith('/'+rp(id,'reschedule')))requests.push(r.url());});
  await page.getByTestId('c09-room-101').click();await page.getByTestId('b02-reschedule-open').click();const form=page.getByTestId('b02-stay-change');await form.waitFor();const before=await snapshot(f.root);
  await form.getByLabel('新入住日期',{exact:true}).fill('');
  await eventual(async()=>errors.length>0||await page.getByTestId('b02-invalid-dates').count()>0,'date clearing neither surfaced its invalid state nor rendered an error');
  const proof={errors:[...errors],formCount:await form.count(),workbenchCount:await page.getByTestId('c09-workbench').count(),businessRequests:requests};await screenshot(page,'B02-empty-reschedule-date');await artifact('B02-empty-reschedule-date.json',proof);
  assert.deepEqual(errors,[],'clearing the date must not throw a JavaScript exception');assert.equal(proof.formCount,1,'reschedule form disappeared');assert.equal(proof.workbenchCount,1,'workbench disappeared');assert.equal(await form.getByTestId('b02-preview').isDisabled(),true);assert.deepEqual(requests,[]);assert.deepEqual(await snapshot(f.root),before);
  await form.getByLabel('新入住日期',{exact:true}).fill(DAY);await form.getByLabel('新离店日期',{exact:true}).fill('');await form.getByTestId('b02-invalid-dates').waitFor();assert.equal(await form.getByTestId('b02-preview').isDisabled(),true);assert.deepEqual(errors,[]);
  await form.getByLabel('新离店日期',{exact:true}).fill(DEPARTURE);await form.getByTestId('b02-preview').click();await form.getByText('变更后订单应收',{exact:true}).waitFor();assert.deepEqual(errors,[]);assert.equal(await form.getByTestId('b02-change-submit').isDisabled(),true,'valid date restoration still needs explicit confirmation');assert.deepEqual(requests,[]);assert.deepEqual(await snapshot(f.root),before);
  await artifact('B02-reschedule-date-recovered.json',{...proof,recoveredToValidReadOnlyPreview:true,clearedDepartureAlsoBlocked:true});
 }finally{await page.unrouteAll({behavior:'wait'});await context.close();}
});

test('B02 in-house move ignores completed past maintenance, while current/future conflicts, dirty and occupied targets still reject and past nights remain unchanged',{timeout:120000},async t=>{
 const f=await seed(t,{bootstrapEvidence:false}),[s]=f.stores,a=s.admin,b=await f.client(f.secondApi,s.scope,s.owner);await stopWorker(f);
 const past=await s.makeRoom('102'),current=await s.makeRoom('103'),future=await s.makeRoom('104'),occupied=await s.makeRoom('105'),dirty=await s.makeRoom('106');
 ok(await a.post('maintenance',{roomId:past,begin:DAY+'T12:00',end:DAY+'T18:00'}));ok(await a.post('maintenance',{roomId:current,begin:DAY+'T12:00',end:NIGHT2+'T18:00'}));ok(await a.post('maintenance',{roomId:future,begin:NIGHT2+'T18:00',end:DEPARTURE+'T12:00'}));
 const id=await s.book(),occupant=await s.book(occupied,NIGHT2,DEPARTURE),dirtyOrder=await s.book(dirty,NIGHT2,DEPARTURE);await checkIn(a,id,s.room);await audit(a);await checkIn(b,occupant,occupied);await checkIn(a,dirtyOrder,dirty);
 const dirtyQuote=ok(await a.get(rp(dirtyOrder,'checkout-preview')));ok(await b.post(rp(dirtyOrder,'check-out'),{quoteVersion:dirtyQuote.quoteVersion,earlyCheckoutFeeCents:0}));
 const originalReservation=await reservation(a,id),originalPrices=await rows(f.root,'reservation_nightly_prices',id),originalPosted=await rows(f.root,'nightly_postings',id),originalFolio=await rows(f.root,'folio_entries',id),beforeAccount=await account(a,id);assert.equal(originalPosted.length,1);
 const refused=[];for(const roomId of [current,future,occupied,dirty]){const r=await noWrite(f.root,()=>a.post(rp(id,'change-preview'),{action:'move',roomId,priceMode:'keep_rate'}),409);refused.push({roomId,status:r.status,code:r.data.code});}
 const input={action:'move',roomId:past,priceMode:'keep_rate'},raw=await a.post(rp(id,'change-preview'),input);await artifact('B02-move-past-maintenance.json',{businessDay:NIGHT2,pastMaintenance:{begin:DAY+'T12:00',end:DAY+'T18:00'},response:raw,refused});assert.equal(raw.status,200,'maintenance already completed before this business day must not block a current in-house move');
 const q=raw.data,result=ok(await b.post(rp(id,'move'),changes(q,input)));assert.equal(result.roomId,past);assert.equal(result.deltaCents,0);assert.deepEqual(await rows(f.root,'reservation_nightly_prices',id),originalPrices);assert.deepEqual(await rows(f.root,'nightly_postings',id),originalPosted);assert.deepEqual(await rows(f.root,'folio_entries',id),originalFolio);
 const afterReservation=await reservation(a,id);assert.equal(afterReservation.begin_at,originalReservation.begin_at);assert.equal(afterReservation.end_at,originalReservation.end_at);const after=await account(a,id);assert.equal(after.roomId,past);assert.equal(after.plannedCents,beforeAccount.plannedCents);assert.equal(after.chargedCents,beforeAccount.chargedCents);assert.equal(after.externalCents,beforeAccount.externalCents);const tasks=await rows(f.root,'cleaning_orders',id);assert.equal(tasks.length,1);assert.equal(tasks[0].room_id,s.room);assert.equal(tasks[0].completed_at,null);
 await artifact('B02-move-past-maintenance-green.json',{result,originalPrices,originalPosted,after,tasks,refused,currentAndFutureStillProtected:true});
});
