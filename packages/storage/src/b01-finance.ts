import type {PoolClient} from 'pg';
import {InventoryError} from './inventory.js';
import {withEmployeeScope} from './scope.js';
type Scope=Parameters<typeof withEmployeeScope>[1];
const max=BigInt(Number.MAX_SAFE_INTEGER);
export const b01Money=(v:bigint):number=>{
 if(v<0n||v>max)throw new InventoryError(409,'AMOUNT_OUT_OF_RANGE');
 return Number(v);
};
export async function priceDelta(tx:PoolClient,s:Scope,id:string):Promise<bigint> {
 if(!s.b01Ready)return 0n;
 const {rows:[sum]}=await tx.query(`SELECT COALESCE(sum(delta_cents),0)::text cents
 FROM pms_app.price_adjustments WHERE (tenant_id,property_id,reservation_id)=($1,$2,$3)`,[s.tenantId,s.propertyId,id]);
 return BigInt(sum.cents);
}
// Conversion preserves the hourly snapshot and records (new night price -
// last effective hourly price) in the immutable adjustment ledger. Using the
// original snapshot as the origin after conversion naturally cancels replaced
// hourly charges without losing the lifetime manual authorization history.
// Shared integer calculation for a single contract and the bounded B09 batch.
// A latest B02 baseline overrides the original snapshot; only later deltas
// belong to that baseline. The caller reads the corresponding delta subtotal.
export function effectiveContractTotal(s:Scope,kind:string,hourly:string|null|undefined,overnight:string,delta:string|bigint,baseline?:string|null):number{
 if(s.b01Ready&&kind==='hourly'&&hourly==null)throw new InventoryError(409,'HOURLY_RATE_NOT_CONFIGURED');
 const base=s.b02Ready&&baseline!=null?baseline:s.b01Ready?(hourly??overnight):overnight;
 return b01Money(BigInt(base)+BigInt(delta));
}
export async function effectiveContract(tx:PoolClient,s:Scope,id:string,kind:string,hourly:string|null|undefined,overnight:string):Promise<number>{
 if(s.b01Ready&&kind==='hourly'&&hourly==null)throw new InventoryError(409,'HOURLY_RATE_NOT_CONFIGURED');
 if(s.b02Ready){const v=await latestPriceBaseline(tx,s,id);if(v)return effectiveContractTotal(s,kind,hourly,overnight,v.delta,v.total_cents);}
 return effectiveContractTotal(s,kind,hourly,overnight,await priceDelta(tx,s,id));
}

