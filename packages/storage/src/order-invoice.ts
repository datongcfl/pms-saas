import {createHash} from 'node:crypto';
import type {PoolClient} from 'pg';
import {type Role} from '../../identity/src/types.js';
import {type Database} from './postgres.js';
import {withEmployeeScope} from './scope.js';
import {runPropertyCommand} from './command.js';
import {InventoryError,bookingRoles} from './inventory.js';

type Scope=Parameters<typeof withEmployeeScope>[1];
type Status='issued'|'not_issued';
const fields=new Set(['selectionVersion','role','revision','status','title','taxNumber','note']);
const invalid=()=>new InventoryError(422,'INVALID_INVOICE_RECORD');
const validRevision=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0&&v<2147483647;
function invoiceText(value:unknown,max:number):string{
  if(typeof value!=='string'||Array.from(value).length>max||/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(value))throw invalid();
  return value.trim();
}
export function parseInvoice(input: Record<string,unknown>) {
  if(Object.keys(input).some(k=>!fields.has(k))||!validRevision(input.revision)||typeof input.status!=='string'||!['issued','not_issued'].includes(input.status))throw invalid();
  return {revision:input.revision,status:input.status as Status,title:invoiceText(input.title,150),taxNumber:invoiceText(input.taxNumber,64),note:invoiceText(input.note,300)};
}
const ids=(s:Scope)=>[s.tenantId,s.propertyId];
async function bindRole(tx:PoolClient,s:Scope,roles:readonly Role[],adminOnly=false) {
  const r=s.activeRole;if(!r||!roles.includes(r)||!bookingRoles.some(v=>v===r)||(adminOnly&&r!=='admin'))throw new InventoryError(403,'STORE_ROLE_REQUIRED');
  await tx.query("SELECT set_config('pms.active_role',$1,true)",[r]);
}
const permissionLock=(tx:PoolClient,s:Scope,user:string)=>tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[['invoice-correction-permission',...ids(s),user].join('/')]);
async function mayCorrect(tx:PoolClient,s:Scope):Promise<boolean>{
  return (await tx.query('SELECT pms_app.can_correct_invoice($1,$2) AS allowed',ids(s))).rows[0]?.allowed===true;
}
export function invoiceAuthorization(s:Scope,command:string,receiptOnly=false) {
  return async(tx:PoolClient,roles:readonly Role[])=>{
    await bindRole(tx,s,roles,command==='invoice.permission');
    if(command==='invoice.correct'&&!receiptOnly){
      await permissionLock(tx,s,s.actorId);
      if(!await mayCorrect(tx,s))throw new InventoryError(403,'INVOICE_CORRECTION_PERMISSION_REQUIRED');
    }
  };
}
async function original(tx:PoolClient,s:Scope,r:string,lock:boolean){
  const row=await tx.query('SELECT id FROM pms_app.reservations WHERE (tenant_id,property_id,id)=($1,$2,$3)'+(lock?' FOR UPDATE':''),[...ids(s),r]);
  if(!row.rowCount)throw new InventoryError(404,'RESERVATION_NOT_FOUND');
}
const latest=' FROM pms_app.order_invoice_notes WHERE (tenant_id,property_id,reservation_id)=($1,$2,$3) ORDER BY revision DESC LIMIT 1';
const columns='revision,status,title,tax_number AS "taxNumber",note,actor_id AS "actorId",created_at AS "recordedAt",action,correction_reason AS "correctionReason"';
export function readInvoice(db:Database,s:Scope,r:string){
  return withEmployeeScope(db,s,async(tx,roles)=>{
    await bindRole(tx,s,roles);await original(tx,s,r,false);
    const row=(await tx.query('SELECT '+columns+latest,[...ids(s),r])).rows[0];
    if(!row)return {revision:0,status:null};
    const history=(await tx.query('SELECT revision,status,action,actor_id AS "actorId",created_at AS "recordedAt",correction_reason AS "correctionReason" FROM pms_app.order_invoice_notes WHERE (tenant_id,property_id,reservation_id)=($1,$2,$3) ORDER BY revision DESC LIMIT 50',[...ids(s),r])).rows;
    return {...row,history,historyTruncated:row.revision>history.length,canCorrect:row.status==='issued'&&await mayCorrect(tx,s)};
  },true);
}
export function saveInvoice(db:Database,s:Scope,r:string,op:string,body:Record<string,unknown>){
  const v=parseInvoice(body);
  // Raw fields belong only in the protected business record, never command/receipt/audit/outbox.
  const digest=createHash('sha256').update(JSON.stringify([...ids(s),r,op,v.title,v.taxNumber,v.note])).digest('hex');
  return runPropertyCommand(db,s,{name:'invoice.record',roles:bookingRoles,authorize:invoiceAuthorization(s,'invoice.record'),
    execute:async tx=>{
      await original(tx,s,r,true);
      const key=[...ids(s),r];
      const prev=(await tx.query('SELECT revision,status'+latest,key)).rows[0];
      if((prev?.revision??0)!==v.revision)throw new InventoryError(409,'INVOICE_RECORD_CHANGED');
      if(prev?.status==='issued')throw new InventoryError(409,'INVOICE_ALREADY_RECORDED');
      const revision=v.revision+1;
      await tx.query("INSERT INTO pms_app.order_invoice_notes(tenant_id,property_id,reservation_id,revision,status,title,tax_number,note,actor_id,action,operation_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'record',$10)",[...key,revision,v.status,v.title,v.taxNumber,v.note,s.actorId,op]);
      return {receipt:{reservationId:r,revision,status:v.status,actorId:s.actorId},event:{topic:'invoice.recorded',subjectId:r}};
    }},op,{reservationId:r,revision:v.revision,status:v.status,digest});
}
export function correctInvoice(db:Database,s:Scope,r:string,op:string,body:Record<string,unknown>){
  if(Object.keys(body).some(k=>!['selectionVersion','role','revision','reason'].includes(k))||!validRevision(body.revision)||body.revision===0)throw invalid();
  const {revision}=body,reason=invoiceText(body.reason,300);if(!reason)throw invalid();
  const digest=createHash('sha256').update(JSON.stringify([...ids(s),r,op,reason])).digest('hex');
  return runPropertyCommand(db,s,{name:'invoice.correct',roles:bookingRoles,authorize:invoiceAuthorization(s,'invoice.correct'),
    execute:async tx=>{
      const key=[...ids(s),r];await original(tx,s,r,true);
      const prev=(await tx.query('SELECT '+columns+latest,key)).rows[0];
      if(prev?.revision!==revision)throw new InventoryError(409,'INVOICE_RECORD_CHANGED');
      if(prev.status!=='issued')throw new InventoryError(409,'INVOICE_NOT_ISSUED');
      await tx.query("INSERT INTO pms_app.order_invoice_notes(tenant_id,property_id,reservation_id,revision,status,title,tax_number,note,actor_id,action,correction_reason,operation_id) VALUES($1,$2,$3,$4,'not_issued',$5,$6,$7,$8,'correct',$9,$10)",[...key,revision+1,prev.title,prev.taxNumber,prev.note,s.actorId,reason,op]);
      return {receipt:{reservationId:r,revision:revision+1,status:'not_issued',actorId:s.actorId},event:{topic:'invoice.corrected',subjectId:r}};
    }},op,{reservationId:r,revision,digest});
}
export function readInvoiceGrants(db:Database,s:Scope){
  return withEmployeeScope(db,s,async(tx,roles)=>{
    await bindRole(tx,s,roles,true);
    const result=await tx.query<{userId:string;enabled:boolean;accessVersion:number}>('SELECT user_id AS "userId",enabled,access_version AS "accessVersion" FROM pms_app.invoice_correction_grants WHERE (tenant_id,property_id)=($1,$2)',ids(s));
    return result.rows;
  });
}
export function setInvoiceGrant(db:Database,s:Scope,op:string,userId:string,enabled:boolean,version:number){
  return runPropertyCommand(db,s,{name:'invoice.permission',roles:['admin'],authorize:invoiceAuthorization(s,'invoice.permission'),
    execute:async tx=>{
      await permissionLock(tx,s,userId);
      await tx.query('INSERT INTO pms_app.invoice_correction_grants(tenant_id,property_id,user_id,enabled,access_version) VALUES($1,$2,$3,$4,$5) ON CONFLICT(tenant_id,property_id,user_id) DO UPDATE SET enabled=EXCLUDED.enabled,access_version=EXCLUDED.access_version',[...ids(s),userId,enabled,version]);
      return {receipt:{userId,enabled},event:{topic:'invoice.permission_changed',subjectId:userId}};
    }},op,{userId,enabled,version});
}
