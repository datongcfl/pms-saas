import {bookingIdentity,hourlyWindow,overnightPreview,readHourlyRule} from './b01-pricing.js';
import {bookingQuoteVersion} from '../../contracts/src/booking-quote.js';
import {day as readBusinessDay} from './settlement.js';
import { insertNightlyPrices, quoteStoredRates } from '../../pricing/src/persistence.js';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { uid } from '../../identity/src/types.js';
import { runPropertyCommand } from './command.js';
import { lockRoomNights,lockRoomType,type Store } from './inventory-locks.js';
import type { Database } from './postgres.js';
import { withEmployeeScope,type ApplicationScope } from './scope.js';

export const bookingRoles=['admin','manager','frontdesk'] as const;
type Scope=Parameters<typeof withEmployeeScope>[1];
export class InventoryError extends Error {
  constructor(readonly status:number,readonly code:string) {super(code);}
}
const invalid=()=>new InventoryError(422,'INVALID_INVENTORY_INPUT');
const conflict=()=>new InventoryError(409,'INVENTORY_CONFLICT');
const day=86400000;
const cleanMinutes=30; // C06 foundation buffer; B01 owns duration/rate configuration.

function local(value:unknown,minute:boolean):number {
  const format=minute?/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/:/^\d{4}-\d{2}-\d{2}$/;
  if(typeof value!=='string'||!format.test(value))throw invalid();
  const civil=minute?value:value+'T00:00';
  const n=Date.parse(civil+':00+08:00');
  if(!Number.isFinite(n)||new Date(n+8*3600000).toISOString().slice(0,16)!==civil)throw invalid();
  return n;
}
function period(input:Record<string,unknown>,b01Ready=false) {
  const kind=input.kind;
  if(kind!=='overnight'&&kind!=='hourly')throw invalid();
  const hourly=kind==='hourly';
  const start=local(input.begin,hourly),finish=local(input.end,hourly);
  if(finish<=start||finish-start>(hourly?(b01Ready?Number.MAX_SAFE_INTEGER:day):31*day))throw invalid();
  const begin=new Date(start).toISOString(),end=new Date(finish).toISOString();
  return {kind,begin,end,until:new Date(finish+(hourly&&!b01Ready?cleanMinutes*60000:0)).toISOString()};
}
function channel(value:unknown) {
  if(typeof value!=='string'||! /^[A-Z0-9][A-Z0-9_-]{0,31}$/.test(value))throw invalid();
  return value;
}
function external(value:unknown) {
  if(value===null||value===undefined)return null;
  if(typeof value!=='string'||value.length>128||!value.trim()||/[\x00-\x1f\x7f]/.test(value))throw invalid();
  return value; // Raw opaque channel ID; do not fold whitespace or case.
}
function revision(value:unknown) {
  if(typeof value!=='number'||!Number.isInteger(value)||value<1||value>=2147483647)throw invalid();
  return value;
}
function lockInput(value:unknown, assigned:boolean):boolean {
  if(typeof value!=='boolean'||(value&&!assigned))throw invalid();
  return value;
}
async function enableReservationWrites(tx:PoolClient,stateReady:boolean) {
  if(stateReady) await tx.query("SELECT set_config('pms.reservation_write_version','0008',true)");
}
export async function candidates(tx:PoolClient, scope:Store & {b03Ready?:boolean}, typeId:string, begin:string, until:string,
  roomId:string|null=null, currentReservation:string|null=null,stateReady=false) {
  return (await tx.query<{id:string;room_no:string}>(`SELECT r.id,r.room_no FROM pms_app.rooms r
     WHERE (r.tenant_id,r.property_id,r.room_type_id)=($1,$2,$3) AND r.enabled AND NOT r.maintenance_locked
       AND ($6::uuid IS NULL OR r.id=$6)
       AND NOT EXISTS(SELECT 1 FROM pms_app.reservations v
         WHERE (v.tenant_id,v.property_id,v.held_room_id)=(r.tenant_id,r.property_id,r.id)
         AND ($7::uuid IS NULL OR v.id<>$7) AND ${stateReady ? "pms_app.reservation_blocks(v.status,v.begin_at,v.blocked_until,$4,$5)" : "v.begin_at<$5::timestamptz AND v.blocked_until>$4::timestamptz"})
       AND NOT EXISTS(SELECT 1 FROM pms_app.room_maintenance_periods m
         WHERE (m.tenant_id,m.property_id,m.room_id)=(r.tenant_id,r.property_id,r.id)
         ${scope.b03Ready?'AND m.released_at IS NULL':''} AND m.begin_at<$5::timestamptz AND m.end_at>$4::timestamptz)
     ORDER BY r.room_no,r.id`,[scope.tenantId,scope.propertyId,typeId,begin,until,roomId,currentReservation])).rows;
}

