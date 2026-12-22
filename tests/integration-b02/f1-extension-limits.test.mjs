import assert from 'node:assert/strict';
import test from 'node:test';
import pg from 'pg';
import {seed,DAY,NIGHT2,DEPARTURE,NEXT,ok,artifact,screenshot,browserDesk,matches,rp,checkIn,audit,rows,account,preview,changes,noWrite,stopWorker,snapshot,reservation} from './helpers.mjs';
const plus=(date,n)=>new Date(Date.parse(date+'T00:00:00Z')+n*86400000).toISOString().slice(0,10);
async function extraRates(s,last){for(let n=3;n<last;n++)ok(await s.admin.post('daily-rates',{roomTypeId:s.type,date:plus(DAY,n),cents:s.second,revision:null}));}
// A real competing PostgreSQL session owns the exact type gate. If an invalid
// request reaches it, pg_blocking_pids and pg_locks expose that fact. A bounded
// poll only finds the SQL wait; response duration is not the acceptance oracle.
async function withTypeGate(f,s,run){
 const gate=new pg.Client({connectionString:f.dbUrls.owner,connectionTimeoutMillis:5000});await gate.connect();const before=await snapshot(f.root);let result,error,settled=false,waiting=[];
 try{await gate.query('BEGIN');await gate.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['c06-type/'+s.scope.tenantId+'/'+s.scope.propertyId+'/'+s.type]);const pid=(await gate.query('SELECT pg_backend_pid() pid')).rows[0].pid;
 const pending=run().then(r=>{result=r;settled=true;},e=>{error=e;settled=true;});
 for(let n=0;n<60&&!settled;n++){
  waiting=(await f.root.query(`SELECT a.pid,a.wait_event_type,a.wait_event,a.query,
    (SELECT jsonb_agg(jsonb_build_object('mode',l.mode,'granted',l.granted,'classid',l.classid::text,'objid',l.objid::text)) FROM pg_locks l WHERE l.pid=a.pid AND l.locktype='advisory') locks
    FROM pg_stat_activity a WHERE a.datname=current_database() AND $1=ANY(pg_blocking_pids(a.pid))`,[pid])).rows;
  if(waiting.length)break;await new Promise(resolve=>setTimeout(resolve,15));
 }
 const blockerStillOwned=(await gate.query("SELECT count(*)::int n FROM pg_locks WHERE pid=pg_backend_pid() AND locktype='advisory' AND granted")).rows[0].n;assert.equal(blockerStillOwned,1);
 await gate.query('ROLLBACK');await pending;if(error)throw error;assert.equal(settled,true);assert.deepEqual(await snapshot(f.root),before,'readonly preview or refused commit left an application row');
 const afterLocks=(await f.root.query("SELECT count(*)::int n FROM pg_locks l JOIN pg_stat_activity a USING(pid) WHERE a.datname=current_database() AND l.locktype='advisory'")).rows[0].n;assert.equal(afterLocks,0,'request retained an advisory lock after response');
 return {response:result,blockedOnType:waiting.length>0,waiting,blockerStillOwned,afterLocks};
 }finally{await gate.query('ROLLBACK').catch(()=>{});await gate.end();}
}

