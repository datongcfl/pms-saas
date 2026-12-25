// Statement evidence is not a cash flow. Nothing in this module writes a folio,
// affects the settlement of a stay, or allocates money to a cashier's shift.
import {createHash,randomUUID} from 'node:crypto';
import type {Database} from './postgres.js';
import {withEmployeeScope} from './scope.js';
import {runPropertyCommand} from './command.js';
import {uid} from '../../identity/src/types.js';
import {exact,parseReportDate,reportAccess,reportError,reportRange,reportRoles,type ReportScope} from './b06-reports.js';

const invalid=()=>reportError(422,'INVALID_CHANNEL_REPORT_INPUT');
const key=(s:ReportScope)=>[s.tenantId,s.propertyId];
function numberOfCents(v:unknown){if(typeof v!=='number'||!Number.isSafeInteger(v)||v<0)throw invalid();return v;}
function channel(v:unknown){if(typeof v!=='string'||! /^[A-Z0-9][A-Z0-9_-]{0,31}$/.test(v))throw invalid();return v;}
function opaque(v:unknown){
 // Keep original order references byte-for-byte as in the booking contract.
 if(typeof v!=='string'||v.length>128||!v.trim()||/[\x00-\x1f\x7f]/.test(v))throw invalid();
 return v;
}
const digest=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
export type ChannelAction='expected'|'actual';
const command=(action:ChannelAction)=>'report.channel_'+action;
export const channelCommands=['report.channel_expected','report.channel_actual'] as const;
export function recordChannelExpected(db:Database,s:ReportScope,op:string,input:Record<string,unknown>){
 const id=uid(input.reservationId),sale=numberOfCents(input.saleCents),commission=numberOfCents(input.commissionCents),
   subsidy=numberOfCents(input.subsidyCents),expected=numberOfCents(input.expectedSettlementCents),expectedDay=parseReportDate(input.expectedDay);
 if(BigInt(sale)-BigInt(commission)+BigInt(subsidy)!==BigInt(expected))throw invalid();
 const name=command('expected');
 return runPropertyCommand(db,s,{name,roles:reportRoles,authorize:(tx,roles)=>reportAccess(tx,s,roles),async execute(tx){
  const {rows:[r]}=await tx.query('SELECT channel_order_no FROM pms_app.reservations WHERE (tenant_id,property_id,id)=($1,$2,$3) FOR SHARE',[...key(s),id]);
  if(!r)throw reportError(404,'RESERVATION_NOT_FOUND');if(!r.channel_order_no)throw reportError(409,'CHANNEL_ORDER_NO_REQUIRED');
  const written=await tx.query(`INSERT INTO pms_app.channel_expectations
   (tenant_id,property_id,reservation_id,sale_cents,commission_cents,subsidy_cents,expected_settlement_cents,expected_day,actor_id,command,operation_id)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING`,[...key(s),id,sale,commission,subsidy,expected,expectedDay,s.actorId,name,op]);
  if(!written.rowCount)throw reportError(409,'CHANNEL_EXPECTATION_ALREADY_RECORDED');
  return {receipt:{id,recorded:true},event:{topic:'report.expectation_recorded',subjectId:id}};
 }},op,{reservationId:id,sale,commission,subsidy,expected,expectedDay});
}
export function recordChannelActual(db:Database,s:ReportScope,op:string,input:Record<string,unknown>){
 const source=channel(input.channel),original=opaque(input.channelOrderNo),ref=opaque(input.actualRef),value=numberOfCents(input.actualCents),
   departureDay=parseReportDate(input.departureDay),settledDay=parseReportDate(input.settledDay),name=command('actual');
 return runPropertyCommand(db,s,{name,roles:reportRoles,authorize:(tx,roles)=>reportAccess(tx,s,roles),async execute(tx){
  // This is a reconciliation lock, not a lock on payment processing. Multiple
  // partial statement lines for the same opaque key must retain a safe total.
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['b06-statement/'+digest([...key(s),source,original])]);
  const {rows:[previous]}=await tx.query('SELECT COALESCE(sum(actual_cents),0)::text AS amount FROM pms_app.channel_statement_lines WHERE (tenant_id,property_id,channel,channel_order_no)=($1,$2,$3,$4)',[...key(s),source,original]);
  exact(BigInt(previous.amount)+BigInt(value));
  const id=randomUUID(),written=await tx.query(`INSERT INTO pms_app.channel_statement_lines
   (tenant_id,property_id,id,channel,channel_order_no,actual_ref,actual_cents,departure_day,settled_day,actor_id,command,operation_id)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT DO NOTHING`,[...key(s),id,source,original,ref,value,departureDay,settledDay,s.actorId,name,op]);
  if(!written.rowCount)throw reportError(409,'CHANNEL_STATEMENT_ALREADY_RECORDED');
  return {receipt:{id,recorded:true},event:{topic:'report.statement_recorded',subjectId:id}};
 }},op,{referenceDigest:digest([source,original,ref]),actualCents:value,departureDay,settledDay});
}
const pageSize=50;
type Cursor=readonly [string,string];
function decodeCursor(value:unknown,fingerprint:string):Cursor|null{
 if(value===undefined)return null;
 if(typeof value!=='string'||!value||value.length>4096)throw invalid();
 try {
  const arr:unknown=JSON.parse(Buffer.from(value,'base64url').toString('utf8'));
  if(!Array.isArray(arr)||arr.length!==3||arr[0]!==fingerprint)throw invalid();
  return [channel(arr[1]),opaque(arr[2])];
 }catch{throw invalid();}
}
// Dates select candidate *keys*. Resolve the complete key in this property
// without a date predicate; otherwise a different departure date could make
// a real PMS booking look like an unmatched platform order.
const tableSql=`
 WITH by_date AS (
   SELECT r.channel,r.channel_order_no FROM pms_app.reservations r
    LEFT JOIN pms_app.stay_settlements s ON (s.tenant_id,s.property_id,s.reservation_id)=(r.tenant_id,r.property_id,r.id)
    WHERE (r.tenant_id,r.property_id)=($1,$2) AND r.channel_order_no IS NOT NULL
      AND COALESCE(s.business_day,(r.end_at AT TIME ZONE 'Asia/Shanghai')::date) BETWEEN $3::date AND $4::date
      AND ($5::text IS NULL OR r.channel=$5)
   UNION
   SELECT l.channel,l.channel_order_no FROM pms_app.channel_statement_lines l
    WHERE (l.tenant_id,l.property_id)=($1,$2) AND l.departure_day BETWEEN $3::date AND $4::date
      AND ($5::text IS NULL OR l.channel=$5)
 ), page AS (
    SELECT channel COLLATE "C" AS channel,channel_order_no COLLATE "C" AS channel_order_no FROM by_date
     WHERE $6::text IS NULL OR (channel COLLATE "C",channel_order_no COLLATE "C")>($6::text COLLATE "C",$7::text COLLATE "C")
     ORDER BY channel COLLATE "C",channel_order_no COLLATE "C" LIMIT 51
 )
 SELECT k.channel,k.channel_order_no AS "channelOrderNo",r.id AS "reservationId",
   to_char(COALESCE(s.business_day,(r.end_at AT TIME ZONE 'Asia/Shanghai')::date,actual.first_day),'YYYY-MM-DD') AS "departureDay",
   e.sale_cents::text AS "saleCents",e.commission_cents::text AS "commissionCents",e.subsidy_cents::text AS "subsidyCents",
   e.expected_settlement_cents::text AS expected,to_char(e.expected_day,'YYYY-MM-DD') AS "expectedDay",
   actual.total AS actual,actual.n,lines.detail,
   (actual.n>0 AND (actual.first_day<>actual.last_day OR
     (r.id IS NOT NULL AND actual.first_day<>COALESCE(s.business_day,(r.end_at AT TIME ZONE 'Asia/Shanghai')::date)))) AS mismatch
 FROM page k LEFT JOIN pms_app.reservations r ON (r.tenant_id,r.property_id,r.channel,r.channel_order_no)=($1,$2,k.channel,k.channel_order_no)
 LEFT JOIN pms_app.stay_settlements s ON (s.tenant_id,s.property_id,s.reservation_id)=(r.tenant_id,r.property_id,r.id)
 LEFT JOIN pms_app.channel_expectations e ON (e.tenant_id,e.property_id,e.reservation_id)=(r.tenant_id,r.property_id,r.id)
 CROSS JOIN LATERAL (SELECT sum(l.actual_cents)::text AS total,count(*)::int AS n,min(l.departure_day) AS first_day,max(l.departure_day) AS last_day
    FROM pms_app.channel_statement_lines l WHERE (l.tenant_id,l.property_id,l.channel,l.channel_order_no)=($1,$2,k.channel,k.channel_order_no)) actual
 CROSS JOIN LATERAL (SELECT coalesce(jsonb_agg(jsonb_build_object('actualRef',z.actual_ref,'actualCents',z.actual_cents,
      'settledDay',to_char(z.settled_day,'YYYY-MM-DD'),'departureDay',to_char(z.departure_day,'YYYY-MM-DD')) ORDER BY z.settled_day,z.actual_ref COLLATE "C"),'[]'::jsonb) AS detail
    FROM (SELECT l.actual_ref,l.actual_cents,l.settled_day,l.departure_day FROM pms_app.channel_statement_lines l
      WHERE (l.tenant_id,l.property_id,l.channel,l.channel_order_no)=($1,$2,k.channel,k.channel_order_no)
      ORDER BY l.settled_day,l.actual_ref COLLATE "C" LIMIT 50) z) lines
 ORDER BY k.channel COLLATE "C",k.channel_order_no COLLATE "C"`;

