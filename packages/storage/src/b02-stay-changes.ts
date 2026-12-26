import {requireFaultFree} from './b03-room-care.js';
import {randomUUID} from 'node:crypto';
import type {PoolClient} from 'pg';
import type {Database} from './postgres.js';
import {withEmployeeScope} from './scope.js';
import {runPropertyCommand} from './command.js';
import {uid} from '../../identity/src/types.js';
import {bookingRoles,candidates,InventoryError} from './inventory.js';
import {lockRoomType,lockRoomNightsUnion} from './inventory-locks.js';
import {day,token} from './settlement.js';
import {b01Money,effectiveContract,effectiveNights} from './b01-finance.js';
import {postFolioEntry} from './folio.js';
import {isPaymentMethod} from './payment-methods.js';
import {quoteStoredRates} from '../../pricing/src/persistence.js';

type Scope=Parameters<typeof withEmployeeScope>[1];
type Action='move'|'reschedule'|'extend'|'cancel'|'no_show';
type Input={action:Action;roomId:string|null;priceMode:'keep_rate'|'recalculate';newBegin:string|null;newEnd:string|null;roomLocked:boolean|null;unlockConfirmed:boolean};
type Night={date:string;cents:string;room_type_id:string;source:string;rate_id:string|null;rate_revision:number|null;locked_by:string|null;posted:boolean};
const k=(s:Scope)=>[s.tenantId,s.propertyId];
const fail=(c:string,status=409)=>new InventoryError(status,c);
const invalid=()=>fail('INVALID_STAY_CHANGE',422);
const stamp=(v:Date)=>v.toISOString();
const civil=(v:Date)=>new Date(v.getTime()+28800000).toISOString().slice(0,10);
const midnight=(v:string)=>new Date(v+'T00:00:00+08:00').toISOString();
function date(v:unknown){if(typeof v!=='string'||!/^\d{4}-\d\d-\d\d$/.test(v)||!Number.isFinite(Date.parse(v))||new Date(v).toISOString().slice(0,10)!==v||v<'1000-01-01'||v>='9999-12-31')throw invalid();return v;}
function amount(v:unknown){if(typeof v!=='number'||!Number.isSafeInteger(v)||v<0)throw invalid();return v;}
function request(input:Record<string,unknown>,action?:Action):Input{
 const a=action??input.action;if(!['move','reschedule','extend','cancel','no_show'].includes(a as string))throw invalid();
 if(input.priceMode!==undefined&&!['keep_rate','recalculate'].includes(input.priceMode as string))throw invalid();
 if(input.roomLocked!==undefined&&typeof input.roomLocked!=='boolean'||input.unlockConfirmed!==undefined&&typeof input.unlockConfirmed!=='boolean')throw invalid();
 const result:Input={action:a as Action,roomId:input.roomId==null?null:uid(input.roomId),priceMode:(input.priceMode??'keep_rate') as Input['priceMode'],newBegin:input.newBegin==null?null:date(input.newBegin),newEnd:input.newEnd==null?null:date(input.newEnd),roomLocked:input.roomLocked===undefined?null:input.roomLocked as boolean,unlockConfirmed:input.unlockConfirmed===true};
 if(result.action==='move'&&!result.roomId||['reschedule','extend'].includes(result.action)&&!result.newEnd||result.action==='reschedule'&&!result.newBegin)throw invalid();
 if(result.action!=='move'&&input.priceMode!==undefined)throw invalid();
 return result;
}
async function activeNights(tx:PoolClient,s:Scope,id:string):Promise<Night[]>{return (await tx.query(`SELECT p.stay_date::text date,p.cents::text,p.room_type_id,p.source,p.rate_id,p.rate_revision,p.locked_by,EXISTS(SELECT FROM pms_app.nightly_postings n WHERE (n.tenant_id,n.property_id,n.reservation_id,n.stay_date)=(p.tenant_id,p.property_id,p.reservation_id,p.stay_date)) posted FROM pms_app.reservation_nightly_prices p WHERE (p.tenant_id,p.property_id,p.reservation_id)=($1,$2,$3) ORDER BY p.stay_date`,[...k(s),id])).rows;}
async function originalDeposits(tx:PoolClient,s:Scope,id:string){return (await tx.query(`SELECT f.id,f.method,(f.cents+COALESCE((SELECT sum(x.cents) FROM pms_app.folio_entries x WHERE (x.tenant_id,x.property_id,x.original_id)=(f.tenant_id,f.property_id,f.id)),0))::text remaining FROM pms_app.folio_entries f WHERE (f.tenant_id,f.property_id,f.reservation_id,f.category)=($1,$2,$3,'booking_deposit') AND f.cents>0 AND f.method IS NOT NULL AND f.transfer_id IS NULL ORDER BY f.id`,[...k(s),id])).rows.map(x=>({id:x.id as string,method:x.method as string,remainingCents:b01Money(BigInt(x.remaining))}));}
async function plan(tx:PoolClient,s:Scope,id:string,input:Input,forCommit=false){
 if(!s.b02Ready)throw fail('B02_REQUIRED');
 const businessDay=await day(tx,s,'FOR SHARE');
 const args=[...k(s),id];
 const {rows:[hint]}=await tx.query('SELECT * FROM pms_app.reservations WHERE (tenant_id,property_id,id)=($1,$2,$3)',args);
 if(!hint)throw fail('RESERVATION_NOT_AVAILABLE');
 if(!['confirmed','checked_in'].includes(hint.status))throw fail('RESERVATION_TERMINAL');
 if(['cancel','no_show'].includes(input.action)&&hint.status!=='confirmed')throw fail('CANCELLATION_NOT_AVAILABLE');
 if(input.action==='no_show'&&businessDay<civil(hint.begin_at))throw fail('NO_SHOW_BEFORE_ARRIVAL');
 if(['reschedule','extend'].includes(input.action)&&hint.kind==='hourly')throw fail('HOURLY_RESCHEDULE_NOT_SUPPORTED');
 if(input.action==='reschedule'&&hint.status!=='confirmed'||input.action==='extend'&&hint.status!=='checked_in')throw fail('STAY_CHANGE_NOT_AVAILABLE');
 if(input.action==='move'&&hint.kind==='hourly'&&input.priceMode==='recalculate')throw fail('HOURLY_RECALCULATE_NOT_SUPPORTED');
 if(input.action==='extend'){
  const arrival=civil(hint.begin_at),departure=civil(hint.end_at),newEnd=input.newEnd!;
  if(input.newBegin&&input.newBegin!==arrival||newEnd<=departure||newEnd<=businessDay)throw fail('EXTENSION_MUST_LENGTHEN');
  // Resource bounds, not hotel pricing policy: reject before any type/night
  // locks or per-date rate lookup, including syntactically valid remote years.
  const endDay=Date.parse(newEnd);
  if(endDay-Date.parse(departure)>31*86400000||endDay-Date.parse(businessDay)>31*86400000||endDay-Date.parse(arrival)>366*86400000)throw fail('INVALID_STAY_DATES',422);
 }
 const room=input.roomId?(await tx.query('SELECT * FROM pms_app.rooms WHERE (tenant_id,property_id,id)=($1,$2,$3)',[...k(s),input.roomId])).rows[0]:null;
 if(input.roomId&&!room)throw fail('ROOM_UNAVAILABLE');
 let roomTypeId=room?.room_type_id??hint.room_type_id;
 if(!['cancel','no_show'].includes(input.action)&&!(await tx.query('SELECT 1 FROM pms_app.room_types WHERE (tenant_id,property_id,id)=($1,$2,$3)',[...k(s),roomTypeId])).rowCount)throw fail('ROOM_UNAVAILABLE');
 let begin=stamp(hint.begin_at),end=stamp(hint.end_at),until=stamp(hint.blocked_until);
 if(hint.status==='checked_in'&&input.action==='move'){const liveUntil=new Date(Date.parse(midnight(businessDay))+86400000).toISOString();if(until<liveUntil)until=liveUntil;}
 if(input.action==='reschedule'){
  const a=input.newBegin!,z=input.newEnd!;
  if(a<businessDay||z<=a||(Date.parse(z)-Date.parse(a))/86400000>31)throw fail('INVALID_STAY_DATES',422);
  begin=midnight(a);end=until=midnight(z);
 }
 if(input.action==='extend'){
  if(input.roomId&&input.roomId!==hint.held_room_id)throw invalid();
  end=until=midnight(input.newEnd!);
 }
 // The contract arrival stays unchanged. A room acquired by an already
 // in-house guest only needs the remaining physical window, not another
 // room's historical maintenance or reservations before today's business day.
 const availabilityBegin=hint.status==='checked_in'&&input.action==='move'
  ? [begin,midnight(businessDay)].sort().at(-1)! : begin;
 const ranges=[{typeId:hint.room_type_id as string,begin:stamp(hint.begin_at),until:stamp(hint.blocked_until)},{typeId:roomTypeId as string,begin:availabilityBegin,until}];
 for(const typeId of [...new Set(ranges.map(x=>x.typeId))].sort())await lockRoomType(tx,s,typeId,true);
 await lockRoomNightsUnion(tx,s,ranges);
 const {rows:[res]}=await tx.query('SELECT * FROM pms_app.reservations WHERE (tenant_id,property_id,id)=($1,$2,$3) '+(forCommit?'FOR UPDATE':'FOR SHARE'),args);
 if(!res||res.revision!==hint.revision)throw fail('STAY_CHANGE_CONFLICT');
 let roomId=hint.held_room_id as string;
 if(!['cancel','no_show'].includes(input.action)){
  const assigned=input.roomId??(hint.assigned_room_id?hint.held_room_id:null);
  const target=await candidates(tx,s,roomTypeId,availabilityBegin,until,input.action==='extend'?hint.held_room_id:assigned,id,true);
  const valid=[];
  for(const r of target){
   if(s.b03Ready&&hint.status==='checked_in'&&input.action==='move'&&r.id!==hint.held_room_id)await requireFaultFree(tx,s,r.id);
   if(hint.status==='checked_in'){
    const dirty=(await tx.query('SELECT 1 FROM pms_app.cleaning_orders WHERE (tenant_id,property_id,room_id)=($1,$2,$3) AND completed_at IS NULL',[...k(s),r.id])).rowCount;
    if(dirty){if(input.roomId===r.id)throw fail('ROOM_DIRTY');continue;}
   }
   if(hint.status==='checked_in'&&(await tx.query("SELECT 1 FROM pms_app.reservations WHERE tenant_id=$1 AND property_id=$2 AND held_room_id=$3 AND id<>$4 AND status='checked_in'",[...k(s),r.id,id])).rowCount)continue;
   valid.push(r);
  }
  if(!valid.length)throw fail('INVENTORY_CONFLICT');
  roomId=valid[0].id;
  if(hint.room_locked&&roomId!==hint.held_room_id&&(!input.unlockConfirmed||input.roomLocked===null))throw fail('ROOM_LOCK_CONFIRMATION_REQUIRED');
 }
 const oldNights=await activeNights(tx,s,id);
 const rawTotal=oldNights.filter(x=>x.source==='public_calendar').reduce((n,x)=>n+BigInt(x.cents),0n);
 const pricingUnavailable=res.kind==='hourly'&&res.hourly_base_cents==null;
 if(pricingUnavailable&&!['cancel','no_show'].includes(input.action))throw fail('HOURLY_RATE_NOT_CONFIGURED');
 const beforeTotalCents=pricingUnavailable?null:await effectiveContract(tx,s,id,res.kind,res.hourly_base_cents,String(rawTotal));
 // Resolve the complete current distribution before writing a new baseline.
 // Posted rows remain immutable even if a later room/type changes.
 const current:Night[]=[];
 for(const n of oldNights){
  const value=n.posted?(await tx.query('SELECT cents::text FROM pms_app.nightly_postings WHERE (tenant_id,property_id,reservation_id,stay_date)=($1,$2,$3,$4)',[...args,n.date])).rows[0].cents:(await effectiveNights(tx,s,[id],n.date)).get(id)??n.cents;
  current.push({...n,cents:String(value)});
 }
 let nights=current;
 if(input.action==='move'&&input.priceMode==='recalculate'){
  const start=current.filter(x=>!x.posted&&x.date>=businessDay&&x.date<civil(new Date(end))).map(x=>x.date)[0];
  if(start){
   const price=await quoteStoredRates(tx,{...s,roomTypeId,begin:start,end:civil(new Date(end))});
   const byDate=new Map(price.nights.map(n=>[n.date,n]));
   nights=current.map(n=>{const x=!n.posted?byDate.get(n.date):null;return x?{date:x.date,cents:String(x.cents),room_type_id:roomTypeId,source:'public_calendar',rate_id:x.rateId,rate_revision:x.revision,locked_by:null,posted:false}:n;});
  }
 }
 if(input.action==='reschedule'){
  const price=await quoteStoredRates(tx,{...s,roomTypeId,begin:input.newBegin!,end:input.newEnd!});
  nights=price.nights.map(n=>({date:n.date,cents:String(n.cents),room_type_id:roomTypeId,source:'public_calendar',rate_id:n.rateId,rate_revision:n.revision,locked_by:null,posted:false}));
 }
 if(input.action==='extend'){
  const existing=new Set(current.map(n=>n.date));nights=[...current];
  // Controlled overstay prices may already exist beyond the old departure.
  // Preserve them (especially posted nights); only missing added nights freeze.
  for(let at=Date.parse(civil(hint.end_at)+'T00:00Z');at<Date.parse(input.newEnd!+'T00:00Z');at+=86400000){
   const date=new Date(at).toISOString().slice(0,10);if(existing.has(date))continue;
   const endDate=new Date(at+86400000).toISOString().slice(0,10);
   const price=await quoteStoredRates(tx,{...s,roomTypeId,begin:date,end:endDate});
   for(const n of price.nights)nights.push({date:n.date,cents:String(n.cents),room_type_id:roomTypeId,source:'public_calendar',rate_id:n.rateId,rate_revision:n.revision,locked_by:null,posted:false});
  }
  nights.sort((a,b)=>a.date.localeCompare(b.date));
 }
 const expectedTotalCents=pricingUnavailable?null:hint.kind==='hourly'||input.action==='move'&&input.priceMode==='keep_rate'?beforeTotalCents:b01Money(nights.filter(x=>x.date>=civil(new Date(begin))&&x.date<civil(new Date(end))).reduce((n,x)=>n+BigInt(x.cents),0n));
 const originals=await originalDeposits(tx,s,id);
 const held=b01Money(originals.reduce((n,r)=>n+BigInt(r.remainingCents),0n));
 const result={id,action:input.action,revision:res.revision as number,status:res.status as string,kind:res.kind as string,businessDay,pricingUnavailable,beforeTotalCents,expectedTotalCents,deltaCents:expectedTotalCents===null||beforeTotalCents===null?null:expectedTotalCents-beforeTotalCents,oldRoomId:res.held_room_id as string,roomId,roomTypeId:roomTypeId as string,begin:hint.kind==='hourly'?begin:civil(new Date(begin)),end:hint.kind==='hourly'?end:civil(new Date(end)),priceMode:input.priceMode,roomLocked:input.roomLocked??res.room_locked,bookingDepositHeldCents:held,refundableOriginals:originals};
 const assignedAfter=!!(result.roomLocked||res.status==='checked_in'||input.roomId||res.assigned_room_id);
 return {...result,assignedAfter,quoteVersion:token(s,'b02.'+input.action,businessDay,[result,input,nights]),nights,oldNights,current,res,beginAt:begin,endAt:end,blockedUntil:until};
}
function publicPlan(p:Awaited<ReturnType<typeof plan>>){const {nights,oldNights,current,res,beginAt,endAt,blockedUntil,assignedAfter,...safe}=p;return {...safe,oldRoomId:res.assigned_room_id||res.status==='checked_in'?safe.oldRoomId:null,roomId:assignedAfter?safe.roomId:null,nights:nights.map(n=>({date:n.date,cents:Number(n.cents),posted:n.posted,source:n.source}))};}
async function financialGate(tx:PoolClient,s:Scope){await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['2a-money/'+s.tenantId+'/'+s.propertyId]);}
export function changePreview(db:Database,s:Scope,r:string,input:Record<string,unknown>){
 const id=uid(r),data=request(input);
 return withEmployeeScope(db,s,async(tx,roles)=>{if(!roles.some(r=>bookingRoles.includes(r as typeof bookingRoles[number])))throw fail('INVENTORY_ROLE_REQUIRED',403);await financialGate(tx,s);return publicPlan(await plan(tx,s,id,data));});
}
async function writeNights(tx:PoolClient,s:Scope,id:string,p:Awaited<ReturnType<typeof plan>>,op:string,command:string){
 const args=[...k(s),id];
 if(p.expectedTotalCents===null||p.beforeTotalCents===null)throw fail('HOURLY_RATE_NOT_CONFIGURED');
 // Append a tombstone for removed unposted dates. Existing posted nights may
 // never disappear; both the application and DB trigger enforce this.
 for(const n of p.oldNights)if(!p.nights.some(x=>x.date===n.date)){
  if(n.posted)throw fail('POSTED_NIGHT_IMMUTABLE');
  await tx.query(`INSERT INTO pms_app.reservation_nightly_price_versions(tenant_id,property_id,reservation_id,room_type_id,stay_date,cents,source,currency,rate_id,rate_revision,locked_by,version,active)
   SELECT tenant_id,property_id,reservation_id,room_type_id,stay_date,cents,source,currency,rate_id,rate_revision,locked_by,version+1,false FROM pms_app.reservation_nightly_price_versions WHERE (tenant_id,property_id,reservation_id,stay_date)=($1,$2,$3,$4) ORDER BY version DESC LIMIT 1`,[...args,n.date]);
 }
 for(const n of p.nights)if(!n.posted){
  const old=p.oldNights.find(x=>x.date===n.date);
  // Effective charges are not raw frozen weights. Extension preserves every
  // existing snapshot verbatim, including an earlier manual price delta.
  if(old&&(p.action==='extend'||p.action==='move'&&(n.date<p.businessDay||n.date>=p.end)||n.cents===old.cents&&n.room_type_id===old.room_type_id&&n.source===old.source&&n.rate_id===old.rate_id&&n.rate_revision===old.rate_revision&&n.locked_by===old.locked_by))continue;
  await tx.query(`INSERT INTO pms_app.reservation_nightly_prices(tenant_id,property_id,reservation_id,room_type_id,stay_date,cents,source,currency,rate_id,rate_revision,locked_by) VALUES($1,$2,$3,$4,$5,$6,$7,'CNY',$8,$9,$10)`,[...args,n.room_type_id,n.date,n.cents,n.source,n.rate_id,n.rate_revision,n.locked_by]);
 }
 const delta=p.expectedTotalCents-p.beforeTotalCents;
 const {rows:[adjustment]}=await tx.query(`INSERT INTO pms_app.price_adjustments(tenant_id,property_id,id,reservation_id,before_cents,after_cents,delta_cents,abs_delta_cents,reason,source,actor_id,authorized_by,command,operation_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'system_auto',$10,NULL,$11,$12) RETURNING sequence`,[...k(s),randomUUID(),id,p.beforeTotalCents,p.expectedTotalCents,delta,Math.abs(delta),'reservation_'+p.action,s.actorId,command,op]);
 await tx.query('INSERT INTO pms_app.reservation_price_baselines(tenant_id,property_id,id,reservation_id,total_cents,adjustment_sequence,actor_id,command,operation_id,night_amounts) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',[...k(s),randomUUID(),id,p.expectedTotalCents,adjustment.sequence,s.actorId,command,op,JSON.stringify(p.nights.filter(n=>n.date>=p.begin&&n.date<p.end).map(n=>({date:n.date,cents:n.cents})))]);
}
export async function changeStay(db:Database,s:Scope,op:string,r:string,action:'move'|'reschedule'|'extend',input:Record<string,unknown>){
 const id=uid(r);if(input.quoteVersion===undefined||input.expectedTotalCents===undefined)await malformedOrTerminal(db,s,id);
 const data=request(input,action),quote=input.quoteVersion,expected=amount(input.expectedTotalCents);
 if(typeof quote!=='string'||!/^[a-f0-9]{64}$/.test(quote))throw invalid();
 const command='b02.'+action;
 return runPropertyCommand(db,s,{name:command,roles:bookingRoles,async execute(tx){
  const p=await plan(tx,s,id,data,true);
  if(p.quoteVersion!==quote||p.expectedTotalCents!==expected)throw fail('STAY_CHANGE_QUOTE_CHANGED');
  await tx.query("SELECT set_config('pms.reservation_write_version','0008',true),set_config('pms.settlement_write_version','0011',true)");
  await tx.query('UPDATE pms_app.reservations SET room_type_id=$4,held_room_id=$5,assigned_room_id=$6,begin_at=$7,end_at=$8,blocked_until=$9,room_locked=$10,revision=revision+1 WHERE (tenant_id,property_id,id)=($1,$2,$3)',[...k(s),id,p.roomTypeId,p.roomId,p.assignedAfter?p.roomId:null,p.beginAt,p.endAt,p.blockedUntil,p.roomLocked]);
  if(p.kind==='overnight'&&!(action==='move'&&data.priceMode==='keep_rate'))await writeNights(tx,s,id,p,op,command);
  let cleaningTaskId:string|null=null;
  if(p.res.status==='checked_in'&&p.oldRoomId!==p.roomId){
   cleaningTaskId=randomUUID();await tx.query('INSERT INTO pms_app.cleaning_orders(tenant_id,property_id,id,reservation_id,room_id) VALUES($1,$2,$3,$4,$5)',[...k(s),cleaningTaskId,id,p.oldRoomId]);
  }
  return {receipt:{id,revision:p.revision+1,roomId:p.assignedAfter?p.roomId:null,oldRoomId:p.res.assigned_room_id||p.res.status==='checked_in'?p.oldRoomId:null,priceTotalCents:p.expectedTotalCents,deltaCents:p.deltaCents,cleaningTaskId,begin:p.begin,end:p.end,roomLocked:p.roomLocked},event:{topic:'inventory.changed',subjectId:id}};
 }},op,{id,...data,quote,expected});
}
function refunds(s:Scope,v:unknown){if(!Array.isArray(v)||v.length>30)throw invalid();const list=v.map(x=>{if(!x||typeof x!=='object'||Array.isArray(x))throw invalid();const r=x as Record<string,unknown>;if(!isPaymentMethod(s,r.method))throw invalid();const n=amount(r.cents);if(!n)throw invalid();return {originalId:uid(r.originalId),method:r.method as string,cents:n};}).sort((a,b)=>a.originalId.localeCompare(b.originalId));if(new Set(list.map(x=>x.originalId)).size!==list.length)throw invalid();return list;}
export async function cancelStay(db:Database,s:Scope,op:string,r:string,action:'cancel'|'no_show',input:Record<string,unknown>){
 const id=uid(r);if(input.quoteVersion===undefined)await malformedOrTerminal(db,s,id);
 const data=request(input,action),quote=input.quoteVersion,forfeited=amount(input.forfeitedCents),parts=refunds(s,input.refunds);
 if(typeof quote!=='string'||!/^[a-f0-9]{64}$/.test(quote))throw invalid();
 const command='b02.'+action;
 return runPropertyCommand(db,s,{name:command,roles:bookingRoles,async execute(tx){
  const p=await plan(tx,s,id,data,true);if(p.quoteVersion!==quote)throw fail('STAY_CHANGE_QUOTE_CHANGED');
  const returned=parts.reduce((n,x)=>n+BigInt(x.cents),0n);
  if(returned+BigInt(forfeited)!==BigInt(p.bookingDepositHeldCents))throw fail('BOOKING_DEPOSIT_DISPOSITION_MISMATCH');
  await tx.query("SELECT set_config('pms.settlement_write_version','0011',true),set_config('pms.reservation_write_version','0008',true)");
  for(const f of parts){const original=p.refundableOriginals.find(x=>x.id===f.originalId);if(!original||original.method!==f.method||f.cents>original.remainingCents)throw fail('BOOKING_DEPOSIT_REFUND_MISMATCH');
   await postFolioEntry(tx,s,{id,category:'booking_deposit',amount:f.cents,method:f.method,originalId:f.originalId},p.businessDay,{operationId:op,command});
  }
  let left=BigInt(forfeited);
  for(const source of p.refundableOriginals){const available=BigInt(source.remainingCents)-BigInt(parts.find(x=>x.originalId===source.id)?.cents??0);const used=available<left?available:left;if(used>0n){
   await tx.query(`INSERT INTO pms_app.folio_entries(tenant_id,property_id,id,reservation_id,category,cents,method,original_id,transfer_id,actor_id,room_id,room_type_id,business_day) VALUES($1,$2,$3,$4,'booking_deposit',$5,NULL,$6,$7,$8,$9,$10,$11)`,[...k(s),randomUUID(),id,String(-used),source.id,randomUUID(),s.actorId,p.roomId,p.roomTypeId,p.businessDay]);left-=used;
  }}
  if(left!==0n)throw fail('BOOKING_DEPOSIT_DISPOSITION_MISMATCH');
  await tx.query('INSERT INTO pms_app.booking_deposit_dispositions(tenant_id,property_id,reservation_id,status,forfeited_cents,refunded_cents,business_day,actor_id,command,operation_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',[...k(s),id,action==='cancel'?'cancelled':'no_show',forfeited,String(returned),p.businessDay,s.actorId,command,op]);
  await tx.query('UPDATE pms_app.reservations SET status=$4,revision=revision+1 WHERE (tenant_id,property_id,id)=($1,$2,$3)',[...k(s),id,action==='cancel'?'cancelled':'no_show']);
  return {receipt:{id,status:action==='cancel'?'cancelled':'no_show',revision:p.revision+1,bookingDepositHeldCents:0,stayDepositHeldCents:0,postedBalanceCents:0,refundedCents:Number(returned),forfeitedCents:forfeited},event:{topic:'inventory.changed',subjectId:id}};
 }},op,{id,...data,quote,forfeited,refunds:JSON.stringify(parts)});
}

async function malformedOrTerminal(db:Database,s:Scope,id:string):Promise<never>{
 return withEmployeeScope(db,s,async(tx,roles)=>{
  if(!roles.some(r=>bookingRoles.includes(r as typeof bookingRoles[number])))throw fail('INVENTORY_ROLE_REQUIRED',403);
  const r=(await tx.query('SELECT status FROM pms_app.reservations WHERE (tenant_id,property_id,id)=($1,$2,$3)',[...k(s),id])).rows[0];
  if(!r||!['confirmed','checked_in'].includes(r.status))throw fail('RESERVATION_TERMINAL');
  throw invalid();
 });
}