test('B02 F1 ordinary over-limit extension preview and commit reject before room-type/night locks; legitimate business-day 31 boundary succeeds',{timeout:120000},async t=>{
 const f=await seed(t,{bootstrapEvidence:false}),[s]=f.stores,a=s.admin,b=await f.client(f.secondApi,s.scope,s.owner);await stopWorker(f);await extraRates(s,33);const id=await s.book();await checkIn(a,id,s.room);
 const quote=await preview(a,id,'extend',{newEnd:NEXT}),newEnd='2027-05-20';
 const refused=[];for(const endpoint of ['change-preview','extend']){const body=endpoint==='change-preview'?{action:'extend',newEnd}:changes(quote,{newEnd});const evidence=await withTypeGate(f,s,()=>b.post(rp(id,endpoint),body));refused.push({endpoint,newEnd,...evidence});}
 await artifact('B02-F1-ordinary-limit-locks.json',{refused});for(const r of refused){assert.equal(r.response.status,422,JSON.stringify(r));assert.equal(r.response.data.code,'INVALID_STAY_DATES');assert.equal(r.blockedOnType,false,'invalid span entered a room-type lock');}
 await noWrite(f.root,()=>a.post(rp(id,'change-preview'),{action:'reschedule',newBegin:DAY,newEnd}),409,'STAY_CHANGE_NOT_AVAILABLE');
 const boundary=plus(DAY,31),control=await withTypeGate(f,s,()=>a.post(rp(id,'change-preview'),{action:'extend',newEnd:boundary}));assert.equal(control.blockedOnType,true,'SQL observer must detect the legal control reaching the same lock');assert.equal(control.response.status,200,JSON.stringify(control));
 const beforePrices=await rows(f.root,'reservation_nightly_prices',id),q=control.response.data,result=ok(await b.post(rp(id,'extend'),changes(q,{newEnd:boundary})));assert.equal(result.end,boundary);assert.equal((await account(a,id)).plannedCents,31*s.first);const after=await rows(f.root,'reservation_nightly_prices',id);assert.equal(after.length,31);for(const p of beforePrices)assert.ok(after.some(x=>JSON.stringify(x)===JSON.stringify(p)));
 // Current departure is only 31 days from arrival, but the next one is 32
 // from the business day: this independently exercises the second bound.
 await noWrite(f.root,()=>a.post(rp(id,'change-preview'),{action:'extend',newEnd:plus(DAY,32)}),422,'INVALID_STAY_DATES');
 await artifact('B02-F1-business-day-31-control.json',{boundary,control,result,rawPriceRows:after.length});
});

test('B02 F1 extreme valid years are rejected for preview and authenticated commit without room-night lock expansion or business writes',{timeout:120000},async t=>{
 const f=await seed(t,{bootstrapEvidence:false}),[s]=f.stores,a=s.admin,b=await f.client(f.secondApi,s.scope,s.owner);await stopWorker(f);const id=await s.book();await checkIn(a,id,s.room);const q=await preview(a,id,'extend',{newEnd:NEXT}),results=[];
 // Never run this test against the unfixed candidate: the safe ordinary
 // regression above proves its defect without expanding millions of nights.
 for(const newEnd of ['2032-04-10','2037-04-10','9998-12-30'])for(const endpoint of ['change-preview','extend']){
  const body=endpoint==='change-preview'?{action:'extend',newEnd}:changes(q,{newEnd});const evidence=await withTypeGate(f,s,()=>b.post(rp(id,endpoint),body));results.push({newEnd,endpoint,...evidence});
  assert.equal(evidence.response.status,422,JSON.stringify(evidence));assert.equal(evidence.response.data.code,'INVALID_STAY_DATES');assert.equal(evidence.blockedOnType,false);
 }
 await artifact('B02-F1-extreme-years.json',{results,noNightExpansion:true,zeroBusinessChanges:true});
});

