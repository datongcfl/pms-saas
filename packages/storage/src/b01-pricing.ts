import {effectiveContract,latestPriceBaseline,baselineNightAmounts} from './b01-finance.js';
import {randomUUID,createHash} from 'node:crypto';
import type {PoolClient} from 'pg';
import {uid} from '../../identity/src/types.js';
import {bookingQuoteVersion} from '../../contracts/src/booking-quote.js';
import {PricingError,validatedBusinessDate} from '../../pricing/src/calendar.js';
import {editStoredRate} from '../../pricing/src/persistence.js';
import {parsePostgresCents} from '../../pricing/src/postgres-cents.js';
import {runPropertyCommand} from './command.js';
import {lockRoomNights,lockRoomType} from './inventory-locks.js';
import type {Database} from './postgres.js';
import {withEmployeeScope} from './scope.js';
type Scope=Parameters<typeof withEmployeeScope>[1];
export class B01Error extends Error {
  constructor(readonly status:number,readonly code:string){super(code);}
}
const invalid=()=>{throw new B01Error(422,'INVALID_B01_INPUT');};
const int=(n:unknown,min=0,max=Number.MAX_SAFE_INTEGER):number=>
  typeof n==='number'&&Number.isSafeInteger(n)&&n>=min&&n<=max?n:invalid();
