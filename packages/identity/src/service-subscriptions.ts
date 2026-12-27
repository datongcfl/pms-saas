import type {PoolClient} from 'pg';
import type {Database} from '../../storage/src/postgres.js';
import {withEmployeeScope} from '../../storage/src/scope.js';
import {identityTransaction} from './transaction.js';
import {session} from './sessions.js';
import {IdentityError} from './types.js';

const invalid=()=>new IdentityError(422,'INVALID_SUBSCRIPTION_INPUT');
const conflict=(code:string)=>new IdentityError(409,code);
type State='trial'|'active'|'grace'|'restricted'|'closed';
type Action='trial'|'activate'|'grace'|'restrict'|'close'|'restore'|'renew'|'limits';
type Row={tenantId:string;displayName:string;status:State;validUntil:Date|null;graceUntil:Date|null;
  maxProperties:number|null;maxRooms:number|null;propertyCount:number;roomCount:number;version:number};
const fields=`tenant_id AS "tenantId",display_name AS "displayName",
 pms_service.effective(state,valid_until,grace_until,clock_timestamp()) AS status,
 valid_until AS "validUntil",grace_until AS "graceUntil",max_properties AS "maxProperties",max_rooms AS "maxRooms",
 property_count AS "propertyCount",room_count AS "roomCount",version`;
const sales=(s:State)=>s!=='restricted'&&s!=='closed';
const notices:Record<State,string|null>={active:null,trial:'当前为试用服务。',grace:'服务处于宽限期，请联系平台核对续期。',
 restricted:'服务受限，请联系平台核对续期；已有订单仍可履约和结清。',closed:'服务已关闭；已有订单仍可履约和结清。'};
const view=(r:Row)=>({...r,salesAllowed:sales(r.status),notice:notices[r.status]});

async function asPlatform<T>(db:Database,token:unknown,fn:(tx:PoolClient,actor:string)=>Promise<T>){
 return identityTransaction(db,async tx=>{
  const s=await session(tx,token,'share');
  const op=await tx.query('SELECT 1 FROM pms_service.platform_operators WHERE user_id=$1',[s.user_id]);
  if(op.rowCount!==1||s.property_id||s.tenant_id)throw new IdentityError(403,'PLATFORM_OPERATOR_REQUIRED');
  await tx.query("SELECT set_config('pms.platform_actor',$1,true)",[s.user_id]);
  return fn(tx,s.user_id);
 });
}
export function listSubscriptions(db:Database,token:unknown,after?:string){
 return asPlatform(db,token,async tx=>{
  const {rows}=await tx.query<Row>(`SELECT ${fields} FROM pms_service.subscriptions WHERE $1::uuid IS NULL OR tenant_id>$1 ORDER BY tenant_id LIMIT 101`,[after??null]);
  const items=rows.slice(0,100).map(view);return {items,nextAfter:rows.length>100?items[items.length-1].tenantId:null};
 });
}
export function getSubscription(db:Database,token:unknown,id:string,before:number|null){
 return asPlatform(db,token,async tx=>{
  const {rows:[r]}=await tx.query<Row>(`SELECT ${fields} FROM pms_service.subscriptions WHERE tenant_id=$1 FOR SHARE`,[id]);
  if(!r)throw new IdentityError(404,'SUBSCRIPTION_NOT_FOUND');
  const {rows}=await tx.query<{version:number,receipt:Record<string,unknown>,createdAt:Date}>(
   'SELECT version,receipt,created_at AS "createdAt" FROM pms_service.ledger WHERE tenant_id=$1 AND ($2::integer IS NULL OR version<$2) ORDER BY version DESC LIMIT 51',[id,before]);
  return {...view(r),ledger:rows.slice(0,50).map(x=>({...x.receipt,createdAt:x.createdAt})),nextBeforeVersion:rows.length>50?rows[49].version:null};
 });
}
export function storeSubscription(db:Database,s:Parameters<typeof withEmployeeScope>[1]){
 return withEmployeeScope(db,s,async tx=>{
  const {rows:[r]}=await tx.query<{status:State}>(`SELECT pms_service.effective(state,valid_until,grace_until,clock_timestamp()) AS status FROM pms_service.subscriptions WHERE tenant_id=$1`,[s.tenantId]);
  if(!r)throw new IdentityError(503,'SUBSCRIPTION_UNAVAILABLE');
  return {tenantId:s.tenantId,propertyId:s.propertyId,status:r.status,salesAllowed:sales(r.status),notice:notices[r.status]};
 });
}
function instant(v:unknown):string{
 if(typeof v!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(v)||!Number.isFinite(Date.parse(v))
  ||new Date(v).toISOString()!==v)throw invalid();return v;
}
function qty(v:unknown):number|null{
 if(v===null)return null;
 if(typeof v!=='number'||!Number.isInteger(v)||v<0||v>2147483647)throw invalid();return v;
}
const extra:Record<Action,string[]>={trial:['validUntil','graceUntil'],activate:['validUntil','graceUntil'],renew:['validUntil','graceUntil'],
 restore:['validUntil','graceUntil'],grace:['graceUntil'],restrict:[],close:[],limits:['maxProperties','maxRooms']};