test('B02 F1 real browser blocks over-limit extension dates and restores valid 31-day read-only preview',{timeout:120000},async t=>{
 const f=await seed(t,{bootstrapEvidence:false}),[s]=f.stores,a=s.admin;await stopWorker(f);await extraRates(s,32);const id=await s.book();await checkIn(a,id,s.room);const {context,page}=await browserDesk(f,s),errors=[],requests=[];
 try{page.on('pageerror',e=>errors.push(e.message));page.on('request',r=>{if(r.method()==='POST'&&new URL(r.url()).pathname.endsWith('/'+rp(id,'change-preview')))requests.push(r.url());});await page.getByTestId('c09-room-101').click();await page.getByTestId('b02-extend-open').click();const form=page.getByTestId('b02-stay-change'),input=form.getByLabel('新离店日期',{exact:true});await form.waitFor();const before=await snapshot(f.root),invalid=[];
 for(const date of ['2027-05-20','9998-12-30']){await input.fill(date);invalid.push({date,disabled:await form.getByTestId('b02-preview').isDisabled(),invalidVisible:await form.getByTestId('b02-invalid-dates').isVisible().catch(()=>false),max:await input.getAttribute('max')});}
 await screenshot(page,'B02-F1-browser-limit');await artifact('B02-F1-browser-limit.json',{invalid,errors,requests});for(const r of invalid){assert.equal(r.disabled,true,JSON.stringify(r));assert.equal(r.invalidVisible,true);assert.equal(r.max,plus(DAY,31));}assert.deepEqual(errors,[]);assert.deepEqual(requests,[]);assert.deepEqual(await snapshot(f.root),before);
 await input.fill(plus(DAY,31));assert.equal(await form.getByTestId('b02-preview').isDisabled(),false);const [response]=await Promise.all([page.waitForResponse(r=>matches(r,'POST','/'+rp(id,'change-preview'))),form.getByTestId('b02-preview').click()]);assert.equal(response.status(),200,await response.text());await form.getByText('变更后订单应收',{exact:true}).waitFor();assert.equal(await form.getByTestId('b02-change-submit').isDisabled(),true);assert.deepEqual(errors,[]);assert.deepEqual(await snapshot(f.root),before);await screenshot(page,'B02-F1-browser-recovered');await artifact('B02-F1-browser-recovered.json',{validEnd:plus(DAY,31),previewStatus:response.status(),requiresConsent:true,errors});
 }finally{await context.close();}
});

test('B02 F1 single-extension 31 bound is independent for a genuinely overdue in-house order',{timeout:120000},async t=>{
 const f=await seed(t,{bootstrapEvidence:false}),[s]=f.stores,a=s.admin,b=await f.client(f.secondApi,s.scope,s.owner);await stopWorker(f);await extraRates(s,35);const id=await s.book();await checkIn(a,id,s.room);await audit(a);await audit(b);ok(await a.post(rp(id,'night-price'),{stayDate:DEPARTURE,cents:s.second}));await audit(a);
 // Business day is arrival+3, old departure arrival+2. End=departure+32
 // is only businessDay+31 and total34, so ONLY the per-extension bound fails.
 const illegal=plus(DEPARTURE,32),valid=plus(DEPARTURE,31);
 await noWrite(f.root,()=>b.post(rp(id,'change-preview'),{action:'extend',newEnd:illegal}),422,'INVALID_STAY_DATES');const good=await preview(a,id,'extend',{newEnd:valid});await noWrite(f.root,()=>b.post(rp(id,'extend'),changes(good,{newEnd:illegal})),422,'INVALID_STAY_DATES');const result=ok(await b.post(rp(id,'extend'),changes(good,{newEnd:valid})));assert.equal(result.end,valid);assert.equal((await rows(f.root,'reservation_nightly_prices',id)).length,33);assert.equal((await rows(f.root,'nightly_postings',id)).length,3);await artifact('B02-F1-single-31.json',{businessDay:NEXT,oldEnd:DEPARTURE,valid,illegal,result});
});

