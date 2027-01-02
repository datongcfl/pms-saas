import React,{useEffect,useState} from 'react';
import {hotelMinute} from '../src/b01-time';
import {yuan} from '../src/c09-math';
import {useC09Read} from '../src/c09-operations';
import type {PageProps} from './Board';
import {balanceNote,channels,day,plus,status,uuid,textOrNull,validBalances,type Balance,type Order,type Summary} from './model';

type Range='window'|'active'|'history'|'all'|'unsettled';
type Props=PageProps&{initial:Range;version?:number};
type Entry=Pick<Order,'id'|'assigned_room_id'|'room_type_id'|'begin_at'|'end_at'|'status'|'kind'|'room_locked'|'channel'|'channel_order_no'>&{room_no:string|null};
type Page={tenantId:string;propertyId:string;actorId:string;selectionVersion:number;role:string;businessDay:string;
  status:string;nextCursor:string|null}&(
  {range:Exclude<Range,'unsettled'>;reservations:Entry[]}|
  Omit<Summary,'unsettledTruncated'>
);
const active=['confirmed','checked_in','pending'],terminal=['checked_out','cancelled','no_show'];
const labels:Record<string,string>={...status,pending:'待排房'};
const dueLabels:Record<string,string>={'':'全部待处理',checked_in:'在住未结账',checked_out:'已退房待退款'};
const ranges={window:'近 30 天有效订单',active:'全部日期有效订单',all:'全部日期与状态',history:'全部日期 · 历史订单',unsettled:'全部日期 · 未结与待退'};
function validDueCursor(token:string,last:Balance){
  const [rank,stamp,id,...extra]=token.split('|');
  if(extra.length||id!==last.reservationId||rank!==(last.settlementClosed?'0':'1')||
     !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d\.\d{6}Z$/.test(stamp)||stamp.startsWith('0000'))return false;
  return Number.isFinite(Date.parse(stamp))&&new Date(stamp).toISOString().slice(0,10)===stamp.slice(0,10);
}
function valid(page:Page|null,{b,view}:Props,range:Range,filter:string,q:string,cursor?:string):page is Page{
  if(!page||typeof page!=='object'||page.tenantId!==b.tenantId||page.propertyId!==b.propertyId||page.actorId!==view.id||
     page.selectionVersion!==view.selectionVersion||page.role!==b.role||page.businessDay!==b.businessDay||
     page.status!==filter||!(page.nextCursor===null||typeof page.nextCursor==='string'&&page.nextCursor.length>0))return false;
  if('unsettled' in page){
    if(range!=='unsettled'||'reservations' in page||!validBalances(page,page.nextCursor!==null,filter,q,cursor))return false;
    return page.nextCursor===null||((!cursor||page.nextCursor>cursor)&&validDueCursor(page.nextCursor,page.unsettled[99]));
  }
  const {reservations:rows,nextCursor}=page;
  if(range==='unsettled'||range!==page.range||!Array.isArray(rows)||rows.length>50)return false;
  const from=Date.parse(b.businessDay+'T00:00:00+08:00'),until=from+30*86400000;
  let previous=cursor??'';
  for(const o of rows){
    if(!o||!uuid(o.id)||o.id.toLowerCase()<=previous||!uuid(o.room_type_id)||!textOrNull(o.channel_order_no)||
       typeof o.channel!=='string'||!['overnight','hourly'].includes(o.kind)||typeof o.room_locked!=='boolean'||
       (o.assigned_room_id===null?o.room_no!==null||o.room_locked||o.status==='checked_in':!uuid(o.assigned_room_id)||typeof o.room_no!=='string'))return false;
    previous=o.id.toLowerCase();
    if(!Object.hasOwn(status,o.status)||(range==='history'&&!terminal.includes(o.status))||
       ((range==='window'||range==='active')&&!active.includes(o.status)))return false;
    if(filter==='pending'?o.status!=='confirmed'||o.assigned_room_id!==null:filter&&o.status!==filter)return false;
    if(typeof o.begin_at!=='string'||typeof o.end_at!=='string'||!(Date.parse(o.begin_at)<Date.parse(o.end_at)))return false;
    // Hourly cleaning buffers can extend into the window. Checked-in stays
    // remain visible after their scheduled departure.
    if(range==='window'&&(Date.parse(o.begin_at)>=until||
       (o.status==='confirmed'&&o.kind==='overnight'&&Date.parse(o.end_at)<=from)))return false;
  }
  return nextCursor===null||(rows.length===50&&uuid(nextCursor)&&nextCursor===rows[49].id);
}

