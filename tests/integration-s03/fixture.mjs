import assert from 'node:assert/strict';
import {randomBytes,createHash,randomUUID} from 'node:crypto';
import {setup as s02} from '../integration-s02/fixture.mjs';
import {day,next,hotel} from '../integration-2b1/helpers.mjs';
// Do not include arbitrary response bodies (or request headers) in TAP/artifacts.
export function ok(r){assert.ok([200,201].includes(r.status),'unexpected HTTP status '+r.status);return r.data;}
export const admin={role:'admin'}, grants='integrations/grants', approvals='integrations/approvals';
export const setup=t=>s02(t,'0028');
export const tools=['list_rooms','assign_room'];
// Expectation independently transcribed from pms-lodging 6781933 server/modules/
// toolRegistry.ts + toolRegistrySettings.ts, NOT derived from the S03 registry.
export const legacy=[
 'get_hotel_overview','list_rooms','check_availability','list_reservations','get_reservation_detail','get_revenue_report',
 'create_reservation','assign_room','update_housekeeping','preview_night_audit','run_night_audit','check_in_guest','check_out_guest',
 'update_dynamic_rate','adjust_audited_extra_charge','post_folio_item','cancel_reservation','change_room','get_hotel_settings',
 'manage_hotel_config','manage_room_types','manage_rooms','manage_floors','manage_staff','manage_housekeeping_staff','batch_setup_hotel','clear_demo_data',
];
export async function keypair(owner,name='合成应用',allowed=tools,expires=Date.now()+600000){
 const credential='s03_'+randomBytes(32).toString('hex');
 const body={...admin,displayName:name,credentialHash:createHash('sha256').update(credential).digest('hex'),expiresAt:new Date(expires).toISOString(),tools:allowed},key=randomUUID();
 const res=await owner.post(grants,body,key);
 assert.equal(res.status,200,'grant failed: '+(res.data?.code??'status only'));
 assert.ok(!JSON.stringify(res.data).includes(credential),'grant returned a plaintext credential');
 return {credential,body,key,...res.data};
}
export function app(origin,scope,credential){
 async function call(path,body,key,discard=false){
  const r=await fetch(origin+'/api/saas/v1/open/properties/'+scope.propertyId+'/'+path,{
   method:body===undefined?'GET':'POST',headers:{authorization:'Bearer '+credential,...(body===undefined?{}:{'content-type':'application/json'}),...(key?{'Idempotency-Key':key}:{})},...(body===undefined?{}:{body:JSON.stringify(body)})});
  if(discard){assert.equal(r.status,200,'lost-response control expects committed response headers');await r.body?.cancel();return;}
  const text=await r.text();return {status:r.status,data:text?JSON.parse(text):null};
 }
 return {cmd:(n,b,k)=>call('tools/'+n,b,k),get:id=>call('approvals/'+id),exec:(id,k,discard=false)=>call('approvals/'+id+'/execute',{},k,discard),
 rpc:(method,params,id=1,k)=>call('mcp',{jsonrpc:'2.0',method,...(params===undefined?{}:{params}),...(id===null?{}:{id})},k)};
}
export async function seed(f){
 ok(await f.a.post('business-day/initialize',{businessDay:day}));const h=await hotel(f.a),roomId=await h.room(),room2=await h.room();
 const r=ok(await f.a.post('reservations',{kind:'overnight',begin:day,end:next,channel:'SYN',roomTypeId:h.type}));
 assert.equal(r.assignedRoomId,null);
 const row=await roomState(f,r.id);
 return {reservationId:r.id,roomId,revision:row.revision,room2,type:h.type};
}
export async function roomState(f,id){return (await f.root.query('SELECT revision,assigned_room_id AS room FROM pms_app.reservations WHERE tenant_id=$1 AND property_id=$2 AND id=$3',[f.S.tenantId,f.S.propertyId,id])).rows[0];}
export const assignBody=s=>({reservationId:s.reservationId,roomId:s.roomId,revision:s.revision});
export const approve=(manager,id,key=randomUUID())=>manager.post(approvals+'/'+id+'/approve',admin,key);
export const revoke=(manager,id)=>manager.post(grants+'/'+id+'/revoke',admin);
export function deny(r,status=403,code='INTEGRATION_ACCESS_DENIED'){assert.deepEqual([r.status,r.data?.code],[status,code]);}