const rev=(n:unknown)=>n===null?null:int(n,1,2147483646);
const key=(s:Scope)=>[s.tenantId,s.propertyId];
const midnight=(date:string)=>new Date(date+'T00:00:00+08:00').toISOString();
const datePart=(ms:number)=>new Date(ms).toISOString().slice(0,10);
const day=86400000;
// Input-size safety bound, not a duration or grace default.
const maxMinutes=366*24*60;
const roles=['admin','manager','frontdesk'] as const;
const ruleFields='room_type_id AS "roomTypeId",base_minutes AS "baseMinutes",buffer_minutes AS "bufferMinutes",grace_minutes AS "graceMinutes",cents::text,revision';
type Rule={roomTypeId:string;baseMinutes:number;bufferMinutes:number;graceMinutes:number;cents:string;revision:number};
const rule=(r:Rule)=>({...r,cents:parsePostgresCents(r.cents)});
export async function readHourlyRule(tx:PoolClient,s:Scope,id:string) {
  const q=await tx.query<Rule>('SELECT '+ruleFields+' FROM pms_app.hourly_rules WHERE (tenant_id,property_id,room_type_id)=($1,$2,$3)',[...key(s),id]);
  if(!q.rows[0]) throw new B01Error(409,'HOURLY_RATE_NOT_CONFIGURED');
  return rule(q.rows[0]);
}
export const listHourlyRules=(db:Database,s:Scope)=>withEmployeeScope(db,s,async tx=>({rules:(await tx.query<Rule>('SELECT '+ruleFields+' FROM pms_app.hourly_rules WHERE (tenant_id,property_id)=($1,$2) ORDER BY room_type_id',key(s))).rows.map(rule)}));
export function setHourlyRule(db:Database,s:Scope,op:string,input:Record<string,unknown>){
  const v={roomTypeId:uid(input.roomTypeId),baseMinutes:int(input.baseMinutes,1,maxMinutes),bufferMinutes:int(input.bufferMinutes,0,maxMinutes),graceMinutes:int(input.graceMinutes,0,maxMinutes),cents:int(input.cents),revision:rev(input.revision)};
  return runPropertyCommand(db,s,{name:'b01.hourly_rule',roles:['admin'],async execute(tx){
    await lockRoomType(tx,s,v.roomTypeId,true);
    if(!(await tx.query('SELECT 1 FROM pms_app.room_types WHERE (tenant_id,property_id,id)=($1,$2,$3)',[...key(s),v.roomTypeId])).rowCount) throw new B01Error(404,'ROOM_TYPE_NOT_FOUND');
    const args=[...key(s),v.roomTypeId,v.baseMinutes,v.bufferMinutes,v.graceMinutes,v.cents];
    const q=v.revision===null?await tx.query<Rule>('INSERT INTO pms_app.hourly_rules(tenant_id,property_id,room_type_id,base_minutes,buffer_minutes,grace_minutes,cents) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING RETURNING '+ruleFields,args):
      await tx.query<Rule>('UPDATE pms_app.hourly_rules SET base_minutes=$4,buffer_minutes=$5,grace_minutes=$6,cents=$7,revision=revision+1 WHERE (tenant_id,property_id,room_type_id)=($1,$2,$3) AND revision=$8 RETURNING '+ruleFields,[...args,v.revision]);
    if(!q.rows[0])throw new B01Error(409,'HOURLY_RULE_VERSION_CONFLICT');
    return {receipt:rule(q.rows[0]),event:{topic:'pricing.hourly.changed',subjectId:v.roomTypeId}};
  }},op,v);
}
type Limit={role:string;limitCents:string;revision:number};
export const listPriceLimits=(db:Database,s:Scope)=>withEmployeeScope(db,s,async tx=>({limits:(await tx.query<Limit>('SELECT role,limit_cents::text AS "limitCents",revision FROM pms_app.price_limits WHERE (tenant_id,property_id)=($1,$2) ORDER BY role',key(s))).rows.map(x=>({...x,limitCents:parsePostgresCents(x.limitCents)}))}));
export function setPriceLimit(db:Database,s:Scope,op:string,input:Record<string,unknown>){
  const role=input.role==='manager'||input.role==='frontdesk'?input.role:invalid();
  const v={role,limitCents:int(input.limitCents),revision:rev(input.revision)};
  return runPropertyCommand(db,s,{name:'b01.price_limit',roles:['admin'],async execute(tx){
    const args=[...key(s),role,v.limitCents],cols='role,limit_cents::text AS "limitCents",revision';
    const q=v.revision===null?await tx.query<Limit>('INSERT INTO pms_app.price_limits(tenant_id,property_id,role,limit_cents) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING '+cols,args):
      await tx.query<Limit>('UPDATE pms_app.price_limits SET limit_cents=$4,revision=revision+1 WHERE (tenant_id,property_id,role)=($1,$2,$3) AND revision=$5 RETURNING '+cols,[...args,v.revision]);
    if(!q.rows[0])throw new B01Error(409,'PRICE_LIMIT_VERSION_CONFLICT');
    return {receipt:{...q.rows[0],limitCents:parsePostgresCents(q.rows[0].limitCents)},event:{topic:'pricing.limit.changed',subjectId:s.propertyId}};
  }},op,v);
}
function datesOf(input:Record<string,unknown>,max=366){
  const begin=validatedBusinessDate(input.begin),end=validatedBusinessDate(input.end), first=Date.parse(begin), n=(Date.parse(end)-first)/day;
  if(!Number.isInteger(n)||n<1||n>max)invalid();
  const weekdays=input.weekdays===undefined?null:Array.isArray(input.weekdays)?[...new Set(input.weekdays.map(x=>int(x,0,6)))].sort():invalid();
  const dates=Array.from({length:n},(_,i)=>first+i*day).filter(x=>!weekdays||weekdays.includes(new Date(x).getUTCDay())).map(datePart);
  return {begin,end,dates};
}
type Rate={date:string;cents:string;id:string;revision:number};
async function rangeRows(tx:PoolClient,s:Scope,roomTypeId:string,begin:string,end:string){
  return (await tx.query<Rate>(`SELECT stay_date::text AS date,cents::text,id,revision FROM pms_app.room_type_daily_rates
    WHERE (tenant_id,property_id,room_type_id)=($1,$2,$3) AND stay_date >= $4::date AND stay_date < $5::date ORDER BY stay_date`,[...key(s),roomTypeId,begin,end])).rows;
}
export function setDailyRange(db:Database,s:Scope,op:string,input:Record<string,unknown>){
  const roomTypeId=uid(input.roomTypeId),cents=int(input.cents),{begin,end,dates}=datesOf(input);
  if(!dates.length||!input.expectedRevisions||typeof input.expectedRevisions!=='object'||Array.isArray(input.expectedRevisions))invalid();
  const map=input.expectedRevisions as Record<string,unknown>;
  if(Object.keys(map).length!==dates.length)invalid();
  const edits=dates.map(date=>[date,rev(map[date])] as const);
  const requestDigest=createHash('sha256').update(JSON.stringify(edits)).digest('hex');
  return runPropertyCommand(db,s,{name:'b01.daily_range',roles:['admin'],async execute(tx){
    await lockRoomType(tx,s,roomTypeId);
    await lockRoomNights(tx,s,roomTypeId,midnight(begin),midnight(end));
    if(!(await tx.query('SELECT 1 FROM pms_app.room_types WHERE (tenant_id,property_id,id)=($1,$2,$3)',[...key(s),roomTypeId])).rowCount)throw new B01Error(404,'ROOM_TYPE_NOT_FOUND');
    for(const [date,version] of edits)await editStoredRate(tx,{...s,roomTypeId},date,cents,randomUUID(),version);
    return {receipt:{roomTypeId,begin,end,cents,updatedCount:dates.length},event:{topic:'pricing.daily.changed',subjectId:roomTypeId}};
  }},op,{roomTypeId,begin,end,cents,requestDigest});
}
export function hourlyWindow(begin:unknown,r:{baseMinutes:number;bufferMinutes:number;graceMinutes:number}){
  if(typeof begin!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(begin))return invalid();
  validatedBusinessDate(begin.slice(0,10));
  const start=Date.parse(begin+':00+08:00');
  if(!Number.isFinite(start)||new Date(start+28800000).toISOString().slice(0,16)!==begin)return invalid();
  const end=start+r.baseMinutes*60000;
  return {begin:new Date(start).toISOString(),end:new Date(end).toISOString(),blockedUntil:new Date(end+r.bufferMinutes*60000).toISOString(),overstayAt:new Date(end+r.graceMinutes*60000).toISOString()};
}
// The route has already authorized the active role, selection version and property.
export function bookingIdentity(s:Scope,input:Record<string,unknown>,roomTypeId:string){
  return {tenantId:s.tenantId,propertyId:s.propertyId,actorId:s.actorId,role:s.activeRole??null,
    selectionVersion:Number(input.selectionVersion),roomTypeId};
}
export async function overnightPreview(tx:PoolClient,s:Scope,input:Record<string,unknown>,roomTypeId:string){
  const {begin,end,dates}=datesOf(input);
  const byDate=new Map((await rangeRows(tx,s,roomTypeId,begin,end)).map(r=>[r.date,r]));
  const nights=dates.map(date=>{
    const r=byDate.get(date);
    return r?{date,cents:parsePostgresCents(r.cents),rateId:r.id,revision:r.revision,source:'public_calendar' as const}
      :{date,cents:null,rateId:null,revision:null,source:null};
  });
  const missingDates=nights.filter(n=>n.cents===null).map(n=>n.date);
  const priced=nights.filter(n=>n.cents!==null);
  const total=priced.reduce((v,n)=>v+n.cents,0);
  if(!Number.isSafeInteger(total))throw new PricingError('INVALID_PRICING_INPUT');
  const stay={...bookingIdentity(s,input,roomTypeId),kind:'overnight' as const,begin,end,blockedUntil:midnight(end)};
  // The admin calendar also uses this route for filtered and long-range reads.
  const complete=priced.length<=31&&priced.length===(Date.parse(end)-Date.parse(begin))/day;
  const quoteVersion=complete?await bookingQuoteVersion({...stay,nights:priced,totalCents:total}):null;
  return {...stay,ready:!missingDates.length,nights,missingDates,totalCents:missingDates.length?null:total,quoteVersion};
}
export function previewB01(db:Database,s:Scope,input:Record<string,unknown>){
  const roomTypeId=uid(input.roomTypeId),kind=input.kind;
  return withEmployeeScope(db,s,async tx=>{
    if(kind==='hourly'){
      const rule=await readHourlyRule(tx,s,roomTypeId);
      const stay={...bookingIdentity(s,input,roomTypeId),kind:'hourly' as const,
        ...hourlyWindow(input.begin,rule),rule,totalCents:rule.cents};
      return {...stay,ready:true,quoteVersion:await bookingQuoteVersion(stay)};
    }
    if(kind!=='overnight')return invalid();
    return overnightPreview(tx,s,input,roomTypeId);
  });
}

