import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { uid } from '../../identity/src/types.js';
import { runPropertyCommand } from './command.js';
import { cents } from './folio.js';
import { bookingRoles, InventoryError } from './inventory.js';
import type { Database } from './postgres.js';
import { validateMiscReadAmounts } from './settlement.js';
import { withEmployeeScope } from './scope.js';

type Scope = Parameters<typeof withEmployeeScope>[1];
type Kind = 'charge' | 'void' | 'reduce';
const admin = ['admin'] as const;
export const miscRoles = {'misc.charge':bookingRoles,'misc.void':admin,'misc.reduce':admin} as const;
const problem=(status:number, code:string)=>new InventoryError(status,code);
const key=(s:Scope,r:string)=>[s.tenantId,s.propertyId,r];

function expectedDay(value:unknown) {
  if(typeof value!=='string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)
    || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0,10)!==value)
    throw problem(422,'INVALID_MISC_INPUT');
  return value;
}
async function lockedDay(tx:PoolClient,s:Scope) {
  const {rows:[row]}=await tx.query('SELECT business_day::text AS day FROM pms_app.business_days WHERE (tenant_id,property_id)=($1,$2) FOR SHARE',[s.tenantId,s.propertyId]);
  if(!row)throw problem(409,'BUSINESS_DAY_UNSET');
  return row.day as string;
}
function item(value:unknown):string {
  if(typeof value!=='string' || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value))throw problem(422,'INVALID_MISC_INPUT');
  const text=value.normalize('NFKC').trim();
  if(!text || [...text].length>60 || /(?:\d[\s().+\-]*){7,}|\S+@\S+/u.test(text))throw problem(422,'INVALID_MISC_INPUT');
  return text;
}
export function signedCents(raw:string|bigint) {
  const amount=BigInt(raw);
  if(amount>BigInt(Number.MAX_SAFE_INTEGER)||amount< -BigInt(Number.MAX_SAFE_INTEGER))throw problem(409,'AMOUNT_OUT_OF_RANGE');
  return Number(amount);
}

