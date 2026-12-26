import type { Router, Request, Response, RequestHandler } from 'express';
import type { PoolClient } from 'pg';
import type { Database } from '../../../packages/storage/src/postgres.js';
import { choiceVersion, uid, type Role } from '../../../packages/identity/src/types.js';
import { withEmployeeScope } from '../../../packages/storage/src/scope.js';
import {readInvoice,saveInvoice,correctInvoice,readInvoiceGrants,setInvoiceGrant} from '../../../packages/storage/src/order-invoice.js';
import {bookingRoles,InventoryError} from '../../../packages/storage/src/inventory.js';

type ScopeArg = Parameters<typeof withEmployeeScope>[1] & { propertyVersion: number };
type Access = <T>(req: Request, version: number, run: (scope: ScopeArg, identity: PoolClient) => Promise<T>,
  roles: readonly Role[], propertyId?: string, wrongPropertyStatus?: 403 | 409) => Promise<T>;
type Wrap = (fn: (req: Request, res: Response) => Promise<void>) => RequestHandler;


export function registerInvoiceRoutes(router:Router,db:Database,wrap:Wrap,body:(req:Request)=>Record<string,unknown>,selected:(req:Request)=>number,access:Access){
  const path='/properties/:p/reservations/:r/invoice-note';
  router.get(path,wrap(async(req,res)=>{
    res.set('Cache-Control','no-store').json(await access(req,selected(req),s=>readInvoice(db,s,uid(req.params.r)),bookingRoles,uid(req.params.p),403));
  }));
  router.post(path+'/correct',wrap(async(req,res)=>{
    const b=body(req);
    res.json(await access(req,choiceVersion(b.selectionVersion),s=>correctInvoice(db,s,uid(req.params.r),uid(req.get('Idempotency-Key')),b),bookingRoles,uid(req.params.p),403));
  }));
  const grants='/properties/:p/invoice-correction-permissions';
  router.get(grants,wrap(async(req,res)=>{
    res.json(await access(req,selected(req),async(s,identity)=>{
      const prior=await readInvoiceGrants(db,s);
      const clients=(await identity.query(`SELECT a.user_id,a.version,a.enabled FROM pms_identity.property_access a JOIN pms_app.tenant_memberships m ON (a.tenant_id,a.user_id)=(m.tenant_id,m.user_id) JOIN pms_app.users u ON u.id=a.user_id WHERE (a.tenant_id,a.property_id)=($1,$2) AND m.enabled AND u.enabled AND EXISTS(SELECT FROM pms_app.property_roles r WHERE (r.tenant_id,r.property_id,r.user_id)=(a.tenant_id,a.property_id,a.user_id) AND r.role IN ('frontdesk','manager'))`,[s.tenantId,s.propertyId])).rows;
      return prior.map(g=>({userId:g.userId,enabled:g.enabled&&clients.some(c=>c.user_id===g.userId&&c.enabled&&c.version===g.accessVersion)}));
    },['admin'],uid(req.params.p),403));
  }));
  router.post(grants+'/:u',wrap(async(req,res)=>{
    const b=body(req),user=uid(req.params.u);
    if(typeof b.enabled!=='boolean'||Object.keys(b).some(k=>!['selectionVersion','role','enabled'].includes(k)))throw new InventoryError(422,'INVALID_INVOICE_PERMISSION');
    const enabled=b.enabled;
    res.json(await access(req,choiceVersion(b.selectionVersion),async(s,identity)=>{
      if(s.activeRole!=='admin')throw new InventoryError(403,'STORE_ROLE_REQUIRED');
      const {rows:[target]}=await identity.query(`SELECT a.version,a.enabled AND m.enabled AND u.enabled AS eligible,EXISTS(
      SELECT FROM pms_app.property_roles r WHERE (r.tenant_id,r.property_id,r.user_id)=(a.tenant_id,a.property_id,a.user_id) AND r.role IN ('frontdesk','manager')) AS role_eligible
      FROM pms_identity.property_access a JOIN pms_app.tenant_memberships m ON (a.tenant_id,a.user_id)=(m.tenant_id,m.user_id)
      JOIN pms_app.users u ON u.id=a.user_id WHERE (a.tenant_id,a.property_id,a.user_id)=($1,$2,$3) FOR SHARE OF a`,[s.tenantId,s.propertyId,user]);
      if(!target||(enabled&&(!target.eligible||!target.role_eligible)))throw new InventoryError(404,'INVOICE_EMPLOYEE_NOT_FOUND');
      return setInvoiceGrant(db,s,uid(req.get('Idempotency-Key')),user,enabled,target.version);
    },['admin'],uid(req.params.p),403));
  }));
  router.post(path,wrap(async(req,res)=>{
    const b=body(req);
    res.set('Cache-Control','no-store').json(await access(req,choiceVersion(b.selectionVersion),s=>saveInvoice(db,s,uid(req.params.r),uid(req.get('Idempotency-Key')),b),bookingRoles,uid(req.params.p),403));
  }));
}
