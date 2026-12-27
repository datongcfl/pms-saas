import {calendarInventory} from '../src/calendar-inventory';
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
export type Balance={reservationId:string;roomId:string|null;roomNo:string|null;channelOrderNo:string|null;
  postedBalanceCents:number|null;plannedBalanceCents:number|null;settlementClosed:boolean;pendingRefundCents:number};
export type Summary={businessDay:string;arrivalsCount:number;departuresCount:number;activeTotal:number;pendingRefundTotal:number;
  unsettledTotal:number;unsettledTruncated:boolean;unsettled:Balance[]};
export type Target={mode:'book'|'order'|'service';room?:string;id?:string;date?:string};
export type Open=(target:Target)=>void;
export const day=(s:string)=>hotelMinute(s).slice(0,10);
export const plus=(s:string,n:number)=>new Date(Date.parse(s)+n*86400000).toISOString().slice(0,10);
export const money=(c:number|null|undefined)=>c==null?'—':'¥'+(c/100).toFixed(2).replace(/\.00$/,'');
export const channels:Record<string,string>={DIRECT:'门店直订',CTRIP:'携程',MEITUAN:'美团',OTA:'其他 OTA',PHONE:'电话预订'};
export const status:Record<string,string>={confirmed:'已预订',checked_in:'在住',checked_out:'已退房',no_show:'未到店',cancelled:'已取消'};
export const dateText=(o:Order)=>o.kind==='hourly'?hotelMinute(o.begin_at).slice(5)+' 至 '+hotelMinute(o.end_at).slice(5):day(o.begin_at).slice(5)+' 至 '+day(o.end_at).slice(5);
export function validate(b:Board,v:IdentityView,n:number){
 if(b.tenantId!==v.selected?.tenant_id||b.propertyId!==v.selected.property_id||b.role!==v.selected.roles[0]||
   b.days!==n||b.begin!==b.businessDay||!b.version||!Array.isArray(b.cleaningOrders)||!Array.isArray(b.faults)||
   !b.rooms.every(r=>typeof r.room_no==='string'&&r.room_no&&b.floors.some(f=>f.id===r.floor_id)&&
    typeof r.overduePhysicalHold==='boolean'&&['dirty','occupied','maintenance','available'].includes(r.status)))throw Error();
 if(b.role!=='housekeeping')calendarInventory(b);
 else if(b.rates||b.reservations)throw Error();
 return b;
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
 const arrival=orders.filter(o=>o.status==='confirmed'&&day(o.begin_at)<=date);
 const depart=orders.filter(o=>o.status==='checked_in'&&day(o.end_at)<=date);
 const name=(o:Order)=>o.assigned_room_id?rooms.get(o.assigned_room_id)?.room_no??'房号未知':'待排房';
 const cards=b.rooms.map(r=>{
   const today=cells(r,date);
   const active=today.flatMap(x=>x.reservationId?[byId.get(x.reservationId)!]:[]).filter(Boolean);
   const stay=active.find(o=>o.status==='checked_in');
   const order=stay??active[0];
   const task=b.cleaningOrders.find(t=>t.roomId===r.id);
   const fault=b.faults.find(f=>f.roomId===r.id);
   const blocked=!r.enabled||r.maintenance_locked||b.faults.some(f=>f.roomId===r.id&&f.impact==='blocking')||today.some(x=>x.kind==='maintenance')||r.status==='maintenance';
   const state=r.status==='occupied'?'stay':blocked?'fix':task||r.status==='dirty'?'dirty':
     order?order.assigned_room_id?'arrive':'hold':today.some(x=>x.kind==='reserved')?'hold':'free';
   const rate=b.rates?.find(x=>x.stay_date===date&&x.room_type_id===r.room_type_id)?.cents;
   return {r,state,active,order,task,fault,blocked,rate,type:types.get(r.room_type_id)};
 });
 return {cards,rooms,orders,byId,cells,arrival,depart,name,types};
}
export type Model=ReturnType<typeof project>;
export const labels:Record<string,string>={all:'全部',free:'空净',stay:'在住',arrive:'预抵',hold:'占位',dirty:'待扫',fix:'停用 / 维修'};
export const openOrder=(o:Order):Target=>({mode:'order',id:o.id,room:o.assigned_room_id??undefined});
