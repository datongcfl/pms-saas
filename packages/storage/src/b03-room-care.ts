import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { uid } from '../../identity/src/types.js';
import { withEmployeeScope } from './scope.js';
import type { Database } from './postgres.js';
import { runPropertyCommand } from './command.js';
import { lockRoomType } from './inventory-locks.js';
import { InventoryError } from './inventory.js';

type Scope = Parameters<typeof withEmployeeScope>[1];
export const directors = ['admin','manager'] as const;
export const dispatchers = ['admin','manager','frontdesk'] as const;
export const reporters = ['admin','manager','frontdesk','housekeeping'] as const;
export const roomCareRoles = {
  'b03.cleaning_assign':dispatchers, 'b03.fault_report':reporters, 'b03.fault_resolve':directors,
  'inventory.maintenance':directors, 'b03.maintenance_release':directors, 'catalog.room.maintenance':directors,
} as const;
const key=(s:Scope)=>[s.tenantId,s.propertyId];
const error=(status:number,code:string)=>new InventoryError(status,code);
function note(value:unknown){
  if(typeof value!=='string' || !value.trim() || [...value].length>120 ||
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value))throw error(422,'INVALID_FAULT_INPUT');
  const text=value.normalize('NFKC').trim();
  // Do not persist likely phone/ID numbers (including common spaced forms) or email addresses.
  if([...text].length>120 || /(?:\d[\s().+\-]*){7,}|\S+@\S+/u.test(text))throw error(422,'INVALID_FAULT_INPUT');
  return text;
}
const digest=(text:string)=>createHash('sha256').update(text).digest('hex');
async function lockRoom(tx:PoolClient,s:Scope,roomId:string){
  const {rows:[room]}=await tx.query<{room_type_id:string}>('SELECT room_type_id FROM pms_app.rooms WHERE (tenant_id,property_id,id)=($1,$2,$3)',[...key(s),roomId]);
  if(!room)throw error(409,'ROOM_UNAVAILABLE');
  await lockRoomType(tx,s,room.room_type_id,true);
}
/** Call after the room-type gate on an actual physical arrival or in-house move. */
export async function requireFaultFree(tx:PoolClient,s:Scope,roomId:string){
  if((await tx.query("SELECT 1 FROM pms_app.room_faults WHERE (tenant_id,property_id,room_id)=($1,$2,$3) AND impact='blocking' AND status='open' LIMIT 1",[...key(s),roomId])).rowCount)
    throw error(409,'ROOM_FAULT_BLOCKED');
}
export function assignCleaning(db:Database,s:Scope,op:string,task:string,assignedTo:string|null,activeAssignee:()=>Promise<boolean>){
  const id=uid(task);
  return runPropertyCommand(db,s,{name:'b03.cleaning_assign',roles:dispatchers,async execute(tx){
    // Hold the identity transaction's eligibility lock until the business commit. A completed
    // C04 replay must still work if the original assignee has since been deactivated.
    if(assignedTo!==null && !await activeAssignee())throw error(409,'CLEAN_ASSIGNEE_UNAVAILABLE');
    const {rows:[hint]}=await tx.query('SELECT room_id FROM pms_app.cleaning_orders WHERE (tenant_id,property_id,id)=($1,$2,$3) AND completed_at IS NULL',[...key(s),id]);
    if(!hint)throw error(409,'CLEAN_TASK_NOT_PENDING');
    await lockRoom(tx,s,hint.room_id);
    const {rowCount}=await tx.query('UPDATE pms_app.cleaning_orders SET assigned_to=$4 WHERE (tenant_id,property_id,id)=($1,$2,$3) AND completed_at IS NULL',[...key(s),id,assignedTo]);
    if(rowCount!==1)throw error(409,'CLEAN_TASK_NOT_PENDING');
    return {receipt:{id,roomId:hint.room_id,assignedTo},event:{topic:'cleaning.assignment_changed',subjectId:id}};
  }},op,{id,assignedTo});
}
export function reportFault(db:Database,s:Scope,op:string,room:string,input:Record<string,unknown>){
  const roomId=uid(room),summary=note(input.summary),impact=input.impact;
  if(impact!=='advisory'&&impact!=='blocking')throw error(422,'INVALID_FAULT_INPUT');
  return runPropertyCommand(db,s,{name:'b03.fault_report',roles:reporters,async execute(tx){
    await lockRoom(tx,s,roomId);
    const id=randomUUID();
    await tx.query(`INSERT INTO pms_app.room_faults(tenant_id,property_id,id,room_id,impact,status,summary,reported_by,report_operation_id)
      VALUES($1,$2,$3,$4,$5,'open',$6,$7,$8)`,[...key(s),id,roomId,impact,summary,s.actorId,op]);
    return {receipt:{id,roomId,impact,status:'open'},event:{topic:'room.fault_reported',subjectId:id}};
  }},op,{roomId,impact,summaryDigest:digest(summary)});
}
export function resolveFault(db:Database,s:Scope,op:string,fault:string,input:Record<string,unknown>){
  const id=uid(fault),resolution=note(input.resolutionNote);
  return runPropertyCommand(db,s,{name:'b03.fault_resolve',roles:directors,async execute(tx){
    const {rows:[hint]}=await tx.query('SELECT room_id,impact FROM pms_app.room_faults WHERE (tenant_id,property_id,id)=($1,$2,$3)',[...key(s),id]);
    if(!hint)throw error(409,'FAULT_NOT_OPEN');
    await lockRoom(tx,s,hint.room_id);
    const {rowCount}=await tx.query(`UPDATE pms_app.room_faults SET status='resolved',resolved_at=clock_timestamp(),resolved_by=$4,resolution_note=$5,resolve_operation_id=$6
      WHERE (tenant_id,property_id,id)=($1,$2,$3) AND status='open'`,[...key(s),id,s.actorId,resolution,op]);
    if(rowCount!==1)throw error(409,'FAULT_NOT_OPEN');
    return {receipt:{id,roomId:hint.room_id,impact:hint.impact,status:'resolved'},event:{topic:'room.fault_resolved',subjectId:id}};
  }},op,{id,resolutionDigest:digest(resolution)});
}
export function releaseMaintenance(db:Database,s:Scope,op:string,period:string){
  const id=uid(period);
  return runPropertyCommand(db,s,{name:'b03.maintenance_release',roles:directors,async execute(tx){
    const {rows:[hint]}=await tx.query('SELECT room_id FROM pms_app.room_maintenance_periods WHERE (tenant_id,property_id,id)=($1,$2,$3)',[...key(s),id]);
    if(!hint)throw error(409,'MAINTENANCE_NOT_ACTIVE');
    await lockRoom(tx,s,hint.room_id);
    const {rowCount}=await tx.query(`UPDATE pms_app.room_maintenance_periods SET released_at=clock_timestamp(),released_by=$4
      WHERE (tenant_id,property_id,id)=($1,$2,$3) AND released_at IS NULL`,[...key(s),id,s.actorId]);
    if(rowCount!==1)throw error(409,'MAINTENANCE_NOT_ACTIVE');
    return {receipt:{id,roomId:hint.room_id,released:true},event:{topic:'room.maintenance_released',subjectId:id}};
  }},op,{id});
}
export function listMaintenance(db:Database,s:Scope,room:string,cursor?:unknown){
  const id=uid(room),after=cursor===undefined?null:uid(cursor);
  return withEmployeeScope(db,s,async(tx,roles)=>{
    if(!roles.some(r=>dispatchers.some(d=>r===d)))throw error(403,'STORE_ROLE_REQUIRED');
    const {rows}=await tx.query(`SELECT id,room_id AS "roomId",begin_at AS begin,end_at AS end FROM pms_app.room_maintenance_periods
      WHERE (tenant_id,property_id,room_id)=($1,$2,$3) AND released_at IS NULL AND ($4::uuid IS NULL OR id>$4) ORDER BY id LIMIT 51`,[...key(s),id,after]);
    return {periods:rows.slice(0,50),nextCursor:rows.length>50?rows[49].id:null};
  });
}
