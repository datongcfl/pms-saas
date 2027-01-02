import {createHash} from 'node:crypto';
import type {PoolClient} from 'pg';
import type {Database} from './postgres.js';
import {withEmployeeScope} from './scope.js';
import {InventoryError} from './inventory.js';
import {type Role} from '../../identity/src/types.js';

type Scope=Parameters<typeof withEmployeeScope>[1];
const invalid=()=>new InventoryError(422,'INVALID_WORKBENCH_RANGE');
const stamp=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
function cents(value:unknown):number {const n=Number(value);if(!Number.isSafeInteger(n))throw new InventoryError(503,'AMOUNT_OUT_OF_RANGE');return n;}
function range(begin:unknown,days:unknown,businessDay:string){
 const from=begin===undefined?businessDay:begin;
 if(typeof from!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(from)||!Number.isFinite(Date.parse(from))||new Date(from).toISOString().slice(0,10)!==from)throw invalid();
 const count=days===undefined?1:Number(days);if(![1,7,30].includes(count)||typeof days==='object')throw invalid();
 const end=new Date(Date.parse(from+'T00:00Z')+count*86400000).toISOString().slice(0,10);
 return {begin:from,days:count,end};
}
// Calendar cells use Beijing civil days and half-open end dates. Timed blocks
// cover every day they intersect, without a UTC/date lexical comparison.
function civil(value:unknown,end=false):string{
 if(typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value))return value;
 const time=new Date(value as string).getTime()+8*3600000;
 if(!Number.isFinite(time))throw new InventoryError(503,'WORKBENCH_DATA_INVALID');
 return new Date(time+(end&&time%86400000!==0?86400000:0)).toISOString().slice(0,10);
}
function blocksCivil<T extends {begin:unknown;end:unknown}>(blocks:T[]){return blocks.map(v=>({...v,begin:civil(v.begin),end:civil(v.end,true)}));}
type AnonymousBlock={roomId:string;kind:string;begin:string;end:string};
const nextDay=(date:string)=>new Date(Date.parse(date+'T00:00:00Z')+86400000).toISOString().slice(0,10);
// Match before rounding to Beijing days. A different booking for the same
// room tomorrow must not prolong today's anonymous reservation.
const blockKey=(v:AnonymousBlock)=>v.roomId+'/'+v.begin+'/'+v.end;
async function housekeepingBlocks(tx:PoolClient,raw:AnonymousBlock[],r:ReturnType<typeof range>,businessDay:string){
 const output:AnonymousBlock[]=[];
 const includesToday=r.begin<=businessDay&&businessDay<r.end;
 let pending:{key:string;block:AnonymousBlock}[]=[];
 for(const v of raw){
   if(v.kind==='cleaning'&&!includesToday)continue;
   const block={roomId:v.roomId,kind:v.kind,
     begin:v.kind==='cleaning'?businessDay:civil(v.begin),
     end:v.kind==='cleaning'?nextDay(businessDay):civil(v.end,true)};
   output.push(block);
   if(v.kind!=='reserved')continue;
   // C09 filters on blocked_until but returns end_at. Inclusion already
   // proves overlap with the first day when only a buffer remains.
   if(block.end<=r.begin)block.end=nextDay(r.begin);
   if(block.end<r.end)pending.push({key:blockKey(v),block});
 }
 // Only the same scoped projection may answer whether protection extends
 // further. Batch distinct boundaries in this repeatable-read snapshot and
 // reuse each date at most once, even for multi-day buffers. No extra read
 // for the one-day housekeeping screen.
 // Each probe invokes the full, authorized room projection. Keep a single
 // statement bounded to one week of dates. Reuse the same transaction and
 // abort the whole read on any failure rather than returning partial blocks.
 const probeBatch=7;
 const byDay=new Map<string,Set<string>>();
 while(pending.length){
   const dates=[...new Set(pending.map(x=>x.block.end))].filter(d=>!byDay.has(d));
   for(let offset=0;offset<dates.length;offset+=probeBatch){
     const {rows}=await tx.query<{day:string;blocks:AnonymousBlock[]}>(`SELECT to_char(d,'YYYY-MM-DD') AS day,
       pms_app.c09_housekeeping_board(d,1)->'blocks' AS blocks FROM unnest($1::date[]) AS probe(d)`,[dates.slice(offset,offset+probeBatch)]);
     for(const row of rows)byDay.set(row.day,new Set(row.blocks.filter(x=>x.kind==='reserved').map(blockKey)));
   }
   pending=pending.filter(({key,block})=>{
     if(!byDay.get(block.end)!.has(key))return false;
     block.end=nextDay(block.end);
     return block.end<r.end;
   });
 }
 return output;
}
async function currentDay(tx:PoolClient){const {rows:[d]}=await tx.query("SELECT to_char(business_day,'YYYY-MM-DD') value FROM pms_app.business_days");if(!d)throw new InventoryError(409,'BUSINESS_DAY_UNSET');return d.value as string;}
function role(input:unknown,roles:readonly string[]):Role{
 const selected=input===undefined?(['frontdesk','manager','admin','housekeeping'].find(r=>roles.includes(r))):input;
 if(typeof selected!=='string'||!roles.includes(selected))throw new InventoryError(403,'STORE_ROLE_REQUIRED');return selected as Role;
}
export function workbench(db:Database,s:Scope,input:Record<string,unknown>,changesOnly=false){return withEmployeeScope(db,s,async(tx,roles)=>{
 const active=role(input.role,roles);
 const fallback=active==='housekeeping'?null:await currentDay(tx);
 let projected:Record<string,unknown>|undefined;
 if(active==='housekeeping'){const validated=range(input.begin??'2000-01-01',input.days,'2000-01-01');projected=(await tx.query('SELECT pms_app.c09_housekeeping_board($1::date,$2::int) data',[input.begin??null,validated.days])).rows[0].data;}
 const businessDay=fallback??projected!.businessDay as string,r=range(input.begin,input.days,businessDay);
 const includesToday=r.begin<=businessDay&&businessDay<r.end;
 const cleaningEnd=nextDay(businessDay);
 const {rows:[property]}=await tx.query('SELECT id,display_name FROM pms_app.properties');
 const {rows:floors}=await tx.query('SELECT id,code,display_name FROM pms_app.floors ORDER BY code,id');
 const {rows:roomTypes}=await tx.query('SELECT id,code,display_name FROM pms_app.room_types ORDER BY code,id');
 const {rows:[permission]}=await tx.query('SELECT pms_app.can_confirm_clean($1,$2) allowed',[s.tenantId,s.propertyId]);
 if(active==='housekeeping'){
  projected!.blocks=await housekeepingBlocks(tx,projected!.blocks as AnonymousBlock[],r,businessDay);
  const data={...(s.b07Ready?{b07:true}:{}),...(s.b03Ready?{b03:true}:{}),...(s.b02Ready?{b02:true}:{}),tenantId:s.tenantId,propertyId:s.propertyId,businessDay,begin:r.begin,days:r.days,role:active,canConfirmClean:permission.allowed===true,property,floors,roomTypes,...projected};
  const version=stamp(data);return changesOnly?{version}:{...data,version};
 }
 const {rows:rooms}=await tx.query(`SELECT id,room_no,floor_id,room_type_id,enabled,maintenance_locked,revision
   ${s.b03Ready?`, EXISTS(SELECT 1 FROM pms_app.room_maintenance_periods m WHERE (m.tenant_id,m.property_id,m.room_id)=(room.tenant_id,room.property_id,room.id)
     AND m.released_at IS NULL AND m.begin_at<($3::date+1)::timestamp AT TIME ZONE 'Asia/Shanghai' AND m.end_at>$3::date::timestamp AT TIME ZONE 'Asia/Shanghai') AS current_maintenance`:''}
   FROM pms_app.rooms room WHERE room.tenant_id=$1 AND room.property_id=$2 ORDER BY room_no,id`,s.b03Ready?[s.tenantId,s.propertyId,businessDay]:[s.tenantId,s.propertyId]);
 // Index-supported active interval predicate never loads terminal history onto the board.
 const {rows:reservations}=await tx.query(`SELECT r.id,r.room_type_id,r.held_room_id,r.assigned_room_id,r.kind,r.begin_at,r.end_at,r.status,r.channel,r.channel_order_no,r.revision,r.room_locked${s.b01Ready?',r.blocked_until,r.hourly_base_minutes,r.hourly_grace_minutes,r.hourly_buffer_minutes':''},r.deposit_waived AS "depositWaived",r.deposit_waived_by AS "depositWaivedBy",g.group_id AS linked_group_id FROM pms_app.reservations r LEFT JOIN pms_app.linked_group_members g ON (g.tenant_id,g.property_id,g.reservation_id)=(r.tenant_id,r.property_id,r.id) WHERE r.tenant_id=$1 AND r.property_id=$2 AND r.status IN ('confirmed','checked_in') AND pms_app.reservation_blocks(r.status,r.begin_at,r.blocked_until,$3::date::timestamp AT TIME ZONE 'Asia/Shanghai',$4::date::timestamp AT TIME ZONE 'Asia/Shanghai') ORDER BY r.begin_at,r.id`,[s.tenantId,s.propertyId,r.begin,r.end]);
 const {rows:maintenance}=await tx.query(`SELECT ${s.b03Ready?'id,':''}room_id AS "roomId",begin_at AS begin,end_at AS end,'maintenance' AS kind FROM pms_app.room_maintenance_periods WHERE ${s.b03Ready?'released_at IS NULL AND ':''}begin_at<$2::date::timestamp AT TIME ZONE 'Asia/Shanghai' AND end_at>$1::date::timestamp AT TIME ZONE 'Asia/Shanghai' ORDER BY room_id,begin_at`,[r.begin,r.end]);
 const {rows:cleaningOrders}=await tx.query(`SELECT ${s.b02Ready?'c.id':'c.reservation_id'} AS id,c.room_id AS "roomId",r.room_no AS "roomNo"${s.b03Ready?',c.assigned_to AS "assignedTo",CASE WHEN c.assigned_to IS NOT NULL THEN \'员工·\'||right(c.assigned_to::text,8) END AS "assignedLabel"':''} FROM pms_app.cleaning_orders c JOIN pms_app.rooms r ON (r.tenant_id,r.property_id,r.id)=(c.tenant_id,c.property_id,c.room_id) WHERE c.completed_at IS NULL ORDER BY r.room_no,c.reservation_id`);
 const faults=s.b03Ready?(await tx.query(`SELECT id,room_id AS "roomId",impact,status,summary FROM pms_app.room_faults WHERE status='open' ORDER BY room_id,reported_at,id`)).rows:[];
 const {rows:rates}=await tx.query(`SELECT room_type_id,to_char(stay_date,'YYYY-MM-DD') stay_date,cents::text,revision FROM pms_app.room_type_daily_rates WHERE tenant_id=$1 AND property_id=$2 AND stay_date>=$3 AND stay_date<$4 ORDER BY stay_date,room_type_id`,[s.tenantId,s.propertyId,r.begin,r.end]);
 // A bounded aggregate makes receipts/payments trigger an account refresh without sending ledger rows.
 const ledger=reservations.length?(await tx.query('SELECT count(*)::text AS count,max(created_at)::text AS latest FROM pms_app.folio_entries WHERE tenant_id=$1 AND property_id=$2 AND reservation_id=ANY($3::uuid[])',[s.tenantId,s.propertyId,reservations.map(v=>v.id)])).rows[0]:{count:'0',latest:null};
 // Include settled rooms: a credit posted to a historical order also refreshes its open drawer.
 // The scope + descending revision index reads at most one row, not all historical entries.
 const miscRevision=s.b04Ready?(await tx.query(
   'SELECT revision::text FROM pms_app.misc_entries WHERE tenant_id=$1 AND property_id=$2 ORDER BY revision DESC LIMIT 1',
   [s.tenantId,s.propertyId])).rows[0]?.revision??null:null;
 const priceRevision=s.b01Ready&&reservations.length?(await tx.query('SELECT COALESCE(max(sequence),0)::text AS revision FROM pms_app.price_adjustments WHERE tenant_id=$1 AND property_id=$2 AND reservation_id=ANY($3::uuid[])',[s.tenantId,s.propertyId,reservations.map(v=>v.id)])).rows[0]?.revision:null;
 const blocks=[...maintenance,...reservations.map(v=>({roomId:v.held_room_id,begin:v.begin_at,end:v.status==='checked_in'?r.end:(s.b01Ready&&v.kind==='hourly'?v.blocked_until:v.end_at),kind:v.status==='checked_in'?'occupied':'reserved',reservationId:v.id})),...(includesToday?cleaningOrders.map(c=>({roomId:c.roomId,begin:businessDay,end:cleaningEnd,kind:'cleaning'})):[])];
 const enriched=rooms.map(({current_maintenance,...room})=>{const occupied=reservations.find(v=>v.held_room_id===room.id&&v.status==='checked_in');return {...room,status:occupied?'occupied':cleaningOrders.some(c=>c.roomId===room.id)?'dirty':(!room.enabled||room.maintenance_locked||faults.some(f=>f.roomId===room.id&&f.impact==='blocking')||(s.b03Ready?current_maintenance:maintenance.some(m=>m.roomId===room.id&&civil(m.begin)<=businessDay&&businessDay<civil(m.end,true))))?'maintenance':'available',overduePhysicalHold:occupied?new Date(occupied.end_at).getTime()<=Date.parse(businessDay+'T00:00:00+08:00'):false};});
 const data={...(s.recoveryReady?{s05:true}:{}),...(s.aiReady?{s04:true}:{}),...(s.integrationReady?{s03:true}:{}),...(s.supportReady?{s02:true}:{}),...(s.subscriptionReady?{s01:true}:{}),...(s.invoiceReady?{invoiceNotes:true}:{}),...(s.paymentChannelsReady?{paymentMethodsV2:true}:{}),...(s.b07Ready?{b07:true}:{}),...(s.b06Ready?{b06:true}:{}),...(s.b05Ready?{b05:true}:{}),...(s.b04Ready?{b04:true}:{}),...(s.b03Ready?{b03:true}:{}),...(s.b02Ready?{b02:true}:{}),...(s.b01Ready?{b01:true}:{}),tenantId:s.tenantId,propertyId:s.propertyId,businessDay,begin:r.begin,days:r.days,role:active,canConfirmClean:permission.allowed===true,property,floors,roomTypes,rooms:enriched,reservations,cleaningOrders,...(s.b03Ready?{faults,maintenancePeriods:maintenance.map(({id,roomId,begin,end})=>({id,roomId,begin,end}))}:{}),rates:rates.map(v=>({...v,cents:cents(v.cents)})),blocks:blocksCivil(blocks)};
 const version=stamp(s.b04Ready?[data,ledger,priceRevision,miscRevision]:s.b01Ready?[data,ledger,priceRevision]:[data,ledger]);return changesOnly?{version}:{...data,version};
},true);}
export function history(db:Database,s:Scope,cursor?:string){return withEmployeeScope(db,s,async(tx,roles)=>{
 if(!roles.some(r=>['admin','manager','frontdesk'].includes(r)))throw new InventoryError(403,'STORE_ROLE_REQUIRED');
 const page=(await tx.query('SELECT pms_app.c09_history_page($1::uuid) row',[cursor??null])).rows.map(v=>v.row as Record<string,unknown>);
 return {reservations:page.slice(0,50),nextCursor:page.length>50?page[49].id:null};
});}
export function storeSummary(db:Database,s:Scope){return withEmployeeScope(db,s,async(tx,roles)=>{
 if(!roles.includes('admin'))throw new InventoryError(403,'STORE_ADMIN_REQUIRED');
 const {rows:[day]}=await tx.query<{value:string}>("SELECT to_char(business_day,'YYYY-MM-DD') value FROM pms_app.business_days");
 const businessDay=day?.value??null;
 const {rows:[row]}=await tx.query(`SELECT (SELECT count(*)::int FROM pms_app.rooms) AS "roomCount",(SELECT count(*)::int FROM pms_app.reservations WHERE status='checked_in') occupied,(SELECT count(*)::int FROM pms_app.cleaning_orders WHERE completed_at IS NULL) dirty,(SELECT COALESCE(sum(cents),0)::text FROM pms_app.folio_entries WHERE method IS NOT NULL AND business_day=$1) AS external`,[businessDay]);
 return {businessDay,roomCount:row.roomCount as number,occupied:row.occupied as number,dirty:row.dirty as number,externalCents:businessDay===null?null:cents(row.external)};
});}
