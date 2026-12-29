import React,{useEffect,useRef,useState} from 'react';
import {B01Settings} from '../src/b01-settings';
import {B03RoomServices} from '../src/b03-room-services';
import {B05Shifts} from '../src/b05-shifts';
import {B06Reports} from '../src/b06-reports';
import {B07Approvals} from '../src/b07-approvals';
import {B08Feedback} from '../src/b08-feedback';
import {B09Frontdesk} from '../src/b09-frontdesk';
import {C09Operations,C09PendingRecovery} from '../src/c09-operations';
import {useC09Command} from '../src/c09-finance';
import {OfflineGuide} from '../src/c09-offline-guide';
import {StaffPanel} from '../src/staff-panel';
import {StoreCatalog} from '../src/store-catalog';
import {PropertyService} from '../src/s01-property';
import {PropertySupport} from '../src/s02-property';
import {PropertyIntegrations} from '../src/s03-property';
import {PropertyAI} from '../src/s04-property';
import {PropertyRecovery} from '../src/s05-property';
import {Booking} from './Booking';
import {day,openOrder,dateText,money,type Target} from './model';
import type {PageProps} from './Board';
import type {IdentityView} from '../src/identity-client';

function difference(title:string,value:number|null){return title+(value==null?'待核对':value===0?'已平':value>0?'还差 '+money(value):'实收多 '+money(-value));}
export type TaskProps=PageProps&{approval:string;onChange:()=>void;onDirty:(v:boolean)=>void;version:number;reset:()=>void;back:()=>void};
function Operations({p,target,close}:{p:TaskProps;target?:Target;close:()=>void}){
 const {view,b,m,onDirty,onChange,version}=p;
 const o=target?.id?m.byId.get(target.id):undefined;
 const r=m.cards.find(c=>c.r.id===(o?o.assigned_room_id:target?.room));
 const room=r?{id:r.r.id,number:r.r.room_no,typeId:r.r.room_type_id}:null;
 const threshold=o?.kind==='hourly'&&o.hourly_grace_minutes!=null?new Date(Date.parse(o.end_at)+o.hourly_grace_minutes*60000).toISOString():undefined;
 return <C09Operations view={view} room={room} reservationId={target?.id??null} day={target?.date??b.businessDay} businessDay={b.businessDay}
   mode={target?'room':'audit'} onDirty={onDirty} onClose={close} onChange={onChange} invoiceRefresh={version}
   b01={b.b01} b02={b.b02} b04={b.b04} b07={b.b07} paymentMethodsV2={b.paymentMethodsV2} invoiceNotes={b.invoiceNotes}
   boardVersion={b.version} hourlyThreshold={threshold} linkedGroupId={o?.linked_group_id}
   reservationOptions={m.orders.map(x=>({id:x.id,label:m.name(x)+' · '+dateText(x)+' · '+(x.channel_order_no??x.id.slice(-8)),revision:x.revision,departure:day(x.end_at)}))}
   rooms={b.rooms.filter(x=>x.enabled).map(x=>({id:x.id,number:x.room_no,typeId:x.room_type_id}))}
   canCheckInRoom={!!r&&r.r.enabled&&!r.blocked&&!r.task&&r.r.status==='available'}/>
}
function Service({p,id}:{p:TaskProps;id:string}){
 const {b,m,view,onDirty,onChange}=p;
 const cmd=useC09Command(view,onChange);
 const r=m.rooms.get(id),task=b.cleaningOrders.find(t=>t.roomId===id);
 if(!r)return <p>房间已变更，请返回房态。</p>;
 return <>
 {task&&<section className="quote"><div className="row">待清扫　{task.assignedLabel??'待派工'}
 {b.canConfirmClean?<button className="primary" disabled={cmd.busy||!!cmd.pending||cmd.storageUnavailable} onClick={()=>{
 if(confirm('确认 '+r.room_no+' 房已经清扫完成？'))void cmd.submit('/cleaning-orders/'+task.id+'/confirm','cleaning.confirm',{});
 }}>确认清扫完成</button>:<small>需由获授权员工确认</small>}</div></section>}
 <p role="status">{cmd.message}</p>
 <B03RoomServices view={view} room={r} role={b.role} task={task} faults={b.faults.filter(f=>f.roomId===id)} onDirty={onDirty} onChange={onChange}/>
 </>
}