test('B02 F1 explicit synthetic historical long-stay fixture accepts total366 and independently rejects total367 through real APIs',{timeout:120000},async t=>{
 const start=Date.now(),f=await seed(t,{bootstrapEvidence:false}),[s]=f.stores,a=s.admin,b=await f.client(f.secondApi,s.scope,s.owner);await stopWorker(f);await extraRates(s,32);const id=await s.book();await checkIn(a,id,s.room);
 // Explicitly SYNTHETIC stored history, not a claim that 336 nightly audits
 // executed. Only this history preparation writes SQL; every tested extension
 // and rejection below uses real authorized API entrypoints. Keep all database
 // constraints/triggers enabled and never change another employee/store.
 const arrival=plus(DAY,-336),keys=[s.scope.tenantId,s.scope.propertyId,id],historyCount=336;
 await f.root.query('BEGIN');try{
  await f.root.query("SELECT set_config('pms.b02_write_version','0016',true),set_config('pms.b01_write_version','0015',true),set_config('pms.business_write_version','0013',true),set_config('pms.reservation_write_version','0008',true),set_config('pms.linked_write_version','0012',true)");
  await f.root.query('UPDATE pms_app.reservations SET begin_at=$4::timestamptz WHERE (tenant_id,property_id,id)=($1,$2,$3)',[...keys,arrival+'T00:00:00+08:00']);
  await f.root.query(`INSERT INTO pms_app.room_type_daily_rates(tenant_id,property_id,room_type_id,stay_date,id,cents,revision)
    SELECT $1,$2,$3,d::date,gen_random_uuid(),$4,1 FROM generate_series($5::date,$6::date-1,interval '1 day') d`,[s.scope.tenantId,s.scope.propertyId,s.type,s.first,arrival,DAY]);
  await f.root.query(`INSERT INTO pms_app.reservation_nightly_prices(tenant_id,property_id,reservation_id,room_type_id,stay_date,cents,source,currency,rate_id,rate_revision,locked_by)
    SELECT tenant_id,property_id,$3,room_type_id,stay_date,cents,'public_calendar','CNY',id,revision,NULL FROM pms_app.room_type_daily_rates
    WHERE tenant_id=$1 AND property_id=$2 AND room_type_id=$4 AND stay_date >=$5 AND stay_date<$6`,[...keys,s.type,arrival,DAY]);
  await f.root.query(`INSERT INTO pms_app.nightly_postings(tenant_id,property_id,reservation_id,stay_date,cents,room_id,room_type_id)
    SELECT tenant_id,property_id,reservation_id,stay_date,cents,$4,room_type_id FROM pms_app.reservation_nightly_prices
    WHERE (tenant_id,property_id,reservation_id)=($1,$2,$3) AND stay_date<$5`,[...keys,s.room,DAY]);
  await f.root.query('COMMIT');
 }catch(error){await f.root.query('ROLLBACK');throw error;}
 const originalPrices=await rows(f.root,'reservation_nightly_prices',id),originalPosted=await rows(f.root,'nightly_postings',id),originalFolio=await rows(f.root,'folio_entries',id);assert.equal(originalPrices.length,338);assert.equal(originalPosted.length,historyCount);
 const legalEnd=plus(DAY,30),invalidEnd=plus(DAY,31);assert.equal((Date.parse(legalEnd)-Date.parse(arrival))/86400000,366);assert.equal((Date.parse(invalidEnd)-Date.parse(DAY))/86400000,31,'invalid total367 still fits business-day31');assert.equal((Date.parse(invalidEnd)-Date.parse(DEPARTURE))/86400000,29,'invalid total367 still fits per-extension31');
 const input={newEnd:legalEnd},q=await preview(a,id,'extend',input);assert.equal(q.expectedTotalCents,366*s.first);await noWrite(f.root,()=>a.post(rp(id,'change-preview'),{action:'extend',newEnd:invalidEnd}),422,'INVALID_STAY_DATES');await noWrite(f.root,()=>b.post(rp(id,'extend'),changes(q,{newEnd:invalidEnd})),422,'INVALID_STAY_DATES');const result=ok(await b.post(rp(id,'extend'),changes(q,input)));
 const frozen=await rows(f.root,'reservation_nightly_prices',id),posted=await rows(f.root,'nightly_postings',id);assert.equal(frozen.length,366);assert.deepEqual(posted,originalPosted);assert.deepEqual(await rows(f.root,'folio_entries',id),originalFolio);for(const row of originalPrices)assert.ok(frozen.some(x=>JSON.stringify(x)===JSON.stringify(row)),'extension mutated a historic frozen row');assert.equal((await account(a,id)).plannedCents,366*s.first);assert.equal((await reservation(a,id)).status,'checked_in');
 await artifact('B02-F1-total-366.json',{arrival,businessDay:DAY,legalEnd,invalidEnd,result,frozenRows:frozen.length,postedRows:posted.length,elapsedMs:Date.now()-start,syntheticOnly:true,history:{method:'direct SQL synthetic fixture with constraints and triggers enabled',historicalRateRows:historyCount,historicalFrozenRows:historyCount,historicalPostedRows:historyCount,realHistoricalAuditExecutions:0,dayAuditHistoryNotExercised:true},realValidation:'authorized change-preview and extend requests on two API instances; refused requests leave every pms_app row unchanged; successful boundary preserves historic raw prices, postings and folio'});
});