async function priceState(tx:PoolClient,s:Scope,id:string){
  const args=[...key(s),id];
  const {rows:[v]}=await tx.query<{kind:string;status:string;current:string|null;originalNightlyCents:string|null;used:string;posted:boolean}>(`
    SELECT r.kind,r.status,original.cents::text AS "originalNightlyCents",(COALESCE(r.hourly_base_cents,original.cents)
      +COALESCE((SELECT sum(a.delta_cents) FROM pms_app.price_adjustments a WHERE (a.tenant_id,a.property_id,a.reservation_id)=($1,$2,$3)),0))::text AS current,
      COALESCE((SELECT sum(a.abs_delta_cents) FROM pms_app.price_adjustments a
        WHERE (a.tenant_id,a.property_id,a.reservation_id)=($1,$2,$3) AND a.source='manual'),0)::text AS used,
      EXISTS(SELECT FROM pms_app.nightly_postings n WHERE (n.tenant_id,n.property_id,n.reservation_id)=($1,$2,$3)) AS posted
    FROM pms_app.reservations r CROSS JOIN LATERAL (SELECT sum(p.cents) cents FROM pms_app.reservation_nightly_prices p
      WHERE (p.tenant_id,p.property_id,p.reservation_id)=(r.tenant_id,r.property_id,r.id) AND source='public_calendar') original
      WHERE (r.tenant_id,r.property_id,r.id)=($1,$2,$3)`,args);
  if(!v)throw new B01Error(404,'RESERVATION_NOT_AVAILABLE');
  if(s.b02Ready){const r=(await tx.query('SELECT kind,hourly_base_cents::text hourly FROM pms_app.reservations WHERE (tenant_id,property_id,id)=($1,$2,$3)',args)).rows[0];
   v.current=String(await effectiveContract(tx,s,id,r.kind,r.hourly,v.originalNightlyCents??'0'));
   if(await latestPriceBaseline(tx,s,id))v.originalNightlyCents=(await tx.query(`SELECT sum(p.cents)::text cents FROM pms_app.reservation_nightly_prices p JOIN pms_app.reservations r ON (r.tenant_id,r.property_id,r.id)=(p.tenant_id,p.property_id,p.reservation_id) WHERE (p.tenant_id,p.property_id,p.reservation_id)=($1,$2,$3) AND p.stay_date>=(r.begin_at AT TIME ZONE 'Asia/Shanghai')::date AND p.stay_date<(r.end_at AT TIME ZONE 'Asia/Shanghai')::date`,args)).rows[0].cents;
  }
  return v;
}
async function scopeLimit(tx:PoolClient,s:Scope,actual:readonly string[]){
  if(actual.includes('admin'))return null;
  const x=(await tx.query<{n:string}>(`SELECT COALESCE(max(limit_cents),0)::text n FROM pms_app.price_limits
     WHERE (tenant_id,property_id)=($1,$2) AND role=ANY($3::text[])`,[...key(s),actual])).rows[0];
  return parsePostgresCents(x.n);
}
function activeRole(requested:unknown,actual:readonly string[]){
  const role=requested===undefined?(actual.length===1?actual[0]:null):requested;
  if(typeof role!=='string'||!roles.some(r=>r===role)||!actual.includes(role))throw new B01Error(403,'STORE_ROLE_REQUIRED');
  return role;
}
export function listPriceAdjustments(db:Database,s:Scope,id:string,requestedRole?:unknown){
  return withEmployeeScope(db,s,async(tx,actual)=>{
    const v=await priceState(tx,s,uid(id));
    const {rows}=await tx.query(`SELECT id,before_cents::text AS "beforeCents",after_cents::text AS "afterCents",delta_cents::text AS "deltaCents",
      abs_delta_cents::text AS "absDeltaCents",source,actor_id AS "actorId",authorized_by AS "authorizedBy",operation_id AS "operationId",confirm_zero_weight_split AS "confirmZeroWeightSplit"
      FROM pms_app.price_adjustments WHERE (tenant_id,property_id,reservation_id)=($1,$2,$3) ORDER BY sequence`,[...key(s),id]);
    return {currentTotalCents:v.current===null?null:parsePostgresCents(v.current),accumulatedAbsCents:parsePostgresCents(v.used),
      zeroWeightSplitRequired:v.kind==='overnight'&&v.originalNightlyCents==='0',callerLimitCents:await scopeLimit(tx,s,[activeRole(requestedRole,actual)]),adjustments:rows.map(x=>({...x,beforeCents:Number(x.beforeCents),afterCents:Number(x.afterCents),deltaCents:Number(x.deltaCents),absDeltaCents:Number(x.absDeltaCents)}))};
  },true);
}
export function adjustPrice(db:Database,s:Scope,op:string,id:string,input:Record<string,unknown>){
  id=uid(id);
  const deltaCents=int(input.deltaCents,-Number.MAX_SAFE_INTEGER);
  if(deltaCents===0||typeof input.reason!=='string'||!input.reason.trim()||input.reason.length>120||
      /[\u0000-\u001f\u007f]/.test(input.reason))return invalid();
  const reason=input.reason.trim();
  if(input.confirmZeroWeightSplit!==undefined&&typeof input.confirmZeroWeightSplit!=='boolean')return invalid();
  const confirmZeroWeightSplit=input.confirmZeroWeightSplit===true;
  let actualRoles:readonly string[]=[];
  return runPropertyCommand(db,s,{name:'b01.price_adjust',roles,async authorize(tx,actual){
    const role=activeRole(input.role,actual);
    actualRoles=[role];
  },async execute(tx){
    return applyCheckedPrice(tx,s,op,id,deltaCents,confirmZeroWeightSplit,reason,actualRoles,'b01.price_adjust');
  }},op,{id,deltaCents,reason,role:typeof input.role==='string'?input.role:null,...(confirmZeroWeightSplit?{confirmZeroWeightSplit:true}:{})});
}