export function Drawer({p,t,close,done,recovered}:{recovered:()=>void;p:TaskProps;t:Target;close:()=>void;done:(x?:Target)=>void}){
 const ref=useRef<HTMLDialogElement>(null);
 useEffect(()=>{const d=ref.current!;d.showModal();return ()=>d.close();},[]);
 const {m,b,view,open}=p;
 const o=t.id?m.byId.get(t.id):undefined;
 const r=m.cards.find(c=>c.r.id===(o?o.assigned_room_id:t.room));
 const a=p.summary?.unsettled.find(x=>x.reservationId===t.id);
 return <dialog className="drawer" aria-label="办理业务" ref={ref}
   onKeyDown={e=>{
     if(e.key==='Escape'&&!e.defaultPrevented&&!e.nativeEvent.isComposing){
       e.preventDefault();
       if(!e.repeat)close();
     }
   }}
   onCancel={e=>{e.preventDefault();close();}}>
 <div className="drawerTitle"><h2>{t.mode==='book'?'新建预订':t.mode==='service'?'客房服务':'订单办理'} {r?' / '+r.r.room_no:o&&!o.assigned_room_id?' / 待排房':''}</h2>
 <button aria-label="关闭" onClick={close}>×</button></div>
 {p.approval&&<p className="toast approvalNotice" role="status">{p.approval}</p>}
 <div className="drawerBody" data-step={o?.status==='confirmed'?(o.assigned_room_id?'arrive':'assign'):o?.status==='checked_in'?'stay':undefined}>
 <C09PendingRecovery view={view} onChange={recovered}/>
 {r&&b.role!=='housekeeping'&&<div className="chips">
 {r.active.filter(x=>x.id!==t.id).map(x=><button key={x.id} onClick={()=>open(openOrder(x))}>{dateText(x)} · 查看原单</button>)}
 {t.mode!=='service'&&<button onClick={()=>open({mode:'service',room:r.r.id})}>清扫与维修</button>}
 {t.mode!=='book'&&r.r.enabled&&!r.r.maintenance_locked&&<button onClick={()=>open({mode:'book',room:r.r.id})}>查可订时段</button>}
 </div>}
 {a&&<p className="quote">{a.settlementClosed?'原单已结清 · 新增待退款 '+money(a.pendingRefundCents):
 [difference('全程预计',a.plannedBalanceCents),difference('截至已入账费用',a.postedBalanceCents),'实际补退以退房预览为准'].join('　')}</p>}
 {t.mode==='book'?<Booking view={view} target={t} b={b} dirty={p.onDirty} done={done}/>:
 t.mode==='order'?<Operations p={p} target={t} close={close}/>:<Service p={p} id={t.room!}/>}
 </div></dialog>
}

export function Tasks(p:TaskProps&{page:string;feedbackSource:string}){
 const {view,b,page,onChange,onDirty,version,open,reset,back}=p;
 const property=view.selected!,selectionVersion=view.selectionVersion,role=b.role;
 const shared={view,onChange,onDirty},scope={property,selectionVersion};
 if(page==='问题反馈')return <B08Feedback view={view} role={role} sourcePage={p.feedbackSource}/>;
 if(page==='服务状态')return <PropertyService tenantId={b.tenantId} propertyId={b.propertyId} selectionVersion={selectionVersion} role={role}/>;
 if(role==='housekeeping')return null;
 switch(page){
 case '交接班':return <B05Shifts {...shared} day={b.businessDay}/>;
 case '未结与待退':return <B09Frontdesk view={view} day={b.businessDay} role={role} refresh={version} onOpen={(id,r)=>open({mode:'order',id,room:r??undefined})}/>;
 case '业务审批':return <B07Approvals view={view} version={version} onChange={onChange}/>;
 case '断网指引':return <OfflineGuide/>;
 case '门店助手':return <PropertyAI {...scope} role={role} onRooms={back}/>;
 }
 if(role==='frontdesk')return null;
 if(page==='夜审')return <Operations p={p} close={back}/>;
 if(page==='经营报表')return <B06Reports view={view} role={role} day={b.businessDay} onDirty={onDirty} onScopeChanged={reset}/>;
 if(page==='数据恢复')return <PropertyRecovery {...scope} role={role}/>;
 if(role!=='admin')return null;
 switch(page){
 case '门店档案':return <StoreCatalog {...shared}/>;
 case '房价设置':return <B01Settings {...shared} roomTypes={b.roomTypes}/>;
 case '员工权限':return <StaffPanel view={view} selectionVersion={selectionVersion}/>;
 case '支持授权':return <PropertySupport {...scope}/>;
 case '应用授权':return <PropertyIntegrations {...scope} rooms={b.rooms}/>;
 }
 return null;
}
export function Setup({view,reload}:{view:IdentityView;reload:()=>void}){
 const [date,set]=useState('');
 const cmd=useC09Command(view,reload);
 return <section className="sheet"><h2>门店尚未设置营业日</h2>
 {view.selected?.roles.includes('admin')?<><label>首个营业日<input type="date" value={date} onChange={e=>set(e.target.value)}/></label>
 <button disabled={!date||cmd.busy||!!cmd.pending} onClick={()=>{if(confirm('确认将 '+date+' 设为首个营业日？'))void cmd.submit('/business-day/initialize','day.initialize',{businessDay:date});}}>确认启用</button>
 <p>{cmd.message}</p></>:<p>请联系店长启用。</p>}</section>
}