// The authorization and business-day fence precede the reservation lock, shared
// with single and linked settlement. A locked reservation serializes its entire
// append-only ledger; the original rows do not require UPDATE privileges.
export function writeMisc(db:Database,s:Scope,op:string,reservation:string,kind:Kind,source:string|null,input:Record<string,unknown>) {
  const r=uid(reservation),expected=expectedDay(input.businessDay),original=source===null?null:uid(source);
  const allowed=['role','selectionVersion','businessDay',...(kind==='void'?[]:['cents']),...(kind==='charge'?['label']:['reasonCode'])];
  if(Object.keys(input).some(k=>!allowed.includes(k)))throw problem(422,'INVALID_MISC_INPUT');
  const label=kind==='charge'?item(input.label):null;
  const rawReason=input.reasonCode;
  if(kind!=='charge' && (typeof rawReason!=='string' || !['ENTRY_ERROR','DUPLICATE','AMOUNT_CORRECTION','OTHER'].includes(rawReason)))
    throw problem(422,'INVALID_MISC_REASON');
  const reasonCode=kind==='charge'?null:rawReason as string;
  const requested=kind==='void'?null:cents(input.cents);
  const command=`misc.${kind}` as const;
  return runPropertyCommand(db,s,{name:command,roles:miscRoles[command],async execute(tx){
    const d=await lockedDay(tx,s);
    if(d!==expected)throw problem(409,'STALE_BUSINESS_DAY');
    const k=key(s,r);
    const {rows:[stay]}=await tx.query('SELECT status FROM pms_app.reservations WHERE (tenant_id,property_id,id)=($1,$2,$3) FOR UPDATE',k);
    if(!stay)throw problem(404,'RESERVATION_NOT_FOUND');
    const closedReduction=stay.status==='checked_out' && kind==='reduce';
    if(stay.status!=='checked_in'&&!closedReduction)throw problem(409,'STAY_NOT_ACTIVE');
    let signed:number;
    if(kind==='charge'){
      signed=requested!;
    }else{
      const {rows:[charge]}=await tx.query(`SELECT m.business_day::text AS original_day,m.cents::text AS amount,
         (m.cents + COALESCE((SELECT sum(x.cents) FROM pms_app.misc_entries x WHERE
          (x.tenant_id,x.property_id,x.reservation_id,x.original_id)=(m.tenant_id,m.property_id,m.reservation_id,m.id)),0))::text remaining
         FROM pms_app.misc_entries m WHERE (m.tenant_id,m.property_id,m.reservation_id,m.id)=($1,$2,$3,$4) AND m.kind='charge'`,[...k,original]);
      if(!charge)throw problem(404,'MISC_ORIGINAL_NOT_FOUND');
      const remaining=BigInt(charge.remaining);
      if(kind==='void'){
        if(charge.original_day!==d||remaining!==BigInt(charge.amount))throw problem(409,'MISC_VOID_NOT_ALLOWED');
        signed=-signedCents(remaining);
      }else{
        if(charge.original_day>=d || !(await tx.query('SELECT 1 FROM pms_app.day_audits WHERE (tenant_id,property_id,business_day)=($1,$2,$3)',[s.tenantId,s.propertyId,charge.original_day])).rowCount)
          throw problem(409,'MISC_REDUCTION_NOT_ALLOWED');
        if(BigInt(requested!)>remaining)throw problem(409,'MISC_AMOUNT_EXCEEDS_REMAINING');
        signed=-requested!;
      }
    }
    const id=randomUUID();
    await tx.query(`INSERT INTO pms_app.misc_entries
      (tenant_id,property_id,reservation_id,id,kind,original_id,cents,business_day,label,actor_id,command,operation_id,reason_code)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,[...k,id,kind,original,signed,d,label,s.actorId,command,op,reasonCode]);
    // Reuse the real order and reconciliation projections before committing.
    const pendingRefundCents=await validateMiscReadAmounts(tx,s,r,d);
    return {receipt:{id,reservationId:r,originalId:original,kind,reasonCode,cents:signed,businessDay:d,afterCheckout:closedReduction,pendingRefundCents},event:{topic:'misc.changed',subjectId:r}};
  }},op,{reservationId:r,originalId:original,businessDay:expected,cents:requested,reasonCode,
    ...(label===null?{}:{itemDigest:createHash('sha256').update(label).digest('hex')})});
}
export function listMisc(db:Database,s:Scope,id:string){
  return withEmployeeScope(db,s,async(tx,roles)=>{
    if(!roles.some(r=>bookingRoles.some(v=>v===r)))throw problem(403,'STORE_ROLE_REQUIRED');
    const d=await lockedDay(tx,s),k=key(s,uid(id));
    const {rows:[stay]}=await tx.query('SELECT status FROM pms_app.reservations WHERE (tenant_id,property_id,id)=($1,$2,$3) FOR SHARE',k);
    if(!stay)throw problem(404,'RESERVATION_NOT_FOUND');
    const {rows}=await tx.query(`SELECT id,kind,label,after_checkout AS "afterCheckout",reason_code AS "reasonCode",cents::text,original_id AS "originalId",business_day::text AS "businessDay"
      FROM pms_app.misc_entries WHERE (tenant_id,property_id,reservation_id)=($1,$2,$3) ORDER BY created_at,id`,k);
    const offsets=new Map<string,bigint>(); let net=0n,pending=0n;
    for(const row of rows){const amount=BigInt(row.cents);net+=amount;if(row.afterCheckout)pending-=amount;if(row.originalId)offsets.set(row.originalId,(offsets.get(row.originalId)??0n)+amount);}
    // Only product labels from the latest 80 manual charges in this store.
    // Do not expose item prices, guests, orders, staff or another store's text.
    const {rows:recent}=await tx.query(`SELECT label FROM (SELECT label,created_at FROM pms_app.misc_entries
      WHERE tenant_id=$1 AND property_id=$2 AND kind='charge' ORDER BY created_at DESC,id DESC LIMIT 80) latest
      GROUP BY label ORDER BY max(created_at) DESC,label LIMIT 8`, [s.tenantId,s.propertyId]);
    return {businessDay:d,settlementClosed:stay.status==='checked_out',pendingRefundCents:signedCents(pending),suggestions:recent.map(row=>String(row.label)),netCents:signedCents(net),entries:rows.map(row=>({...row,cents:signedCents(row.cents),
      remainingCents:row.kind==='charge'?signedCents(BigInt(row.cents)+(offsets.get(row.id)??0n)):null}))};
  });
}
