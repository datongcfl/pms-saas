import {requireFaultFree} from './b03-room-care.js';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { Database } from './postgres.js';
import { withEmployeeScope } from './scope.js';
import { runPropertyCommand } from './command.js';
import { uid } from '../../identity/src/types.js';
import { bookingRoles, InventoryError } from './inventory.js';
import { lockRoomType, lockRoomNights } from './inventory-locks.js';
import { effectiveContract } from './b01-finance.js';
import {parsePaymentMethod,requireCollectionMethod} from './payment-methods.js';
type Scope=Parameters<typeof withEmployeeScope>[1];
export function cents(value:unknown):number {
 if(typeof value!=='number'||!Number.isSafeInteger(value)||value<=0)throw new InventoryError(422,'INVALID_CENTS');
 return value;
}
const conflict=()=>new InventoryError(409,'FOLIO_CONFLICT');
const kinds=['booking_deposit','stay_deposit','room_payment'] as const;
type Category=typeof kinds[number];
function category(v:unknown):Category {if(!kinds.includes(v as Category))throw new InventoryError(422,'INVALID_CATEGORY');return v as Category;}
async function entry(tx:PoolClient,s:Scope,r:string,cat:Category,amount:number,m:string|null,original:string|null=null,transfer:string|null=null,businessDay:string|null=null) {
 const id=randomUUID();
 if(businessDay!==null) {
 await tx.query(`INSERT INTO pms_app.folio_entries(tenant_id,property_id,id,reservation_id,category,cents,method,original_id,transfer_id,actor_id,room_id,room_type_id,business_day) SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,held_room_id,room_type_id,$11 FROM pms_app.reservations WHERE (tenant_id,property_id,id)=($1,$2,$4)`,[s.tenantId,s.propertyId,id,r,cat,amount,m,original,transfer,s.actorId,businessDay]);return id;
 }
 await tx.query(`INSERT INTO pms_app.folio_entries(tenant_id,property_id,id,reservation_id,category,cents,method,original_id,transfer_id,actor_id,room_id,room_type_id)
 SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,held_room_id,room_type_id FROM pms_app.reservations WHERE (tenant_id,property_id,id)=($1,$2,$4)`,[s.tenantId,s.propertyId,id,r,cat,amount,m,original,transfer,s.actorId]);return id;
}
async function settlementDay(tx:PoolClient,s:Scope,ready:boolean){
 if(!ready)return null;
 const {rows:[row]}=await tx.query("SELECT to_char(business_day,'YYYY-MM-DD') value FROM pms_app.business_days WHERE (tenant_id,property_id)=($1,$2) FOR SHARE",[s.tenantId,s.propertyId]);
 if(!row)throw new InventoryError(409,'BUSINESS_DAY_UNSET');
 await tx.query("SELECT set_config('pms.settlement_write_version','0011',true)");
 return row.value as string;
}
export function postFolio(db:Database,s:Scope,op:string,r:string,input:Record<string,unknown>,settlementReady=false) {
 const data={id:uid(r),category:category(input.category),amount:cents(input.cents),method:parsePaymentMethod(s,input.method),originalId:input.originalId==null?null:uid(input.originalId)};
 return runPropertyCommand(db,s,{name:'folio.post',roles:bookingRoles,async execute(tx){
 const bday=await settlementDay(tx,s,settlementReady);
 const id=await postFolioEntry(tx,s,data,bday,{operationId:op,command:'folio.post'});
 return {receipt:{id,reservationId:data.id},event:{topic:'folio.changed',subjectId:data.id}};
 }},op,data);
}

