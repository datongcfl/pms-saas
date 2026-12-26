import {createHash,randomUUID} from 'node:crypto';
import type {PoolClient} from 'pg';
import type {Database} from './postgres.js';
import {runPropertyCommand} from './command.js';
import {withEmployeeScope} from './scope.js';
import {bookingRoles,candidates,InventoryError} from './inventory.js';
import {uid} from '../../identity/src/types.js';
import {postFolioEntry,cents} from './folio.js';
import {lockRoomType,lockRoomNights} from './inventory-locks.js';
import {isPaymentMethod} from './payment-methods.js';
import {effectiveContract,effectiveContractTotal,b01Money,effectiveNights,pendingHourly,postedHourly} from './b01-finance.js';
type Scope=Parameters<typeof withEmployeeScope>[1];
const managers=['manager','admin'] as const;
const fail=(code:string,status=409)=>new InventoryError(status,code);
const key=(s:Scope)=>[s.tenantId,s.propertyId];
function date(v:unknown):string {
 if(typeof v!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(v)||!Number.isFinite(Date.parse(v))||new Date(v).toISOString().slice(0,10)!==v||v<'1000-01-01'||v>='9999-12-31')throw fail('INVALID_BUSINESS_DAY',422);
 return v;
}
function safe(v:string):number{const n=BigInt(v);if(n>BigInt(Number.MAX_SAFE_INTEGER)||n<BigInt(Number.MIN_SAFE_INTEGER))throw fail('AMOUNT_OUT_OF_RANGE');return Number(n);}
export async function day(tx:PoolClient,s:Scope,lock=''){
 const {rows:[row]}=await tx.query("SELECT to_char(business_day,'YYYY-MM-DD') value FROM pms_app.business_days WHERE (tenant_id,property_id)=($1,$2) "+lock,key(s));
 if(!row)throw fail('BUSINESS_DAY_UNSET');return row.value as string;
}
export function initializeDay(db:Database,s:Scope,op:string,input:Record<string,unknown>){
 const value=date(input.businessDay);
 return runPropertyCommand(db,s,{name:'day.initialize',roles:['admin'],async execute(tx){
 const result=await tx.query('INSERT INTO pms_app.business_days(tenant_id,property_id,business_day) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',[...key(s),value]);if(result.rowCount!==1)throw fail('BUSINESS_DAY_ALREADY_SET');
 return {receipt:{businessDay:value},event:{topic:'business_day.initialized',subjectId:s.propertyId}};
 }},op,{value});
}
async function checkedScope<T>(db:Database,s:Scope,allowed:readonly string[],fn:(tx:PoolClient)=>Promise<T>){
 return withEmployeeScope(db,s,async(tx,roles)=>{if(!roles.some(r=>allowed.includes(r)))throw fail('SETTLEMENT_ROLE_REQUIRED',403);return fn(tx);});
}
async function dueNights(tx:PoolClient,s:Scope,d:string){
 const found=await tx.query(`SELECT r.id,r.held_room_id,r.room_type_id,p.cents::text,p.rate_id,p.rate_revision,r.revision
 FROM pms_app.reservations r LEFT JOIN pms_app.reservation_nightly_prices p ON (p.tenant_id,p.property_id,p.reservation_id,p.stay_date)=(r.tenant_id,r.property_id,r.id,$3::date)
 WHERE (r.tenant_id,r.property_id)=($1,$2) AND r.status='checked_in' AND (r.begin_at AT TIME ZONE 'Asia/Shanghai')::date <= $3::date ${s.b01Ready?"AND r.kind='overnight'":''} ORDER BY r.id`,[...key(s),d]);
 const effective=await effectiveNights(tx,s,found.rows.filter(r=>r.cents!==null).map(r=>r.id),d);
 for(const row of found.rows)row.cents=effective.get(row.id)??row.cents;
 return found.rows;
}
export function token(scope:Scope,kind:string,businessDay:string,rows:unknown):string{
 // Version fingerprint detects a changed preview; not a security credential.
 return createHash('sha256').update(JSON.stringify([kind,scope.tenantId,scope.propertyId,scope.actorId,scope.authorizationVersion,scope.propertyVersion,businessDay,rows])).digest('hex');
}
function nightSummary(rows:Awaited<ReturnType<typeof dueNights>>){
 return {count:rows.length,postedCents:safe(rows.reduce((a,r)=>a+BigInt(r.cents),0n).toString())};
}
export function auditPreview(db:Database,s:Scope){return checkedScope(db,s,managers,tx=>auditPreviewTx(tx,s));}
export async function auditPreviewTx(tx:PoolClient,s:Scope){
 const d=await day(tx,s,'FOR UPDATE'),rows=await dueNights(tx,s,d);
 const cut=await accountingCut(tx,s,d),unsettledHourly=await pendingHourly(tx,s);
 const hourly=s.b01Ready?{hourlyPostedCents:cut.hourlyPostedCents,hourlyPostedCount:cut.hourlyPostedCount}:{};
 const missing=rows.filter(r=>r.cents===null);
 const details=[];
 if(missing.length){
  if(!(await tx.query("SELECT EXISTS(SELECT FROM pms_meta.schema_migrations WHERE version='0013') present")).rows[0].present)throw fail('NIGHT_PRICE_FROZEN_MISSING');
  for(const r of missing){
   const {rows:[v]}=await tx.query(`SELECT room_no AS no,
   (SELECT cents::text FROM pms_app.room_type_daily_rates WHERE tenant_id=$1 AND property_id=$2 AND room_type_id=$4 AND stay_date=$5) AS calendar_cents,
   (SELECT cents::text FROM pms_app.reservation_nightly_prices WHERE tenant_id=$1 AND property_id=$2 AND reservation_id=$3 AND stay_date=$5::date-1) AS previous_cents
   FROM pms_app.rooms WHERE tenant_id=$1 AND property_id=$2 AND id=$6`,[...key(s),r.id,r.room_type_id,d,r.held_room_id]);
   details.push({reservationId:r.id,roomId:r.held_room_id,roomNo:v.no,roomTypeId:r.room_type_id,stayDate:d,
    calendarCents:v.calendar_cents===null?null:safe(v.calendar_cents),previousCents:v.previous_cents===null?null:safe(v.previous_cents)});
  }
 }
 if(details.length||unsettledHourly.length)return {businessDay:d,ready:false,missingPrices:details,
  ...(unsettledHourly.length?{unsettledHourly}:{}),...hourly,previewVersion:token(s,'day.audit',d,unsettledHourly.length?[rows,cut,unsettledHourly]:[rows,cut])};
 return {businessDay:d,ready:true,missingPrices:[],...hourly,previewVersion:token(s,'day.audit',d,[rows,cut]),...nightSummary(rows)};
}
export function auditRun(db:Database,s:Scope,op:string,input:Record<string,unknown>){
 const expected=date(input.businessDay),preview=input.previewVersion;
 if(typeof preview!=='string'||preview.length>3000)throw fail('INVALID_PREVIEW',422);
 return runPropertyCommand(db,s,{name:'day.audit',roles:managers,async execute(tx){
 return applyAuditTx(tx,s,expected,preview);
 }},op,{expected,preview});
}
// The original preview belongs to the initiating actor. The database session,
// command, audit and receipt always remain the authenticated executor's.
export async function applyAuditTx(tx:PoolClient,s:Scope,expected:string,preview:string){
 const d=await day(tx,s,'FOR UPDATE');if(d!==expected)throw fail('STALE_AUDIT');
 if((await pendingHourly(tx,s)).length)throw fail('UNSETTLED_HOURLY_STAYS');
 const rows=await dueNights(tx,s,d);if(rows.some(r=>r.cents===null))throw fail('NIGHT_PRICE_FROZEN_MISSING');if(token(s,'day.audit',d,[rows,await accountingCut(tx,s,d)])!==preview)throw fail('STALE_AUDIT');
 const summary=nightSummary(rows);
 for(const r of rows)await tx.query('INSERT INTO pms_app.nightly_postings(tenant_id,property_id,reservation_id,stay_date,cents,room_id,room_type_id) VALUES($1,$2,$3,$4,$5,$6,$7)',[...key(s),r.id,d,r.cents,r.held_room_id,r.room_type_id]);
 const accounting=await accountingCut(tx,s,d);
 const postedCents=s.b01Ready?b01Money(BigInt(summary.postedCents)+BigInt(accounting.hourlyPostedCents??0)):summary.postedCents;
 const count=summary.count+(accounting.hourlyPostedCount??0);
 await tx.query('INSERT INTO pms_app.day_audits VALUES($1,$2,$3,$4,$5,$6)',[...key(s),d,postedCents,count,
  JSON.stringify(s.b01Ready?{...accounting,nightlyPostedCents:summary.postedCents,nightlyPostedCount:summary.count}:accounting)]);
 const {rows:[next]}=await tx.query("UPDATE pms_app.business_days SET business_day=business_day+1 WHERE (tenant_id,property_id)=($1,$2) RETURNING to_char(business_day,'YYYY-MM-DD') value",key(s));
 return {receipt:{archivedDay:d,businessDay:next.value,...summary,...(s.b01Ready?{postedCents,count,nightlyPostedCents:summary.postedCents,hourlyPostedCents:accounting.hourlyPostedCents,hourlyPostedCount:accounting.hourlyPostedCount}:{})},event:{topic:'business_day.closed',subjectId:s.propertyId}};

}
export async function getQuote(tx:PoolClient,s:Scope,id:string,d:string,lock=''){
 const k=[...key(s),id];
 const {rows:[r]}=await tx.query(`SELECT status,revision,held_room_id,room_type_id,kind${s.b01Ready?',hourly_base_cents::text':''},to_char(end_at AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD') departure
 FROM pms_app.reservations WHERE (tenant_id,property_id,id)=($1,$2,$3) `+lock,k);
 if(!r)throw fail('RESERVATION_NOT_FOUND',404);if(r.status!=='checked_in')throw fail('STAY_NOT_ACTIVE');
 const {rows:[v]}=await tx.query(`SELECT
 (SELECT COALESCE(sum(cents),0)::text FROM pms_app.reservation_nightly_prices WHERE (tenant_id,property_id,reservation_id)=($1,$2,$3) AND source='public_calendar') contract,
 (SELECT COALESCE(sum(cents),0)::text FROM pms_app.nightly_postings WHERE (tenant_id,property_id,reservation_id)=($1,$2,$3)) charged,
 ${s.b04Ready?'(SELECT COALESCE(sum(cents),0)::text FROM pms_app.misc_entries WHERE (tenant_id,property_id,reservation_id)=($1,$2,$3)) misc,':''}
 (SELECT COALESCE(sum(cents),0)::text FROM pms_app.folio_entries WHERE (tenant_id,property_id,reservation_id)=($1,$2,$3) AND category='room_payment') room,
 (SELECT COALESCE(sum(cents),0)::text FROM pms_app.folio_entries WHERE (tenant_id,property_id,reservation_id)=($1,$2,$3) AND category='stay_deposit') deposit,
 (SELECT COALESCE(sum(cents),0)::text FROM pms_app.folio_entries WHERE (tenant_id,property_id,reservation_id)=($1,$2,$3) AND method IS NOT NULL) external,
 EXISTS(SELECT 1 FROM pms_app.reservation_nightly_prices p WHERE (tenant_id,property_id,reservation_id)=($1,$2,$3)
 AND stay_date<$4::date AND NOT EXISTS(SELECT 1 FROM pms_app.nightly_postings n WHERE (n.tenant_id,n.property_id,n.reservation_id,n.stay_date)=(p.tenant_id,p.property_id,p.reservation_id,p.stay_date))) missing`,[...k,d]);
 let fee='0';if((await tx.query("SELECT to_regclass('pms_app.early_checkout_fees') IS NOT NULL present")).rows[0].present)fee=(await tx.query('SELECT COALESCE(sum(cents),0)::text cents FROM pms_app.early_checkout_fees WHERE (tenant_id,property_id,reservation_id)=($1,$2,$3)',k)).rows[0].cents;
 const hourly=s.b01Ready===true&&r.kind==='hourly';
 const planned=await effectiveContract(tx,s,id,r.kind,r.hourly_base_cents,v.contract);
 const misc=BigInt(v.misc??0);
 const chargedValue=(BigInt(hourly?planned:v.charged)+BigInt(fee)+misc).toString();
 const plannedCents=planned,chargedCents=safe(chargedValue), depositCents=safe(v.deposit),roomCents=safe(v.room),externalCents=safe(v.external);
 const plannedBalanceCents=safe((BigInt(planned)+misc-BigInt(v.room)-BigInt(v.deposit)).toString());
 const balanceCents=safe((BigInt(chargedValue)-BigInt(v.room)-BigInt(v.deposit)).toString());
 const result={id,revision:r.revision,...(s.b04Ready?{miscNetCents:safe(misc.toString())}:{}),...(s.b01Ready?{kind:r.kind as 'hourly'|'overnight'}:{}),businessDay:d,departure:r.departure,roomId:r.held_room_id,plannedCents,chargedCents,depositCents,roomCents,externalCents,plannedBalanceCents,balanceCents,...(fee!=='0'?{earlyCheckoutFeeCents:safe(fee)}:{}),missingNights:v.missing as boolean};
 return {...result,quoteVersion:token(s,'stay.checkout',d,result),typeId:r.room_type_id as string};
}
export function checkoutPreview(db:Database,s:Scope,id:string){return checkedScope(db,s,bookingRoles,async tx=>getQuote(tx,s,uid(id),await day(tx,s,'FOR SHARE'),'FOR SHARE'));}
export function checkout(db:Database,s:Scope,op:string,id:string,input:Record<string,unknown>){
 const r=uid(id),quote=input.quoteVersion;const options=checkoutOptions(input,s);if(typeof quote!=='string'||quote.length>3000)throw fail('INVALID_QUOTE',422);
 return runPropertyCommand(db,s,{name:'stay.checkout',roles:bookingRoles,async execute(tx){
 const result=await checkoutInTransaction(tx,s,r,quote,{...options,operationId:op,command:'stay.checkout'});
 return {receipt:{id:r,roomId:result.roomId,roomStatus:'dirty',balanceCents:0,heldCents:0,depositAppliedCents:result.depositCents,externalCents:result.externalCents},event:{topic:'stay.checked_out',subjectId:r}};
 }},op,{r,quote,...(options.fee===undefined?{}:{fee:options.fee}),...(options.refunds.length?{refunds:JSON.stringify(options.refunds)}:{})});
}