export function book(db:Database,scope:Scope,operationId:string,input:Record<string,unknown>,stateReady=false,pricingReady=false) {
  // Old APIs reject a missing kind with a definite 422. Keep the two request
  // forms disjoint and normalize before claiming the original inventory.book key.
  const requireQuote=Object.hasOwn(input,'quotedKind');
  if(requireQuote&&(Object.hasOwn(input,'kind')||!scope.activeRole))throw invalid();
  const range=period(requireQuote?{...input,kind:input.quotedKind}:input,scope.b01Ready);
  const businessDates={begin:input.begin as string,end:input.end as string};
  if(input.expectedPriceCents!==undefined&&(typeof input.expectedPriceCents!=='number'||!Number.isSafeInteger(input.expectedPriceCents)||input.expectedPriceCents<0))throw invalid();
  const expectedHourlyRuleRevision=input.expectedHourlyRuleRevision===undefined?undefined:revision(input.expectedHourlyRuleRevision);
  if(expectedHourlyRuleRevision!==undefined&&(!scope.b01Ready||range.kind!=='hourly'))throw invalid();
  const quoteVersion=input.quoteVersion;
  if(quoteVersion!==undefined||requireQuote){
    if(!scope.b01Ready||!pricingReady||typeof quoteVersion!=='string'||!/^[a-f0-9]{64}$/.test(quoteVersion)||
       input.expectedPriceCents===undefined||(range.kind==='hourly'&&expectedHourlyRuleRevision===undefined))throw invalid();
  }
  // Preserve the exact operation input for previously completed, unversioned bookings.
  const data={...range,...(quoteVersion===undefined?{}:{quoteVersion}),...(expectedHourlyRuleRevision===undefined?{}:{expectedHourlyRuleRevision}),typeId:uid(input.roomTypeId),roomId:input.roomId==null?null:uid(input.roomId),
    channel:channel(input.channel),channelOrderNo:external(input.channelOrderNo),
    ...(input.expectedPriceCents===undefined?{}:{expectedPriceCents:input.expectedPriceCents as number}),
    ...(stateReady && input.roomLocked !== undefined ? {roomLocked: lockInput(input.roomLocked,input.roomId != null)} : {})};
  if (!stateReady && input.roomLocked !== undefined) throw invalid();
  return runPropertyCommand(db,scope,{name:'inventory.book',roles:bookingRoles,async execute(tx) {
    // Replay has already returned. Lock the store day before inventory, and
    // compare the validated Beijing input instead of the UTC timestamp.
    if(quoteVersion!==undefined){
      const currentDay=await readBusinessDay(tx,scope,'FOR SHARE');
      if(businessDates.begin.slice(0,10)<currentDay)throw new InventoryError(409,'STALE_BUSINESS_DAY');
    }
    await lockRoomType(tx,scope,data.typeId);
    const rule=scope.b01Ready&&data.kind==='hourly'?await readHourlyRule(tx,scope,data.typeId):null;
    const window=rule?hourlyWindow(input.begin,rule):null;
    if(window&&(window.end!==data.end||(expectedHourlyRuleRevision!==undefined&&rule?.revision!==expectedHourlyRuleRevision)))throw new InventoryError(409,'HOURLY_RULE_VERSION_CONFLICT');
    const until=window?.blockedUntil??data.until;
    await lockRoomNights(tx,scope,data.typeId,data.begin,until);
    const [free]=await candidates(tx,scope,data.typeId,data.begin,until,data.roomId,null,stateReady);
    if(!free)throw conflict();
    const id=randomUUID();
    const priced=pricingReady && data.kind==='overnight'
      ? await quoteStoredRates(tx,{tenantId:scope.tenantId,propertyId:scope.propertyId,
          roomTypeId:data.typeId,...businessDates}) : null;
    if(data.expectedPriceCents!==undefined&&(priced?.totalCents??rule?.cents)!==data.expectedPriceCents)throw new InventoryError(409,'RATE_VERSION_CONFLICT');
    if(quoteVersion!==undefined){
      const identity=bookingIdentity(scope,input,data.typeId);
      // Compare the very snapshot that will be inserted. Both type and night
      // locks remain held through the reservation, immutable prices and receipt.
      const current=priced?await bookingQuoteVersion({...identity,kind:'overnight',...businessDates,
        blockedUntil:until,nights:priced.nights,totalCents:priced.totalCents}):
        rule&&window?await bookingQuoteVersion({...identity,kind:'hourly',...window,rule,totalCents:rule.cents}):null;
      if(current!==quoteVersion)throw new InventoryError(409,rule?'HOURLY_RULE_VERSION_CONFLICT':'RATE_VERSION_CONFLICT');
    }
    if(priced) await tx.query("SELECT set_config('pms.pricing_write_version','0009',true)");
    await enableReservationWrites(tx,stateReady);
    await tx.query(`INSERT INTO pms_app.reservations
      (tenant_id,property_id,id,room_type_id,held_room_id,assigned_room_id,begin_at,end_at,blocked_until,kind,channel,channel_order_no${stateReady ? ",room_locked" : ""}${rule?",hourly_base_minutes,hourly_buffer_minutes,hourly_grace_minutes,hourly_base_cents":""})
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12${stateReady ? ",$13" : ""}${rule?",$14,$15,$16,$17":""})`,
    [scope.tenantId,scope.propertyId,id,data.typeId,free.id,data.roomId,data.begin,data.end,until,
      data.kind,data.channel,data.channelOrderNo,...(stateReady?[data.roomLocked??false]:[]),...(rule?[rule.baseMinutes,rule.bufferMinutes,rule.graceMinutes,rule.cents]:[])]);
    if(priced) await insertNightlyPrices(tx,id,priced);
    return {receipt:{id,revision:1,assignedRoomId:data.roomId,...(priced||rule?{priceTotalCents:priced?.totalCents??rule!.cents}:{}),...(window?{blockedUntil:window.blockedUntil,overstayAt:window.overstayAt}:{})},event:{topic:'inventory.changed',subjectId:id}};
  }},operationId,data);
}
type ReservationKey={room_type_id:string;begin_at:Date;blocked_until:Date};
export function assign(db:Database,scope:Scope|ApplicationScope,operationId:string,order:string,input:Record<string,unknown>,stateReady=false,
 delegation?:{complete:(tx:PoolClient,receipt:{id:string;revision:number;assignedRoomId:string})=>Promise<void>}) {
  const data={id:uid(order),roomId:uid(input.roomId),revision:revision(input.revision),
    ...(stateReady && input.roomLocked !== undefined ? {roomLocked: lockInput(input.roomLocked,true)} : {})};
  if(!stateReady && input.roomLocked !== undefined)throw invalid();
  return runPropertyCommand(db,scope,{name:'inventory.assign',roles:bookingRoles,async execute(tx) {
    const key=[scope.tenantId,scope.propertyId,data.id];
    const {rows:[old]}=await tx.query<ReservationKey>(`SELECT room_type_id,begin_at,blocked_until FROM pms_app.reservations
      WHERE (tenant_id,property_id,id)=($1,$2,$3)`,key);
    if(!old)throw conflict();
    const begin=old.begin_at.toISOString(),until=old.blocked_until.toISOString();
    await lockRoomType(tx,scope,old.room_type_id);
    await lockRoomNights(tx,scope,old.room_type_id,begin,until);
    const [free]=await candidates(tx,scope,old.room_type_id,begin,until,data.roomId,data.id,stateReady);
    if(!free)throw conflict();
    await enableReservationWrites(tx,stateReady);
    const {rows:[updated]}=await tx.query<{revision:number}>(`UPDATE pms_app.reservations
      SET held_room_id=$4,assigned_room_id=$4,revision=revision+1 ${stateReady ? ",room_locked=COALESCE($6,room_locked)" : ""}
      WHERE (tenant_id,property_id,id,revision)=($1,$2,$3,$5) ${stateReady ? "AND status='confirmed' AND (NOT room_locked OR assigned_room_id=$4)" : ""} RETURNING revision`,
    [...key,data.roomId,data.revision,...(stateReady?[data.roomLocked??null]:[])]);
    if(!updated)throw conflict();
    const receipt={id:data.id,revision:updated.revision as number,assignedRoomId:data.roomId};
    await delegation?.complete(tx,receipt);
    return {receipt,
      event:{topic:'inventory.changed',subjectId:data.id}};
  }},operationId,data);
}
export function addMaintenance(db:Database,scope:Scope,operationId:string,input:Record<string,unknown>,stateReady=false) {
  const begin=local(input.begin,true),end=local(input.end,true);
  if(end<=begin||end-begin>31*day)throw invalid();
  const data={roomId:uid(input.roomId),begin:new Date(begin).toISOString(),end:new Date(end).toISOString()};
  return runPropertyCommand(db,scope,{name:'inventory.maintenance',roles:scope.b03Ready?['admin','manager']:['admin'],async execute(tx) {
    const key=[scope.tenantId,scope.propertyId,data.roomId];
    const {rows:[room]}=await tx.query<{room_type_id:string}>(`SELECT room_type_id FROM pms_app.rooms
      WHERE (tenant_id,property_id,id)=($1,$2,$3)`,key);
    if(!room)throw conflict();
    await lockRoomType(tx,scope,room.room_type_id);
    await lockRoomNights(tx,scope,room.room_type_id,data.begin,data.end);
    const [free]=await candidates(tx,scope,room.room_type_id,data.begin,data.end,data.roomId,null,stateReady);
    if(!free)throw conflict();
    const id=randomUUID();
    await enableReservationWrites(tx,stateReady);
    await tx.query(`INSERT INTO pms_app.room_maintenance_periods
      (tenant_id,property_id,room_id,id,begin_at,end_at) VALUES($1,$2,$3,$4,$5,$6)`,[...key,id,data.begin,data.end]);
    return {receipt:{id},event:{topic:'inventory.changed',subjectId:data.roomId}};
  }},operationId,data);
}

