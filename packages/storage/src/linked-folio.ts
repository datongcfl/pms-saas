import {randomUUID} from 'node:crypto';
import type {PoolClient} from 'pg';
import type {Database} from './postgres.js';
import {withEmployeeScope} from './scope.js';
import {runPropertyCommand} from './command.js';
import {bookingRoles,InventoryError} from './inventory.js';
import {uid} from '../../identity/src/types.js';
import {cents,postFolioEntry,type FolioInput} from './folio.js';
import {day,getQuote,token,checkoutInTransaction,checkoutOptions} from './settlement.js';
import {lockRoomType} from './inventory-locks.js';
import {parsePaymentMethod,requireCollectionMethod} from './payment-methods.js';
type Scope=Parameters<typeof withEmployeeScope>[1];
const fail=(code='LINKED_CONFLICT',status=409)=>new InventoryError(status,code);
const key=(s:Scope)=>[s.tenantId,s.propertyId];
function memberIds(v:unknown,min=1){
 if(!Array.isArray(v)||v.length<min||v.length>30)throw fail('INVALID_LINKED_MEMBERS',422);
 const ids=v.map(uid).sort();if(new Set(ids).size!==ids.length)throw fail('INVALID_LINKED_MEMBERS',422);return ids;
}
function payCategory(v:unknown):FolioInput['category']{if(!['booking_deposit','stay_deposit','room_payment'].includes(v as string))throw fail('INVALID_CATEGORY',422);return v as FolioInput['category'];}
async function assertGroup(tx:PoolClient,s:Scope,id:string){
 const {rows:[group]}=await tx.query('SELECT id,payer_reservation_id FROM pms_app.linked_groups WHERE (tenant_id,property_id,id)=($1,$2,$3)',[...key(s),id]);
 if(!group)throw fail('LINKED_GROUP_NOT_FOUND',404);return group;
}
async function members(tx:PoolClient,s:Scope,id:string){
 return (await tx.query(`SELECT r.id AS "reservationId",r.status,r.held_room_id AS "roomId",r.room_type_id AS "typeId" FROM pms_app.linked_group_members m JOIN pms_app.reservations r
 ON (r.tenant_id,r.property_id,r.id)=(m.tenant_id,m.property_id,m.reservation_id)
 WHERE (m.tenant_id,m.property_id,m.group_id)=($1,$2,$3) ORDER BY r.id`,[...key(s),id])).rows;
}
export function createLinkedGroup(db:Database,s:Scope,op:string,input:Record<string,unknown>){
 const ids=memberIds(input.reservationIds,2),payer=uid(input.payerReservationId);
 if(!ids.includes(payer))throw fail('PAYER_NOT_MEMBER',422);
 return runPropertyCommand(db,s,{name:'linked.create',roles:bookingRoles,async execute(tx){
  // The financial gate serializes with check-in, single folio and checkout.
  const rows=(await tx.query(`SELECT id,status,kind FROM pms_app.reservations WHERE tenant_id=$1 AND property_id=$2 AND id=ANY($3::uuid[]) ORDER BY id FOR UPDATE`,[...key(s),ids])).rows;
  if(rows.length!==ids.length||rows.some(r=>!['confirmed','checked_in'].includes(r.status)))throw fail();
  if(s.b01Ready&&rows.some(r=>r.kind==='hourly'))throw fail('LINKED_HOURLY_NOT_SUPPORTED');
  const id=randomUUID();await tx.query('INSERT INTO pms_app.linked_groups(tenant_id,property_id,id,payer_reservation_id) VALUES($1,$2,$3,$4)',[...key(s),id,payer]);
  for(const r of ids)await tx.query('INSERT INTO pms_app.linked_group_members VALUES($1,$2,$3,$4)',[...key(s),id,r]);
  return {receipt:{id,payerReservationId:payer,memberCount:ids.length},event:{topic:'linked.created',subjectId:id}};
 }},op,{members:JSON.stringify(ids),payer});
}
function allocations(v:unknown){
 if(!Array.isArray(v)||!v.length||v.length>30)throw fail('INVALID_ALLOCATIONS',422);
 const rows=v.map(raw=>{if(!raw||typeof raw!=='object'||Array.isArray(raw))throw fail('INVALID_ALLOCATIONS',422);const r=raw as Record<string,unknown>;return {reservationId:uid(r.reservationId),cents:cents(r.cents)};}).sort((a,b)=>a.reservationId.localeCompare(b.reservationId));
 if(new Set(rows.map(r=>r.reservationId)).size!==rows.length)throw fail('INVALID_ALLOCATIONS',422);return rows;
}
export function postLinkedFolio(db:Database,s:Scope,op:string,g:string,input:Record<string,unknown>){
 const id=uid(g),category=payCategory(input.category),amount=cents(input.cents),method=parsePaymentMethod(s,input.method),original=input.originalTransactionId==null?null:uid(input.originalTransactionId),parts=allocations(input.allocations);
 if(parts.reduce((n,p)=>n+BigInt(p.cents),0n)!==BigInt(amount))throw fail('ALLOCATION_TOTAL_MISMATCH',422);
 return runPropertyCommand(db,s,{name:'linked.post',roles:bookingRoles,async execute(tx){
  if(!original)requireCollectionMethod(s,method);
  await assertGroup(tx,s,id);const ms=await members(tx,s,id),known=new Set(ms.map(r=>r.reservationId));
  if(parts.some(p=>!known.has(p.reservationId)))throw fail('ALLOCATION_NOT_MEMBER');
  const d=await day(tx,s,'FOR SHARE');await tx.query("SELECT set_config('pms.settlement_write_version','0011',true)");
  let originals=new Map<string,{entry_id:string}>();
  if(original){
   const {rows:[prior]}=await tx.query('SELECT cents::text,method,category FROM pms_app.linked_transactions WHERE (tenant_id,property_id,group_id,id)=($1,$2,$3,$4)',[...key(s),id,original]);
   if(!prior||BigInt(prior.cents)<=0n||prior.method!==method||(prior.category!==category&&!(prior.category==='booking_deposit'&&category==='stay_deposit')))throw fail('ORIGINAL_TRANSACTION_MISMATCH');
   const rows=await tx.query('SELECT reservation_id,entry_id FROM pms_app.linked_allocations WHERE (tenant_id,property_id,transaction_id)=($1,$2,$3)',[...key(s),original]);
   originals=new Map(rows.rows.map(r=>[r.reservation_id,r]));
   if(parts.some(p=>!originals.has(p.reservationId)))throw fail('ORIGINAL_ALLOCATION_MISMATCH');
  }
  const transactionId=randomUUID();
  await tx.query('INSERT INTO pms_app.linked_transactions(tenant_id,property_id,id,group_id,category,cents,method,original_transaction_id,actor_id,operation_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',[...key(s),transactionId,id,category,original?-amount:amount,method,original,s.actorId,op]);
  for(const part of parts){
   const entryId=await postFolioEntry(tx,s,{id:part.reservationId,category,amount:part.cents,method,originalId:originals.get(part.reservationId)?.entry_id??null},d,{operationId:op,command:'linked.post',groupTransactionId:transactionId});
   await tx.query('INSERT INTO pms_app.linked_allocations VALUES($1,$2,$3,$4,$5,$6,$7)',[...key(s),id,transactionId,part.reservationId,original?-part.cents:part.cents,entryId]);
  }
  return {receipt:{id:transactionId,groupId:id,allocationCount:parts.length,cents:original?-amount:amount},event:{topic:'linked.folio_changed',subjectId:id}};
 }},op,{id,category,amount,method,original,allocations:JSON.stringify(parts)});
}
export function linkedGroup(db:Database,s:Scope,g:string){return withEmployeeScope(db,s,async(tx,roles)=>{
 if(!roles.some(r=>bookingRoles.includes(r as typeof bookingRoles[number])))throw fail('FOLIO_ROLE_REQUIRED',403);
 const id=uid(g),group=await assertGroup(tx,s,id),ms=await members(tx,s,id);
 const ts=(await tx.query(`SELECT id,category,cents::text,method,original_transaction_id AS "originalTransactionId",actor_id AS "actorId",command,operation_id AS "operationId",to_jsonb(linked_transactions)->>'created_at' AS "createdAt",to_jsonb(linked_transactions)->>'business_day' AS "businessDay" FROM pms_app.linked_transactions WHERE (tenant_id,property_id,group_id)=($1,$2,$3) ORDER BY id`,[...key(s),id])).rows;
 const allocations=(await tx.query('SELECT transaction_id,reservation_id AS "reservationId",cents::text,entry_id AS "entryId" FROM pms_app.linked_allocations WHERE (tenant_id,property_id,group_id)=($1,$2,$3) ORDER BY transaction_id,reservation_id',[...key(s),id])).rows;
 const byTransaction=new Map<string,unknown[]>();
 for(const {transaction_id,...row} of allocations){const items=byTransaction.get(transaction_id)??[];items.push(row);byTransaction.set(transaction_id,items);}
 for(const t of ts)t.allocations=byTransaction.get(t.id)??[];
 const order=(a:typeof ts[number],b:typeof ts[number])=>String(a.createdAt??'9999').localeCompare(String(b.createdAt??'9999'))||a.id.localeCompare(b.id);
 const roots=ts.filter(t=>!t.originalTransactionId).sort(order);const ordered=[];for(const t of roots){ordered.push(t,...ts.filter(x=>x.originalTransactionId===t.id).sort(order));}
 return {group,members:ms,transactions:ordered};
 });}
