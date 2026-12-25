import type { Router, Request, Response, RequestHandler } from 'express';
import type { PoolClient } from 'pg';
import type { Database } from '../../../packages/storage/src/postgres.js';
import type { withEmployeeScope } from '../../../packages/storage/src/scope.js';
import { choiceVersion, uid, type Role } from '../../../packages/identity/src/types.js';
import { InventoryError } from '../../../packages/storage/src/inventory.js';
import { catalogCommand } from '../../../packages/storage/src/catalog.js';
import { assignCleaning, directors, dispatchers, listMaintenance, releaseMaintenance, reportFault, reporters, resolveFault } from '../../../packages/storage/src/b03-room-care.js';

type Scope=Parameters<typeof withEmployeeScope>[1]&{propertyVersion:number};
type Access=<T>(req:Request,version:number,run:(scope:Scope,identity:PoolClient)=>Promise<T>,roles:readonly Role[],propertyId:string,wrongPropertyStatus?:403|409)=>Promise<T>;
type Wrap=(fn:(req:Request,res:Response)=>Promise<void>)=>RequestHandler;
const staffRows=`FROM pms_identity.property_access a
 JOIN pms_app.tenant_memberships m ON (m.tenant_id,m.user_id)=(a.tenant_id,a.user_id)
 JOIN pms_app.users u ON u.id=a.user_id
 JOIN pms_app.property_roles r ON (r.tenant_id,r.property_id,r.user_id)=(a.tenant_id,a.property_id,a.user_id)
 WHERE a.tenant_id=$1 AND a.property_id=$2 AND a.enabled AND m.enabled AND u.enabled`;
export function registerRoomCare(router:Router,db:Database,wrap:Wrap,body:(r:Request)=>Record<string,unknown>,selected:(r:Request)=>number,access:Access){
  const p='/properties/:p';
  router.get(p+'/housekeeping/staff',wrap(async(req,res)=>{
    res.json(await access(req,selected(req),async(s,identity)=>{
      const {rows:staff}=await identity.query(`SELECT DISTINCT ON (a.user_id) a.user_id AS "userId",
        '员工·'||right(a.user_id::text,8) AS label,r.role ${staffRows}
        ORDER BY a.user_id, CASE r.role WHEN 'housekeeping' THEN 0 WHEN 'frontdesk' THEN 1 WHEN 'manager' THEN 2 ELSE 3 END`,[s.tenantId,s.propertyId]);
      return {staff};
    },dispatchers,uid(req.params.p),403));
  }));
  router.post(p+'/cleaning-orders/:id/assign',wrap(async(req,res)=>{
    const input=body(req),assignedTo=input.assignedTo===null?null:uid(input.assignedTo),id=uid(req.params.id),op=uid(req.get('Idempotency-Key'));
    res.json(await access(req,choiceVersion(input.selectionVersion),async(s,identity)=>assignCleaning(db,s,op,id,assignedTo,async()=>{
      // Same transaction/lock as deactivation. Only inspect membership inside fresh command execution.
      const target=await identity.query(`SELECT a.user_id ${staffRows} AND a.user_id=$3 FOR SHARE OF a`,[s.tenantId,s.propertyId,assignedTo]);
      return !!target.rowCount;
    }),dispatchers,uid(req.params.p)));
  }));
  router.post(p+'/rooms/:id/faults',wrap(async(req,res)=>{
    const input=body(req);
    res.json(await access(req,choiceVersion(input.selectionVersion),s=>reportFault(db,s,uid(req.get('Idempotency-Key')),uid(req.params.id),input),reporters,uid(req.params.p)));
  }));
  router.post(p+'/room-faults/:id/resolve',wrap(async(req,res)=>{
    const input=body(req);
    res.json(await access(req,choiceVersion(input.selectionVersion),s=>resolveFault(db,s,uid(req.get('Idempotency-Key')),uid(req.params.id),input),directors,uid(req.params.p)));
  }));
  router.post(p+'/maintenance/:id/release',wrap(async(req,res)=>{
    const input=body(req);
    res.json(await access(req,choiceVersion(input.selectionVersion),s=>releaseMaintenance(db,s,uid(req.get('Idempotency-Key')),uid(req.params.id)),directors,uid(req.params.p)));
  }));
  router.get(p+'/rooms/:id/maintenance',wrap(async(req,res)=>{
    res.json(await access(req,selected(req),s=>listMaintenance(db,s,uid(req.params.id),req.query.cursor),dispatchers,uid(req.params.p)));
  }));
  router.post(p+'/rooms/:id/maintenance-lock',wrap(async(req,res)=>{
    const input=body(req);
    if(typeof input.locked!=='boolean')throw new InventoryError(422,'INVALID_CATALOG_INPUT');
    res.json(await access(req,choiceVersion(input.selectionVersion),s=>catalogCommand(db,s,{
      action:'room.maintenance',operationId:uid(req.get('Idempotency-Key')),roomId:uid(req.params.id),locked:input.locked,revision:input.revision,
    },true,true,true),directors,uid(req.params.p)));
  }));
}