function commandInput(b:Record<string,unknown>){
 if(typeof b.action!=='string'||!Object.hasOwn(extra,b.action))throw invalid();
 const action=b.action as Action;
 if(Object.keys(b).some(k=>!['action','reference','expectedVersion',...extra[action]].includes(k))
  ||typeof b.reference!=='string'||b.reference.trim()!==b.reference||!b.reference.length||b.reference.length>160||/[\u0000-\u001f\u007f]/.test(b.reference)
  ||typeof b.expectedVersion!=='number'||!Number.isInteger(b.expectedVersion)||b.expectedVersion<1||b.expectedVersion>=2147483647)throw invalid();
 // An omitted validity field is not authorization for a perpetual term.
 if((action==='activate'||action==='restore')&&!Object.hasOwn(b,'validUntil'))throw invalid();
 // Date validity relative to the database clock and version are checked AFTER replay.
 const valid=b.validUntil==null?null:instant(b.validUntil),grace=b.graceUntil==null?null:instant(b.graceUntil);
 if((action==='trial'||action==='renew')&&!valid||action==='grace'&&!grace||action!=='grace'&&grace&&(!valid||grace<valid))throw invalid();
 return {action,expectedVersion:b.expectedVersion,reference:b.reference,validUntil:valid,graceUntil:grace,
  ...(action==='limits'?{maxProperties:qty(b.maxProperties),maxRooms:qty(b.maxRooms)}:{})};
}
export function changeSubscription(db:Database,token:unknown,id:string,operationId:string,b:Record<string,unknown>,supportReady=false,integrationReady=false,aiReady=false,recoveryReady=false){
 return asPlatform(db,token,async(tx,actorId)=>{
  if(recoveryReady) await tx.query("SELECT set_config('pms.recovery_write_version','0030',true)");
  if(aiReady) await tx.query("SELECT set_config('pms.ai_write_version','0029',true)");
  if(integrationReady) await tx.query("SELECT set_config('pms.integration_write_version','0028',true)");
  if(supportReady) await tx.query("SELECT set_config('pms.support_write_version','0027',true)");
  const input=commandInput(b),encoded=JSON.stringify(input);
  const {rows:[r]}=await tx.query<Row&{state:State}>(`SELECT ${fields},state FROM pms_service.subscriptions WHERE tenant_id=$1 FOR UPDATE`,[id]);
  if(!r)throw new IdentityError(404,'SUBSCRIPTION_NOT_FOUND');
  const {rows:[old]}=await tx.query<{same:boolean;receipt:Record<string,unknown>}>(`SELECT actor_id=$3 AND input=$4::jsonb AS same,receipt FROM pms_service.ledger WHERE tenant_id=$1 AND operation_id=$2`,[id,operationId,actorId,encoded]);
  if(old){if(!old.same)throw conflict('OPERATION_CONFLICT');return old.receipt;}
  if(input.expectedVersion!==r.version)throw conflict('SUBSCRIPTION_VERSION_CONFLICT');
  const now=(await tx.query<{now:Date}>('SELECT clock_timestamp() AS now')).rows[0].now.toISOString();
  if(input.validUntil&&input.validUntil<=now||input.graceUntil&&input.graceUntil<=now)throw invalid();
  let state=r.state,validUntil=r.validUntil?.toISOString()??null,graceUntil=r.graceUntil?.toISOString()??null,
   maxProperties=r.maxProperties,maxRooms=r.maxRooms;
  switch(input.action){
   case 'trial':
    if(r.status!=='active'||validUntil!==null)throw conflict('SUBSCRIPTION_TRANSITION_INVALID');
    state='trial';validUntil=input.validUntil;graceUntil=input.graceUntil;break;
   case 'activate':
    if(r.status!=='trial'&&!(r.status==='active'&&validUntil===null))throw conflict('SUBSCRIPTION_TRANSITION_INVALID');
    state='active';validUntil=input.validUntil;graceUntil=input.graceUntil;break;
   case 'restore':
    if(r.status!=='restricted'&&r.status!=='closed'&&r.status!=='grace')throw conflict('SUBSCRIPTION_TRANSITION_INVALID');
    state='active';validUntil=input.validUntil;graceUntil=input.graceUntil;break;
   case 'renew':
    if(r.status==='closed')throw conflict('SUBSCRIPTION_TRANSITION_INVALID');
    if(validUntil&&input.validUntil!==null&&input.validUntil<=validUntil)throw conflict('SUBSCRIPTION_RENEWAL_NOT_EXTENDED');
    state='active';validUntil=input.validUntil;graceUntil=input.graceUntil;break;
   case 'grace':
    if(r.status==='closed'||validUntil&&input.graceUntil!==null&&input.graceUntil<validUntil)throw conflict('SUBSCRIPTION_TRANSITION_INVALID');
    state='grace';graceUntil=input.graceUntil;break;
   case 'restrict':
    if(r.status==='closed'||r.status==='restricted')throw conflict('SUBSCRIPTION_TRANSITION_INVALID');
    state='restricted';break;
   case 'close':
    if(r.status==='closed')throw conflict('SUBSCRIPTION_TRANSITION_INVALID');
    state='closed';break;
   case 'limits':
    maxProperties=input.maxProperties??null;maxRooms=input.maxRooms??null;
    if(maxProperties!==null&&maxProperties<r.propertyCount||maxRooms!==null&&maxRooms<r.roomCount)throw conflict('SUBSCRIPTION_LIMIT_BELOW_USAGE');
    break;
  }
  const {rows:[after]}=await tx.query<Row>(`UPDATE pms_service.subscriptions SET state=$2,valid_until=$3,grace_until=$4,max_properties=$5,max_rooms=$6,version=version+1 WHERE tenant_id=$1 RETURNING ${fields}`,[id,state,validUntil,graceUntil,maxProperties,maxRooms]);
  const receipt={tenantId:id,operationId,actorId,action:input.action,status:after.status,version:after.version,reference:input.reference,validUntil,graceUntil,maxProperties,maxRooms};
  await tx.query('INSERT INTO pms_service.ledger(tenant_id,operation_id,actor_id,version,action,reference,input,receipt) VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb)',
   [id,operationId,actorId,after.version,input.action,input.reference,encoded,JSON.stringify(receipt)]);
  return receipt;
 });
}