export function OrderLookup(props:Props){
  const {b,view,initial}=props;
  if(b.role==='housekeeping'||view.selected?.roles[0]!==b.role||view.selected?.property_id!==b.propertyId||view.selected.tenant_id!==b.tenantId)return null;
  return <Lookup key={[view.id,view.selectionVersion,b.tenantId,b.propertyId,b.role,b.businessDay,initial].join(':')} {...props}/>;
}

function Lookup(props:Props){
  const {b,m,open,view,initial,version}=props;
  const [range,setRange]=useState(initial),[filter,setFilter]=useState('');
  const [draft,edit]=useState(''),[q,setQuery]=useState(''),[stack,setStack]=useState<string[]>([]);
  const [revision,refresh]=useState(0);
  const searching=draft.trim()!==q;
  function restart(term=draft){
    setQuery(term.trim());setStack([]);refresh(n=>n+1);
  }
  useEffect(()=>{
    if(!searching)return;
    const timer=setTimeout(()=>restart(draft),250);
    return ()=>clearTimeout(timer);
  },[draft,searching]);
  const due=range==='unsettled',cursor=stack.at(-1);
  const params=new URLSearchParams({role:b.role,status:filter,q});
  if(!due)params.set('range',range);
  if(cursor)params.set('cursor',cursor);
  const path='/shifts/'+(due?'unsettled':'orders')+'?'+params;
  const read=useC09Read<Page>(view,searching?null:path,[b.version,version,revision].join(':'));
  const page=valid(read.data,props,range,filter,q,cursor)?read.data:null;
  const amounts=page&&'unsettled' in page?page:null;
  const orders=page&&'reservations' in page?page.reservations:null;
  const size=amounts?.unsettled.length??orders?.length;
  const loading=searching||read.pending;
  const options=range==='all'?[...active,...terminal]:range==='history'?terminal:active;
  const scope=range==='window'?'有效订单 · '+b.businessDay+' 至 '+plus(b.businessDay,29)+'（含逾期在住）':ranges[range];
  const description='本店 · '+scope+(filter?' · '+(due?dueLabels:labels)[filter]:'');
  function changeRange(r:Range){
    setRange(r);setFilter('');restart();
  }
  function select(value:string){
    setFilter(value);restart();
  }
  return <section className={due?undefined:'sheet'} data-testid={due?'b09-frontdesk':'order-lookup'} aria-label={due?'未结与待退':'查单'}>
    {initial==='window'&&<div className="chips">{(['window','active','all'] as const).map(r=>
      <button key={r} aria-pressed={range===r} onClick={()=>changeRange(r)}>{ranges[r]}</button>)}</div>}
    {due&&<>
      <div className="chips" data-testid="b09-unsettled-counts">
        {['','checked_in','checked_out'].map((s,i)=><button key={s} aria-pressed={filter===s} onClick={()=>select(s)}>
          {dueLabels[s]} {[amounts?.unsettledTotal,amounts?.activeTotal,amounts?.pendingRefundTotal][i]??'—'} 单
        </button>)}
      </div>
      {amounts&&<p data-testid="b09-counts">本营业日按到店日计入住 {amounts.arrivalsCount} 笔 · 按结账日计退房 {amounts.departuresCount} 笔</p>}
      <p><small>上方为本店总数，待退款优先显示。在住未结账可能已付清。退房后调减的金额仍需办理退款。</small></p>
      {amounts?.unsettled.some(r=>!r.settlementClosed)&&<p><small>{balanceNote}</small></p>}
    </>}
    <form className="tools" role="search" onSubmit={e=>{e.preventDefault();restart();}}>
      <input type="search" autoComplete="off" value={draft} maxLength={128} aria-label="房号、订单号或渠道单号"
        placeholder="房号、订单号或渠道单号" onChange={e=>edit(e.target.value)}/>
      {!due&&<select aria-label="订单状态" value={filter} onChange={e=>select(e.target.value)}>
        <option value="">全部状态</option>
        {options.map(k=><option key={k} value={k}>{labels[k]}</option>)}
      </select>}
      <button type="submit" className="primary">查询</button>
      {(filter||draft)&&<button type="button" onClick={()=>{edit('');setFilter('');restart('');}}>清除条件</button>}
    </form>
    <div className="row">
      <small role="status">{description} · 第 {stack.length+1} 页{loading?' · 正在查询…':size!==undefined?' · 本页 '+size+' 笔':''}</small>
      <div className="grow"/>
      {stack.length>1&&<button disabled={loading} onClick={()=>restart()}>回到首页</button>}
      <button disabled={loading||!stack.length} onClick={()=>setStack(s=>s.slice(0,-1))}>上一页</button>
      <button disabled={loading||!page?.nextCursor} onClick={()=>{if(page?.nextCursor)setStack(s=>[...s,page.nextCursor!]);}}>下一页</button>
    </div>
    {!loading&&!page&&<p role="alert">{read.error||'订单列表未能核对，请重新查询。'} <button onClick={()=>{refresh(n=>n+1);props.retry();}}>重试</button></p>}
    {size===0&&<p data-testid="lookup-empty">{description} · {stack.length?'本页没有更多记录，请返回上一页。':'未找到符合条件的订单。'}
      {range==='window'&&<button onClick={()=>changeRange('active')}>扩大到全部日期</button>}
      {(range==='window'||range==='active')&&<button onClick={()=>changeRange('all')}>含历史订单一起查</button>}
    </p>}
    {orders?.map(o=>{
      const when=o.kind==='hourly'?hotelMinute:day;
      return <button className="orderRow" data-order={o.id} key={o.id} onClick={()=>open({mode:'order',id:o.id,room:o.assigned_room_id??undefined})}>
        <strong>{o.room_no??(o.status==='confirmed'?'待排房':'未排房')}</strong>
        <span>{m.types.get(o.room_type_id)??'房型待核对'}<small>{o.kind==='hourly'?'钟点房':'过夜房'}{o.room_locked?' · 已锁房':''}</small></span>
        <span>{when(o.begin_at)} 至 {when(o.end_at)}<small>{channels[o.channel]??o.channel} · {o.channel_order_no??o.id.slice(-8)}</small></span>
        <span>{status[o.status]}　›</span>
      </button>;
    })}
    {amounts?.unsettled.map(r=><button className="orderRow" data-testid={'b09-order-'+r.reservationId} key={r.reservationId}
      onClick={()=>open({mode:'order',id:r.reservationId,room:r.roomId??undefined})}>
      <strong>{r.roomNo??'房号待核'}</strong>
      <span>{r.channelOrderNo??'订单尾号 '+r.reservationId.slice(-8)}<small>{r.kind==='hourly'?'钟点房':'过夜房'} · {dueLabels[r.status]}</small></span>
      {r.settlementClosed?<span>待退款 {yuan(r.pendingRefundCents)}<small>原单已结清 · 尚未退款</small></span>:
        <span>已发生差额 {yuan(r.postedBalanceCents)}<small>全程预计差额 {yuan(r.plannedBalanceCents)}</small></span>}
      <span>打开原单　›</span>
    </button>)}
  </section>;
}
