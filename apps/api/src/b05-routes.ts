import type {Router, Request, Response, RequestHandler} from 'express';
import type {PoolClient} from 'pg';
import type {Database} from '../../../packages/storage/src/postgres.js';
import type {withEmployeeScope} from '../../../packages/storage/src/scope.js';
import {choiceVersion,uid,type Role} from '../../../packages/identity/src/types.js';
import {verifyPassword} from '../../../packages/identity/src/secrets.js';
import {bookingRoles} from '../../../packages/storage/src/inventory.js';
import {closeShift,openShift,shiftPreview,shiftHistory,shiftDetail,type ShiftStaff} from '../../../packages/storage/src/b05-shifts.js';
import {frontdeskOverview,frontdeskOrders,frontdeskUnsettled} from '../../../packages/storage/src/b09-frontdesk.js';

type Scope=Parameters<typeof withEmployeeScope>[1]&{propertyVersion:number};
type Access=<T>(req:Request,version:number,run:(scope:Scope,identity:PoolClient)=>Promise<T>,roles:readonly Role[],propertyId:string,wrongPropertyStatus?:403|409)=>Promise<T>;
type Wrap=(fn:(req:Request,res:Response)=>Promise<void>)=>RequestHandler;
const rosterFrom=`FROM pms_identity.property_access a
 JOIN pms_app.tenant_memberships m ON (m.tenant_id,m.user_id)=(a.tenant_id,a.user_id)
 JOIN pms_app.users u ON u.id=a.user_id JOIN pms_identity.credentials c ON c.user_id=u.id
 WHERE a.tenant_id=$1 AND a.property_id=$2 AND a.enabled AND m.enabled AND u.enabled
 AND c.password_digest IS NOT NULL
 AND EXISTS(SELECT FROM pms_app.property_roles r WHERE (r.tenant_id,r.property_id,r.user_id)=(a.tenant_id,a.property_id,a.user_id)
   AND r.role IN ('frontdesk','manager','admin'))`;
const roster=(s:Scope,identity:PoolClient,lock=false)=>async()=>{
 // Also lock currently disabled access rows: if the original owner is being
 // re-enabled concurrently, a supervisor must not act on a stale disability.
 if(lock)await identity.query('SELECT user_id FROM pms_identity.property_access WHERE tenant_id=$1 AND property_id=$2 ORDER BY user_id FOR SHARE',[s.tenantId,s.propertyId]);
 return (await identity.query<ShiftStaff>(`SELECT a.user_id AS "userId",'员工·'||right(a.user_id::text,8) AS label ${rosterFrom} ORDER BY a.user_id`,[s.tenantId,s.propertyId])).rows;};
export function registerShiftRoutes(router:Router,db:Database,wrap:Wrap,body:(r:Request)=>Record<string,unknown>,selected:(r:Request)=>number,access:Access,throttle:(r:Request)=>void){
 const base='/properties/:p/shifts';
 router.get(base+'/preview',wrap(async(req,res)=>{
   res.json(await access(req,selected(req),(s,identity)=>shiftPreview(db,s,roster(s,identity)),bookingRoles,uid(req.params.p),403));
 }));
 router.get(base+'/history',wrap(async(req,res)=>{
   res.json(await access(req,selected(req),s=>shiftHistory(db,s,req.query.cursor),bookingRoles,uid(req.params.p),403));
 }));
 router.get(base+'/overview',wrap(async(req,res)=>{
   const day=typeof req.query.day==='string'?req.query.day:'';
   res.json(await access(req,selected(req),s=>frontdeskOverview(db,s,day,req.query.summary==='1'),bookingRoles,uid(req.params.p),403));
 }));
 router.get(base+'/orders',wrap(async(req,res)=>{
   const selectionVersion=selected(req);
   const page=await access(req,selectionVersion,s=>frontdeskOrders(db,s,req.query),bookingRoles,uid(req.params.p),403);
   res.set('Cache-Control','no-store').json({...page,selectionVersion});
 }));
 router.get(base+'/unsettled',wrap(async(req,res)=>{
   const selectionVersion=selected(req);
   const page=await access(req,selectionVersion,s=>frontdeskUnsettled(db,s,req.query),bookingRoles,uid(req.params.p),403);
   res.set('Cache-Control','no-store').json({...page,selectionVersion});
 }));
 router.get(base+'/:id',wrap(async(req,res)=>{
   res.json(await access(req,selected(req),s=>shiftDetail(db,s,uid(req.params.id)),bookingRoles,uid(req.params.p),403));
 }));
 router.get(base+'/:id/export',wrap(async(req,res)=>{
   const detail=await access(req,selected(req),s=>shiftDetail(db,s,uid(req.params.id)),bookingRoles,uid(req.params.p),403);
   const cell=(value:unknown)=>{const text=value===null||value===undefined?'':String(value);return /[",\r\n]/.test(text)?'"'+text.replaceAll('"','""')+'"':text;};
   const rows=[
     ['班次ID',detail.shiftId],['营业日',detail.businessDay],['封班时间',detail.closedAt],['原当班员工编号',detail.ownerId],
     ['实际经办员工编号',detail.actorId],['接班人员工编号',detail.successorId],['类型',detail.kind],
     ['备用金(分)',detail.openingCashCents],['应有现金(分)',detail.expectedCashCents],['实点现金(分)',detail.countedCashCents],
     ['长短款(分)',detail.varianceCents],['班次净实收(分)',detail.netCents],['其中现金净额(分)',detail.cashNetCents],
     ['差异原因',detail.discrepancyReason],['封班原因',detail.closeReason],
   ];
   const lines=[['明细序号','流水ID','订单ID','房间ID','类别','支付方式','金额(分)','发生时间']];
   detail.lines.forEach((line:any,index:number)=>lines.push([index+1,line.folioId,line.reservationId,line.roomId,line.category,line.method??'',line.cents,line.createdAt]));
   const csv=[...rows,[''],...lines].map(row=>row.map(cell).join(',')).join('\r\n')+'\r\n';
   res.set({'Content-Type':'text/csv; charset=utf-8','Content-Disposition':`attachment; filename="shift-${detail.shiftId}.csv"`,'Cache-Control':'no-store'}).send('\ufeff'+csv);
 }));
 for(const kind of ['open','handover','seal'] as const)router.post(base+'/'+kind,wrap(async(req,res)=>{
   const input=body(req),op=uid(req.get('Idempotency-Key'));
   res.json(await access(req,choiceVersion(input.selectionVersion),async(s,identity)=>{
     const eligible=roster(s,identity,true);
     if(kind==='open')return openShift(db,s,op,input,eligible);
     return closeShift(db,s,op,kind,input,eligible,async id=>{
       // Verify the selected successor in the same identity transaction that
       // holds the caller's store grant. Neither plaintext nor digest enters
       // business input, operation records, audit, events, errors or receipts.
       throttle(req);
       const {rows:[credential]}=await identity.query(`SELECT c.password_digest ${rosterFrom} AND a.user_id=$3 FOR SHARE OF a,c`,[s.tenantId,s.propertyId,id]);
       return verifyPassword(input.successorPassword,credential?.password_digest);
     });
   },bookingRoles,uid(req.params.p),403));
 }));
}