// Both the direct action and the two-person queue execute the exact same
// reservation, zero-weight, posted-night and cumulative-allowance checks.
export async function checkPriceChange(tx:PoolClient,s:Scope,id:string,deltaCents:number,confirmZeroWeightSplit:boolean){
    const locked=await tx.query('SELECT 1 FROM pms_app.reservations WHERE (tenant_id,property_id,id)=($1,$2,$3) FOR UPDATE',[...key(s),id]);
    if(!locked.rowCount)throw new B01Error(404,'RESERVATION_NOT_AVAILABLE');
    const v=await priceState(tx,s,id);
    if(!['confirmed','checked_in'].includes(v.status)||v.current===null||v.posted)throw new B01Error(409,'PRICE_ADJUSTMENT_NOT_AVAILABLE');
    if(v.kind==='overnight'&&(v.originalNightlyCents===null||(v.originalNightlyCents==='0'&&!confirmZeroWeightSplit)))
      throw new B01Error(409,'PRICE_ALLOCATION_WEIGHTS_MISSING');
    if(confirmZeroWeightSplit&&(v.kind!=='overnight'||v.originalNightlyCents!=='0'))throw new B01Error(422,'INVALID_ZERO_WEIGHT_CONFIRMATION');
    const beforeCents=parsePostgresCents(v.current),afterCents=int(beforeCents+deltaCents),absDeltaCents=Math.abs(deltaCents);
    if(s.b02Ready){const baseline=await latestPriceBaseline(tx,s,id);if(baseline){
      const raw=(await tx.query(`SELECT p.stay_date::text date,p.cents::text FROM pms_app.reservation_nightly_prices p JOIN pms_app.reservations r ON (r.tenant_id,r.property_id,r.id)=(p.tenant_id,p.property_id,p.reservation_id) WHERE (p.tenant_id,p.property_id,p.reservation_id)=($1,$2,$3) AND p.stay_date>=(r.begin_at AT TIME ZONE 'Asia/Shanghai')::date AND p.stay_date<(r.end_at AT TIME ZONE 'Asia/Shanghai')::date ORDER BY p.stay_date`,[...key(s),id])).rows;
      baselineNightAmounts(raw,baseline,BigInt(baseline.delta)+BigInt(deltaCents),confirmZeroWeightSplit&&(baseline.manual_count===0||baseline.equal_approved===true));
    }}
    const accumulatedAbsCents=int(parsePostgresCents(v.used)+absDeltaCents);
    const {rows:[version]}=await tx.query('SELECT revision FROM pms_app.reservations WHERE (tenant_id,property_id,id)=($1,$2,$3)',[...key(s),id]);
    return {beforeCents,afterCents,absDeltaCents,accumulatedAbsCents,revision:version.revision};
}
export async function applyCheckedPrice(tx:PoolClient,s:Scope,op:string,id:string,deltaCents:number,confirmZeroWeightSplit:boolean,reason:string,actualRoles:readonly string[],command:'b01.price_adjust'|'approval.approve'){
    const {beforeCents,afterCents,absDeltaCents,accumulatedAbsCents}=await checkPriceChange(tx,s,id,deltaCents,confirmZeroWeightSplit);
    const limit=await scopeLimit(tx,s,actualRoles);
    if(limit!==null&&accumulatedAbsCents>limit)throw new B01Error(403,'PRICE_APPROVAL_REQUIRED');
    const authorizedBy=s.actorId;
    const adjustmentId=randomUUID();
    await tx.query(`INSERT INTO pms_app.price_adjustments(tenant_id,property_id,reservation_id,id,before_cents,after_cents,delta_cents,abs_delta_cents,reason,source,actor_id,authorized_by,command,operation_id,confirm_zero_weight_split)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'manual',$10,$11,$14,$12,$13)`,[...key(s),id,adjustmentId,beforeCents,afterCents,deltaCents,absDeltaCents,reason,s.actorId,authorizedBy,op,confirmZeroWeightSplit,command]);
    return {receipt:{id:adjustmentId,reservationId:id,beforeCents,afterCents,deltaCents,absDeltaCents,accumulatedAbsCents,authorizedBy,confirmZeroWeightSplit},event:{topic:'pricing.reservation.changed',subjectId:id}};
}
