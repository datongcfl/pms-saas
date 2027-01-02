import {calendarInventory} from '../src/calendar-inventory';
import {yuan} from '../src/c09-math';
import {hotelMinute} from '../src/b01-time';
import type {B03Role,B03Fault,B03Cleaning} from '../src/b03-room-services';
import type {IdentityView} from '../src/identity-client';

type Item={id:string;display_name:string};
export type Room={id:string;floor_id:string;room_type_id:string;room_no:string;revision:number;
  enabled:boolean;maintenance_locked:boolean;status:string;overduePhysicalHold:boolean};
export type Order={id:string;assigned_room_id:string|null;held_room_id:string|null;room_type_id:string;
  revision:number;begin_at:string;end_at:string;blocked_until?:string|null;status:string;kind:string;
  room_locked:boolean;channel:string;channel_order_no:string|null;linked_group_id?:string|null;hourly_grace_minutes?:number};
export type Board={tenantId:string;propertyId:string;role:B03Role;businessDay:string;days:number;begin:string;
  floors:Item[];roomTypes:Item[];rooms:Room[];cleaningOrders:B03Cleaning[];faults:B03Fault[];
  reservations?:Order[];canConfirmClean:boolean;version:string;
  rates?:{room_type_id:string;stay_date:string;cents:number}[];
  blocks:{roomId:string;begin:string;end:string;kind:string;reservationId?:string}[];
  b01?:true;b02?:true;b03?:true;b04?:true;b05?:true;b06?:true;b07?:true;
  paymentMethodsV2?:true;invoiceNotes?:true;s01?:true;s02?:true;s03?:true;s04?:true;s05?:true};
export type Balance={kind:string;status:'checked_in'|'checked_out';reservationId:string;roomId:string|null;roomNo:string|null;channelOrderNo:string|null;
  postedBalanceCents:number|null;plannedBalanceCents:number|null;settlementClosed:boolean;pendingRefundCents:number};
export const balanceNote='已发生差额未减去仍在押的金额。两项差额不相加，实际补退以退房预览为准。';

// A room move or checkout can land between the board and overview reads.
export function stayBalance(order:Order,row:Balance|undefined){
 if(order.status==='checked_in'&&row?.status==='checked_in'&&order.id===row.reservationId&&
    order.assigned_room_id===row.roomId&&order.kind===row.kind)return row;
}

export type Summary={businessDay:string;arrivalsCount:number;departuresCount:number;activeTotal:number;pendingRefundTotal:number;
  unsettledTotal:number;unsettledTruncated:boolean;unsettled:Balance[]};
export const uuid=(s:unknown)=>typeof s==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(s);
const count=(n:number)=>Number.isSafeInteger(n)&&n>=0;
export const textOrNull=(s:unknown)=>s===null||typeof s==='string';

// The home queue and the dedicated list share the refund-first contract.
// An incomplete overview must never present a staff member with a false zero.
export function validBalances(page:Omit<Summary,'unsettledTruncated'>,hasMore:boolean,filter='',q='',cursor?:string){
  if(typeof hasMore!=='boolean')return false;
  const {unsettled:rows,activeTotal,pendingRefundTotal,unsettledTotal}=page;
  if(![page.arrivalsCount,page.departuresCount,activeTotal,pendingRefundTotal,unsettledTotal].every(count)||
     unsettledTotal!==activeTotal+pendingRefundTotal||!Array.isArray(rows)||rows.length>100)return false;
  const ids=new Set<string>();
  let refunds=0;
  for(const row of rows){
    if(!row||!uuid(row.reservationId)||ids.has(row.reservationId.toLowerCase())||!uuid(row.roomId)||
       !textOrNull(row.roomNo)||!textOrNull(row.channelOrderNo)||!['overnight','hourly'].includes(row.kind)||
       (filter&&row.status!==filter)||!Number.isSafeInteger(row.pendingRefundCents))return false;
    ids.add(row.reservationId.toLowerCase());
    if(row.status==='checked_out'){
      if(refunds!==ids.size-1||row.settlementClosed!==true||row.pendingRefundCents<=0||row.postedBalanceCents!==null||row.plannedBalanceCents!==null)return false;
      refunds++;
    }else if(row.status!=='checked_in'||row.settlementClosed!==false||row.pendingRefundCents!==0||
      !Number.isSafeInteger(row.postedBalanceCents)||(row.plannedBalanceCents!==null&&!Number.isSafeInteger(row.plannedBalanceCents)))return false;
  }
  if(refunds>pendingRefundTotal||rows.length-refunds>activeTotal)return false;
  if(hasMore&&rows.length!==100)return false;
  // Totals cover the entire store. A keyword search or later page can be
  // empty even when other orders still need attention.
  if(!q&&!cursor){
    const total=filter==='checked_in'?activeTotal:filter==='checked_out'?pendingRefundTotal:unsettledTotal;
    if(rows.length!==Math.min(100,total)||hasMore!==(total>100))return false;
    if(!filter&&refunds!==Math.min(100,pendingRefundTotal))return false;
  }
  return true;
}

