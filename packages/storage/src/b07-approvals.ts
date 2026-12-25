import {randomUUID} from 'node:crypto';
import type {PoolClient} from 'pg';
import {uid,type Role} from '../../identity/src/types.js';
import type {Database} from './postgres.js';
import {withEmployeeScope} from './scope.js';
import {runPropertyCommand} from './command.js';
import {bookingRoles,InventoryError} from './inventory.js';
import {token,day,auditPreviewTx,applyAuditTx} from './settlement.js';
import {checkPriceChange,applyCheckedPrice} from './b01-pricing.js';

type Scope=Parameters<typeof withEmployeeScope>[1];
type Kind='night-audit'|'price-adjust';
type Action={kind:Kind,reservationId:string|null,deltaCents:number|null,confirmZeroWeightSplit:boolean};
export type Binding={sessionId:string,selectionVersion:number};
export type Principal=Binding & {actorId:string,membershipVersion:number,grantVersion:number,role:Role};
const reviewers=['manager','admin'] as const;
export const approvalRoles={'approval.request':bookingRoles,'approval.approve':reviewers,'approval.reject':reviewers} as const;
const fail=(status:number,code:string)=>new InventoryError(status,code);
const key=(s:Scope)=>[s.tenantId,s.propertyId];
const cols='id,kind,status,requester_id AS "requesterId",requester_role AS "requesterRole",business_day::text AS "businessDay",preview_version AS "previewVersion",reservation_id AS "reservationId",delta_cents::text AS "deltaCents",confirm_equal AS "confirmZeroWeightSplit",reviewer_id AS "reviewerId",reviewer_role AS "reviewerRole", snapshot_before::text AS "beforeCents", snapshot_after::text AS "afterCents",snapshot_count AS count,snapshot_posted::text AS "postedCents"';
function validateVersion(v:unknown){if(typeof v!=='string'||!(/^[0-9a-f]{64}$/).test(v))throw fail(422,'INVALID_APPROVAL_PREVIEW');return v;}
function fieldSet(v:Record<string,unknown>,keys:readonly string[]){if(Object.keys(v).some(k=>!keys.includes(k)))throw fail(422,'INVALID_APPROVAL_INPUT');}
export function parseAction(v:Record<string,unknown>,query=false):Action{
 const {kind}=v;const allowed=['kind','role','selectionVersion',...(query?[]:['businessDay','previewVersion'])];
 if(kind==='night-audit'){fieldSet(v,allowed);return {kind,reservationId:null,deltaCents:null,confirmZeroWeightSplit:false};}
 if(kind!=='price-adjust')throw fail(422,'UNSUPPORTED_APPROVAL_KIND');
 fieldSet(v,[...allowed,'reservationId','deltaCents','confirmZeroWeightSplit']);
 let delta=v.deltaCents,confirm=v.confirmZeroWeightSplit;
 if(query){if(typeof delta!=='string'||!(/^-?(?:0|[1-9][0-9]*)$/).test(delta))throw fail(422,'INVALID_APPROVAL_INPUT');delta=Number(delta);
  if(confirm==='false')confirm=false;else if(confirm==='true')confirm=true;}
 if(typeof delta!=='number'||!Number.isSafeInteger(delta)||delta===0||(confirm!==undefined&&typeof confirm!=='boolean'))throw fail(422,'INVALID_APPROVAL_INPUT');
 return {kind,reservationId:uid(v.reservationId),deltaCents:delta,confirmZeroWeightSplit:confirm===true};
}
async function bindRole(tx:PoolClient,s:Scope,roles:readonly string[],allowed:readonly string[]){
 if(!s.activeRole||!allowed.includes(s.activeRole)||!roles.includes(s.activeRole))throw fail(403,'STORE_ROLE_REQUIRED');
 await tx.query("SELECT set_config('pms.active_role',$1,true)",[s.activeRole]);return s.activeRole;
}
async function previewTx(tx:PoolClient,s:Scope,binding:Binding,action:Action){
 if(!s.activeRole||!approvalRoles['approval.request'].includes(s.activeRole as typeof bookingRoles[number]))throw fail(403,'STORE_ROLE_REQUIRED');
 const bind=(d:string,version:unknown)=>token(s,'approval.preview',d,[s.activeRole,binding.sessionId,binding.selectionVersion,action,version]);
 if(action.kind==='night-audit'){
  if(s.activeRole!=='manager'&&s.activeRole!=='admin')throw fail(403,'STORE_ROLE_REQUIRED');
  const p=await auditPreviewTx(tx,s);
  if(!p.ready||!('count' in p)||!('postedCents' in p))throw fail(409,'NIGHT_AUDIT_NOT_READY');
  return {businessDay:p.businessDay,previewVersion:bind(p.businessDay,p.previewVersion),domainVersion:p.previewVersion,count:p.count,postedCents:p.postedCents};
 }
 const businessDay=await day(tx,s,'FOR SHARE'),v=await checkPriceChange(tx,s,action.reservationId!,action.deltaCents!,action.confirmZeroWeightSplit);
 const {rows:nights}=await tx.query('SELECT stay_date::text,cents::text FROM pms_app.reservation_nightly_prices WHERE (tenant_id,property_id,reservation_id)=($1,$2,$3) ORDER BY stay_date',[...key(s),action.reservationId]);
 const {rows:allowances}=await tx.query('SELECT role,limit_cents::text,revision FROM pms_app.price_limits WHERE tenant_id=$1 AND property_id=$2 ORDER BY role',key(s));
 return {businessDay,previewVersion:bind(businessDay,[v,nights,allowances]),domainVersion:null,beforeCents:v.beforeCents,afterCents:v.afterCents,accumulatedAbsCents:v.accumulatedAbsCents};
}
export function approvalPreview(db:Database,s:Scope,binding:Binding,a:Action){
 return withEmployeeScope(db,s,async(tx,roles)=>{await bindRole(tx,s,roles,bookingRoles);
  const {domainVersion:_,...p}=await previewTx(tx,s,binding,a);return p;
 },true);
}
// Keyset uses PostgreSQL microseconds (not JS Date milliseconds), so equal
// creation times have a stable id tiebreak. A live status change restarts page 1.
function pageCursor(s:Scope,v:unknown){
 if(v===undefined)return [null,null,null];
 try{
  if(typeof v!=='string'||v.length>600||!(/^[A-Za-z0-9_-]+$/).test(v))throw new Error();
  const a:unknown=JSON.parse(Buffer.from(v,'base64url').toString('utf8'));
  if(!Array.isArray(a)||a.length!==8||a[0]!==s.tenantId||a[1]!==s.propertyId||a[2]!==s.actorId||
    a[3]!==s.activeRole||a[4]!==s.propertyVersion||typeof a[5]!=='boolean'||
    typeof a[6]!=='string'||!(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/).test(a[6])||
    !Number.isFinite(Date.parse(a[6]))||new Date(a[6]).toISOString().slice(0,19)!==a[6].slice(0,19))throw new Error();
  return [a[5],a[6],uid(a[7])];
 }catch{throw fail(422,'INVALID_APPROVAL_CURSOR');}
}
export function listApprovals(db:Database,s:Scope,cursor:unknown){
 return withEmployeeScope(db,s,async(tx,roles)=>{await bindRole(tx,s,roles,bookingRoles);
  const {rows}=await tx.query('SELECT '+cols+`,to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS position
   FROM pms_app.approvals WHERE (tenant_id,property_id)=($1,$2)
   AND ($3::boolean IS NULL OR ((status='pending'),created_at,id)<($3,$4::timestamptz,$5::uuid))
   ORDER BY (status='pending') DESC,created_at DESC,id DESC LIMIT 51`,[...key(s),...pageCursor(s,cursor)]);
  const last=rows[49],more=rows.length>50,next=more?Buffer.from(JSON.stringify([...key(s),s.actorId,s.activeRole,s.propertyVersion,last.status==='pending',last.position,last.id])).toString('base64url'):null;
  return {approvals:rows.slice(0,50).map(({position:_,...r})=>({...r,deltaCents:r.deltaCents===null?null:Number(r.deltaCents),beforeCents:r.beforeCents===null?null:Number(r.beforeCents),afterCents:r.afterCents===null?null:Number(r.afterCents),postedCents:r.postedCents===null?null:Number(r.postedCents)})),hasMore:more,nextCursor:next};
 },true);
}
export function createApproval(db:Database,s:Scope,op:string,binding:Binding,input:Record<string,unknown>){
 const a=parseAction(input),version=validateVersion(input.previewVersion),expected=input.businessDay;
 if(typeof expected!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(expected))throw fail(422,'INVALID_BUSINESS_DAY');
 return runPropertyCommand(db,s,{name:'approval.request',roles:bookingRoles,async authorize(tx,roles){await bindRole(tx,s,roles,a.kind==='night-audit'?reviewers:bookingRoles);},
  async execute(tx){const p=await previewTx(tx,s,binding,a);
   if(p.businessDay!==expected||p.previewVersion!==version)throw fail(409,'APPROVAL_PREVIEW_STALE');
   const id=randomUUID();
   await tx.query(`INSERT INTO pms_app.approvals(tenant_id,property_id,id,kind,requester_id,requester_role,membership_version,grant_version,session_id,selection_version,request_operation,business_day,preview_version,reservation_id,delta_cents,confirm_equal,snapshot_before,snapshot_after,snapshot_count,snapshot_posted)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)`,[...key(s),id,a.kind,s.actorId,s.activeRole,s.authorizationVersion,s.propertyVersion,binding.sessionId,binding.selectionVersion,op,p.businessDay,version,a.reservationId,a.deltaCents,a.confirmZeroWeightSplit,p.beforeCents??null,p.afterCents??null,p.count??null,p.postedCents??null]);
   return {receipt:{approvalId:id,kind:a.kind,status:'pending',role:s.activeRole!,businessDay:p.businessDay,previewVersion:version},event:{topic:'approval.requested',subjectId:id}};
 }},op,{...a,expected,previewVersion:version,role:s.activeRole??null});
}
export function decideApproval(db:Database,s:Scope,op:string,id:string,decision:'approve'|'reject',input:Record<string,unknown>,recheck:(p:Principal)=>Promise<void>){
 fieldSet(input,['selectionVersion','role','previewVersion']);const expected=validateVersion(input.previewVersion);
 return runPropertyCommand(db,s,{name:'approval.'+decision,roles:reviewers,async authorize(tx,roles){await bindRole(tx,s,roles,reviewers);},
  async execute(tx){
   // The common store finance lock serializes both decisions and direct writes.
   // A plain SELECT keeps self-review and stale entries visible for explicit
   // errors; the conditional UPDATE below is the state transition.
   const {rows:[r]}=await tx.query('SELECT '+cols+',session_id,selection_version,membership_version,grant_version FROM pms_app.approvals WHERE (tenant_id,property_id,id)=($1,$2,$3)',[...key(s),id]);
   if(!r)throw fail(404,'APPROVAL_NOT_FOUND');
   if(r.requesterId===s.actorId)throw fail(403,'SELF_APPROVAL_FORBIDDEN');
   if(r.status!=='pending')throw fail(409,'APPROVAL_ALREADY_DECIDED');
   if(r.previewVersion!==expected)throw fail(409,'APPROVAL_PREVIEW_STALE');
   let secondaryEvent:{topic:string,subjectId:string}|undefined;
   if(decision==='approve'){
    const binding={sessionId:r.session_id as string,selectionVersion:Number(r.selection_version)};
    const originalScope:Scope={...s,actorId:r.requesterId,authorizationVersion:r.membership_version,propertyVersion:r.grant_version,activeRole:r.requesterRole};
    await recheck({...binding,actorId:r.requesterId,membershipVersion:r.membership_version,grantVersion:r.grant_version,role:r.requesterRole});
    const a:Action={kind:r.kind,reservationId:r.reservationId,deltaCents:r.deltaCents===null?null:Number(r.deltaCents),confirmZeroWeightSplit:r.confirmZeroWeightSplit};
    const p=await previewTx(tx,originalScope,binding,a);
    if(p.businessDay!==r.businessDay||p.previewVersion!==expected)throw fail(409,'APPROVAL_PREVIEW_STALE');
    const changed=a.kind==='night-audit'
      ?await applyAuditTx(tx,originalScope,p.businessDay,p.domainVersion!)
      :await applyCheckedPrice(tx,s,op,a.reservationId!,a.deltaCents!,a.confirmZeroWeightSplit,'APPROVED_PRICE_ADJUSTMENT',[s.activeRole!],'approval.approve');
    secondaryEvent=changed.event;
   }
   const status=decision==='approve'?'approved':'rejected';
   const changed=await tx.query('UPDATE pms_app.approvals SET status=$4,reviewer_id=$5,reviewer_role=$6,review_operation=$7,decided_at=clock_timestamp() WHERE (tenant_id,property_id,id)=($1,$2,$3) AND status=\'pending\'',[...key(s),id,status,s.actorId,s.activeRole,op]);
   if(changed.rowCount!==1)throw fail(409,'APPROVAL_ALREADY_DECIDED');
   return {receipt:{approvalId:id,kind:String(r.kind),status,role:s.activeRole!,reviewerId:s.actorId,requesterId:String(r.requesterId)},event:{topic:'approval.'+status,subjectId:id},secondaryEvent};
 }},op,{id,previewVersion:expected,role:s.activeRole??null});
}

export function findApprovalReceipt(db:Database,s:Scope,op:string,command:keyof typeof approvalRoles){
 return withEmployeeScope(db,s,async(tx,roles)=>{
  const role=await bindRole(tx,s,roles,approvalRoles[command]);
  const {rows:[r]}=await tx.query(`SELECT result FROM pms_app.operations
   WHERE (tenant_id,property_id,actor_id,command,operation_id)=($1,$2,$3,$4,$5) AND input->>'role'=$6`,[...key(s),s.actorId,command,op,role]);
  return r?.result??null;
 });
}