const select=(stateReady:boolean,businessReady=false)=>`SELECT id,room_type_id,assigned_room_id,kind,begin_at,end_at,channel,channel_order_no,revision${businessReady?',(SELECT group_id FROM pms_app.linked_group_members g WHERE (g.tenant_id,g.property_id,g.reservation_id)=(reservations.tenant_id,reservations.property_id,reservations.id)) AS linked_group_id,deposit_waived AS "depositWaived",deposit_waived_by AS "depositWaivedBy"':''}${stateReady ? ",status,room_locked" : ""}
 FROM pms_app.reservations`;
export function reservations(db:Database,scope:Scope,id?:string, cursor?:string,stateReady=false,businessReady=false) {
  return withEmployeeScope(db,scope,async (tx,roles)=>{
    if(!roles.some(role=>bookingRoles.some(allowed=>allowed===role)))throw new InventoryError(403,'INVENTORY_ROLE_REQUIRED');
    if(id) {
      const {rows:[row]}=await tx.query(select(stateReady,businessReady)+' WHERE id=$1',[uid(id)]);
      if(!row)throw new InventoryError(404,'RESERVATION_NOT_AVAILABLE');
      return row;
    }
    const page=(await tx.query(select(stateReady,businessReady)+' WHERE ($1::uuid IS NULL OR id>$1) ORDER BY id LIMIT 51',[cursor?uid(cursor):null])).rows;
    const rows=page.slice(0,50);
    return {reservations:rows,nextCursor:page.length>50?rows[49].id:null};
  });
}
export function availability(db:Database,scope:Scope,input:Record<string,unknown>,stateReady=false) {
  const range=period(input,scope.b01Ready),typeId=uid(input.roomTypeId);
  const checkQuote=input.checkQuote==='1';
  return withEmployeeScope(db,scope,async(tx,roles)=>{
    if(!roles.some(role=>bookingRoles.some(allowed=>allowed===role)))throw new InventoryError(403,'INVENTORY_ROLE_REQUIRED');
    const rule=scope.b01Ready&&range.kind==='hourly'?await readHourlyRule(tx,scope,typeId):null;
    const window=rule?hourlyWindow(input.begin,rule):null;
    if(window&&window.end!==range.end)throw new InventoryError(409,'HOURLY_RULE_VERSION_CONFLICT');
    const blockedUntil=window?.blockedUntil??range.until;
    const rooms=await candidates(tx,scope,typeId,range.begin,blockedUntil,null,null,stateReady);
    const identity=bookingIdentity(scope,input,typeId);
    const times=range.kind==='overnight'?{begin:input.begin,end:input.end}:window??range;
    const result={...identity,kind:range.kind,...times,blockedUntil,available:rooms.length,rooms};
    if(!checkQuote)return result;
    if(!scope.b01Ready)throw invalid();
    if(rule&&window){
      const quoteVersion=await bookingQuoteVersion({...identity,kind:'hourly',...window,rule,totalCents:rule.cents});
      return {...result,quoteVersion,ruleRevision:rule.revision};
    }
    const {quoteVersion}=await overnightPreview(tx,scope,{...input,weekdays:undefined},typeId);
    return {...result,quoteVersion};
  },checkQuote);
}