export type Target={mode:'book'|'order'|'service';room?:string;id?:string;date?:string};
export type Open=(target:Target)=>void;
export const day=(s:string)=>hotelMinute(s).slice(0,10);
export const plus=(s:string,n:number)=>new Date(Date.parse(s)+n*86400000).toISOString().slice(0,10);
export const money=(c:number|null|undefined)=>c==null?'—':yuan(c).replace(/\.00$/,'');
export const channels:Record<string,string>={DIRECT:'门店直订',CTRIP:'携程',MEITUAN:'美团',OTA:'其他 OTA',PHONE:'电话预订'};
export const status:Record<string,string>={confirmed:'已预订',checked_in:'在住',checked_out:'已退房',no_show:'未到店',cancelled:'已取消'};
export const dateText=(o:Order)=>o.kind==='hourly'?hotelMinute(o.begin_at).slice(5)+' 至 '+hotelMinute(o.end_at).slice(5):day(o.begin_at).slice(5)+' 至 '+day(o.end_at).slice(5);
const validDate=(d:string)=>/^\d{4}-\d{2}-\d{2}$/.test(d)&&Number.isFinite(Date.parse(d))&&plus(d,0)===d;
export function validate(b:Board,v:IdentityView,n:number){
 if(b.tenantId!==v.selected?.tenant_id||b.propertyId!==v.selected.property_id||b.role!==v.selected.roles[0]||
   b.days!==n||!validDate(b.businessDay)||b.begin!==b.businessDay||!b.version||!Array.isArray(b.cleaningOrders)||!Array.isArray(b.faults)||
   !b.rooms.every(r=>r.id&&typeof r.enabled==='boolean'&&typeof r.maintenance_locked==='boolean'&&
    b.roomTypes.some(t=>t.id===r.room_type_id)&&typeof r.room_no==='string'&&r.room_no&&b.floors.some(f=>f.id===r.floor_id)&&
    typeof r.overduePhysicalHold==='boolean'&&['dirty','occupied','maintenance','available'].includes(r.status)))throw Error();
 const ids=new Set(b.rooms.map(r=>r.id));
 if(ids.size!==b.rooms.length||!b.cleaningOrders.every(c=>ids.has(c.roomId))||
   !b.faults.every(f=>ids.has(f.roomId)&&['blocking','advisory'].includes(f.impact)))throw Error();
 if(b.role!=='housekeeping'){
   calendarInventory(b);
   if(b.reservations!.some(o=>!o.assigned_room_id&&(o.status==='checked_in'||o.room_locked)))throw Error();
   // A missing maintenance block must not turn an unavailable room into a calendar slot.
   for(const r of b.rooms){
     const dirty=b.cleaningOrders.some(c=>c.roomId===r.id);
     const cleaning=b.blocks.some(x=>x.kind==='cleaning'&&x.roomId===r.id);
     const maintenance=!r.enabled||r.maintenance_locked||b.faults.some(f=>f.roomId===r.id&&f.impact==='blocking')||
       b.blocks.some(x=>x.kind==='maintenance'&&x.roomId===r.id&&x.begin<=b.businessDay);
     if(dirty!==cleaning||r.status!=='occupied'&&r.status!==(dirty?'dirty':maintenance?'maintenance':'available'))throw Error();
   }
   if(b.blocks.some(x=>x.kind==='cleaning'&&(x.begin!==b.businessDay||x.end!==plus(b.businessDay,1))||
      (x.kind==='cleaning'||x.kind==='maintenance')&&x.reservationId!==undefined))throw Error();
 }else{
   const end=plus(b.begin,b.days);
   const occupied=new Set<string>();
   if('rates' in b||'reservations' in b||!Array.isArray(b.blocks))throw Error();
   for(const x of b.blocks){
     // An old projection may include yesterday's expired-looking stay instead
     // of its remaining buffer. Do not turn an inconsistent block into 空净.
     if(!ids.has(x.roomId)||Object.keys(x).some(k=>!['roomId','kind','begin','end'].includes(k))||
       !['cleaning','maintenance','reserved','occupied'].includes(x.kind)||!validDate(x.begin)||!validDate(x.end)||
       x.begin>=x.end||x.begin>=end||x.end<=b.begin)throw Error();
     if(x.kind==='occupied'){
       if(x.end!==end||occupied.has(x.roomId))throw Error();
       occupied.add(x.roomId);
     }
   }
   if(b.rooms.some(r=>(r.status==='occupied')!==occupied.has(r.id)||r.overduePhysicalHold&&!occupied.has(r.id)))throw Error();
 }
 return b;
}
// Called for an existing half-open block only. An hourly protection interval
// may continue after midnight, but it never extends the guest's booked stay.
const midnight=(d:string)=>Date.parse(d+'T00:00:00+08:00');
export function orderState(o:Order,d:string){
 if(o.status==='checked_in')return 'stay';
 if(o.kind==='hourly'&&Date.parse(o.end_at)<=midnight(d))return 'buffer';
 return o.assigned_room_id?'arrive':'hold';
}
export function orderLabel(o:Order,d:string){
 const state=orderState(o,d);
 if(state==='stay')return Date.parse(o.end_at)<=midnight(d)?'未退占用':'在住';
 const pending=o.assigned_room_id?'':'待排占位';
 if(state==='buffer'){
   const until=o.blocked_until!;
   return (pending?pending+' · ':'')+'缓冲至 '+(day(until)>d?'24:00':hotelMinute(until).slice(11));
 }
 if(o.kind==='hourly'){
   const start=day(o.begin_at)<d?'00:00':hotelMinute(o.begin_at).slice(11);
   const end=day(o.end_at)>d?'24:00':hotelMinute(o.end_at).slice(11);
   const until=o.blocked_until;
   const buffer=until&&Date.parse(until)>Date.parse(o.end_at)&&day(o.end_at)===d
     ?' · 缓冲至 '+(day(until)>d?'24:00':hotelMinute(until).slice(11)):'';
   return (pending?pending+' · ':'')+'钟点 '+start+'–'+end+buffer;
 }
 return pending||(o.room_locked?'已锁房':'已排房');
}
export function project(b:Board){
 const rooms=new Map(b.rooms.map(r=>[r.id,r]));
 const types=new Map(b.roomTypes.map(t=>[t.id,t.display_name]));
 const orders=b.reservations??[],byId=new Map(orders.map(o=>[o.id,o]));
 const blocks=new Map<string,Board['blocks']>();
 for(const block of b.blocks){
   if(!blocks.has(block.roomId))blocks.set(block.roomId,[]);
   blocks.get(block.roomId)!.push(block);
 }
 const date=b.businessDay;
 const cells=(r:Room,d:string)=>(blocks.get(r.id)??[]).filter(x=>x.begin<=d&&d<x.end);
 const arrival=orders.filter(o=>o.status==='confirmed'&&day(o.begin_at)===date);
 const depart=orders.filter(o=>o.status==='checked_in'&&day(o.end_at)<=date);
 const name=(o:Order)=>o.assigned_room_id?rooms.get(o.assigned_room_id)?.room_no??'房号未知':'待排房';
 const cards=b.rooms.map(r=>{
   const today=cells(r,date);
   const active=today.flatMap(x=>x.reservationId?[byId.get(x.reservationId)!]:[]).filter(Boolean);
   const stay=active.find(o=>o.status==='checked_in');
   const order=stay??active.find(o=>orderState(o,date)!=='buffer')??active[0];
   const task=b.cleaningOrders.find(t=>t.roomId===r.id);
   const fault=b.faults.find(f=>f.roomId===r.id&&f.impact==='blocking')??b.faults.find(f=>f.roomId===r.id);
   const blocked=!r.enabled||r.maintenance_locked||fault?.impact==='blocking'||today.some(x=>x.kind==='maintenance')||r.status==='maintenance';
   const states=new Set<string>();
   if(r.status==='occupied'||today.some(x=>x.kind==='occupied'))states.add('stay');
   if(blocked)states.add('fix');
   if(task||r.status==='dirty'||today.some(x=>x.kind==='cleaning'))states.add('dirty');
   for(const o of active){
     states.add(orderState(o,date));
     if(!o.assigned_room_id)states.add('hold');
   }
   if(!active.length&&today.some(x=>x.kind==='reserved'))states.add('hold');
   if(!states.size)states.add('free');
   const state=states.values().next().value!;
   const rate=b.rates?.find(x=>x.stay_date===date&&x.room_type_id===r.room_type_id)?.cents;
   return {r,state,states,active,order,task,fault,blocked,rate,type:types.get(r.room_type_id)};
 });
 return {cards,rooms,orders,byId,cells,arrival,depart,name,types};
}
export type Model=ReturnType<typeof project>;
export const labels:Record<string,string>={all:'全部',free:'空净',stay:'在住',arrive:'已排预订',hold:'待排占位',buffer:'钟点缓冲',dirty:'待扫',fix:'停用 / 维修'};
export const openOrder=(o:Order):Target=>({mode:'order',id:o.id,room:o.assigned_room_id??undefined});
