// Report facts are captured by the night audit, never reconstructed from today's rack.
import type {PoolClient} from 'pg';
import type {Database} from './postgres.js';
import {withEmployeeScope} from './scope.js';
import {InventoryError} from './inventory.js';
import type {Role} from '../../identity/src/types.js';

export type ReportScope=Parameters<typeof withEmployeeScope>[1];
export const reportRoles=['admin','manager'] as const;
export const reportError=(status:number,code:string)=>new InventoryError(status,code);
export function parseReportDate(v:unknown):string{
 if(typeof v!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(v)||v<'1000-01-01'
   ||!Number.isFinite(Date.parse(v))||new Date(v).toISOString().slice(0,10)!==v)throw reportError(422,'INVALID_REPORT_DATE');
 return v;
}
export function reportRange(q:Record<string,unknown>){
 const from=parseReportDate(q.from),to=parseReportDate(q.to);
 if(to<from||(Date.parse(to)-Date.parse(from))/86400000>=366)throw reportError(422,'INVALID_REPORT_RANGE');
 return {from,to};
}
export async function reportAccess(tx:PoolClient,s:ReportScope,roles:readonly Role[]){
 if((s.activeRole!=='admin'&&s.activeRole!=='manager')||!roles.includes(s.activeRole))throw reportError(403,'REPORT_ROLE_REQUIRED');
 await tx.query("SELECT set_config('pms.active_role',$1,true)",[s.activeRole]);
}
export function exact(v:string|number|bigint):number{
 const n=BigInt(v);
 if(n<BigInt(Number.MIN_SAFE_INTEGER)||n>BigInt(Number.MAX_SAFE_INTEGER))throw reportError(409,'REPORT_AMOUNT_OUT_OF_RANGE');
 return Number(n);
}
const fields=['physicalRooms','disabledRooms','maintenanceRooms','sellableRooms','soldRoomNights','zeroRoomNights','roomRevenueCents','hourlyRevenueCents','hourlyPostingsCount'] as const;
type Facts=Record<typeof fields[number],number>;
type Unit=Facts&{occupancyBps:number|null;adrCents:number|null;revparCents:number|null};
function ratio(n:bigint,d:number):number|null{
 if(d===0)return null;
 const divisor=BigInt(d);
 return exact((n+divisor/2n)/divisor);
}
function measures(input:Record<string,number|string>):Unit{
 const f=Object.fromEntries(fields.map(k=>[k,exact(input[k]!)])) as Facts;
 return {...f,occupancyBps:ratio(BigInt(f.soldRoomNights)*10000n,f.sellableRooms),
  adrCents:ratio(BigInt(f.roomRevenueCents),f.soldRoomNights),revparCents:ratio(BigInt(f.roomRevenueCents),f.sellableRooms)};
}
function aggregate(rows:Unit[]):Unit|null{
 if(!rows.length)return null;
 return measures(Object.fromEntries(fields.map(k=>[k,exact(rows.reduce((sum,row)=>sum+BigInt(row[k]),0n))])));
}
type DayRecord={businessDay:string;status:'archived'|'unclosed'|'legacy_unknown';metrics:Unit|null;
 externalByMethod:{method:string;cents:number}[];archivedRoomRevenueCents:number|null;archivedTotalPostedCents:number|null};
export type StoreOperating={propertyId:string;authorizationVersion:number;propertyVersion:number|undefined;displayName:string;days:DayRecord[];totals:Unit|null};
export function storeOperating(db:Database,s:ReportScope,r:ReturnType<typeof reportRange>):Promise<StoreOperating>{
 return withEmployeeScope(db,s,async(tx,roles)=>{
  await reportAccess(tx,s,roles);
  const {rows:[property]}=await tx.query('SELECT display_name FROM pms_app.properties WHERE (tenant_id,id)=($1,$2)',[s.tenantId,s.propertyId]);
  if(!property)throw reportError(403,'SCOPE_DENIED');
  const {rows}=await tx.query(`SELECT to_char(d.date,'YYYY-MM-DD') AS day,a.posted_cents::text AS posted,
     a.accounting_snapshot->>'nightlyPostedCents' AS archived_nightly,a.accounting_snapshot->'external' AS external,
     f.physical_rooms AS "physicalRooms",f.disabled_rooms AS "disabledRooms",f.maintenance_rooms AS "maintenanceRooms",
     f.sellable_rooms AS "sellableRooms",f.sold_room_nights AS "soldRoomNights",f.zero_room_nights AS "zeroRoomNights",
     f.room_revenue_cents::text AS "roomRevenueCents",f.hourly_revenue_cents::text AS "hourlyRevenueCents",
     f.hourly_postings_count AS "hourlyPostingsCount"
    FROM generate_series(0,$4::date-$3::date) AS seq(n)
    CROSS JOIN LATERAL (SELECT $3::date+seq.n AS date) AS d
    LEFT JOIN pms_app.day_audits a ON (a.tenant_id,a.property_id,a.business_day)=($1,$2,d.date)
    LEFT JOIN pms_app.report_day_facts f ON (f.tenant_id,f.property_id,f.business_day)=(a.tenant_id,a.property_id,a.business_day)
    ORDER BY d.date`,[s.tenantId,s.propertyId,r.from,r.to]);
  const days:DayRecord[]=rows.map(row=>({businessDay:row.day,
   status:row.posted===null?'unclosed':row.physicalRooms===null?'legacy_unknown':'archived',
   metrics:row.physicalRooms===null?null:measures(row),externalByMethod:(row.external??[]).map((e:{method:string;cents:number})=>({method:e.method,cents:exact(e.cents)})),
   archivedRoomRevenueCents:row.archived_nightly===null?null:exact(row.archived_nightly),
   archivedTotalPostedCents:row.posted===null?null:exact(row.posted)}));
  return {propertyId:s.propertyId,authorizationVersion:s.authorizationVersion,propertyVersion:s.propertyVersion,displayName:property.display_name,days,totals:aggregate(days.flatMap(x=>x.metrics?[x.metrics]:[]))};
 },true);
}
export function operatingResult(tenantId:string,range:ReturnType<typeof reportRange>,scope:'group'|'store',stores:StoreOperating[],canGroup:boolean){
 return {tenantId,...range,scope,canGroup,complete:stores.every(store=>store.days.every(day=>day.status==='archived')),
  stores,totals:aggregate(stores.flatMap(store=>store.totals?[store.totals]:[]))};
}
