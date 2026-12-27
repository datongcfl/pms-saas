import {PropertyRecovery} from './s05-property.js';
import {PropertyAI} from './s04-property.js';
import {PropertyIntegrations} from "./s03-property.js";
import {PropertySupport} from "./s02-property.js";
import {PropertyService} from './s01-property.js';
import React, { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { boundary } from './session-boundary.js';
import { ClientIdentityError, identityRequest, roleLabel, type IdentityView } from './identity-client.js';
import { C09Operations, C09PendingRecovery } from './c09-operations.js';
import { approvalFeedbackEvent, c09ScopeKey, useC09Command } from './c09-finance.js';
import {calendarInventory, type CalendarCounts} from './calendar-inventory.js';
import './calendar-inventory.css';
import {hotelMinute} from './b01-time.js';
import { followProperty } from './b07-live.js';
import { B07Approvals } from './b07-approvals.js';
import { B06Reports } from './b06-reports.js';
import { B08Feedback } from './b08-feedback.js';
import { B09Frontdesk } from './b09-frontdesk.js';
import { B05Shifts } from './b05-shifts.js';
import { StoreCatalog } from './store-catalog.js';
import { B01Settings } from './b01-settings.js';
import { B03RoomServices,type B03Fault,type B03Cleaning } from './b03-room-services.js';
import { yuan } from './c09-math.js';
import {OfflineGuide} from './c09-offline-guide.js';
import { UiIcon, type UiIconName } from './ui-icons.js';
import { B10OwnerKpi, type B10RoomStats } from './b10-owner-kpi.js';

interface Room {
  id: string; room_no: string; floor_id: string; room_type_id: string; enabled: boolean;
  maintenance_locked: boolean; revision?:number; status: 'occupied'|'dirty'|'maintenance'|'available'; overduePhysicalHold: boolean;
}
interface Order {
  id: string; revision?:number; room_type_id: string; held_room_id: string|null; assigned_room_id: string|null; kind: string;
  begin_at: string; end_at: string; status: string; channel: string; channel_order_no: string|null;
  linked_group_id: string|null; room_locked: boolean; hourly_grace_minutes?:number|null;blocked_until?:string|null;
}
type Role = 'frontdesk'|'manager'|'admin'|'housekeeping';
type Block = {roomId:string;begin:string;end:string;kind:'reserved'|'occupied'|'maintenance'|'cleaning';reservationId?:string};
interface Board {
  tenantId:string;propertyId:string;businessDay:string|null;begin:string|null;days:number;role:Role;
  canConfirmClean:boolean;version:string;s05?:true;s04?:true;s03?:true;s02?:true;s01?:true;b01?:true;b02?:true;b03?:true;b04?:true;b05?:true;b06?:true;b07?:true;invoiceNotes?:true;paymentMethodsV2?:true;faults?:B03Fault[];
  floors:{id:string;code:string;display_name:string}[];
  roomTypes:{id:string;code:string;display_name:string}[];
  rooms:Room[];reservations?:Order[];
  cleaningOrders:B03Cleaning[];
  rates?:{room_type_id:string;stay_date:string;cents:number}[];
  blocks:Block[]; calendarCounts?:CalendarCounts;
}
interface History {reservations:Order[];nextCursor:string|null}
type Drawer = {kind:'room'; roomId:string|null; reservationId:string|null; day:string} | {kind:'service';roomId:string} | {kind:'tasks'|'audit'|'pricing'|'shifts'|'approvals'|'feedback'|'unsettled'|'catalog'};
type Tab = 'today'|'calendar'|'history'|'summary';
type Density = 'large'|'normal'|'compact';
const roles:Record<Role,string>={frontdesk:'前台',manager:'值班经理',admin:'老板 / 管理员',housekeeping:'清扫岗'};
const tags={stay:'在住',clean:'空净',arrive:'预抵',dirty:'空脏',maint:'维修',blocked:'故障待修'};
const scopedRoles = (view:IdentityView) => {
  const granted = view.selected?.roles ?? [];
  return (Object.keys(roles) as Role[]).filter(role=>granted.includes(role));
};
function hourlyThreshold(order:Order|undefined):string|undefined {
  if(order?.kind!=='hourly'||!Number.isSafeInteger(order.hourly_grace_minutes))return undefined;
  const t=Date.parse(order.end_at)+(order.hourly_grace_minutes??0)*60000;
  return Number.isFinite(t)&&Math.abs(t)<=8640000000000000?new Date(t).toISOString():undefined;
}
const orderRoom = (order:Order) => order.assigned_room_id ?? order.held_room_id;
const dayOf = (stamp:string) => { const value=Date.parse(stamp);return Number.isFinite(value)?new Date(value+8*3600000).toISOString().slice(0,10):''; };
const plusDay = (day:string, count:number) => new Date(Date.parse(day + 'T00:00:00Z') + count * 86400000).toISOString().slice(0,10);
const displayDate = (day:string) => day.slice(5).replace('-', '/');
const intervalAt = (v:string) => Date.parse(v.length===10?v+'T00:00:00+08:00':v);
const overlapsDay = (b:Block,day:string) => intervalAt(b.begin)<intervalAt(plusDay(day,1))&&intervalAt(b.end)>intervalAt(day);
const isDate = (day:unknown):day is string => typeof day==='string' && /^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(Date.parse(day+'T00:00:00Z'));
const plainError = '暂时无法确认数据，请重试。';
function classify(room:Room,orders:Order[],day:string|null,blocked=false):keyof typeof tags {
  if (room.status==='maintenance'&&blocked&&!room.maintenance_locked&&room.enabled) return 'blocked';
  if (room.status==='maintenance' || room.maintenance_locked || !room.enabled) return 'maint';
  if (room.status==='occupied') return 'stay';
  if (room.status==='dirty') return 'dirty';
  return day && orders.some(o=>o.status==='confirmed' && dayOf(o.begin_at)===day) ? 'arrive':'clean';
}
function roomIdFor(order:Order) { return orderRoom(order) ?? ''; }
function orderRef(order:Order) { return order.channel_order_no??'单号尾段 '+order.id.slice(-8).toUpperCase(); }
function defaultMode(available:Role[]) {return available.includes('frontdesk')?'frontdesk':available.includes('admin')?'admin':available[0];}
function validateBoard(b:Board,view:IdentityView,role:Role,days:number):Board {
  if (b.propertyId!==view.selected?.property_id || b.tenantId!==view.selected?.tenant_id || b.role!==role || b.days!==days
      || (b.businessDay!==null&&!isDate(b.businessDay)) || (b.begin!==null&&!isDate(b.begin))
      || ![b.rooms,b.floors,b.roomTypes,b.cleaningOrders,b.blocks].every(Array.isArray)
      || typeof b.version!=='string' || b.rooms.some(r=>!r||typeof r.room_no!=='string'||typeof r.enabled!=='boolean'
        ||typeof r.maintenance_locked!=='boolean'||typeof r.overduePhysicalHold!=='boolean'||!['occupied','dirty','maintenance','available'].includes(r.status))
      || b.blocks.some(x=>!x||!isDate(x.begin)||!isDate(x.end)||x.begin>=x.end)
      || b.cleaningOrders.some(t=>!t||typeof t.id!=='string'||typeof t.roomNo!=='string')
      || (b.b03&&(!Array.isArray(b.faults)||b.faults.some(f=>!f||typeof f.id!=='string'||typeof f.roomId!=='string'||!['blocking','advisory'].includes(f.impact)||f.status!=='open'||typeof f.summary!=='string')
        ||b.cleaningOrders.some(t=>(t.assignedTo!==null&&typeof t.assignedTo!=='string')||(t.assignedLabel!==null&&typeof t.assignedLabel!=='string'))))
      || (role==='housekeeping'&&(b.reservations!==undefined||b.rates!==undefined||b.blocks.some(x=>x.reservationId!==undefined)))
      || (role!=='housekeeping'&&(!Array.isArray(b.reservations)||!Array.isArray(b.rates)))) throw new Error('INVALID_WORKBENCH');
  // Derive only from this validated property/role/range. Sales totals never go to housekeeping.
  if(role!=='housekeeping'&&days>1&&b.businessDay!==null)return {...b,calendarCounts:calendarInventory(b)};
  return {...b,calendarCounts:undefined};
}
function dialogClose(n:HTMLDialogElement|null) {if (n?.open) n.close();}
function Dialog({scope,title,children,onClose,switcher,variant='drawer'}:{scope:string;title:string;children:ReactNode;onClose:()=>void;switcher:ReactNode;variant?:'drawer'|'booking'}) {
  const dialog=useRef<HTMLDialogElement>(null);
  useEffect(()=>{const current=dialog.current;current?.showModal();return()=>dialogClose(current);},[]);
  return <dialog ref={dialog} className="c09-panel" data-variant={variant} aria-labelledby="c09-dialog-title" onCancel={event=>{event.preventDefault();onClose();}}>
    <div className="c09-panel-head"><div><small>{scope}</small><h2 id="c09-dialog-title">{title}</h2></div><div className="c09-row">{switcher}<button type="button" onClick={onClose} aria-label="关闭操作">关闭</button></div></div>
    <div className="c09-panel-body">{children}</div>
  </dialog>;
}
type Props={view:IdentityView;onActiveRole:(role:Role|null)=>void;onDirty:(dirty:boolean)=>void;onScopeChanged:()=>void;onSignOut:()=>void;onSelect:(tenantId:string,propertyId:string)=>void;identityNotice?:string;staffPanel?:ReactNode;inviteClaim?:ReactNode};
export function C09Workbench(props:Props) {
  const available=scopedRoles(props.view);
  const [role,setRole]=useState<Role|undefined>(()=>defaultMode(available));
  const dirty=useRef(false);
  useEffect(()=>props.onActiveRole(role??null),[props.onActiveRole,role]);
  const reportDirty=useCallback((next:boolean)=>{dirty.current=next;props.onDirty(next);},[props.onDirty]);
  function switchRole(next:Role) {
    if (next===role || !available.includes(next)) return;
    if (dirty.current && !window.confirm('放弃当前未提交草稿并切换岗位？')) return;
    reportDirty(false);props.onActiveRole(next);setRole(next);
  }
  return role && available.includes(role) && props.view.selected ?
    <WorkbenchScope key={role} {...props} role={role} available={available} onRole={switchRole} onDirty={reportDirty}/> : null;
}
function WorkbenchScope({view,role,available,onRole,onScopeChanged,onSignOut,onSelect,onDirty,identityNotice,staffPanel,inviteClaim}:Props&{role:Role;available:Role[];onRole:(role:Role)=>void}) {
  const property=view.selected!;
  const [board,setBoard]=useState<Board|null>(null);
  const [error,setError]=useState('');
  const [dayUnset,setDayUnset]=useState(false);
  const [online,setOnline]=useState(navigator.onLine);
  const [tab,setTab]=useState<Tab>('today');
  const [navCollapsed,setNavCollapsed]=useState(false);
  const [queueCollapsed,setQueueCollapsed]=useState(false);
  const [gov,setGov]=useState({s02:false,s03:false,s04:false,s05:false});
  const staffRef=useRef<HTMLDivElement>(null);
  const [density,setDensity]=useState<Density>('normal');
  const [span,setSpan]=useState<7|30>(7);
  const [group,setGroup]=useState<'floor'|'type'>('floor');
  const [filter,setFilter]=useState<keyof typeof tags|'all'>('all');
  const [roomTypeFilter,setRoomTypeFilter]=useState('all');
  const [floorFilter,setFloorFilter]=useState('all');
  const [query,setQuery]=useState('');
  const [drawer,setDrawer]=useState<Drawer|null>(null);
  const [approvalMessage,setApprovalMessage]=useState('');
  const receiptScope=c09ScopeKey(view);
  useEffect(()=>{
    const notify=(event:Event)=>{
      const data=(event as CustomEvent).detail;
      if(data?.scope===receiptScope&&data?.selection===view.selectionVersion&&data?.role===role&&boundary().stamp===stamp.current)setApprovalMessage(data.message);
    };
    addEventListener(approvalFeedbackEvent,notify);return()=>removeEventListener(approvalFeedbackEvent,notify);
  },[receiptScope,view.selectionVersion,role]);
  const feedback=approvalMessage&&<aside className="c09-note" data-testid="b07-feedback" role="status">{approvalMessage} <button type="button" onClick={()=>setApprovalMessage('')}>知道了</button></aside>;
  const search=useRef<HTMLInputElement>(null);
  const [refresh,setRefresh]=useState(0);
  const [overviewEpoch,setOverviewEpoch]=useState(0);
  const live=useRef<Board|null>(null);
  const [noticeTick,setNoticeTick]=useState(0),[approvalsTick,setApprovalsTick]=useState(0);
  const [streamStatus,setStreamStatus]=useState<'connecting'|'retrying'|'live'>('connecting');
  const scopeRevoked=useRef(false), streamPosition=useRef<string|undefined>(undefined);
  const b07=board?.b07===true;
  const dirty=useRef(false);
  const canOperate=role!=='housekeeping';
  const opsView={...view,selected:{...property,roles:[role]}};
  const days=tab==='calendar'?span:1;
  const markDirty=useCallback((next:boolean)=>{dirty.current=next;onDirty(next);},[onDirty]);
  const reload=useCallback(()=>setRefresh(n=>n+1),[]);
  const stamp=useRef(boundary().stamp);
  const prefix='/properties/'+encodeURIComponent(property.property_id);
  const selection='selectionVersion='+view.selectionVersion;
  const workbench=prefix+'/workbench?'+selection+'&role='+role+'&days='+days;
  const latest=board?.days===days && !error&&online ? board : null;
  const connection=!online?'离线':error?'连接未确认':b07&&streamStatus!=='live'?(streamStatus==='retrying'?'正在重连通知':'正在连接通知'):latest||dayUnset?'已连接':'正在同步';
  const day=latest?.businessDay??board?.businessDay??null;
  const changePath=prefix+'/workbench/changes?'+selection+'&role='+role+'&days='+days;
  const closeDrawer=()=>{if (dirty.current&&!window.confirm('放弃当前未提交草稿？')) return; markDirty(false);setDrawer(null);};

  useEffect(()=>{
    const update=()=>setOnline(navigator.onLine);
    addEventListener('online',update);addEventListener('offline',update);
    return()=>{removeEventListener('online',update);removeEventListener('offline',update);};
  },[]);
  useEffect(()=>()=>onDirty(false),[onDirty]);
  const lastRead=useRef('');
  const readKey=workbench+'#'+refresh;

  useEffect(()=>{
    const controller=new AbortController();
    const active=()=>!scopeRevoked.current&&!controller.signal.aborted&&stamp.current===boundary().stamp;
    let timer:ReturnType<typeof setTimeout>;
    // Notifications re-read the bounded projection version before loading the
    // active board. They never fetch paginated history or an inactive store.
    let initialized=b07&&noticeTick>0&&live.current?.days===days&&lastRead.current===readKey;
    const fail=(e:unknown)=>{
      if(!active()) return;
      live.current=null;
      if(e instanceof ClientIdentityError && (e.status===401 || e.status===403 || e.code==='STORE_SELECTION_CHANGED')) {
        setBoard(null);setDrawer(null);markDirty(false);onScopeChanged();
      }else if(e instanceof ClientIdentityError&&e.code==='BUSINESS_DAY_UNSET') {setError('');setDayUnset(true);setBoard(null);}
      else {setDayUnset(false);setError(plainError);}
    };
    const load=async()=>{
      try {
        if (initialized&&live.current?.days===days) {
          const notice=await identityRequest<{version:string}>(changePath,undefined,AbortSignal.any([controller.signal,AbortSignal.timeout(7000)]));
          if (!active()) return;
          // A committed sequence may restore the same room board (e.g. check in,
          // check out and clean). Today/settlement counters can still change.
          if (notice.version===live.current?.version) {setOverviewEpoch(v=>v+1);return;}
        }
        const result=validateBoard(await identityRequest<Board>(workbench,undefined,AbortSignal.any([controller.signal,AbortSignal.timeout(7000)])),view,role,days);
        if(!active()) return;
        live.current=result;lastRead.current=readKey;initialized=true;setBoard(result);setOverviewEpoch(v=>v+1);setError('');setDayUnset(!result.businessDay);
      }catch(e){fail(e);}
      finally {if(active()&&(!live.current?.b07||!initialized))timer=setTimeout(()=>void load(),3500);}
    };
    if(online) void load();
    return()=>{controller.abort();clearTimeout(timer);};
  // IdentityPanel remounts on identity or selection changes; don't restart on new view object references.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  },[workbench,changePath,refresh,readKey,noticeTick,online,role,days,markDirty,onScopeChanged]);

  useEffect(()=>{
    if(!b07||!online||scopeRevoked.current)return;
    const stop=new AbortController();
    let timer:ReturnType<typeof setTimeout>|undefined,boardChanged=false,approvalsChanged=false;
    setStreamStatus('connecting');
    const invalidate=(kind:'workbench'|'approval'|'both')=>{
      boardChanged ||= kind!=='approval';approvalsChanged ||= kind!=='workbench';
      if(timer!==undefined)return;
      timer=setTimeout(()=>{
        timer=undefined;if(stop.signal.aborted||scopeRevoked.current||stamp.current!==boundary().stamp)return;
        if(boardChanged)setNoticeTick(v=>v+1);
        if(approvalsChanged)setApprovalsTick(v=>v+1);
        boardChanged=false;approvalsChanged=false;
      },60);
    };
    void followProperty({path:prefix+'/realtime',selectionVersion:view.selectionVersion,role,position:streamPosition,signal:stop.signal,status:setStreamStatus,invalidate,
      revoked:()=>{scopeRevoked.current=true;stop.abort();live.current=null;setBoard(null);setDrawer(null);markDirty(false);onScopeChanged();}});
    return()=>{stop.abort();clearTimeout(timer);};
  },[b07,online,prefix,view.selectionVersion,role,markDirty,onScopeChanged]);

  function choose(next:Drawer) {
    if (dirty.current&&!window.confirm('放弃当前未提交草稿？')) return;
    markDirty(false);setDrawer(next);
  }
  const openRoom=(roomId:string|null,reservationId:string|null,stayDate:string)=>{
    if (latest) choose({kind:'room',roomId,reservationId,day:stayDate});
  };
  const orders=canOperate?(latest?.reservations??[]):[];
  const dateStart=latest?.begin??day;
  const visibleDays=dateStart?Array.from({length:days},(_,i)=>plusDay(dateStart,i)):[];
  const rooms=latest?.rooms??[];
  const roomStats:B10RoomStats={total:rooms.length,occupied:rooms.filter(r=>r.status==='occupied').length,
    available:rooms.filter(r=>r.status==='available').length,dirty:rooms.filter(r=>r.status==='dirty').length};
  const roomById=new Map(rooms.map(r=>[r.id,r]));
  const typeName=(id:string)=>latest?.roomTypes.find(t=>t.id===id)?.display_name??'客房';
  const searchKey=query.trim().toLowerCase();
  const orderSearch=(o:Order)=>[o.id,o.channel_order_no,o.channel,typeName(o.room_type_id),roomById.get(roomIdFor(o))?.room_no].some(v=>v?.toLowerCase().includes(searchKey));
  const byRoom=new Map<string,Order[]>();
  for(const order of orders){const id=orderRoom(order);if(!id)continue;const rows=byRoom.get(id);if(rows)rows.push(order);else byRoom.set(id,[order]);}
  const forRoom=(id:string)=>byRoom.get(id)??[];
  const current=(id:string)=>forRoom(id).find(o=>o.status==='checked_in') ?? forRoom(id).find(o=>o.status==='confirmed'&&dayOf(o.begin_at)===day);
  const faultByRoom=new Map<string,B03Fault[]>();
  for(const f of latest?.faults??[]){const existing=faultByRoom.get(f.roomId);if(existing)existing.push(f);else faultByRoom.set(f.roomId,[f]);}
  const hasBlocking=(roomId:string)=>faultByRoom.get(roomId)?.some(f=>f.impact==='blocking')??false;
  const roomStatus=(r:Room)=>classify(r,forRoom(r.id),day,hasBlocking(r.id));
  const faceted=rooms.filter(r=>(floorFilter==='all'||r.floor_id===floorFilter)&&(roomTypeFilter==='all'||r.room_type_id===roomTypeFilter));
  const list=faceted.filter(r=>(filter==='all'||filter===roomStatus(r))&&(!searchKey || [r.room_no,typeName(r.room_type_id)].some(v=>v.toLowerCase().includes(searchKey))||forRoom(r.id).some(orderSearch)));
  const calendarGroups=latest?.roomTypes.filter(t=>(roomTypeFilter==='all'||t.id===roomTypeFilter)
    &&((floorFilter==='all'&&!searchKey&&filter==='all')||list.some(r=>r.room_type_id===t.id)))??[];
  const tasks=latest?.cleaningOrders??[];
  const arrivals=orders.filter(o=>o.status==='confirmed'&&dayOf(o.begin_at)===day);
  const departures=orders.filter(o=>o.status==='checked_in'&&day&&dayOf(o.end_at)<=day);
  const roomDrawer=drawer?.kind==='room'?drawer:null;
  const pickedOrder=roomDrawer?.reservationId?orders.find(o=>o.id===roomDrawer.reservationId):undefined;
  const bookingModal=canOperate&&roomDrawer!==null&&!roomDrawer.reservationId;
  // After a B02 move the same original-order drawer follows its actual room;
  // the old room's cleaning task remains independently available in Today's tasks.
  const pickedId=drawer?.kind==='service'?drawer.roomId:latest?.b02&&pickedOrder&&['confirmed','checked_in'].includes(pickedOrder.status)?orderRoom(pickedOrder):roomDrawer?.roomId;
  const picked=pickedId?board?.rooms.find(r=>r.id===pickedId):undefined;
  const selectedTask=picked?tasks.find(t=>t.roomId===picked.id):undefined;
  const safeScope=boundary().stamp===stamp.current;
  const caps=latest??(board?.b07&&safeScope?board:null);
  if(!safeScope) return null;

  function navItem(label:string,icon:UiIconName,onClick:()=>void,extra:{disabled?:boolean;'data-testid'?:string;'aria-pressed'?:boolean;'aria-expanded'?:boolean}={}){
    return <button type="button" className="c09-nav-item" aria-label={label} title={label} onClick={onClick} {...extra}>
      <UiIcon name={icon}/><span className="c09-nav-label">{label}</span></button>;
  }
  const navGroups:{title:string;items:ReactNode[]}[]=[
    {title:'前台运营',items:[
      ...(canOperate?[navItem('历史订单','history',()=>{setTab('history');setFilter('all');},{'aria-pressed':tab==='history'})]:[]),
      navItem('问题反馈','message',()=>choose({kind:'feedback'}),{'data-testid':'b08-feedback-open'}),
      ...(canOperate&&latest?.b05?[navItem('交接班','handover',()=>choose({kind:'shifts'}),{disabled:!day,'data-testid':'b05-open'})]:[]),
      ...(canOperate?[navItem('未结清订单','wallet',()=>choose({kind:'unsettled'}),{'data-testid':'b09-unsettled-open'})]:[]),
    ]},
    {title:'协作与风控',items:[
      ...(canOperate&&latest?.b07?[navItem('审批记录','check-square',()=>choose({kind:'approvals'}),{'data-testid':'b07-approvals-open'})]:[]),
      ...(role==='admin'||role==='manager'?[navItem('夜审 / 日核对','moon',()=>choose({kind:'audit'}),{disabled:!latest||!day})]:[]),
    ]},
    {title:'经营与设置',items:[
      ...(role==='admin'||(role==='manager'&&latest?.b06)?[navItem('门店汇总','chart',()=>setTab('summary'),{'aria-pressed':tab==='summary','data-testid':latest?.b06?'b06-open':undefined})]:[]),
      ...(role==='admin'?[navItem('楼层、房型与房号','grid',()=>choose({kind:'catalog'}),{'data-testid':'store-catalog-open'})]:[]),
      ...(role==='admin'&&latest?.b01?[navItem('房价与钟点设置','tag',()=>choose({kind:'pricing'}),{'data-testid':'b01-settings-open'})]:[]),
      ...(role==='admin'&&staffPanel?[navItem('员工与权限','users',()=>{staffRef.current?.scrollIntoView({behavior:'smooth',block:'start'});})]:[]),
    ]},
    {title:'系统与治理',items:[
      ...(role!=='housekeeping'&&board?.s04===true?[navItem(gov.s04?'收起 AI 管家':'AI 管家与模型','sparkles',()=>setGov(g=>({...g,s04:!g.s04})),{'data-testid':'s04-open','aria-expanded':gov.s04,'aria-pressed':gov.s04})]:[]),
      ...(role==='admin'&&latest?.s03===true?[navItem(gov.s03?'收起应用授权':'外部应用授权','plug',()=>setGov(g=>({...g,s03:!g.s03})),{'data-testid':'s03-open','aria-expanded':gov.s03,'aria-pressed':gov.s03})]:[]),
      ...(role==='admin'&&latest?.s02===true?[navItem(gov.s02?'收起客服授权':'客服授权与记录','shield',()=>setGov(g=>({...g,s02:!g.s02})),{'data-testid':'s02-property-open','aria-expanded':gov.s02,'aria-pressed':gov.s02})]:[]),
      ...((role==='admin'||role==='manager')&&board?.s05===true?[navItem(gov.s05?'收起备份与退出准备':'备份与退出准备','archive',()=>setGov(g=>({...g,s05:!g.s05})),{'data-testid':'s05-open','aria-expanded':gov.s05,'aria-pressed':gov.s05})]:[]),
    ]},
  ].filter(group=>group.items.length>0);

  function taskList() {
    return <div data-testid="c09-task-list">
      {canOperate&&[[arrivals,'预抵'],[departures,'预离']].map(([entries,title])=><section key={String(title)}><h3>{String(title)}</h3>
        <ul className="c09-list">{(entries as Order[]).map(o=><li key={o.id}><button type="button" onClick={()=>day&&openRoom(orderRoom(o),o.id,day)}>
          {roomById.get(roomIdFor(o))?.room_no??'未排房'} · {typeName(o.room_type_id)}<small title={o.id}>{orderRef(o)}{latest?.b01&&o.kind==='hourly'?' · 钟点 '+hotelMinute(String(title)==='预抵'?o.begin_at:o.end_at).slice(11):''}</small>
        </button></li>)}</ul>
        {(entries as Order[]).length===0&&<small>暂无</small>}
      </section>)}
      <section><h3>提醒</h3><p><small>待扫客房</small></p><ul className="c09-list">{tasks.map(t=><li key={t.id}><button type="button" data-testid={'c09-task-'+t.id} onClick={()=>day&&openRoom(t.roomId,null,day)}>{t.roomNo} · 待清扫{latest?.b03&&<small>{t.assignedTo?(t.assignedLabel||'已指派'):'未指派'}</small>}</button></li>)}</ul>
      {tasks.length===0&&<small>暂无</small>}</section>
    </div>;
  }

  return <div className="c09-workbench" data-testid="c09-workbench">
    <div className="c09-layout" data-nav-collapsed={navCollapsed} data-queue-collapsed={queueCollapsed}>
      <nav className="c09-nav" aria-label="工作台导航">
        <div className="c09-nav-head">
          <div className="c09-nav-brand">
            <span className="c09-nav-mark" aria-hidden="true">栖</span>
            <div className="c09-nav-brand-text">
              <strong>栖云智宿 PMS</strong>
              <p className="c09-nav-scope" aria-label="当前门店和岗位">{property.display_name} · {property.roles.map(r => roleLabel[r]).join('、')}</p>
            </div>
          </div>
          <button type="button" className="c09-nav-toggle" data-testid="c10-nav-toggle" aria-label={navCollapsed?'展开导航':'收起导航'} aria-expanded={!navCollapsed} aria-controls="c09-nav-groups" title={navCollapsed?'展开导航':'收起导航'} onClick={()=>setNavCollapsed(value=>!value)}>
            <UiIcon name={navCollapsed?'panel-left-open':'panel-left-close'}/>
          </button>
        </div>
        <div id="c09-nav-groups" className="c09-nav-groups">
          {navGroups.map(group=><div className="c09-nav-group" key={group.title}>
            <div className="c09-nav-title">{group.title}</div><div className="c09-nav-list">{group.items}</div>
          </div>)}
        </div>
        <div className="c09-nav-footer">
          <div className="c09-nav-account-card">
            <div className="c09-stores" aria-label="门店切换">
              <small>门店</small>
              <div className="c09-store-pills">
                {view.properties.map(p=><button key={p.tenant_id+':'+p.property_id} type="button" aria-pressed={p.property_id===property.property_id}
                  onClick={()=>{if(p.tenant_id!==property.tenant_id||p.property_id!==property.property_id)onSelect(p.tenant_id,p.property_id);}}>{p.display_name}</button>)}
              </div>
            </div>
            {available.length>1&&<label className="c09-nav-role-picker"><span>岗位</span><select aria-label="切换岗位" value={role} onChange={e=>onRole(e.target.value as Role)}>
              {available.map(r=><option key={r} value={r}>{roles[r]}</option>)}
            </select></label>}
            <div className="c09-nav-account-row">
              <span className="c09-nav-account">当前账号：{view.account}</span>
            </div>
          </div>
          <button type="button" className="c09-nav-signout" onClick={onSignOut} aria-label="退出登录" title="退出登录">
            <UiIcon name="log-out" size={16}/><span className="c09-nav-label">退出登录</span>
          </button>
        </div>
      </nav>
      <div className="c09-center">
        <header className="c09-top">
          <div className="c09-top-left">
            <div className="c09-scope">
              <span className="c09-store-title" data-testid="c09-store">{property.display_name}</span>
              <span className="c09-day" data-testid="c09-day">营业日 {day??'未确认'}{day&&!latest&&(!online||error)?'（上次）':''}</span>
              <span className="c09-role" data-testid="c09-role">{roles[role]}</span>
              <span className="c09-linkstatus" data-offline={!online||!!error} data-testid="c09-connection" role="status"><span data-testid="b07-connection">{connection}</span></span>
              {canOperate&&<OfflineGuide/>}
            </div>
            <div className="c09-view-switch" role="group" aria-label="房态视图">
              <button type="button" aria-pressed={tab==='today'} onClick={()=>{setTab('today');setFilter('all');}}><UiIcon name="grid"/>今日房态</button>
              <button type="button" aria-pressed={tab==='calendar'} onClick={()=>{setTab('calendar');setFilter('all');}}><UiIcon name="calendar"/>远期排房</button>
            </div>
          </div>
          <div className="c09-top-actions">
            <input ref={search} type="search" className="c09-search-input" data-testid="c09-search" aria-label={canOperate?'搜索房间或订单':'搜索房间'} placeholder={canOperate?'房号 / 订单号':'房号 / 房型'} value={query} onChange={e=>setQuery(e.target.value)}/>
            <button type="button" onClick={()=>search.current?.focus()}><UiIcon name="search"/>搜索</button>
            {canOperate&&day&&latest&&(tab==='today'||tab==='calendar')&&<button type="button" className="c09-primary c09-top-cta" data-testid="c10-checkin-primary" onClick={()=>openRoom(null,null,day)}><UiIcon name="user-plus"/>办理入住</button>}
            <button type="button" onClick={()=>choose({kind:'tasks'})}>待办 {latest?arrivals.length+departures.length+tasks.length:''}</button>
          </div>
        </header>
        <main className="c09-main">
          {identityNotice&&<p className="c09-note" role="alert">{identityNotice}</p>}
          {board?.s01===true&&<PropertyService tenantId={property.tenant_id} propertyId={property.property_id} selectionVersion={view.selectionVersion} role={role}/>}
          {(role==="admin"||role==="manager")&&board?.s05===true&&<PropertyRecovery key={view.id+":"+property.tenant_id+":"+property.property_id+":"+view.selectionVersion+":"+role} property={property} selectionVersion={view.selectionVersion} role={role} open={gov.s05}/>}
          {role!=="housekeeping"&&board?.s04===true&&<PropertyAI key={view.id+":"+property.tenant_id+":"+property.property_id+":"+view.selectionVersion} property={property} selectionVersion={view.selectionVersion} role={role} open={gov.s04} onClose={()=>setGov(g=>({...g,s04:false}))} onRooms={()=>{setTab('today');setFilter('all');}}/>}
          {role==="admin"&&latest?.s03===true&&<PropertyIntegrations key={view.id+":"+property.property_id+":"+view.selectionVersion} property={property} selectionVersion={view.selectionVersion} rooms={latest.rooms} open={gov.s03}/>}
          {role==="admin"&&latest?.s02===true&&<PropertySupport property={property} selectionVersion={view.selectionVersion} open={gov.s02}/>}
          {!drawer&&<>{feedback}<C09PendingRecovery view={opsView} onChange={reload}/></>}
          {(role==='admin'||role==='manager')&&latest?.b05&&day&&<B10OwnerKpi view={opsView} role={role} day={day} stats={roomStats} refresh={overviewEpoch}/>}
          <div className="c09-hero">
            <div><h1>{({today:'今日房态',calendar:'远期排房',history:'历史订单',summary:'门店汇总'})[tab]}</h1>
            <small>{latest?rooms.length+' 间客房 · '+property.display_name:'以当前门店实况为准'}</small></div>
          </div>
          {(!online||error)&&<div className="c09-note" data-warn="true" role="status">{!online?'离线，暂不可办理或确认可订。':error} <button type="button" disabled={!online} onClick={reload}>重试</button></div>}
          {online&&!error&&!latest&&!dayUnset&&<p role="status">正在读取房态…</p>}
          {dayUnset&&<p className="c09-note">营业日未初始化，暂不能办理订单。</p>}
          {dayUnset&&online&&role==='admin'&&<InitializeDay view={opsView} onChange={reload}/>}
          {latest&&day&&(tab==='today'||tab==='calendar')&&<div className="c09-row c09-filters" aria-label="楼层与房型筛选">
            <label>楼层 <select aria-label="按楼层筛选" data-testid="c10-floor-filter" value={floorFilter} onChange={e=>setFloorFilter(e.target.value)}>
              <option value="all">全部楼层</option>{latest.floors.map(f=><option key={f.id} value={f.id}>{f.display_name}</option>)}</select></label>
            <label>房型 <select aria-label="按房型筛选" data-testid="c10-roomtype-filter" value={roomTypeFilter} onChange={e=>setRoomTypeFilter(e.target.value)}>
              <option value="all">全部房型</option>{latest.roomTypes.map(t=><option key={t.id} value={t.id}>{t.display_name}</option>)}</select></label>
          </div>}
          {latest&&day&&tab==='today'&&<>
            <div className="c09-row c09-controls"><div className="c09-row" aria-label="房间分组">
              <button type="button" aria-pressed={group==='floor'} onClick={()=>setGroup('floor')}>按楼层</button>
              <button type="button" aria-pressed={group==='type'} onClick={()=>setGroup('type')}>按房型</button></div>
              <div className="c09-row" aria-label="房卡密度">{([['large','大号'],['normal','标准'],['compact','紧凑']] as const).map(([d,label])=><button type="button" key={d} data-testid={'c09-density-'+d} aria-pressed={density===d} onClick={()=>setDensity(d)}>{label}</button>)}</div>
            </div>
            <div className="c09-row c09-legend">{(['all',...Object.keys(tags).filter(k=>k!=='blocked'||latest.b03)] as (keyof typeof tags|'all')[]).map(k=><button type="button" key={k} data-kind={k} aria-pressed={k===filter} onClick={()=>setFilter(k)}>{k==='all'?'全部':tags[k]} {k==='all'?faceted.length:faceted.filter(r=>roomStatus(r)===k).length}</button>)}</div>
            {list.length===0&&<p className="c09-note">没有符合条件的客房。</p>}
            {[...new Set(list.map(r=>group==='floor'?r.floor_id:r.room_type_id))].map(g=>{
              const groupRooms=list.filter(r=>(group==='floor'?r.floor_id:r.room_type_id)===g);
              return <section key={g} className="c09-group"><h2>{group==='floor'?(latest.floors.find(f=>f.id===g)?.display_name??'未分楼层'):typeName(g)} <small>{groupRooms.length} 间</small></h2>
                <div className="c09-grid" data-density={density}>{groupRooms.map(r=>{
                  const kind=roomStatus(r);const order=current(r.id);const rate=canOperate?latest.rates?.find(x=>x.room_type_id===r.room_type_id&&x.stay_date===day):undefined;
                  return <button type="button" key={r.id} data-testid={'c09-room-'+r.room_no} data-kind={kind} onClick={()=>openRoom(r.id,order?.id??null,day)}>
                    <span className="c09-row c09-cardhead"><b className="c09-roomno">{r.room_no}</b><span className="c09-status" data-kind={kind}>{tags[kind]}</span></span>
                    <span>{typeName(r.room_type_id)}</span>
                    {latest.b03&&faultByRoom.has(r.id)&&<small data-testid="b03-card-fault">{hasBlocking(r.id)?'故障 · 影响入住':'故障 · 仅提醒'}</small>}
                    {canOperate&&(order?<small>{latest.b01&&order.kind==='hourly'?'钟点 '+hotelMinute(order.status==='checked_in'?order.end_at:order.begin_at).slice(11):order.channel_order_no??(order.status==='checked_in'?'预离 '+displayDate(dayOf(order.end_at)):'预抵 '+displayDate(dayOf(order.begin_at)))}</small>:
                      <small>{rate ? '门市 '+yuan(rate.cents) : '门市价未设置'}</small>)}
                  </button>;
                })}</div>
              </section>;
            })}
            {canOperate&&searchKey&&<OrderResults orders={orders.filter(orderSearch)} onOpen={o=>openRoom(orderRoom(o),o.id,day)} />}
          </>}
          {tab==='calendar'&&<div className="c09-row" aria-label="排房区间">{([7,30] as const).map(n=><button type="button" key={n} data-testid={'c09-calendar-'+n} aria-pressed={n===span} onClick={()=>setSpan(n)}>{n} 天</button>)}</div>}
          {latest&&day&&tab==='calendar'&&<>
            <p><small>甘特视图 · 退房日不占当晚；本表可横向滚动。余房按单晚可预订库存统计，不等于立即可入住或多晚可连住。待排订单已占库存，请勿重复扣减。 今日待扫仅标当日，未来可核价不等于现在可入住。</small></p>
            <div className="c09-table-scroll c10-gantt" tabIndex={0} aria-label={span+'天排房表'}>
              <table><thead><tr><th scope="col">房号</th>{visibleDays.map(d=><th key={d} scope="col" data-today={d===day}>{displayDate(d)}</th>)}</tr>
                {canOperate&&latest.calendarCounts&&<tr className="calendar-property-stock" data-testid="calendar-property-stock"><th scope="row">全店余房</th>{latest.calendarCounts.available.map((n,i)=><td key={visibleDays[i]} aria-label={visibleDays[i]+' 全店余房 '+n+' 间'}>{n}</td>)}</tr>}
                </thead>
                {calendarGroups.map(t=><tbody key={t.id}>
                {canOperate&&latest.calendarCounts&&<tr className="calendar-type-stock" data-testid={'calendar-stock-'+t.id}>
                  <td role="rowheader">{t.display_name}<small>余房 / 待排</small></td>
                  {visibleDays.map((d,i)=>{const counts=latest.calendarCounts!.byType.get(t.id)!;return <td key={d} aria-label={d+' '+t.display_name+' 余房 '+counts.available[i]+' 间，待排 '+counts.pending[i]+' 单'}>{counts.available[i]} / {counts.pending[i]}</td>;})}</tr>}
                {list.filter(r=>r.room_type_id===t.id).map(r=><tr key={r.id}><th scope="row">{r.room_no}</th>{visibleDays.map(d=>{
                  const block=latest.blocks.find(x=>x.roomId===r.id&&overlapsDay(x,d));
                  const order=block?.reservationId?orders.find(o=>o.id===block.reservationId):forRoom(r.id).find(o=>['confirmed','checked_in'].includes(o.status)&&dayOf(o.begin_at)<=d&&d<dayOf(o.end_at));
                  const unavailable=!r.enabled||r.maintenance_locked||block?.kind==='maintenance'||(r.overduePhysicalHold&&order?.status!=='checked_in')||(d===day&&r.status!=='available'&&!order);
                  const cleaning=block?.kind==='cleaning'&&d===day&&r.enabled&&!r.maintenance_locked&&!r.overduePhysicalHold&&!hasBlocking(r.id);
                  const label=order?(order.status==='checked_in'?'在住':'已订'):cleaning?'待扫':unavailable?'暂不可排':block?(block.kind==='occupied'?'在住':'已占用'):'可核价';
                  const state=order?(order.status==='checked_in'?'stay':'arrive'):cleaning?'dirty':unavailable?'maint':block?(block.kind==='maintenance'?'maint':'stay'):'clean';
                  return <td key={d} data-state={state}>{canOperate&&(order||(!unavailable&&!block))?<button type="button" data-busy={!!order} aria-label={r.room_no+' '+displayDate(d)+' '+label} onClick={()=>openRoom(r.id,order?.id??null,d)}>{label}</button>:<small>{label}</small>}</td>;
                })}</tr>)}</tbody>)}
              </table>
            </div>
            {canOperate&&<OrderResults title="未排房订单" orders={orders.filter(o=>o.status==='confirmed'&&!o.assigned_room_id&&(!searchKey||orderSearch(o)))} onOpen={o=>openRoom(orderRoom(o),o.id,day)}/>}
          </>}
          {latest&&canOperate&&tab==='history'&&<HistoryPanel url={prefix+'/history?'+selection} search={searchKey} onOpen={o=>day&&openRoom(orderRoom(o),o.id,day)}/>}
          {latest&&tab==='summary'&&(role==='admin'||role==='manager')&&latest.b06&&<B06Reports view={opsView} role={role} day={day} onDirty={markDirty} onScopeChanged={onScopeChanged}/>}
          {latest&&role==='admin'&&tab==='summary'&&!latest.b06&&<OwnerSummary url={'/me/summary?'+selection}/>}
          {staffPanel&&<div ref={staffRef} className="c09-staff-host">{staffPanel}</div>}
          {inviteClaim&&<div className="c09-utility-footer">{inviteClaim}</div>}
        </main>
      </div>
      <aside className="c09-queue" aria-label="今日前台待办">
        <div className="c09-queue-head">
          <div className="c09-row"><h2>今日前台待办</h2>{latest&&<span className="c09-queue-count" data-testid="c10-queue-count">{arrivals.length+departures.length+tasks.length}</span>}</div>
          <button type="button" className="c09-queue-toggle" data-testid="c10-queue-toggle" aria-label={queueCollapsed?'展开今日待办':'收起今日待办'} aria-expanded={!queueCollapsed} aria-controls="c10-queue-body" title={queueCollapsed?'展开今日待办':'收起今日待办'} onClick={()=>setQueueCollapsed(value=>!value)}>
            <UiIcon name={queueCollapsed?'panel-right-open':'panel-right-close'}/>
          </button>
        </div>
        <div id="c10-queue-body" className="c10-queue-body">{drawer?.kind==='tasks'?null:latest?taskList():<p><small>等待房态确认</small></p>}</div>
      </aside>
    </div>
    {drawer&&<Dialog variant={bookingModal?'booking':'drawer'} title={drawer.kind==='catalog'?'楼层、房型与房号':drawer.kind==='unsettled'?'未结清订单':drawer.kind==='feedback'?'问题反馈':drawer.kind==='approvals'?'本店审批':drawer.kind==='shifts'?'交接班':drawer.kind==='tasks'?'今日待办':drawer.kind==='audit'?'夜审与日核对':drawer.kind==='pricing'?'房价与钟点设置':drawer.kind==='service'?(picked?.room_no??'客房')+' · 房务处理':picked?picked.room_no+' · '+typeName(picked.room_type_id):roomDrawer?.reservationId?'办理原单':'新建预订'}
      scope={property.display_name+' · 营业日 '+(day??'未确认')+' · '+roles[role]+' · '+connection} onClose={closeDrawer}
      switcher={<>{view.properties.filter(p=>p.property_id!==property.property_id||p.tenant_id!==property.tenant_id).map(p=><button key={p.tenant_id+':'+p.property_id} type="button" title="切换门店" onClick={()=>onSelect(p.tenant_id,p.property_id)}>{p.display_name}</button>)}
      {available.length>1&&<label>岗位 <select aria-label="切换岗位" value={role} onChange={e=>onRole(e.target.value as Role)}>{available.map(r=><option key={r} value={r}>{roles[r]}</option>)}</select></label>}
      <button type="button" onClick={onSignOut}>退出登录</button></>}>
      {feedback}<C09PendingRecovery view={opsView} onChange={reload}/>
      {drawer.kind==='catalog'?<StoreCatalog view={opsView} onDirty={markDirty} onChange={reload}/>:drawer.kind==='unsettled'?(day?<B09Frontdesk view={opsView} role={role} day={day} refresh={overviewEpoch} onOpen={(reservationId,roomId)=>openRoom(roomId,reservationId,day)}/>:<p>营业日未确认，暂不能统计。</p>):drawer.kind==='feedback'?<B08Feedback view={opsView} role={role}/>:drawer.kind==='approvals'?(latest?.b07&&canOperate?<B07Approvals view={opsView} version={approvalsTick} onChange={reload}/>:<p>当前门店尚未确认。</p>):drawer.kind==='shifts'?(latest?.b05&&canOperate&&day?<B05Shifts view={opsView} day={day} onDirty={markDirty} onChange={reload}/>:<p role="status">门店或连接未确认，暂不能办理交接。</p>):drawer.kind==='service'?(latest?.b03&&picked?<B03RoomServices key={picked.id} view={opsView} role={role} room={picked} task={selectedTask} faults={(latest.faults??[]).filter(f=>f.roomId===picked.id)} onDirty={markDirty} onChange={reload}/>:<p>房态未确认，暂不能办理。</p>):drawer.kind==='tasks'?(latest?taskList():<p>等待房态确认</p>):drawer.kind==='pricing'?(latest?.b01?<B01Settings view={opsView} roomTypes={latest.roomTypes} onDirty={markDirty} onChange={reload}/>:<p>配置未确认，暂不可保存。</p>):<>
        {(!latest||!day)&&<p className="c09-note">房态未确认，暂不能办理。连接恢复后请核对原单。</p>}
        {day&&<div inert={!latest}>
        {roomDrawer&&picked&&latest?.b03&&<button type="button" data-testid="b03-open" onClick={()=>choose({kind:'service',roomId:picked.id})}>房务处理</button>}
        {selectedTask&&arrivals.filter(o=>orderRoom(o)===selectedTask.roomId).map(o=><p key={o.id} className="c09-note" data-warn="true">清扫后可从此房预抵原单接续办理。</p>)}
        {selectedTask&&<Cleaning view={opsView} task={selectedTask} b03={latest?.b03===true} allowed={latest?.canConfirmClean??false} onChange={reload} />}
        {canOperate&&(drawer.kind==='audit'||roomDrawer)&&(!picked||picked.enabled||!!roomDrawer?.reservationId)&&<C09Operations
          // The audit preview owns its date/version lifecycle. An updated board day
          // must not discard a fresh preview that already reflects the audit receipt.
          key={roomDrawer ? 'room:'+(roomDrawer.reservationId??'')+':'+(roomDrawer.roomId??'')+':'+roomDrawer.day : 'audit'}
          view={opsView} b07={caps?.b07===true} b01={caps?.b01===true} b02={caps?.b02===true} b04={caps?.b04===true} invoiceNotes={caps?.invoiceNotes===true} paymentMethodsV2={caps?.paymentMethodsV2===true} businessDay={day} room={picked?{id:picked.id,number:picked.room_no,typeId:picked.room_type_id}:null}
          rooms={(board?.rooms??[]).filter(r=>r.enabled&&!r.maintenance_locked).map(r=>({id:r.id,number:r.room_no,typeId:r.room_type_id}))}
          reservationOptions={orders.filter(o=>['confirmed','checked_in'].includes(o.status)&&(!latest?.b01||o.kind==='overnight')).map(o=>({id:o.id,label:(roomById.get(roomIdFor(o))?.room_no??'未排房')+' · '+orderRef(o),status:o.status,revision:o.revision,departure:o.end_at}))}
          boardVersion={caps?.version??null} invoiceRefresh={overviewEpoch} reservationId={roomDrawer?.reservationId??null} hourlyThreshold={hourlyThreshold(pickedOrder)} linkedGroupId={pickedOrder?.linked_group_id??null}
          canCheckInRoom={!!latest&&!!picked&&picked.enabled&&!picked.maintenance_locked&&picked.status==='available'}
          day={roomDrawer?.day??day} mode={drawer.kind==='audit'?'audit':'room'} onChange={reload} onDirty={markDirty} onClose={closeDrawer}/>}
        </div>}
      </>}
    </Dialog>}
  </div>;
}

function OrderResults({title='匹配订单',orders,onOpen}:{title?:string;orders:Order[];onOpen:(order:Order)=>void}){
  return <section className="c09-group"><h2>{title}</h2>{orders.length?<ul className="c09-list">{orders.map(o=><li key={o.id}><button type="button" onClick={()=>onOpen(o)} title={o.id}>{orderRef(o)}<small>{displayDate(dayOf(o.begin_at))}–{displayDate(dayOf(o.end_at))}</small></button></li>)}</ul>:<p><small>暂无订单。</small></p>}</section>;
}
function InitializeDay({view,onChange}:{view:IdentityView;onChange:()=>void}){
  const [date,setDate]=useState('');
  const action=useC09Command(view,onChange);
  return <form className="c09-row" onSubmit={event=>{event.preventDefault();if (isDate(date)&&window.confirm('确认按 '+date+' 开启本店首个营业日？')) void action.submit('/business-day/initialize','day.initialize',{businessDay:date});}}>
    <label>首个营业日 <input type="date" required value={date} onChange={e=>setDate(e.target.value)}/></label>
    <button type="submit" disabled={!isDate(date)||action.busy||!!action.pending}>初始化营业日</button>
    {action.message&&<p role="status">{action.message}</p>}
  </form>;
}
function Cleaning({view,task,allowed,b03,onChange}:{view:IdentityView;b03:boolean;task:Board['cleaningOrders'][number];allowed:boolean;onChange:()=>void}){
  const action=useC09Command(view,onChange);
  return <section className="c09-note"><h3>清扫确认</h3><p><small>确认只解除空脏限制，不代办入住；接续订单仍需核对房态和占用。</small></p>
    <button type="button" data-testid={'c09-clean-'+task.id} disabled={!allowed||action.busy||!!action.pending}
      onClick={()=>void action.submit('/cleaning-orders/'+encodeURIComponent(task.id)+'/confirm','cleaning.confirm',b03?{role:view.selected?.roles[0]}:{})}>确认已清扫</button>
    {!allowed&&<p><small>当前岗位未获本店清扫确认权限。</small></p>}
    {action.message&&<p role="status">{action.message}</p>}
  </section>;
}
function HistoryPanel({url,search,onOpen}:{url:string;search:string;onOpen:(order:Order)=>void}){
  const [page,setPage]=useState<History|null>(null);
  const [cursor,setCursor]=useState<string|null>(null);
  const [error,setError]=useState(false);
  const [retry,setRetry]=useState(0);
  useEffect(()=>{
    const controller=new AbortController();setError(false);setPage(null);
    const path=url+(cursor?'&cursor='+encodeURIComponent(cursor):'');
    void identityRequest<History>(path,undefined,controller.signal).then(result=>{if(!controller.signal.aborted)setPage(result);})
      .catch(()=>{if(!controller.signal.aborted)setError(true);});
    return()=>controller.abort();
  },[url,cursor,retry]);
  return <section data-testid="c09-history-list" aria-label="历史订单列表">
    {error?<p role="status">{plainError} <button type="button" onClick={()=>setRetry(n=>n+1)}>重试</button></p>:!page?<p role="status">正在读取历史订单…</p>:
      <><small>按页查询；搜索仅筛选当前页。首页不会载入历史订单。</small>
      <OrderResults title="本页历史" orders={page.reservations.filter(o=>!search||[o.id,o.channel_order_no,o.channel].some(v=>v?.toLowerCase().includes(search)))} onOpen={onOpen}/>
      <div className="c09-row">{cursor&&<button type="button" onClick={()=>setCursor(null)}>回到第一页</button>}<button type="button" data-testid="c09-history-next" disabled={!page.nextCursor} onClick={()=>setCursor(page.nextCursor)}>下一页</button></div></>}
  </section>;
}
interface OwnerStore {propertyId:string;displayName:string;businessDay:string|null;occupied:number;dirty:number;roomCount:number;externalCents:number|null}
function OwnerSummary({url}:{url:string}){
  const [data,setData]=useState<OwnerStore[]|null>(null);
  const [error,setError]=useState(false);
  useEffect(()=>{const controller=new AbortController();
    void identityRequest<{stores:OwnerStore[]}>(url,undefined,controller.signal).then(result=>{
      if (!Array.isArray(result.stores)) throw new Error('INVALID_SUMMARY');
      if(!controller.signal.aborted)setData(result.stores);
    }).catch(()=>{if(!controller.signal.aborted)setError(true);});
    return()=>controller.abort();
  },[url]);
  return <section data-testid="c09-owner-summary" aria-label="本客户门店只读汇总">
    <p><small>仅汇总本客户内本人已获管理权限的门店。实收按各店当前营业日外部流水净额统计。</small></p>
    {error?<p role="status">{plainError}</p>:!data?<p role="status">正在读取…</p>:
      <div className="c09-grid">{data.map(s=><section className="c09-note" key={s.propertyId}><h3>{s.displayName}</h3>
        <small>营业日 {s.businessDay??'未初始化'}</small><p>房间 {s.roomCount} · 在住 {s.occupied} · 待扫 {s.dirty}</p>
        <strong>净实收 {s.businessDay?yuan(s.externalCents):'未确认'}</strong>
      </section>)}</div>}
  </section>;
}