export async function checkoutInTransaction(tx:PoolClient,s:Scope,r:string,quote:string,options?:CheckoutOptions&{operationId:string;command:string}) {
 const k=[...key(s),r],d=await day(tx,s,'FOR SHARE');
 const {rows:[hint]}=await tx.query('SELECT room_type_id FROM pms_app.reservations WHERE (tenant_id,property_id,id)=($1,$2,$3)',k);if(!hint)throw fail('RESERVATION_NOT_FOUND',404);
 await lockRoomType(tx,s,hint.room_type_id,true);
 let q=await getQuote(tx,s,r,d,'FOR UPDATE');if(q.quoteVersion!==quote)throw fail('STALE_CHECKOUT_QUOTE');
 const hourly=q.kind==='hourly', early=!hourly&&d<q.departure;
 if(q.missingNights||early&&options?.fee===undefined||!early&&options?.fee!==undefined)throw fail('CHECKOUT_RECONCILIATION_REQUIRED');
 if(early&&options!.fee!>0)await tx.query('INSERT INTO pms_app.early_checkout_fees VALUES($1,$2,$3,$4,$5,$6)',[...k,options!.fee,d,s.actorId]);
 if(options)for(const f of options.refunds)await postFolioEntry(tx,s,{id:r,category:f.category,amount:f.cents,method:f.method,originalId:f.originalId},d,{operationId:options.operationId,command:options.command});
 q=await getQuote(tx,s,r,d,'FOR UPDATE');
 if(q.balanceCents!==0||q.depositCents<0)throw fail('CHECKOUT_RECONCILIATION_REQUIRED');
 if(hourly)await tx.query(`INSERT INTO pms_app.hourly_postings
  (tenant_id,property_id,reservation_id,room_id,room_type_id,business_day,cents,actor_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
  [...k,q.roomId,q.typeId,d,q.plannedCents,s.actorId]);
 await tx.query('INSERT INTO pms_app.stay_settlements VALUES($1,$2,$3,$4,$5)',[...k,d,q.depositCents]);
 await tx.query("SELECT set_config('pms.reservation_write_version','0008',true),set_config('pms.settlement_write_version','0011',true)");
 await tx.query("UPDATE pms_app.reservations SET status='checked_out',revision=revision+1 WHERE (tenant_id,property_id,id)=($1,$2,$3)",k);
 await tx.query('INSERT INTO pms_app.cleaning_orders(tenant_id,property_id,reservation_id,room_id) VALUES($1,$2,$3,$4)',[...k,q.roomId]);
 return q;
}
async function accountingCut(tx:PoolClient,s:Scope,d:string, pendingNights?:{id:string;cents:string}[]){
 const k=[...key(s),d];
 const external=(await tx.query(`SELECT method,sum(cents)::text cents FROM pms_app.folio_entries WHERE (tenant_id,property_id,business_day)=($1,$2,$3) AND method IS NOT NULL GROUP BY method ORDER BY method`,k)).rows.map(x=>({method:x.method,cents:safe(x.cents)}));
 const {rows:[r]}=await tx.query(`SELECT
 (SELECT COALESCE(sum(cents),0)::text FROM pms_app.folio_entries WHERE (tenant_id,property_id)=($1,$2) AND category='booking_deposit') booking,
 ((SELECT COALESCE(sum(cents),0) FROM pms_app.folio_entries WHERE (tenant_id,property_id)=($1,$2) AND category='stay_deposit')-
  (SELECT COALESCE(sum(deposit_applied_cents),0) FROM pms_app.stay_settlements WHERE (tenant_id,property_id)=($1,$2)))::text stay,
 (SELECT COALESCE(sum(deposit_applied_cents),0)::text FROM pms_app.stay_settlements WHERE (tenant_id,property_id,business_day)=($1,$2,$3)) applied,
 (SELECT count(*)::int FROM pms_app.folio_entries WHERE (tenant_id,property_id)=($1,$2) AND business_day IS NULL AND method IS NOT NULL) legacy`,k);
 // Compute one balance per reservation, then aggregate debts and credits
 // independently. Do not net one guest against another or apply unspent deposits.
 const hasFees=(await tx.query("SELECT to_regclass('pms_app.early_checkout_fees') IS NOT NULL present")).rows[0].present;
 const {rows:[balances]}=await tx.query(`WITH movements AS (
 ${s.b04Ready?'SELECT reservation_id,cents AS amount FROM pms_app.misc_entries WHERE (tenant_id,property_id)=($1,$2) UNION ALL ':''}
 ${hasFees?'SELECT reservation_id,cents AS amount FROM pms_app.early_checkout_fees WHERE (tenant_id,property_id)=($1,$2) UNION ALL ':''}
 ${s.b01Ready?`SELECT reservation_id,cents AS amount FROM pms_app.hourly_postings WHERE (tenant_id,property_id)=($1,$2)
 UNION ALL SELECT r.id, r.hourly_base_cents+COALESCE((SELECT sum(a.delta_cents) FROM pms_app.price_adjustments a
 WHERE (a.tenant_id,a.property_id,a.reservation_id)=(r.tenant_id,r.property_id,r.id)),0) FROM pms_app.reservations r
 WHERE (r.tenant_id,r.property_id)=($1,$2) AND r.kind='hourly' AND r.status='checked_in' AND r.hourly_base_cents IS NOT NULL UNION ALL`:''}
 SELECT reservation_id,cents AS amount FROM pms_app.nightly_postings WHERE (tenant_id,property_id)=($1,$2)
 UNION ALL SELECT reservation_id,-cents FROM pms_app.folio_entries WHERE (tenant_id,property_id)=($1,$2) AND category='room_payment'
 UNION ALL SELECT reservation_id,-deposit_applied_cents FROM pms_app.stay_settlements WHERE (tenant_id,property_id)=($1,$2)
 ), per_stay AS (SELECT reservation_id,sum(amount) amount FROM movements GROUP BY reservation_id)
 ${pendingNights?`, projected AS (
 SELECT COALESCE(p.amount,0)+COALESCE(n.amount,0) amount FROM per_stay p
 FULL JOIN unnest($3::uuid[],$4::bigint[]) AS n(reservation_id,amount) USING(reservation_id)
 )`:''}
 SELECT COALESCE(sum(GREATEST(amount,0)),0)::text owed,
 COALESCE(sum(GREATEST(-amount,0)),0)::text credit
 ${pendingNights?`, (SELECT COALESCE(sum(GREATEST(amount,0)),0)::text FROM projected) future_owed,
 (SELECT COALESCE(sum(GREATEST(-amount,0)),0)::text FROM projected) future_credit`:''}
 FROM per_stay`,pendingNights?[...key(s),pendingNights.map(n=>n.id),pendingNights.map(n=>n.cents)]:key(s));
 if(pendingNights){safe(balances.future_owed);safe(balances.future_credit);}
 const rooms=(await tx.query(`SELECT state,count(*)::int count FROM (
 SELECT CASE WHEN EXISTS(SELECT 1 FROM pms_app.reservations v WHERE (v.tenant_id,v.property_id,v.held_room_id)=(r.tenant_id,r.property_id,r.id) AND v.status='checked_in') THEN 'occupied'
 WHEN EXISTS(SELECT 1 FROM pms_app.cleaning_orders c WHERE (c.tenant_id,c.property_id,c.room_id)=(r.tenant_id,r.property_id,r.id) AND c.completed_at IS NULL) THEN 'dirty'
 WHEN NOT r.enabled OR r.maintenance_locked THEN 'unavailable' ELSE 'unoccupied' END AS state
 FROM pms_app.rooms r WHERE (r.tenant_id,r.property_id)=($1,$2)) s GROUP BY state ORDER BY state`,key(s))).rows;
 const dailyFees=hasFees?safe((await tx.query('SELECT COALESCE(sum(cents),0)::text cents FROM pms_app.early_checkout_fees WHERE (tenant_id,property_id,business_day)=($1,$2,$3)',k)).rows[0].cents):0;
 const disposition=s.b02Ready?safe((await tx.query('SELECT COALESCE(sum(forfeited_cents),0)::text cents FROM pms_app.booking_deposit_dispositions WHERE (tenant_id,property_id,business_day)=($1,$2,$3)',k)).rows[0].cents):null;
 // The entry count, not just the net, invalidates a preview after a charge and its exact reversal.
 const misc=s.b04Ready?(await tx.query(`SELECT COALESCE(sum(cents),0)::text net,count(*)::text count FROM pms_app.misc_entries
 WHERE (tenant_id,property_id,business_day)=($1,$2,$3)`,k)).rows[0]:null;
 return {...(misc?{miscNetCents:safe(misc.net),miscEntryCount:safe(misc.count)}:{}),...(disposition===null?{}:{bookingDepositForfeitedCents:disposition}),...(s.b01Ready?await postedHourly(tx,s,d):{} as Partial<Awaited<ReturnType<typeof postedHourly>>>),...(hasFees?{earlyCheckoutFeeCents:dailyFees}:{}),external,postedReceivableCents:safe(balances.owed),postedCreditCents:safe(balances.credit),bookingDepositHeldCents:safe(r.booking),stayDepositHeldCents:safe(r.stay),depositAppliedCents:safe(r.applied),legacyUnattributedReceiptCount:r.legacy,rooms};
}
export function reconciliation(db:Database,s:Scope,value:unknown){return checkedScope(db,s,managers,async tx=>{
 const d=date(value),current=await day(tx,s,'FOR UPDATE'),k=[...key(s),d];
 const {rows:[r]}=await tx.query('SELECT posted_cents::text posted,posted_count,accounting_snapshot FROM pms_app.day_audits WHERE (tenant_id,property_id,business_day)=($1,$2,$3)',k);
 if(r)return {status:'archived',businessDay:d,postedCents:safe(r.posted),postedCount:r.posted_count,...r.accounting_snapshot};
 if(d!==current)throw fail('DAY_NOT_ARCHIVED',404);
 const accounting=await accountingCut(tx,s,d);
 return {status:'live',businessDay:d,postedCents:null,postedCount:null,...accounting};
});}
export function stayAccount(db:Database,s:Scope,id:string){return checkedScope(db,s,bookingRoles,tx=>getStayAccount(tx,s,id));}
async function getStayAccount(tx:PoolClient,s:Scope,id:string){
 const k=[...key(s),uid(id)];
 const {rows:[r]}=await tx.query(`SELECT status,id,held_room_id,room_type_id,kind${s.b01Ready?',hourly_base_cents::text':''} FROM pms_app.reservations WHERE (tenant_id,property_id,id)=($1,$2,$3) FOR SHARE`,k);
 if(!r)throw fail('RESERVATION_NOT_FOUND',404);
 const {rows:[v]}=await tx.query(`SELECT
 (SELECT COALESCE(sum(cents),0)::text FROM pms_app.reservation_nightly_prices WHERE (tenant_id,property_id,reservation_id)=($1,$2,$3) AND source='public_calendar') planned,
 (SELECT COALESCE(sum(cents),0)::text FROM pms_app.nightly_postings WHERE (tenant_id,property_id,reservation_id)=($1,$2,$3)) charged,
 ${s.b04Ready?'(SELECT COALESCE(sum(cents),0)::text FROM pms_app.misc_entries WHERE (tenant_id,property_id,reservation_id)=($1,$2,$3)) misc,':''}
 (SELECT COALESCE(sum(cents),0)::text FROM pms_app.folio_entries WHERE (tenant_id,property_id,reservation_id)=($1,$2,$3) AND category='room_payment') room,
 (SELECT COALESCE(sum(cents),0)::text FROM pms_app.folio_entries WHERE (tenant_id,property_id,reservation_id)=($1,$2,$3) AND category='stay_deposit') received_deposit,
 (SELECT COALESCE(sum(cents),0)::text FROM pms_app.folio_entries WHERE (tenant_id,property_id,reservation_id)=($1,$2,$3) AND category='booking_deposit') booking_deposit,
 (SELECT COALESCE(sum(cents),0)::text FROM pms_app.folio_entries WHERE (tenant_id,property_id,reservation_id)=($1,$2,$3) AND method IS NOT NULL) external,
 (SELECT COALESCE(sum(deposit_applied_cents),0)::text FROM pms_app.stay_settlements WHERE (tenant_id,property_id,reservation_id)=($1,$2,$3)) applied`,k);
 let fees=0;if((await tx.query("SELECT to_regclass('pms_app.early_checkout_fees') IS NOT NULL present")).rows[0].present)fees=safe((await tx.query('SELECT COALESCE(sum(cents),0)::text cents FROM pms_app.early_checkout_fees WHERE (tenant_id,property_id,reservation_id)=($1,$2,$3)',k)).rows[0].cents);
 const legacyHourly=s.b01Ready===true&&r.kind==='hourly'&&r.hourly_base_cents==null;
 const planned=legacyHourly?0:await effectiveContract(tx,s,r.id,r.kind,r.hourly_base_cents,v.planned);
 let hourlyChargeCents:number|null=null;
 if(s.b01Ready&&r.kind==='hourly'&&!legacyHourly){
  if(r.status==='checked_in') hourlyChargeCents=planned;
  if(r.status==='checked_out'){
   const {rows:[post]}=await tx.query("SELECT cents::text FROM pms_app.hourly_postings WHERE (tenant_id,property_id,reservation_id)=($1,$2,$3)",k);
   if(post)hourlyChargeCents=safe(post.cents);
  }
 }
 const pendingRefundCents=s.b04Ready && r.status==='checked_out'?safe((await tx.query(`SELECT COALESCE(-sum(cents),0)::text credit
   FROM pms_app.misc_entries WHERE (tenant_id,property_id,reservation_id)=($1,$2,$3) AND after_checkout`,k)).rows[0].credit):0;
 const waiver=(await tx.query(`SELECT to_jsonb(r)->>'deposit_waived' AS waived,to_jsonb(r)->>'deposit_waived_by' AS actor FROM pms_app.reservations r WHERE (tenant_id,property_id,id)=($1,$2,$3)`,k)).rows[0];
 return projectStayAccount(s,r,v,fees,planned,legacyHourly,hourlyChargeCents,pendingRefundCents,waiver);
}
type StayAccountRow={id:string;status:string;held_room_id:string|null;room_type_id:string;kind:string;hourly_base_cents?:string|null};
type StayAccountSums={planned:string;charged:string;misc?:string;room:string;received_deposit:string;booking_deposit:string;external:string;applied:string};
type StayAccountWaiver={waived:string|null;actor:string|null};
// Never maintain separate money formulas for the original order and B09 list.
// Both project exact stored cents with the same safe-integer checks.
function projectStayAccount(s:Scope,r:StayAccountRow,v:StayAccountSums,fees:number,planned:number,legacyHourly:boolean,hourlyChargeCents:number|null,pendingRefundCents:number,waiver:StayAccountWaiver){
 const misc=BigInt(v.misc??0);
 if(s.b04Ready)safe((BigInt(planned)+misc).toString());
 const pendingCollectionCents=s.b04Ready && r.status!=='checked_out' && !legacyHourly
   ?safe((BigInt(planned)+misc-BigInt(v.room)).toString()):0;
 const charged=BigInt(v.charged)+BigInt(fees)+BigInt(hourlyChargeCents??0)+misc;
 return {...(s.b04Ready?{miscNetCents:safe(misc.toString()),settlementClosed:r.status==='checked_out',pendingRefundCents,pendingCollectionCents:Math.max(0,pendingCollectionCents)}:{}),...(s.b01Ready?{kind:r.kind,hourlyChargeCents,legacyHourly,plannedBalanceCents:legacyHourly?null:safe((BigInt(planned)+misc-BigInt(v.room)-BigInt(v.received_deposit)).toString())}:{}),depositWaived:waiver.waived==='true',depositWaivedBy:waiver.actor??null,earlyCheckoutFeeCents:fees,id:r.id,status:r.status,roomId:r.held_room_id,roomTypeId:r.room_type_id,plannedCents:planned,chargedCents:safe(charged.toString()),
 externalCents:safe(v.external),roomPaymentCents:safe(v.room),bookingDepositHeldCents:safe(v.booking_deposit),depositAppliedCents:safe(v.applied),
 stayDepositHeldCents:safe((BigInt(v.received_deposit)-BigInt(v.applied)).toString()),
 postedBalanceCents:safe((charged-BigInt(v.room)-BigInt(v.applied)).toString())};
}
// This bounded reader is only used by B09 (0019+). Its caller already checked
// the working role and selected the IDs in the same repeatable-read snapshot.
// Separate grouped queries avoid a multi-way join of RLS-protected ledgers:
// each query has the same explicit tenant/store and bounded reservation IDs,
// without changing row policies, locking writes or persisting derived totals.
export async function activeStayAccounts(tx:PoolClient,s:Scope,ids:readonly string[]){
 if(!ids.length)return new Map<string,ReturnType<typeof projectStayAccount>>();
 if(ids.length>100||new Set(ids).size!==ids.length||!s.b05Ready||!s.b01Ready||!s.b02Ready||!s.b04Ready)throw fail('OVERVIEW_CHANGED');
 const selectedIds=ids.map(uid);
 const args=[...key(s),selectedIds];
 const readGrouped=async <T extends {reservation_id:string}>(phase:string,sql:string,values:unknown[]=args)=>{
   const {rows}=await tx.query<T>(`/* b09-account-batch:${phase} */ ${sql}`,values);
   return new Map(rows.map(row=>[row.reservation_id,row]));
 };
 const {rows}=await tx.query<StayAccountRow&StayAccountWaiver>(`
 /* b09-account-batch:reservations */
 SELECT id,status,held_room_id,room_type_id,kind,hourly_base_cents::text,
        deposit_waived::text waived,deposit_waived_by::text actor
 FROM pms_app.reservations
 WHERE (tenant_id,property_id)=($1,$2) AND id=ANY($3::uuid[]) AND status='checked_in'`,args);
 if(rows.length!==selectedIds.length)throw fail('OVERVIEW_CHANGED');

 type GroupedAmount={reservation_id:string;cents:string};
 const frozen=await readGrouped<GroupedAmount>('frozen',`
 SELECT reservation_id,sum(cents)::text cents FROM pms_app.reservation_nightly_prices
 WHERE (tenant_id,property_id)=($1,$2) AND reservation_id=ANY($3::uuid[]) AND source='public_calendar'
 GROUP BY reservation_id`);
 const posted=await readGrouped<GroupedAmount>('posted',`
 SELECT reservation_id,sum(cents)::text cents FROM pms_app.nightly_postings
 WHERE (tenant_id,property_id)=($1,$2) AND reservation_id=ANY($3::uuid[]) GROUP BY reservation_id`);
 const misc=await readGrouped<GroupedAmount>('misc',`
 SELECT reservation_id,sum(cents)::text cents FROM pms_app.misc_entries
 WHERE (tenant_id,property_id)=($1,$2) AND reservation_id=ANY($3::uuid[]) GROUP BY reservation_id`);
 const folio=await readGrouped<{reservation_id:string;room:string|null;received_deposit:string|null;booking_deposit:string|null;external:string|null}>('folio',`
 SELECT reservation_id,
   (sum(cents) FILTER(WHERE category='room_payment'))::text room,
   (sum(cents) FILTER(WHERE category='stay_deposit'))::text received_deposit,
   (sum(cents) FILTER(WHERE category='booking_deposit'))::text booking_deposit,
   (sum(cents) FILTER(WHERE method IS NOT NULL))::text external
 FROM pms_app.folio_entries
 WHERE (tenant_id,property_id)=($1,$2) AND reservation_id=ANY($3::uuid[]) GROUP BY reservation_id`);
 const applied=await readGrouped<GroupedAmount>('applied',`
 SELECT reservation_id,sum(deposit_applied_cents)::text cents FROM pms_app.stay_settlements
 WHERE (tenant_id,property_id)=($1,$2) AND reservation_id=ANY($3::uuid[]) GROUP BY reservation_id`);
 const fees=await readGrouped<GroupedAmount>('fees',`
 SELECT reservation_id,sum(cents)::text cents FROM pms_app.early_checkout_fees
 WHERE (tenant_id,property_id)=($1,$2) AND reservation_id=ANY($3::uuid[]) GROUP BY reservation_id`);
 const baseline=await readGrouped<{reservation_id:string;total_cents:string;adjustment_sequence:string}>('baseline',`
 SELECT DISTINCT ON(reservation_id) reservation_id,total_cents::text,adjustment_sequence::text
 FROM pms_app.reservation_price_baselines
 WHERE (tenant_id,property_id)=($1,$2) AND reservation_id=ANY($3::uuid[])
 ORDER BY reservation_id,sequence DESC`);
 // Baseline thresholds are read above in this same snapshot. Keep bigint
 // boundaries as strings and look up the selected reservation in a parameter
 // object; the adjustments query now has no baseline join or unbounded rows
 // returned to JS. A missing threshold includes all original adjustments.
 const thresholds=JSON.stringify(Object.fromEntries([...baseline].map(([id,b])=>[id,b.adjustment_sequence])));
 const delta=await readGrouped<GroupedAmount>('delta',`
 SELECT reservation_id,sum(delta_cents)::text cents FROM pms_app.price_adjustments
 WHERE (tenant_id,property_id)=($1,$2) AND reservation_id=ANY($3::uuid[])
   AND COALESCE(sequence>($4::jsonb ->> reservation_id::text)::bigint,true)
 GROUP BY reservation_id`,[...args,thresholds]);

 const amount=(m:Map<string,GroupedAmount>,id:string)=>m.get(id)?.cents??'0';
 const result=new Map<string,ReturnType<typeof projectStayAccount>>();
 for(const row of rows){
   const id=row.id,entry=folio.get(id);
   const facts:StayAccountSums={
     planned:amount(frozen,id),charged:amount(posted,id),misc:amount(misc,id),
     room:entry?.room??'0',received_deposit:entry?.received_deposit??'0',
     booking_deposit:entry?.booking_deposit??'0',external:entry?.external??'0',
     applied:amount(applied,id),
   };
   const legacyHourly=row.kind==='hourly'&&row.hourly_base_cents==null;
   const planned=legacyHourly?0:effectiveContractTotal(s,row.kind,row.hourly_base_cents,facts.planned,amount(delta,id),baseline.get(id)?.total_cents);
   const hourlyChargeCents=row.kind==='hourly'&&!legacyHourly?planned:null;
   result.set(id,projectStayAccount(s,row,facts,safe(amount(fees,id)),planned,legacyHourly,hourlyChargeCents,0,row));
 }
 return result;
}

// Check the same amounts the readers actually compute, under the property's
// write lock, before committing a new manual ledger row. Also anticipate
// already known room-night postings for the current day, so new fees cannot
// consume the numeric headroom required for that day's reconciliation.
export async function validateMiscReadAmounts(tx:PoolClient,s:Scope,id:string,d:string){
 const account=await getStayAccount(tx,s,id);
 if(!account.settlementClosed)await getQuote(tx,s,id,d);
 const knownNights=(await dueNights(tx,s,d)).filter(n=>n.cents!==null);
 const cut=await accountingCut(tx,s,d,knownNights);
 safe((knownNights.reduce((sum,n)=>sum+BigInt(n.cents),0n)+BigInt(cut.hourlyPostedCents??0)).toString());
 return account.pendingRefundCents??0;
}

export type CheckoutRefund={category:'room_payment'|'stay_deposit';originalId:string;cents:number;method:string};
export type CheckoutOptions={fee?:number;refunds:CheckoutRefund[]};
export function checkoutOptions(input:Record<string,unknown>,s:Pick<Scope,'paymentChannelsReady'>={}):CheckoutOptions{
 const fee=input.earlyCheckoutFeeCents;if(fee!==undefined&&(typeof fee!=='number'||!Number.isSafeInteger(fee)||fee<0))throw fail('INVALID_EARLY_FEE',422);
 const raw=input.refunds??[];if(!Array.isArray(raw)||raw.length>30)throw fail('INVALID_REFUNDS',422);
 const refunds=raw.map(v=>{if(!v||typeof v!=='object'||Array.isArray(v))throw fail('INVALID_REFUNDS',422);const f=v as Record<string,unknown>;
 if(!['room_payment','stay_deposit'].includes(f.category as string)||!isPaymentMethod(s,f.method))throw fail('INVALID_REFUNDS',422);
 return {category:f.category as CheckoutRefund['category'],originalId:uid(f.originalId),cents:cents(f.cents),method:f.method as string};}).sort((a,b)=>a.originalId.localeCompare(b.originalId));
 if(new Set(refunds.map(f=>f.originalId)).size!==refunds.length)throw fail('INVALID_REFUNDS',422);return {fee:fee as number|undefined,refunds};
}

export function lockNightPrice(db:Database,s:Scope,op:string,id:string,input:Record<string,unknown>){
 const r=uid(id),stayDate=date(input.stayDate),amount=input.cents;
 if(typeof amount!=='number'||!Number.isSafeInteger(amount)||amount<0)throw fail('INVALID_CENTS',422);
 return runPropertyCommand(db,s,{name:'night.price_lock',roles:managers,async execute(tx){
  const d=await day(tx,s,'FOR UPDATE');if(d!==stayDate)throw fail('STALE_BUSINESS_DAY');
  const k=[...key(s),r];const {rows:[hint]}=await tx.query('SELECT room_type_id FROM pms_app.reservations WHERE (tenant_id,property_id,id)=($1,$2,$3)',k);if(!hint)throw fail('RESERVATION_NOT_FOUND',404);
  await lockRoomType(tx,s,hint.room_type_id,true);
  const begin=d+'T00:00:00+08:00',end=new Date(Date.parse(begin)+86400000).toISOString();
  await lockRoomNights(tx,s,hint.room_type_id,begin,end);
  const {rows:[res]}=await tx.query("SELECT status,held_room_id,kind FROM pms_app.reservations WHERE (tenant_id,property_id,id)=($1,$2,$3) FOR UPDATE",k);
  if(res.status!=='checked_in'||s.b01Ready&&res.kind==='hourly')throw fail('STAY_NOT_ACTIVE');
  const {rows:[room]}=await tx.query('SELECT room_no AS no FROM pms_app.rooms WHERE (tenant_id,property_id,id)=($1,$2,$3) AND enabled AND NOT maintenance_locked',[...key(s),res.held_room_id]);if(!room)throw fail('ROOM_UNAVAILABLE');
  if((await tx.query(`SELECT 1 FROM pms_app.reservations WHERE tenant_id=$1 AND property_id=$2 AND held_room_id=$3 AND id<>$4 AND pms_app.reservation_blocks(status,begin_at,blocked_until,$5,$6) UNION ALL SELECT 1 FROM pms_app.room_maintenance_periods WHERE tenant_id=$1 AND property_id=$2 AND room_id=$3 ${s.b03Ready?'AND released_at IS NULL':''} AND begin_at<$6 AND end_at>$5`,[...key(s),res.held_room_id,r,begin,end])).rowCount)throw fail('ROOM_OCCUPANCY_CONFLICT');
  if((await tx.query('SELECT 1 FROM pms_app.reservation_nightly_prices WHERE (tenant_id,property_id,reservation_id,stay_date)=($1,$2,$3,$4)',[...k,d])).rowCount)throw fail('NIGHT_PRICE_ALREADY_FROZEN');
  await tx.query("INSERT INTO pms_app.reservation_nightly_prices(tenant_id,property_id,reservation_id,room_type_id,stay_date,cents,source,currency,rate_id,rate_revision,locked_by) VALUES($1,$2,$3,$4,$5,$6,'confirmed_manual','CNY',NULL,NULL,$7)",[...k,hint.room_type_id,d,amount,s.actorId]);
  return {receipt:{id:r,stayDate:d,cents:amount,source:'confirmed_manual',lockedBy:s.actorId},event:{topic:'night.price_locked',subjectId:r}};
 }},op,{r,stayDate,amount});
}

// This room changes booking kind, not identity or past financial movements.
// A new overnight charge will be recognized once by night audit; the hourly
// price is superseded before any hourly posting can be created.
export function convertHourly(db:Database,s:Scope,op:string,id:string){
 const r=uid(id);
 return runPropertyCommand(db,s,{name:'hourly.convert',roles:bookingRoles,async execute(tx){
  if(!s.b01Ready)throw fail('B01_REQUIRED');
  const d=await day(tx,s,'FOR UPDATE'),k=[...key(s),r];
  const {rows:[hint]}=await tx.query('SELECT room_type_id FROM pms_app.reservations WHERE (tenant_id,property_id,id)=($1,$2,$3)',k);
  if(!hint)throw fail('RESERVATION_NOT_FOUND',404);
  const begin=new Date(d+'T00:00:00+08:00').toISOString(),end=new Date(Date.parse(begin)+86400000).toISOString();
  await lockRoomType(tx,s,hint.room_type_id,true);
  // Re-read the interval under the type gate before choosing night locks.
  // Converting may narrow the charged window, never the protected window.
  const {rows:[occupancy]}=await tx.query(`SELECT room_type_id,
    GREATEST(blocked_until,$4::timestamptz) AS protected_until
    FROM pms_app.reservations WHERE (tenant_id,property_id,id)=($1,$2,$3)`,[...k,end]);
  if(!occupancy||occupancy.room_type_id!==hint.room_type_id)throw fail('ROOM_OCCUPANCY_CONFLICT');
  const protectedUntil=occupancy.protected_until.toISOString();
  await lockRoomNights(tx,s,hint.room_type_id,begin,protectedUntil);
  const {rows:[res]}=await tx.query(`SELECT kind,status,held_room_id,room_type_id,hourly_base_cents::text,
    (begin_at AT TIME ZONE 'Asia/Shanghai')::date=$4::date AS same_day,
    GREATEST(blocked_until,$5::timestamptz)=$6::timestamptz AS interval_matches,
    clock_timestamp()>=end_at+make_interval(mins=>hourly_grace_minutes) AS conversion_due
    FROM pms_app.reservations WHERE (tenant_id,property_id,id)=($1,$2,$3) FOR UPDATE`,[...k,d,end,protectedUntil]);
  if(!res||!res.interval_matches||res.room_type_id!==hint.room_type_id)throw fail('ROOM_OCCUPANCY_CONFLICT');
  if(res.status!=='checked_in'||res.kind!=='hourly')throw fail('HOURLY_STAY_NOT_ACTIVE');
  if(res.hourly_base_cents===null)throw fail('HOURLY_RATE_NOT_CONFIGURED');
  if(!res.same_day)throw fail('ARRIVAL_BUSINESS_DAY_MISMATCH');
  if(!res.conversion_due)throw fail('HOURLY_CONVERSION_NOT_DUE');
  const [room]=await candidates(tx,s,res.room_type_id,begin,protectedUntil,res.held_room_id,r,true);
  if(!room)throw fail('ROOM_OCCUPANCY_CONFLICT');
  const {rows:[rate]}=await tx.query(`SELECT id,cents::text,revision FROM pms_app.room_type_daily_rates
   WHERE (tenant_id,property_id,room_type_id,stay_date)=($1,$2,$3,$4)`,[...key(s),res.room_type_id,d]);
  if(!rate)throw fail('RATE_NOT_CONFIGURED');
  const before=await effectiveContract(tx,s,r,'hourly',res.hourly_base_cents,'0');
  const total=b01Money(BigInt(rate.cents)),delta=total-before;
  await tx.query("SELECT set_config('pms.reservation_write_version','0008',true)");
  await tx.query("UPDATE pms_app.reservations SET kind='overnight',begin_at=$4,end_at=$5,blocked_until=$6,revision=revision+1 WHERE (tenant_id,property_id,id)=($1,$2,$3)",[...k,begin,end,protectedUntil]);
  await tx.query(`INSERT INTO pms_app.reservation_nightly_prices
   (tenant_id,property_id,reservation_id,room_type_id,stay_date,cents,source,currency,rate_id,rate_revision)
   VALUES($1,$2,$3,$4,$5,$6,'public_calendar','CNY',$7,$8)`,[...k,res.room_type_id,d,total,rate.id,rate.revision]);
  await tx.query(`INSERT INTO pms_app.price_adjustments
   (tenant_id,property_id,id,reservation_id,before_cents,after_cents,delta_cents,abs_delta_cents,reason,source,actor_id,authorized_by,command,operation_id)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,'hourly_overstay_conversion','system_auto',$9,NULL,'hourly.convert',$10)`,
   [...key(s),randomUUID(),r,before,total,delta,Math.abs(delta),s.actorId,op]);
  const updated=await getQuote(tx,s,r,d);
  return {receipt:{id:r,kind:'overnight' as const,businessDay:d,roomId:res.held_room_id,plannedCents:total,
   roomPaymentCents:updated.roomCents,stayDepositHeldCents:updated.depositCents,plannedBalanceCents:updated.plannedBalanceCents},
   event:{topic:'inventory.changed',subjectId:r}};
 }},op,{r});
}
