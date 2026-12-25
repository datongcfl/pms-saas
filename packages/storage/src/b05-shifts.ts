import {randomUUID} from 'node:crypto';
import type {PoolClient} from 'pg';
import type {Database} from './postgres.js';
import {runPropertyCommand} from './command.js';
import {withEmployeeScope} from './scope.js';
import {InventoryError,bookingRoles} from './inventory.js';
import {day,token} from './settlement.js';
import {uid,type Role} from '../../identity/src/types.js';

type Scope=Parameters<typeof withEmployeeScope>[1];
type Fields=Record<string,unknown>;
export type ShiftStaff={userId:string;label:string};
export type ShiftRoster=()=>Promise<readonly ShiftStaff[]>;
const key=(s:Scope)=>[s.tenantId,s.propertyId];
const fail=(code:string,status=409)=>new InventoryError(status,code);
const invalid=()=>fail('INVALID_SHIFT_INPUT',422);
export const shiftRole=(s:Scope,roles:readonly Role[])=>s.activeRole??(['frontdesk','manager','admin'] as const).find(r=>roles.includes(r));
function cents(n:unknown):number{if(typeof n!=='number'||!Number.isSafeInteger(n)||n<0)throw invalid();return n;}
function safe(value:string|bigint):number{
 const n=BigInt(value);
 if(n<BigInt(Number.MIN_SAFE_INTEGER)||n>BigInt(Number.MAX_SAFE_INTEGER))throw fail('SHIFT_AMOUNT_OUT_OF_RANGE');
 return Number(n);
}
function version(input:Fields){if(typeof input.version!=='string'||!/^[0-9a-f]{64}$/.test(input.version))throw invalid();return input.version;}
async function projection(tx:PoolClient,s:Scope,roles:readonly Role[]){
 const working=shiftRole(s,roles);
 if(!working||working==='housekeeping'||!roles.includes(working))throw fail('STORE_ROLE_REQUIRED',403);
 await tx.query("SELECT set_config('pms.active_role',$1,true)",[working]);
 return working;
}
async function sourceTotals(tx:PoolClient,s:Scope,source:{shiftId:string}|{afterShiftId:string|null}){
 // Only externally settled folio rows get an allocation. A group payment's
 // allocation rows sum to the actual amount; its parent transaction is not added.
 const pending='afterShiftId' in source;
  let rows:{method:string;count:string;received:string;refunded:string}[];
  if(s.b05ShiftReadReady){
    // The 0022 read projection checks the cashier authority once instead of
    // reevaluating b05_cashier()/inventory_staff() for every receipt row.
    const boundary=pending?source.afterShiftId:source.shiftId;
    const fn=pending?'b05_pending_totals':'b05_shift_totals';
    ({rows}=await tx.query<{method:string;count:string;received:string;refunded:string}>(
      `SELECT method,receipt_count AS count,received,refunded FROM pms_app.${fn}($1::uuid)`,[boundary]));
  } else {
    const table=pending?'shift_receipt_queue':'shift_receipt_allocations';
    const interval=pending?'a.waiting_at_capture AND (a.after_shift_id=$3::uuid OR (a.after_shift_id IS NULL AND $3::uuid IS NULL))':'a.shift_id=$3::uuid';
    ({rows}=await tx.query<{method:string;count:string;received:string;refunded:string}>(`
      SELECT f.method,count(*)::text AS count,
         COALESCE(sum(f.cents) FILTER(WHERE f.cents>0),0)::text AS received,
         -COALESCE(sum(f.cents) FILTER(WHERE f.cents<0),0) AS refunded
      FROM pms_app.${table} a
      JOIN pms_app.folio_entries f ON (f.tenant_id,f.property_id,f.id)=(a.tenant_id,a.property_id,a.folio_id)
      WHERE (a.tenant_id,a.property_id)=($1,$2) AND ${interval}
      GROUP BY f.method ORDER BY f.method`,[...key(s),pending?source.afterShiftId:source.shiftId]));
  }
 const byMethod=rows.map(row=>({method:row.method,count:safe(row.count),receivedCents:safe(row.received),
   refundedCents:safe(row.refunded),netCents:safe(BigInt(row.received)-BigInt(row.refunded))}));
 const sum=(field:'count'|'receivedCents'|'refundedCents'|'netCents')=>safe(byMethod.reduce((n,x)=>n+BigInt(x[field]),0n));
 return {count:sum('count'),receivedCents:sum('receivedCents'),refundedCents:sum('refundedCents'),
   netCents:sum('netCents'),cashNetCents:byMethod.find(x=>x.method==='cash')?.netCents??0,byMethod};
}
async function snapshot(tx:PoolClient,s:Scope,roster:ShiftRoster,working:Role){
 const businessDay=await day(tx,s);
 const {rows:[pointer]}=await tx.query(`SELECT active_shift_id,active_owner_id,last_closed_shift_id,has_unattributed_prior FROM pms_app.shift_state
   WHERE (tenant_id,property_id)=($1,$2)`,key(s));
 const shiftId=(pointer?.active_shift_id??null) as string|null, ownerId=(pointer?.active_owner_id??null) as string|null;
 const state=shiftId?'open':pointer?.last_closed_shift_id?'sealed':'unopened';
 const staff=shiftId?await roster():[];
 const takeoverRequired=!!shiftId&&ownerId!==s.actorId&&(working==='admin'||working==='manager')&&!staff.some(x=>x.userId===ownerId);
 const canOperate=state!=='open'||ownerId===s.actorId||takeoverRequired;
 const current=shiftId&&canOperate?(await tx.query(`SELECT opening_cash_cents::text amount FROM pms_app.shift_sessions WHERE (tenant_id,property_id,id)=($1,$2,$3)`,[...key(s),shiftId])).rows[0]:undefined;
 if(shiftId&&canOperate&&!current)throw fail('SHIFT_STATE_INCONSISTENT',503);
 const openingCashCents=current?safe(current.amount):null;
 const summary=shiftId&&canOperate?await sourceTotals(tx,s,{shiftId}):null;
 const successors=shiftId&&canOperate?staff.filter(v=>v.userId!==ownerId):[];
 // Receipts while the desk is sealed are not charged to the prior employee.
 // A receipt arriving after an opening preview also demands a fresh review.
 const pendingSummary=!shiftId&&canOperate?await sourceTotals(tx,s,{afterShiftId:pointer?.last_closed_shift_id??null}):null;
 const pendingCount=pendingSummary?.count??0;
 // Immutable, uniquely allocated receipts: a new cash-in and offsetting refund
 // change the count even when their net is zero. No timestamp/label-based cut.
 const stamp=canOperate?token(s,'shift.preview',businessDay,[state,shiftId,ownerId,takeoverRequired,working,pointer?.last_closed_shift_id??null,openingCashCents,pendingSummary,summary,successors.map(x=>x.userId)]):null;
 return {state,shiftId,ownerId,canOperate,takeoverRequired,businessDay,openingCashCents,pendingCount,pendingSummary,summary,successors,version:stamp,unattributedPrior:pointer?.has_unattributed_prior===true};
}
export function shiftPreview(db:Database,s:Scope,roster:ShiftRoster){
 return withEmployeeScope(db,s,async(tx,roles)=>{
   const working=await projection(tx,s,roles);
   return snapshot(tx,s,roster,working);
 },true);
}
const recordSession=(tx:PoolClient,s:Scope,id:string,ownerId:string,opening:number,command:string,operationId:string)=>tx.query(
 `INSERT INTO pms_app.shift_sessions (tenant_id,property_id,id,owner_id,opening_cash_cents,actor_id,command,operation_id)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,[...key(s),id,ownerId,opening,s.actorId,command,operationId]);
export function openShift(db:Database,s:Scope,op:string,input:Fields,roster:ShiftRoster){
 const reviewed=version(input),opening=cents(input.openingCashCents);
 return runPropertyCommand(db,s,{name:'shift.open',roles:bookingRoles,authorize:async(tx,roles)=>{await projection(tx,s,roles);},
   async execute(tx){
     const cut=await snapshot(tx,s,roster,(await tx.query("SELECT current_setting('pms.active_role') AS role")).rows[0].role as Role);
     if(cut.state==='open')throw fail('SHIFT_ALREADY_OPEN');
     if(!cut.pendingSummary)throw fail('SHIFT_STATE_INCONSISTENT',503);
     if(cut.version!==reviewed)throw fail('SHIFT_PREVIEW_STALE');
     // The opening amount describes the actual reserve, excluding the net
     // payments made after the previous cut. Never count the cash twice.
     const expectedCashCents=safe(BigInt(opening)+BigInt(cut.pendingSummary.cashNetCents));
     const id=randomUUID();await recordSession(tx,s,id,s.actorId,opening,'shift.open',op);
     return {receipt:{shiftId:id,ownerId:s.actorId,businessDay:cut.businessDay,openingCashCents:opening,pendingCashNetCents:cut.pendingSummary.cashNetCents,pendingCount:cut.pendingCount,expectedCashCents,state:'open'},event:{topic:'shift.opened',subjectId:id}};
   }
 },op,{version:reviewed,openingCashCents:opening});
}
export function closeShift(db:Database,s:Scope,op:string,kind:'handover'|'seal',input:Fields,roster:ShiftRoster,confirm:(userId:string)=>Promise<boolean>){
 const name='shift.'+kind,reviewed=version(input),counted=cents(input.countedCashCents);
 const reason=input.discrepancyReason??null;
 if(reason!==null&&reason!=='count_short'&&reason!=='count_over'&&reason!=='other')throw invalid();
 if(input.takeoverConfirmed!=null&&typeof input.takeoverConfirmed!=='boolean')throw invalid();
 const takeoverConfirmed=input.takeoverConfirmed===true;
 const handing=kind==='handover';
 const successor=handing?uid(input.successorId):null;
 const nextOpening=handing?cents(input.nextOpeningCashCents):null;
 if(handing?input.closeReason!=null:(input.closeReason!=='no_successor'||input.successorId!=null||input.successorPassword!=null||input.nextOpeningCashCents!=null))throw invalid();
 const petty=input.pettyCashCents!=null?cents(input.pettyCashCents):null;
 return runPropertyCommand(db,s,{name,roles:bookingRoles,authorize:async(tx,roles)=>{await projection(tx,s,roles);},
   async execute(tx){
     const cut=await snapshot(tx,s,roster,(await tx.query("SELECT current_setting('pms.active_role') AS role")).rows[0].role as Role);
     if(cut.state!=='open'||!cut.shiftId)throw fail('SHIFT_NOT_OPEN');
     if(!cut.canOperate||!cut.summary||cut.openingCashCents===null)throw fail('SHIFT_NOT_OWNER',403);
     if(cut.version!==reviewed)throw fail('SHIFT_PREVIEW_STALE');
     if(cut.takeoverRequired!==takeoverConfirmed)throw fail('SHIFT_TAKEOVER_CONFIRMATION_REQUIRED');
     if(!handing&&cut.successors.length)throw fail('SHIFT_SUCCESSOR_AVAILABLE');
     if(handing&&!cut.successors.some(x=>x.userId===successor))throw fail('SHIFT_SUCCESSOR_UNAVAILABLE');
     if(petty!==null&&petty!==cut.openingCashCents)throw invalid();
     const expected=safe(BigInt(cut.openingCashCents)+BigInt(cut.summary.cashNetCents)),variance=safe(BigInt(counted)-BigInt(expected));
     if(variance!==0&&reason===null)throw fail('SHIFT_VARIANCE_REASON_REQUIRED',422);
     if((variance>=0&&reason==='count_short')||(variance<=0&&reason==='count_over')||(variance===0&&reason!==null))throw invalid();
     if(successor&&!await confirm(successor))throw fail('SHIFT_SUCCESSOR_CONFIRMATION_REQUIRED',403);
     const nextId=handing?randomUUID():null;
     await tx.query(`INSERT INTO pms_app.shift_closures (tenant_id,property_id,shift_id,successor_id,next_shift_id,kind,business_day,opening_cash_cents,
       expected_cash_cents,counted_cash_cents,variance_cents,net_cents,cash_net_cents,summary,preview_version,discrepancy_reason,close_reason,actor_id,command,operation_id,owner_id,takeover_reason)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15,$16,$17,$18,$19,$20,$21,$22)`,
       [...key(s),cut.shiftId,successor,nextId,kind,cut.businessDay,cut.openingCashCents,expected,counted,variance,cut.summary.netCents,cut.summary.cashNetCents,
        JSON.stringify(cut.summary),reviewed,reason,handing?null:'no_successor',s.actorId,name,op,cut.ownerId,cut.takeoverRequired?'owner_ineligible':null]);
     if(nextId&&successor&&nextOpening!==null)await recordSession(tx,s,nextId,successor,nextOpening,name,op);
     return {receipt:{shiftId:cut.shiftId,ownerId:cut.ownerId,actorId:s.actorId,takeoverReason:cut.takeoverRequired?'owner_ineligible':null,successorId:successor,nextShiftId:nextId,kind,businessDay:cut.businessDay,
       expectedCashCents:expected,countedCashCents:counted,varianceCents:variance,netCents:cut.summary.netCents,cashNetCents:cut.summary.cashNetCents},
       event:{topic:handing?'shift.handed_over':'shift.sealed',subjectId:cut.shiftId}};
   }
 },op,{version:reviewed,takeoverConfirmed,countedCashCents:counted,discrepancyReason:reason,successorId:successor,nextOpeningCashCents:nextOpening,pettyCashCents:petty,closeReason:handing?null:'no_successor'});
}
export function shiftHistory(db:Database,s:Scope,cursor:unknown){
 const after=cursor==null?null:uid(cursor);
 return withEmployeeScope(db,s,async(tx,roles)=>{
   const active=await projection(tx,s,roles);
   const {rows}=await tx.query(`SELECT c.shift_id AS "shiftId",c.actor_id AS "actorId",c.owner_id AS "ownerId",c.takeover_reason AS "takeoverReason",c.successor_id AS "successorId",c.kind,
      c.closed_at AS "closedAt",to_char(c.business_day,'YYYY-MM-DD') AS "businessDay",c.opening_cash_cents,c.expected_cash_cents,c.counted_cash_cents,
      c.variance_cents,c.net_cents,c.cash_net_cents,c.discrepancy_reason AS "discrepancyReason",c.close_reason AS "closeReason",c.summary
      FROM pms_app.shift_closures c
      WHERE (c.tenant_id,c.property_id)=($1,$2) AND ($3::boolean OR c.owner_id=$4 OR c.successor_id=$4 OR c.actor_id=$4)
      AND ($5::uuid IS NULL OR (c.closed_at,c.shift_id)<(SELECT b.closed_at,b.shift_id FROM pms_app.shift_closures b WHERE (b.tenant_id,b.property_id,b.shift_id)=($1,$2,$5)))
      ORDER BY c.closed_at DESC,c.shift_id DESC LIMIT 31`,[...key(s),active==='manager'||active==='admin',s.actorId,after]);
   const items=rows.slice(0,30).map(({opening_cash_cents,expected_cash_cents,counted_cash_cents,variance_cents,net_cents,cash_net_cents,...row})=>({...row,
     openingCashCents:safe(opening_cash_cents),expectedCashCents:safe(expected_cash_cents),countedCashCents:safe(counted_cash_cents),varianceCents:safe(variance_cents),netCents:safe(net_cents),cashNetCents:safe(cash_net_cents)}));
   return {items,nextCursor:rows.length>30?rows[29].shiftId:null};
 });
}

// A closed shift's own allocated external receipts, in the same access scope
// as history. The closure summary is never used to invent individual lines.
export function shiftDetail(db:Database,s:Scope,id:string): Promise<any>{
 const shiftId=uid(id);
 return withEmployeeScope(db,s,async(tx,roles)=>{
  const active=await projection(tx,s,roles);
  const all=active==='manager'||active==='admin';
  const closure=await tx.query(`SELECT c.shift_id AS "shiftId",c.actor_id AS "actorId",c.owner_id AS "ownerId",
     c.takeover_reason AS "takeoverReason",c.successor_id AS "successorId",c.kind,c.closed_at AS "closedAt",
     to_char(c.business_day,'YYYY-MM-DD') AS "businessDay",c.opening_cash_cents,c.expected_cash_cents,
     c.counted_cash_cents,c.variance_cents,c.net_cents,c.cash_net_cents,c.discrepancy_reason AS "discrepancyReason",
     c.close_reason AS "closeReason",c.summary
    FROM pms_app.shift_closures c WHERE (c.tenant_id,c.property_id,c.shift_id)=($1,$2,$3)
     AND ($4::boolean OR c.owner_id=$5 OR c.successor_id=$5 OR c.actor_id=$5)`,[...key(s),shiftId,all,s.actorId]);
  if(closure.rowCount!==1)throw fail('SHIFT_NOT_FOUND',404);
  const lines=await tx.query(`SELECT f.id AS "folioId",f.reservation_id AS "reservationId",f.room_id AS "roomId",
     f.room_type_id AS "roomTypeId",f.category,f.method,f.cents::text AS cents,f.created_at AS "createdAt"
    FROM pms_app.shift_receipt_allocations a
    JOIN pms_app.folio_entries f ON (f.tenant_id,f.property_id,f.id)=(a.tenant_id,a.property_id,a.folio_id)
    WHERE (a.tenant_id,a.property_id,a.shift_id)=($1,$2,$3)
    ORDER BY f.created_at,f.id`,[...key(s),shiftId]);
  const c=closure.rows[0] as Record<string,any>;
  return {...c,
   openingCashCents:safe(c.opening_cash_cents),expectedCashCents:safe(c.expected_cash_cents),
   countedCashCents:safe(c.counted_cash_cents),varianceCents:safe(c.variance_cents),
   netCents:safe(c.net_cents),cashNetCents:safe(c.cash_net_cents),
   lines:lines.rows.map(row=>({...row,cents:safe(row.cents)}))};
 });
}