export type FolioInput={id:string;category:Category;amount:number;method:string;originalId:string|null};
// Caller holds the shared scoped financial gate and business-day lock.
export async function postFolioEntry(tx:PoolClient,s:Scope,data:FolioInput,bday:string|null,trace?:{operationId:string;command:string;groupTransactionId?:string}) {
 if(!data.originalId)requireCollectionMethod(s,data.method);
 const {rows:[res]}=await tx.query(`SELECT status FROM pms_app.reservations WHERE (tenant_id,property_id,id)=($1,$2,$3) FOR UPDATE`,[s.tenantId,s.propertyId,data.id]);
 if(!res||!['confirmed','checked_in'].includes(res.status)||data.category==='booking_deposit'&&res.status!=='confirmed'||data.category!=='booking_deposit'&&res.status!=='checked_in')throw conflict();
 if(!data.originalId){const {rows:[sum]}=await tx.query(`SELECT COALESCE(sum(cents),0)::text value FROM pms_app.folio_entries WHERE (tenant_id,property_id,reservation_id,category)=($1,$2,$3,$4)`,[s.tenantId,s.propertyId,data.id,data.category]);if(BigInt(sum.value)+BigInt(data.amount)>BigInt(Number.MAX_SAFE_INTEGER))throw conflict();}
 if(data.originalId){
 const {rows:[old]}=await tx.query(`SELECT category,cents,method,transfer_id FROM pms_app.folio_entries WHERE (tenant_id,property_id,reservation_id,id)=($1,$2,$3,$4)`,[s.tenantId,s.propertyId,data.id,data.originalId]);
 if(!old||old.method!==data.method||old.transfer_id||BigInt(old.cents)<=0n||(old.category!==data.category&&!(old.category==='booking_deposit'&&data.category==='stay_deposit')))throw conflict();
 if(old.category!==data.category){const {rows:[transferred]}=await tx.query(`SELECT COALESCE(sum(cents),0)::text value FROM pms_app.folio_entries WHERE (tenant_id,property_id,reservation_id,original_id,category)=($1,$2,$3,$4,'stay_deposit') AND transfer_id IS NOT NULL`,[s.tenantId,s.propertyId,data.id,data.originalId]);if(BigInt(transferred.value)<=0n)throw conflict();}
 const {rows:[sum]}=await tx.query(`SELECT COALESCE(sum(cents),0)::text value FROM pms_app.folio_entries WHERE (tenant_id,property_id,original_id)=($1,$2,$3) AND transfer_id IS NULL`,[s.tenantId,s.propertyId,data.originalId]);
 if(BigInt(old.cents)+BigInt(sum.value)<BigInt(data.amount))throw conflict();
 }
 const entryId=await entry(tx,s,data.id,data.category,data.originalId?-data.amount:data.amount,data.method,data.originalId,null,bday);
 // A per-room refund of a grouped original remains a refund of that same
 // external transaction even when entered through the single-room endpoint.
 if(data.originalId&&trace&&!trace.groupTransactionId&&(await tx.query("SELECT to_regclass('pms_app.linked_allocations') IS NOT NULL AS present")).rows[0].present){
  const {rows:[source]}=await tx.query('SELECT group_id,transaction_id FROM pms_app.linked_allocations WHERE (tenant_id,property_id,entry_id)=($1,$2,$3)',[s.tenantId,s.propertyId,data.originalId]);
  if(source){
   const transactionId=randomUUID();
   await tx.query('INSERT INTO pms_app.linked_transactions(tenant_id,property_id,id,group_id,category,cents,method,original_transaction_id,actor_id,operation_id,command) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',[s.tenantId,s.propertyId,transactionId,source.group_id,data.category,-data.amount,data.method,source.transaction_id,s.actorId,trace.operationId,trace.command]);
   await tx.query('INSERT INTO pms_app.linked_allocations VALUES($1,$2,$3,$4,$5,$6,$7)',[s.tenantId,s.propertyId,source.group_id,transactionId,data.id,-data.amount,entryId]);
  }
 }
 return entryId;
}
export function checkIn(db:Database,s:Scope,op:string,r:string,input:Record<string,unknown>,settlementReady=false) {
 if(input.depositWaived!==undefined&&typeof input.depositWaived!=='boolean')throw new InventoryError(422,'INVALID_DEPOSIT_WAIVER');
 const data={...(input.depositWaived===true?{depositWaived:true}:{}),id:uid(r),roomId:uid(input.roomId),revision:input.revision as number,depositCents:input.depositCents===0?0:cents(input.depositCents),roomPaymentCents:input.roomPaymentCents===0?0:cents(input.roomPaymentCents),quotedCents:input.quotedCents as number,depositMethod:input.depositCents===0?null:parsePaymentMethod(s,input.depositMethod),roomPaymentMethod:input.roomPaymentCents===0?null:parsePaymentMethod(s,input.roomPaymentMethod)};
 if(!Number.isSafeInteger(data.quotedCents)||data.quotedCents<0)throw conflict();
 if(!Number.isSafeInteger(data.revision)||data.revision<1)throw conflict();
 return runPropertyCommand(db,s,{name:'folio.check_in',roles:bookingRoles,async execute(tx){
 if(data.depositCents)requireCollectionMethod(s,data.depositMethod);
 if(data.roomPaymentCents)requireCollectionMethod(s,data.roomPaymentMethod);
 const key=[s.tenantId,s.propertyId,data.id];
 const bday=await settlementDay(tx,s,settlementReady);
 const {rows:[hint]}=await tx.query(`SELECT room_type_id,begin_at,blocked_until FROM pms_app.reservations WHERE (tenant_id,property_id,id)=($1,$2,$3)`,key);
 if(!hint)throw conflict();
 await lockRoomType(tx,s,hint.room_type_id,true);
 await lockRoomNights(tx,s,hint.room_type_id,hint.begin_at.toISOString(),hint.blocked_until.toISOString());
 const {rows:[res]}=await tx.query(`SELECT * FROM pms_app.reservations WHERE (tenant_id,property_id,id)=($1,$2,$3) FOR UPDATE`,key);
 if(!res||res.status!=='confirmed'||res.revision!==data.revision||res.held_room_id!==data.roomId)throw conflict();
 const hourly=s.b01Ready===true&&res.kind==='hourly';
 if(hourly){
  const {rows:[arrival]}=await tx.query("SELECT (begin_at AT TIME ZONE 'Asia/Shanghai')::date=$4::date matches FROM pms_app.reservations WHERE (tenant_id,property_id,id)=($1,$2,$3)",[...key,bday]);
  if(!arrival.matches)throw new InventoryError(409,'ARRIVAL_BUSINESS_DAY_MISMATCH');
 } else if(settlementReady) {
  const {rows:[eligible]}=await tx.query(`WITH bounds AS (
   SELECT (begin_at AT TIME ZONE 'Asia/Shanghai')::date arrival,(end_at AT TIME ZONE 'Asia/Shanghai')::date departure
   FROM pms_app.reservations WHERE (tenant_id,property_id,id)=($1,$2,$3) AND kind='overnight'
  ), frozen AS (
   SELECT array_agg(stay_date ORDER BY stay_date) dates FROM pms_app.reservation_nightly_prices
   WHERE (tenant_id,property_id,reservation_id)=($1,$2,$3)
  ) SELECT arrival=$4::date AND departure>arrival AS arrival_matches,
    dates=ARRAY(SELECT arrival+i FROM generate_series(0,departure-arrival-1) i) AS complete
    FROM bounds CROSS JOIN frozen`,[...key,bday]);
  if(eligible?.arrival_matches!==true)throw new InventoryError(409,'ARRIVAL_BUSINESS_DAY_MISMATCH');
  if(eligible.complete!==true)throw new InventoryError(409,'NIGHT_PRICE_FROZEN_MISSING');
 }
 const {rows:[room]}=await tx.query(`SELECT id FROM pms_app.rooms WHERE (tenant_id,property_id,id)=($1,$2,$3) AND enabled AND NOT maintenance_locked`,[s.tenantId,s.propertyId,data.roomId]);
 if(!room)throw conflict();
 if(s.b03Ready)await requireFaultFree(tx,s,data.roomId);
 if(settlementReady&&(await tx.query('SELECT 1 FROM pms_app.cleaning_orders WHERE (tenant_id,property_id,room_id)=($1,$2,$3) AND completed_at IS NULL',[s.tenantId,s.propertyId,data.roomId])).rowCount)throw new InventoryError(409,'ROOM_DIRTY');
 const {rows:[blocked]}=await tx.query(`SELECT EXISTS(SELECT FROM pms_app.reservations WHERE tenant_id=$1 AND property_id=$2 AND held_room_id=$3 AND id<>$4 AND (status='checked_in' OR pms_app.reservation_blocks(status,begin_at,blocked_until,$5,$6))) OR EXISTS(SELECT FROM pms_app.room_maintenance_periods WHERE tenant_id=$1 AND property_id=$2 AND room_id=$3 ${s.b03Ready?'AND released_at IS NULL':''} AND begin_at<$6 AND end_at>$5) AS value`,[s.tenantId,s.propertyId,data.roomId,data.id,res.begin_at,res.blocked_until]);
 if(blocked.value)throw conflict();
 const {rows:[total]}=await tx.query(`SELECT COALESCE(sum(cents),0)::text value FROM pms_app.folio_entries WHERE (tenant_id,property_id,reservation_id,category)=($1,$2,$3,'booking_deposit')`,key);
 const held=BigInt(total.value);if(held>BigInt(Number.MAX_SAFE_INTEGER)||held<0n)throw conflict();
 await tx.query("SELECT set_config('pms.reservation_write_version','0008',true)");
 await tx.query(`UPDATE pms_app.reservations SET status='checked_in',assigned_room_id=held_room_id,revision=revision+1 WHERE (tenant_id,property_id,id)=($1,$2,$3)`,key);
 const {rows:[price]}=await tx.query(`SELECT COALESCE(sum(cents),0)::text value,count(*)::int nights FROM pms_app.reservation_nightly_prices WHERE (tenant_id,property_id,reservation_id)=($1,$2,$3)`,key);
 if(hourly||s.b01Ready){
  if(!hourly&&!price.nights||await effectiveContract(tx,s,data.id,res.kind,res.hourly_base_cents,price.value)!==data.quotedCents)throw new InventoryError(409,'QUOTE_CHANGED');
 }else if(!price.nights||BigInt(price.value)!==BigInt(data.quotedCents))throw new InventoryError(409,'QUOTE_CHANGED');
 if(input.depositWaived===true&&(held>0n||data.depositCents>0))throw new InventoryError(422,'DEPOSIT_WAIVER_CONFLICT');
 if(held+BigInt(data.depositCents)<=0n&&input.depositWaived!==true||held+BigInt(data.depositCents)>BigInt(Number.MAX_SAFE_INTEGER))throw conflict();
 if(input.depositWaived===true)await tx.query('UPDATE pms_app.reservations SET deposit_waived=true,deposit_waived_by=$4 WHERE (tenant_id,property_id,id)=($1,$2,$3)',[...key,s.actorId]);
 if(data.depositCents)await entry(tx,s,data.id,'stay_deposit',data.depositCents,data.depositMethod,null,null,bday);
 if(data.roomPaymentCents)await entry(tx,s,data.id,'room_payment',data.roomPaymentCents,data.roomPaymentMethod,null,null,bday);
 if(held){
 const originals=await tx.query(`SELECT f.id,(f.cents+COALESCE((SELECT sum(x.cents) FROM pms_app.folio_entries x WHERE (x.tenant_id,x.property_id,x.original_id)=(f.tenant_id,f.property_id,f.id) AND x.transfer_id IS NULL),0))::text remaining FROM pms_app.folio_entries f WHERE (f.tenant_id,f.property_id,f.reservation_id,f.category)=($1,$2,$3,'booking_deposit') AND f.cents>0 AND f.method IS NOT NULL ORDER BY f.id`,key);
 for(const row of originals.rows){const amount=BigInt(row.remaining);if(amount<0n||amount>BigInt(Number.MAX_SAFE_INTEGER))throw conflict();if(amount){const transfer=randomUUID();await entry(tx,s,data.id,'booking_deposit',-Number(amount),null,row.id,transfer,bday);await entry(tx,s,data.id,'stay_deposit',Number(amount),null,row.id,transfer,bday);}}
 }
 return {receipt:{id:data.id,revision:data.revision+1,transferredDepositCents:Number(held),...(input.depositWaived===true?{depositWaived:true,waivedBy:s.actorId}:{})},event:{topic:'inventory.changed',subjectId:data.id}};
 }},op,data);
}
export function folio(db:Database,s:Scope,r:string){return withEmployeeScope(db,s,async(tx,roles)=>{
 if(!roles.some(v=>bookingRoles.some(a=>a===v)))throw new InventoryError(403,'FOLIO_ROLE_REQUIRED');
 const rows=await tx.query(`SELECT e.id,e.category,e.cents::text,e.method,e.original_id,e.transfer_id,e.actor_id,e.created_at,e.room_id,e.room_type_id FROM pms_app.folio_entries e JOIN pms_app.reservations r ON (r.tenant_id,r.property_id,r.id)=(e.tenant_id,e.property_id,e.reservation_id) WHERE (e.tenant_id,e.property_id,e.reservation_id)=($1,$2,$3) ORDER BY e.created_at,e.id`,[s.tenantId,s.propertyId,uid(r)]);
 return {entries:rows.rows};
 });}