async function groupQuote(tx:PoolClient,s:Scope,g:string,selected?:string[],rowLock='FOR SHARE'){
 await assertGroup(tx,s,g);const ms=await members(tx,s,g),active=ms.filter(r=>r.status==='checked_in').map(r=>r.reservationId as string);
 const ids=selected??active;
 if(!ids.length||ids.some(id=>!active.includes(id)))throw fail('LINKED_STAY_NOT_ACTIVE');
 const d=await day(tx,s,'FOR SHARE'),quotes=[];
 for(const id of ids)quotes.push(await getQuote(tx,s,id,d,rowLock));
 return {groupId:g,businessDay:d,reservationIds:ids,quotes:quotes.map(q=>({...q,refundableDepositCents:Math.min(q.depositCents,Math.max(0,-q.balanceCents))})),quoteVersion:token(s,'linked.checkout',d,{groupId:g,ids,quotes})};
}
export function linkedCheckoutPreview(db:Database,s:Scope,g:string,ids:unknown){return withEmployeeScope(db,s,async(tx,roles)=>{
 if(!roles.some(r=>bookingRoles.includes(r as typeof bookingRoles[number])))throw fail('FOLIO_ROLE_REQUIRED',403);
 return groupQuote(tx,s,uid(g),ids===undefined?undefined:memberIds(ids));
 });}