// Read every contracted price before allocating that stay's *net* total.
// The denominator stays the original frozen subtotal even as nights post.
export async function effectiveNights(tx:PoolClient,s:Scope,ids:string[],date:string){
 const result=new Map<string,string>();
 if(!s.b01Ready||!ids.length)return result;
 const {rows}=await tx.query<{reservationId:string;date:string;cents:string;origin:string|null;delta:string;explicitEqual:boolean}>(`
 WITH ledger AS (
   SELECT reservation_id,sequence,delta_cents,source,confirm_zero_weight_split,
   max(sequence) FILTER (WHERE source='system_auto' AND command='hourly.convert') OVER (PARTITION BY reservation_id) AS conversion_sequence
   FROM pms_app.price_adjustments
   WHERE (tenant_id,property_id)=($1,$2) AND reservation_id=ANY($3::uuid[])
 ), adjustments AS (
   SELECT reservation_id,sum(delta_cents)::text delta,
   bool_and(confirm_zero_weight_split) FILTER (WHERE source='manual' AND (conversion_sequence IS NULL OR sequence>conversion_sequence)) AS equal_approved
   FROM ledger GROUP BY reservation_id
 ) SELECT p.reservation_id AS "reservationId",p.stay_date::text AS date,p.cents::text,r.hourly_base_cents::text origin,COALESCE(a.delta,'0') delta,COALESCE(a.equal_approved,false) AS "explicitEqual"
 FROM pms_app.reservation_nightly_prices p
 JOIN pms_app.reservations r ON (r.tenant_id,r.property_id,r.id)=(p.tenant_id,p.property_id,p.reservation_id)
 LEFT JOIN adjustments a ON a.reservation_id=p.reservation_id
 WHERE (p.tenant_id,p.property_id)=($1,$2) AND p.reservation_id=ANY($3::uuid[]) AND p.source='public_calendar'
 ORDER BY p.reservation_id,p.stay_date`,[s.tenantId,s.propertyId,ids]);
 const schedules=new Map<string,typeof rows>();
 for(const row of rows){
  const stay=schedules.get(row.reservationId)??[];
  stay.push(row);schedules.set(row.reservationId,stay);
 }
 for(const [id,stay] of schedules){
  if(s.b02Ready){const b=await latestPriceBaseline(tx,s,id);if(b){
   const all=(await tx.query(`SELECT p.stay_date::text date,p.cents::text FROM pms_app.reservation_nightly_prices p JOIN pms_app.reservations r ON (r.tenant_id,r.property_id,r.id)=(p.tenant_id,p.property_id,p.reservation_id) WHERE (p.tenant_id,p.property_id,p.reservation_id)=($1,$2,$3) AND p.stay_date>=(r.begin_at AT TIME ZONE 'Asia/Shanghai')::date AND p.stay_date<(r.end_at AT TIME ZONE 'Asia/Shanghai')::date ORDER BY p.stay_date`,[s.tenantId,s.propertyId,id])).rows;
   const n=baselineNightAmounts(all,b);
   const found=n.find(x=>x.date===date);if(found)result.set(id,String(found.cents));continue;
  }}
  if(!stay.some(n=>n.date===date))continue; // Separate overstay prices are independent.
  const weight=stay.reduce((sum,n)=>sum+BigInt(n.cents),0n);
  const total=BigInt(stay[0].origin??weight)+BigInt(stay[0].delta);
  b01Money(total);
  if(weight===0n&&total===0n){result.set(id,'0');continue;}
  const equal=weight===0n;
  // Consent applies to the active overnight pricing phase only. The earlier
  // hourly authorization remains immutable and contributes to the net total,
  // but hourly adjustments cannot (and need not) authorize overnight splitting.
  // Source labels, reasons and a read-time UI choice cannot authorize it.
  if(equal&&!stay[0].explicitEqual)throw new InventoryError(409,'PRICE_ALLOCATION_WEIGHTS_MISSING');
  const denominator=equal?BigInt(stay.length):weight;
  const parts=stay.map(n=>{
   const scaled=total*(equal?1n:BigInt(n.cents));
   return {date:n.date,cents:scaled/denominator,remainder:scaled%denominator};
  });
  let left=total-parts.reduce((sum,p)=>sum+p.cents,0n);
  parts.sort((a,b)=>a.remainder===b.remainder?(a.date<b.date?-1:a.date>b.date?1:0):a.remainder>b.remainder?-1:1);
  for(const p of parts)if(left>0n){p.cents++;left--;}
  result.set(id,String(parts.find(p=>p.date===date)!.cents));
 }
 return result;
}

export async function pendingHourly(tx:PoolClient,s:Scope){
 if(!s.b01Ready)return [];
 return (await tx.query(`SELECT r.id AS "reservationId",r.held_room_id AS "roomId",room.room_no AS "roomNo",r.end_at AS "endAt",r.revision
 FROM pms_app.reservations r JOIN pms_app.rooms room ON (room.tenant_id,room.property_id,room.id)=(r.tenant_id,r.property_id,r.held_room_id)
 WHERE (r.tenant_id,r.property_id)=($1,$2) AND r.kind='hourly' AND r.status='checked_in' ORDER BY r.id`,[s.tenantId,s.propertyId])).rows;
}
export async function postedHourly(tx:PoolClient,s:Scope,d:string){
 if(!s.b01Ready)return {hourlyPostedCents:0,hourlyPostedCount:0};
 const {rows:[row]}=await tx.query(`SELECT COALESCE(sum(cents),0)::text cents,count(*)::int count FROM pms_app.hourly_postings
 WHERE (tenant_id,property_id,business_day)=($1,$2,$3)`,[s.tenantId,s.propertyId,d]);
 return {hourlyPostedCents:b01Money(BigInt(row.cents)),hourlyPostedCount:row.count as number};
}

