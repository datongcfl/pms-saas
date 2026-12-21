import {createHash} from 'node:crypto';
import type {PoolClient} from 'pg';
import type {Database} from './postgres.js';
import {runPropertyCommand} from './command.js';
import {withEmployeeScope} from './scope.js';
import {bookingRoles,InventoryError} from './inventory.js';
import {uid} from '../../identity/src/types.js';
import {lockRoomType} from './inventory-locks.js';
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
 WHERE (r.tenant_id,r.property_id)=($1,$2) AND r.status='checked_in' AND (r.begin_at AT TIME ZONE 'Asia/Shanghai')::date <= $3::date ORDER BY r.id`,[...key(s),d]);
 if(found.rows.some(r=>r.cents===null))throw fail('NIGHT_PRICE_FROZEN_MISSING');
 return found.rows;
}
export function token(scope:Scope,kind:string,businessDay:string,rows:unknown):string{
 // Version fingerprint detects a changed preview; not a security credential.
 return createHash('sha256').update(JSON.stringify([kind,scope.tenantId,scope.propertyId,scope.actorId,scope.authorizationVersion,scope.propertyVersion,businessDay,rows])).digest('hex');
}
function nightSummary(rows:Awaited<ReturnType<typeof dueNights>>){
 return {count:rows.length,postedCents:safe(rows.reduce((a,r)=>a+BigInt(r.cents),0n).toString())};
}
export function auditPreview(db:Database,s:Scope){return checkedScope(db,s,managers,async tx=>{
 const d=await day(tx,s,'FOR UPDATE'),rows=await dueNights(tx,s,d);
 const cut=await accountingCut(tx,s,d);
 return {businessDay:d,previewVersion:token(s,'day.audit',d,[rows,cut]),...nightSummary(rows)};
 });}
export function auditRun(db:Database,s:Scope,op:string,input:Record<string,unknown>){
 const expected=date(input.businessDay),preview=input.previewVersion;
 if(typeof preview!=='string'||preview.length>3000)throw fail('INVALID_PREVIEW',422);
 return runPropertyCommand(db,s,{name:'day.audit',roles:managers,async execute(tx){
 const d=await day(tx,s,'FOR UPDATE');if(d!==expected)throw fail('STALE_AUDIT');
 const rows=await dueNights(tx,s,d);if(token(s,'day.audit',d,[rows,await accountingCut(tx,s,d)])!==preview)throw fail('STALE_AUDIT');
 const summary=nightSummary(rows);
 for(const r of rows)await tx.query('INSERT INTO pms_app.nightly_postings(tenant_id,property_id,reservation_id,stay_date,cents,room_id,room_type_id) VALUES($1,$2,$3,$4,$5,$6,$7)',[...key(s),r.id,d,r.cents,r.held_room_id,r.room_type_id]);
 const accounting=await accountingCut(tx,s,d);
 await tx.query('INSERT INTO pms_app.day_audits VALUES($1,$2,$3,$4,$5,$6)',[...key(s),d,summary.postedCents,summary.count,JSON.stringify(accounting)]);
 const {rows:[next]}=await tx.query("UPDATE pms_app.business_days SET business_day=business_day+1 WHERE (tenant_id,property_id)=($1,$2) RETURNING to_char(business_day,'YYYY-MM-DD') value",key(s));
 return {receipt:{archivedDay:d,businessDay:next.value,...summary},event:{topic:'business_day.closed',subjectId:s.propertyId}};
 }},op,{expected,preview});
}
export async function getQuote(tx:PoolClient,s:Scope,id:string,d:string,lock=''){
 const k=[...key(s),id];
 const {rows:[r]}=await tx.query(`SELECT status,revision,held_room_id,room_type_id,to_char(end_at AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD') departure
 FROM pms_app.reservations WHERE (tenant_id,property_id,id)=($1,$2,$3) `+lock,k);
 if(!r)throw fail('RESERVATION_NOT_FOUND',404);if(r.status!=='checked_in')throw fail('STAY_NOT_ACTIVE');
 const {rows:[v]}=await tx.query(`SELECT
 (SELECT COALESCE(sum(cents),0)::text FROM pms_app.reservation_nightly_prices WHERE (tenant_id,property_id,reservation_id)=($1,$2,$3)) contract,
 (SELECT COALESCE(sum(cents),0)::text FROM pms_app.nightly_postings WHERE (tenant_id,property_id,reservation_id)=($1,$2,$3)) charged,
 (SELECT COALESCE(sum(cents),0)::text FROM pms_app.folio_entries WHERE (tenant_id,property_id,reservation_id)=($1,$2,$3) AND category='room_payment') room,
 (SELECT COALESCE(sum(cents),0)::text FROM pms_app.folio_entries WHERE (tenant_id,property_id,reservation_id)=($1,$2,$3) AND category='stay_deposit') deposit,
 (SELECT COALESCE(sum(cents),0)::text FROM pms_app.folio_entries WHERE (tenant_id,property_id,reservation_id)=($1,$2,$3) AND method IS NOT NULL) external,
 EXISTS(SELECT 1 FROM pms_app.reservation_nightly_prices p WHERE (tenant_id,property_id,reservation_id)=($1,$2,$3)
 AND stay_date<$4::date AND NOT EXISTS(SELECT 1 FROM pms_app.nightly_postings n WHERE (n.tenant_id,n.property_id,n.reservation_id,n.stay_date)=(p.tenant_id,p.property_id,p.reservation_id,p.stay_date))) missing`,[...k,d]);
 const plannedCents=safe(v.contract),chargedCents=safe(v.charged), depositCents=safe(v.deposit),roomCents=safe(v.room),externalCents=safe(v.external);
 const plannedBalanceCents=safe((BigInt(v.contract)-BigInt(v.room)-BigInt(v.deposit)).toString());
 const balanceCents=safe((BigInt(v.charged)-BigInt(v.room)-BigInt(v.deposit)).toString());
 const result={id,revision:r.revision,businessDay:d,departure:r.departure,roomId:r.held_room_id,plannedCents,chargedCents,depositCents,roomCents,externalCents,plannedBalanceCents,balanceCents,missingNights:v.missing as boolean};
 return {...result,quoteVersion:token(s,'stay.checkout',d,result),typeId:r.room_type_id as string};
}
export function checkoutPreview(db:Database,s:Scope,id:string){return checkedScope(db,s,bookingRoles,async tx=>getQuote(tx,s,uid(id),await day(tx,s,'FOR SHARE'),'FOR SHARE'));}
export function checkout(db:Database,s:Scope,op:string,id:string,input:Record<string,unknown>){
 const r=uid(id),quote=input.quoteVersion;if(typeof quote!=='string'||quote.length>3000)throw fail('INVALID_QUOTE',422);
 return runPropertyCommand(db,s,{name:'stay.checkout',roles:bookingRoles,async execute(tx){
 const result=await checkoutInTransaction(tx,s,r,quote);
 return {receipt:{id:r,roomId:result.roomId,roomStatus:'dirty',balanceCents:0,heldCents:0,depositAppliedCents:result.depositCents,externalCents:result.externalCents},event:{topic:'stay.checked_out',subjectId:r}};
 }},op,{r,quote});
}


export async function checkoutInTransaction(tx:PoolClient,s:Scope,r:string,quote:string) {
 const k=[...key(s),r],d=await day(tx,s,'FOR SHARE');
 const {rows:[hint]}=await tx.query('SELECT room_type_id FROM pms_app.reservations WHERE (tenant_id,property_id,id)=($1,$2,$3)',k);if(!hint)throw fail('RESERVATION_NOT_FOUND',404);
 await lockRoomType(tx,s,hint.room_type_id,true);
 const q=await getQuote(tx,s,r,d,'FOR UPDATE');if(q.quoteVersion!==quote)throw fail('STALE_CHECKOUT_QUOTE');
 if(q.missingNights||d<q.departure||q.balanceCents!==0||q.depositCents<0)throw fail('CHECKOUT_RECONCILIATION_REQUIRED');
 await tx.query('INSERT INTO pms_app.stay_settlements VALUES($1,$2,$3,$4,$5)',[...k,d,q.depositCents]);
 await tx.query("SELECT set_config('pms.reservation_write_version','0008',true),set_config('pms.settlement_write_version','0011',true)");
 await tx.query("UPDATE pms_app.reservations SET status='checked_out',revision=revision+1 WHERE (tenant_id,property_id,id)=($1,$2,$3)",k);
 await tx.query('INSERT INTO pms_app.cleaning_orders(tenant_id,property_id,reservation_id,room_id) VALUES($1,$2,$3,$4)',[...k,q.roomId]);
 return q;
}
async function accountingCut(tx:PoolClient,s:Scope,d:string){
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
 const {rows:[balances]}=await tx.query(`WITH movements AS (
 SELECT reservation_id,cents AS amount FROM pms_app.nightly_postings WHERE (tenant_id,property_id)=($1,$2)
 UNION ALL SELECT reservation_id,-cents FROM pms_app.folio_entries WHERE (tenant_id,property_id)=($1,$2) AND category='room_payment'
 UNION ALL SELECT reservation_id,-deposit_applied_cents FROM pms_app.stay_settlements WHERE (tenant_id,property_id)=($1,$2)
 ), per_stay AS (SELECT reservation_id,sum(amount) amount FROM movements GROUP BY reservation_id)
 SELECT COALESCE(sum(GREATEST(amount,0)),0)::text owed,
 COALESCE(sum(GREATEST(-amount,0)),0)::text credit FROM per_stay`,key(s));
 const rooms=(await tx.query(`SELECT state,count(*)::int count FROM (
 SELECT CASE WHEN EXISTS(SELECT 1 FROM pms_app.reservations v WHERE (v.tenant_id,v.property_id,v.held_room_id)=(r.tenant_id,r.property_id,r.id) AND v.status='checked_in') THEN 'occupied'
 WHEN EXISTS(SELECT 1 FROM pms_app.cleaning_orders c WHERE (c.tenant_id,c.property_id,c.room_id)=(r.tenant_id,r.property_id,r.id) AND c.completed_at IS NULL) THEN 'dirty'
 WHEN NOT r.enabled OR r.maintenance_locked THEN 'unavailable' ELSE 'unoccupied' END AS state
 FROM pms_app.rooms r WHERE (r.tenant_id,r.property_id)=($1,$2)) s GROUP BY state ORDER BY state`,key(s))).rows;
 return {external,postedReceivableCents:safe(balances.owed),postedCreditCents:safe(balances.credit),bookingDepositHeldCents:safe(r.booking),stayDepositHeldCents:safe(r.stay),depositAppliedCents:safe(r.applied),legacyUnattributedReceiptCount:r.legacy,rooms};
}
export function reconciliation(db:Database,s:Scope,value:unknown){return checkedScope(db,s,managers,async tx=>{
 const d=date(value),current=await day(tx,s,'FOR UPDATE'),k=[...key(s),d];
 const {rows:[r]}=await tx.query('SELECT posted_cents::text posted,posted_count,accounting_snapshot FROM pms_app.day_audits WHERE (tenant_id,property_id,business_day)=($1,$2,$3)',k);
 if(r)return {status:'archived',businessDay:d,postedCents:safe(r.posted),postedCount:r.posted_count,...r.accounting_snapshot};
 if(d!==current)throw fail('DAY_NOT_ARCHIVED',404);
 const accounting=await accountingCut(tx,s,d);
 return {status:'live',businessDay:d,postedCents:null,postedCount:null,...accounting};
});}
export function stayAccount(db:Database,s:Scope,id:string){return checkedScope(db,s,bookingRoles,async tx=>{
 const k=[...key(s),uid(id)];
 const {rows:[r]}=await tx.query(`SELECT status,id,held_room_id,room_type_id FROM pms_app.reservations WHERE (tenant_id,property_id,id)=($1,$2,$3) FOR SHARE`,k);
 if(!r)throw fail('RESERVATION_NOT_FOUND',404);
 const {rows:[v]}=await tx.query(`SELECT
 (SELECT COALESCE(sum(cents),0)::text FROM pms_app.reservation_nightly_prices WHERE (tenant_id,property_id,reservation_id)=($1,$2,$3)) planned,
 (SELECT COALESCE(sum(cents),0)::text FROM pms_app.nightly_postings WHERE (tenant_id,property_id,reservation_id)=($1,$2,$3)) charged,
 (SELECT COALESCE(sum(cents),0)::text FROM pms_app.folio_entries WHERE (tenant_id,property_id,reservation_id)=($1,$2,$3) AND category='room_payment') room,
 (SELECT COALESCE(sum(cents),0)::text FROM pms_app.folio_entries WHERE (tenant_id,property_id,reservation_id)=($1,$2,$3) AND category='stay_deposit') received_deposit,
 (SELECT COALESCE(sum(cents),0)::text FROM pms_app.folio_entries WHERE (tenant_id,property_id,reservation_id)=($1,$2,$3) AND category='booking_deposit') booking_deposit,
 (SELECT COALESCE(sum(cents),0)::text FROM pms_app.folio_entries WHERE (tenant_id,property_id,reservation_id)=($1,$2,$3) AND method IS NOT NULL) external,
 (SELECT COALESCE(sum(deposit_applied_cents),0)::text FROM pms_app.stay_settlements WHERE (tenant_id,property_id,reservation_id)=($1,$2,$3)) applied`,k);
 return {id:r.id,status:r.status,roomId:r.held_room_id,roomTypeId:r.room_type_id,plannedCents:safe(v.planned),chargedCents:safe(v.charged),
 externalCents:safe(v.external),roomPaymentCents:safe(v.room),bookingDepositHeldCents:safe(v.booking_deposit),depositAppliedCents:safe(v.applied),
 stayDepositHeldCents:safe((BigInt(v.received_deposit)-BigInt(v.applied)).toString()),
 postedBalanceCents:safe((BigInt(v.charged)-BigInt(v.room)-BigInt(v.applied)).toString())};
});}