export function linkedCheckout(db:Database,s:Scope,op:string,g:string,input:Record<string,unknown>){
 const id=uid(g),ids=memberIds(input.reservationIds),quote=input.quoteVersion;
 if(typeof quote!=='string'||quote.length!==64)throw fail('INVALID_QUOTE',422);
 const raw=input.refunds??[];if(!Array.isArray(raw)||raw.length>60)throw fail('INVALID_REFUNDS',422);
 const refunds=raw.map(v=>{if(!v||typeof v!=='object'||Array.isArray(v))throw fail('INVALID_REFUNDS',422);const r=v as Record<string,unknown>;if(r.category!==undefined&&!['room_payment','stay_deposit'].includes(r.category as string))throw fail('INVALID_REFUNDS',422);return {...(r.category===undefined?{}:{category:r.category as 'room_payment'|'stay_deposit'}),reservationId:uid(r.reservationId),originalId:uid(r.originalId),cents:cents(r.cents),method:parsePaymentMethod(s,r.method)};}).sort((a,b)=>a.reservationId.localeCompare(b.reservationId)||a.originalId.localeCompare(b.originalId));
 if(new Set(refunds.map(r=>r.originalId)).size!==refunds.length||refunds.some(r=>!ids.includes(r.reservationId)))throw fail('INVALID_REFUNDS',422);
 const rawFees=input.earlyCheckoutFees??[];if(!Array.isArray(rawFees)||rawFees.length>30)throw fail('INVALID_EARLY_FEE',422);const fees=rawFees.map(v=>{if(!v||typeof v!=='object'||Array.isArray(v))throw fail('INVALID_EARLY_FEE',422);const f=v as Record<string,unknown>;if(typeof f.cents!=='number'||!Number.isSafeInteger(f.cents)||f.cents<0)throw fail('INVALID_EARLY_FEE',422);return {reservationId:uid(f.reservationId),cents:checkoutOptions({earlyCheckoutFeeCents:f.cents}).fee!};}).sort((a,b)=>a.reservationId.localeCompare(b.reservationId));if(new Set(fees.map(f=>f.reservationId)).size!==fees.length||fees.some(f=>!ids.includes(f.reservationId)))throw fail('INVALID_EARLY_FEE',422);
 return runPropertyCommand(db,s,{name:'linked.checkout',roles:bookingRoles,async execute(tx){
  await assertGroup(tx,s,id);
  await day(tx,s,'FOR SHARE');
  const ms=await members(tx,s,id);
  // Inventory and single-room writers acquire type gates before reservation
  // row locks. Do not take quote row locks before these gates.
  for(const t of [...new Set(ms.filter(m=>ids.includes(m.reservationId)).map(m=>m.typeId as string))].sort())await lockRoomType(tx,s,t,true);
  const before=await groupQuote(tx,s,id,ids,'FOR UPDATE');if(before.quoteVersion!==quote)throw fail('STALE_CHECKOUT_QUOTE');
  for(const q of before.quotes)if(q.missingNights)throw fail('CHECKOUT_RECONCILIATION_REQUIRED');
  await tx.query("SELECT set_config('pms.settlement_write_version','0011',true)");
  for(const r of ids){const q=await getQuote(tx,s,r,before.businessDay);await checkoutInTransaction(tx,s,r,q.quoteVersion,{fee:fees.find(f=>f.reservationId===r)?.cents,refunds:refunds.filter(f=>f.reservationId===r).map(f=>({category:f.category??'stay_deposit',originalId:f.originalId,cents:f.cents,method:f.method})),operationId:op,command:'linked.checkout'});}
  return {receipt:{id,checkedOutCount:ids.length,balanceCents:0,heldCents:0},event:{topic:'linked.checked_out',subjectId:id}};
 }},op,{id,members:JSON.stringify(ids),quote,refunds:JSON.stringify(refunds),...(fees.length?{earlyFees:JSON.stringify(fees)}:{})});
}