export async function latestPriceBaseline(tx:PoolClient,s:Scope,id:string){
 if(!s.b02Ready)return null;
 return (await tx.query(`SELECT b.total_cents::text,b.adjustment_sequence,b.night_amounts,
 COALESCE((SELECT sum(a.delta_cents) FROM pms_app.price_adjustments a WHERE (a.tenant_id,a.property_id,a.reservation_id)=(b.tenant_id,b.property_id,b.reservation_id) AND a.sequence>b.adjustment_sequence),0)::text delta,
 (SELECT count(*)::int FROM pms_app.price_adjustments a WHERE (a.tenant_id,a.property_id,a.reservation_id)=(b.tenant_id,b.property_id,b.reservation_id) AND a.sequence>b.adjustment_sequence AND a.source='manual') AS manual_count,
 COALESCE((SELECT bool_and(a.confirm_zero_weight_split) FROM pms_app.price_adjustments a WHERE (a.tenant_id,a.property_id,a.reservation_id)=(b.tenant_id,b.property_id,b.reservation_id) AND a.sequence>b.adjustment_sequence AND a.source='manual'),false) equal_approved
 FROM pms_app.reservation_price_baselines b WHERE (b.tenant_id,b.property_id,b.reservation_id)=($1,$2,$3) ORDER BY b.sequence DESC LIMIT 1`,[s.tenantId,s.propertyId,id])).rows[0]??null;
}
// A B02 baseline preserves each pre-existing effective night, independently
// of its immutable frozen weight. New manual differences are allocated over
// those original weights, not used to redistribute the prior confirmed price.
export function baselineNightAmounts(raw:{date:string;cents:string}[],b:{night_amounts:{date:string;cents:string}[];total_cents:string;delta:string;equal_approved:boolean},delta=BigInt(b.delta),equalApproved=b.equal_approved===true){
 const base=b.night_amounts;
 if(!Array.isArray(base)||base.length!==raw.length||new Set(base.map(n=>n.date)).size!==base.length||base.some(n=>!raw.some(r=>r.date===n.date)))throw new InventoryError(409,'NIGHT_PRICE_FROZEN_MISSING');
 if(base.reduce((n,r)=>n+BigInt(r.cents),0n)!==BigInt(b.total_cents))throw new InventoryError(409,'AMOUNT_OUT_OF_RANGE');
 const diffs=allocateNightDifference(raw,delta,equalApproved);
 return base.map(n=>({date:n.date,cents:String(b01Money(BigInt(n.cents)+(diffs.get(n.date)??0n)))}));
}
export function allocateNightDifference(nights:{date:string;cents:string}[],delta:bigint,equalApproved:boolean){
 if(delta>max||delta< -max)throw new InventoryError(409,'AMOUNT_OUT_OF_RANGE');
 const weight=nights.reduce((n,r)=>n+BigInt(r.cents),0n);
 if(!nights.length){if(delta)throw new InventoryError(409,'NIGHT_PRICE_FROZEN_MISSING');return new Map<string,bigint>();}
 if(weight===0n&&delta!==0n&&!equalApproved)throw new InventoryError(409,'PRICE_ALLOCATION_WEIGHTS_MISSING');
 const denominator=weight||BigInt(nights.length);
 const parts=nights.map(n=>{const numerator=delta*(weight===0n?1n:BigInt(n.cents));let cents=numerator/denominator,remainder=numerator%denominator;
  // Floor, not truncation: this preserves B01's positive remainder ordering
  // for a negative adjustment as well as for a positive one.
  if(remainder<0n){cents--;remainder+=denominator;}
  return {date:n.date,cents,remainder};});
 let left=delta-parts.reduce((n,p)=>n+p.cents,0n);
 parts.sort((a,b)=>a.remainder===b.remainder?a.date.localeCompare(b.date):a.remainder>b.remainder?-1:1);
 for(const p of parts)if(left>0n){p.cents++;left--;}
 return new Map(parts.map(p=>[p.date,p.cents]));
}
