import {lockRoomType} from './inventory-locks.js';
import type {PoolClient} from 'pg';
import type {Database} from './postgres.js';
import {runPropertyCommand} from './command.js';
import {withEmployeeScope} from './scope.js';
import {uid} from '../../identity/src/types.js';
import {InventoryError} from './inventory.js';

type Scope=Parameters<typeof withEmployeeScope>[1];
export const cleaningRoles=['admin','frontdesk','housekeeping'] as const;
export const b03CleaningRoles=['admin','manager','frontdesk','housekeeping'] as const;
const key=(s:Scope)=>[s.tenantId,s.propertyId];
const permissionLock=(tx:PoolClient,s:Scope,user:string)=>tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[['c08-clean-permission',...key(s),user].join('/')]);
export function cleaningAuthorization(s:Scope) {
 return async(tx:PoolClient)=>{
  await permissionLock(tx,s,s.actorId);
  const {rows:[permission]}=await tx.query('SELECT pms_app.can_confirm_clean($1,$2) allowed',key(s));
  if(permission?.allowed!==true)throw new InventoryError(403,'CLEAN_CONFIRM_PERMISSION_REQUIRED');
 };
}
export function setCleaningGrant(db:Database,s:Scope,op:string,target:string,enabled:boolean,version:number){
 const userId=uid(target);
 return runPropertyCommand(db,s,{name:'cleaning.permission',roles:['admin'],async execute(tx){
  await permissionLock(tx,s,userId);
  await tx.query(`INSERT INTO pms_app.cleaning_confirm_grants(tenant_id,property_id,user_id,enabled,access_version)
    VALUES($1,$2,$3,$4,$5) ON CONFLICT (tenant_id,property_id,user_id)
    DO UPDATE SET enabled=EXCLUDED.enabled,access_version=EXCLUDED.access_version`,[...key(s),userId,enabled,version]);
  return {receipt:{userId,enabled},event:{topic:'cleaning.permission_changed',subjectId:userId}};
 }},op,{userId,enabled,version});
}
export function confirmClean(db:Database,s:Scope,op:string,task:string){
 const id=uid(task);
 return runPropertyCommand(db,s,{name:'cleaning.confirm',roles:s.b03Ready?b03CleaningRoles:cleaningRoles,authorize:cleaningAuthorization(s),async execute(tx){
  // Share the date lock so an archived room-state cut cannot interleave.
  await tx.query('SELECT 1 FROM pms_app.business_days WHERE (tenant_id,property_id)=($1,$2) FOR SHARE',key(s));
  if(s.b02Ready){
   const task=(await tx.query('SELECT c.room_id,r.room_type_id FROM pms_app.cleaning_orders c JOIN pms_app.rooms r ON (r.tenant_id,r.property_id,r.id)=(c.tenant_id,c.property_id,c.room_id) WHERE (c.tenant_id,c.property_id,c.id)=($1,$2,$3) AND c.completed_at IS NULL',[...key(s),id])).rows[0];
   // Same external result for absent and another cleaner's task: never disclose its owner.
   const cleaner=s.b03Ready&&(s.activeRole==='housekeeping'||!(await tx.query('SELECT pms_app.inventory_staff($1,$2,false) ok',key(s))).rows[0].ok);
   if(!task)throw cleaner?new InventoryError(403,'CLEAN_TASK_ASSIGNED_ELSEWHERE'):new InventoryError(409,'CLEAN_TASK_NOT_PENDING');
   await lockRoomType(tx,s,task.room_type_id,true);
   if(s.b03Ready){
     // Re-read after the type gate; reassignment and completion use the same ordering.
     const {rows:[current]}=await tx.query('SELECT assigned_to FROM pms_app.cleaning_orders WHERE (tenant_id,property_id,id)=($1,$2,$3) AND completed_at IS NULL',[...key(s),id]);
     if(!current || (cleaner && current.assigned_to!==null && current.assigned_to!==s.actorId))
       throw cleaner?new InventoryError(403,'CLEAN_TASK_ASSIGNED_ELSEWHERE'):new InventoryError(409,'CLEAN_TASK_NOT_PENDING');
     if((await tx.query('SELECT pms_app.b03_room_has_stay($1,$2,$3) present',[...key(s),task.room_id])).rows[0].present)throw new InventoryError(409,'ROOM_OCCUPANCY_CONFLICT');
   }else if((await tx.query("SELECT 1 FROM pms_app.reservations WHERE (tenant_id,property_id,held_room_id)=($1,$2,$3) AND status='checked_in'",[...key(s),task.room_id])).rowCount)throw new InventoryError(409,'ROOM_OCCUPANCY_CONFLICT');
  }
  const {rows:[done]}=await tx.query(`UPDATE pms_app.cleaning_orders SET completed_at=clock_timestamp(),completed_by=$4
   WHERE (tenant_id,property_id,${s.b02Ready?'id':'reservation_id'})=($1,$2,$3) AND completed_at IS NULL
   RETURNING room_id,completed_at::text`,[...key(s),id,s.actorId]);
  if(!done)throw new InventoryError(409,'CLEAN_TASK_NOT_PENDING');
  return {receipt:{id,roomId:done.room_id as string,confirmedAt:done.completed_at as string},event:{topic:'cleaning.confirmed',subjectId:id}};
 }},op,{id});
}