export function channelReport(db:Database,s:ReportScope,q:Record<string,unknown>,selectionVersion:number){
 const range=reportRange(q),source=q.channel===undefined?null:channel(q.channel),
  fingerprint=digest([s.tenantId,s.propertyId,s.actorId,s.activeRole,s.authorizationVersion,s.propertyVersion,selectionVersion,range.from,range.to,source]),cursor=decodeCursor(q.cursor,fingerprint);
 return withEmployeeScope(db,s,async(tx,roles)=>{
  await reportAccess(tx,s,roles);
  const {rows}=await tx.query(tableSql,[...key(s),range.from,range.to,source,cursor?.[0]??null,cursor?.[1]??null]);
  const nullable=(v:string|null)=>v===null?null:exact(v);
  const items=rows.slice(0,pageSize).map(row=>{
   const expected=nullable(row.expected),actual=nullable(row.actual);
   const difference=actual===null||expected===null?null:exact(BigInt(actual)-BigInt(expected));
   return {reservationId:row.reservationId,channel:row.channel,channelOrderNo:row.channelOrderNo,departureDay:row.departureDay,
    saleCents:nullable(row.saleCents),commissionCents:nullable(row.commissionCents),subsidyCents:nullable(row.subsidyCents),
    expectedSettlementCents:expected,expectedDay:row.expectedDay,actualSettlementCents:actual,differenceCents:difference,
    status:row.mismatch?'date_mismatch':row.reservationId===null?'platform_only':expected===null?'expected_unknown':actual===null?'unsettled':
      difference===0?'matched':difference!<0?'short':'over',lines:row.detail,lineCount:row.n,linesTruncated:row.n>pageSize};
  });
  const last=items.at(-1);return {tenantId:s.tenantId,propertyId:s.propertyId,role:s.activeRole,selectionVersion,authorizationVersion:s.authorizationVersion,propertyVersion:s.propertyVersion,...range,channel:source,
    cursor:q.cursor??null,items,nextCursor:rows.length>pageSize&&last?Buffer.from(JSON.stringify([fingerprint,last.channel,last.channelOrderNo])).toString('base64url'):null};
 },true);
}
