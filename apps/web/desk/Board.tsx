import React,{useState} from 'react';
import {calendarInventory} from '../src/calendar-inventory';
import {yuan} from '../src/c09-math';
import {hotelMinute} from '../src/b01-time';
import {OrderLookup} from './OrderLookup';
import type {IdentityView} from '../src/identity-client';
import {balanceNote,channels,day,labels,money,openOrder,orderLabel,orderState,plus,stayBalance,type Balance,type Board,type Model,type Open,type Summary} from './model';

export type PageProps={b:Board;m:Model;open:Open;view:IdentityView;summary?:Summary;retry:()=>void};
export function Orders({history=false,...props}:{history?:boolean;version?:number}&PageProps){
 return <OrderLookup {...props} initial={history?'history':'window'}/>;
}

type FollowUp='预抵'|'预离'|'待退';
type RoomProps=PageProps&{showUnsettled:()=>void};
function Queue({b,m,summary,open,retry,showUnsettled}:RoomProps){
 const [choice,select]=useState<FollowUp|null>(null);
 const refunds=summary?.unsettled.filter(a=>a.settlementClosed&&a.pendingRefundCents>0)??[];
 const totals:Record<FollowUp,number|undefined>={预抵:m.arrival.length,预离:m.depart.length,待退:summary?.pendingRefundTotal};
 // Keep each kind visible on a busy shift. The numbers and filters are store-wide.
 const limit=choice?Infinity:3;
 const partialRefunds=summary&&summary.pendingRefundTotal>refunds.length;
 function more(label:FollowUp,count:number){
   return count>limit?<button className="moreTasks" onClick={()=>select(label)}>查看全部{count}笔{label}</button>:null;
 }
 function stays(label:'预抵'|'预离',list:Model['arrival']){
   if(choice&&choice!==label)return null;
   const leaving=label==='预离';
   const rows=[...list].sort((a,b)=>leaving?Date.parse(a.end_at)-Date.parse(b.end_at):
     Number(!!a.assigned_room_id)-Number(!!b.assigned_room_id)||Date.parse(a.begin_at)-Date.parse(b.begin_at));
   return <>
    {rows.slice(0,limit).map(o=>{
      const late=leaving&&day(o.end_at)<b.businessDay;
      const status=leaving?(late?'逾期未退':'今日预离'):!o.assigned_room_id?'待排房':'今日预抵';
      const note=leaving?(late?day(o.end_at).slice(5)+' 应离':''):
        o.room_locked?'已锁房':o.assigned_room_id?'已排房':
        [m.types.get(o.room_type_id),'尾号 '+o.id.slice(-8)].filter(Boolean).join(' · ');
      return <button className="task" key={o.id} onClick={()=>open(openOrder(o))}>
       <strong>{o.assigned_room_id?m.name(o):'未排'}</strong>
       <span><b className={late?'urgent':leaving?'departure':'arrival'}>{status}</b>
        <small>{[o.kind==='hourly'?'钟点房':'',channels[o.channel]??o.channel,note].filter(Boolean).join(' · ')}</small>
       </span><i aria-hidden="true"/>
      </button>;
    })}
    {more(label,rows.length)}
   </>;
 }
 return <aside className="queue" aria-label="今日跟进">
  <div className="queueHead"><h3>今日跟进 <small>全店</small></h3>
   <button aria-label="全部跟进" aria-pressed={!choice} onClick={()=>select(null)}>全部</button>
  </div>
  <div className="taskFilters">{(['预抵','预离','待退'] as const).map(label=>
    <button key={label} aria-pressed={choice===label} onClick={()=>select(label===choice?null:label)}>
     {label} <b>{totals[label]??'—'}</b>
    </button>)}</div>
  <div className="taskList" key={choice??'all'}>
   {(!choice||choice==='待退')&&<>
     {!summary?(choice==='待退'&&<button onClick={retry}>待退款未读取，重试</button>):
       refunds.slice(0,limit).map(a=><button className="task" key={a.reservationId} onClick={()=>open({mode:'order',id:a.reservationId,room:a.roomId??undefined})}>
        <strong>{a.roomNo??'原单'}</strong><span><b className="urgent">退房后待退</b><small>{money(a.pendingRefundCents)}</small></span><i aria-hidden="true"/>
       </button>)}
     {partialRefunds?
       <button className="moreTasks" onClick={showUnsettled}>去「未结与待退」查看全部{summary.pendingRefundTotal}笔待退</button>:
       more('待退',refunds.length)}
   </>}
   {stays('预离',m.depart)}
   {stays('预抵',m.arrival)}
   {choice&&totals[choice]===0&&<p>{choice==='待退'?'没有退房后待退款':'今日暂无'+choice}</p>}
   {!choice&&totals.待退===0&&!m.depart.length&&!m.arrival.length&&<p>今日暂无待跟进事项</p>}
  </div>
  {summary&&['admin','manager'].includes(b.role)&&<div className="counts"><small>本营业日已办理</small><div>入住 <b>{summary.arrivalsCount}</b>　退房 <b>{summary.departuresCount}</b></div></div>}
 </aside>;
}
// Only the bounded, validated overview supplies card amounts. The original
// order loads its own account on demand, including stays beyond the cutoff.
function CardBalance({row,late}:{row?:Balance;late:boolean}){
 const posted=row?.postedBalanceCents,planned=row?.plannedBalanceCents;
 if(posted==null)return <small className="balanceUnknown">差额待核对 · 看原单</small>;
 const showPosted=late||posted>0;
 const showPlanned=planned==null||(showPosted?planned!==posted:planned>0);
 if(!showPosted&&!showPlanned)return null;
 return <span className="cardBalance">
  {showPosted&&<span className={posted>0?'positive':''}>已发生差额 <b>{yuan(posted)}</b></span>}
  {showPlanned&&<span>全程预计差额 <b>{planned==null?'待核对':yuan(planned)}</b></span>}
 </span>;
}

export function Rooms(props:RoomProps&{service?:boolean}){
 const {b,m,open,summary,service}=props,clean=b.role==='housekeeping';
 const [q,search]=useState(''),[filter,set]=useState('all'),[floor,floorSet]=useState(''),[type,typeSet]=useState('');
 const balances=new Map(summary?.unsettled.map(a=>[a.reservationId,a]));
 const visible=m.cards.filter(c=>(!floor||c.r.floor_id===floor)&&(!type||c.r.room_type_id===type)&&
   [c.r.room_no,c.type,...c.active.flatMap(o=>[o.channel_order_no,o.id])].join(' ').toLowerCase().includes(q.toLowerCase().trim()));
 const cards=visible.filter(c=>filter==='all'||c.states.has(filter));
 const label=(key:string)=>clean&&key==='hold'?'预订占用':labels[key];
 return <>
 <div className="boardWrap"><div className="roomArea">
 <div className="tools"><div className="roomSearch">
 <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.5" cy="10.5" r="7"/><path d="m16 16 5 5"/></svg>
 <input type="search" aria-label={clean?'搜索房号或房型':'搜索房号、房型、订单号'} value={q} onChange={e=>search(e.target.value)} placeholder={clean?'搜索房号或房型':'搜索房号、房型、订单号'}/></div>
 <select aria-label="楼层" value={floor} onChange={e=>floorSet(e.target.value)}><option value="">全部楼层</option>{b.floors.map(x=><option value={x.id} key={x.id}>{x.display_name}</option>)}</select>
 <select aria-label="房型" value={type} onChange={e=>typeSet(e.target.value)}><option value="">全部房型</option>{b.roomTypes.map(x=><option value={x.id} key={x.id}>{x.display_name}</option>)}</select>
 {(q||floor||type||filter!=='all')&&<button className="clearFilter" onClick={()=>{search('');floorSet('');typeSet('');set('all');}}>清除筛选</button>}</div>
 <div className="filters" role="group" aria-label="按房态筛选">{Object.keys(labels).map(k=>{
 const count=k==='all'?visible.length:visible.filter(c=>c.states.has(k)).length;
 return ((k==='hold'||k==='buffer')&&!count||k==='arrive'&&clean)?null:<button key={k} className={k==='buffer'?'hold':k} aria-pressed={filter===k} onClick={()=>set(k)}><i/>{label(k)} <b>{count}</b></button>
 })}</div>
 {visible.some(c=>c.states.size>1)&&<small>同一房间可同时符合多项筛选，全部按房间计数。</small>}
 {!clean&&!service&&visible.some(c=>c.order?.status==='checked_in')&&<>
 <small className="balanceHint">{balanceNote}</small>
 {summary?.unsettledTruncated&&<small className="balanceHint">概览只列前 100 笔，待退款优先。其他房间请点房卡核对原单。</small>}
 </>}
 {b.floors.map(f=>{
 const group=cards.filter(c=>c.r.floor_id===f.id);
 return !group.length?null:<section key={f.id}><h3 className="floor">{f.display_name}<small>{group.length} 间</small></h3>
 <div className="grid">{group.map(({r,state,states,order,task,fault,blocked,rate,type,active})=>{
 const o=active.find(x=>filter==='hold'?!x.assigned_room_id:orderState(x,b.businessDay)===filter)??order;
 const badge=(k:string)=>k!=='fix'?label(k):!r.enabled?'停用':fault?.impact==='blocking'?'故障禁入':'维修';
 const late=o?.status==='checked_in'&&day(o.end_at)<b.businessDay;
 const today=o?.status==='checked_in'&&day(o.end_at)===b.businessDay;
 const info=service||clean?task?(task.assignedTo===props.view.id?'分配给我':task.assignedLabel??'待派工'):fault?.summary??'查看房务':
    o?late?'逾期未退':o.status==='checked_in'?
     o.kind==='hourly'?'钟点预离 '+hotelMinute(o.end_at).slice(5):today?'今日预离':<><span>预离</span> <b>{day(o.end_at).slice(5)}</b></>:
     o.kind==='overnight'&&o.assigned_room_id?<><span>{channels[o.channel]??o.channel}</span> <span>{orderLabel(o,b.businessDay)}</span></>:
     orderLabel(o,b.businessDay):blocked?fault?.summary??'不可入住':task?'清扫工单':
    rate!=null?<><span>门市</span> <b>{money(rate)}</b></>:'缺门市价';
 const action=()=>open(service||clean||filter==='dirty'||filter==='fix'||!o&&(!!task||blocked)?{mode:'service',room:r.id}:o?openOrder(o):{mode:'book',room:r.id});
 return <button className={'room '+(state==='buffer'?'hold':state)} data-room={r.room_no} key={r.id} onClick={action}>
 <span className="roomHead"><strong>{r.room_no}</strong><em>{badge(state)}</em></span>
 <small>{[type,...[...states].slice(1).map(badge),active.length>1?active.length+' 笔':''].filter(Boolean).join(' · ')}</small><span className={'info '+(!service&&!clean&&(late||today)?'hot':'')}>{info}</span>
 {!clean&&!service&&o?.status==='checked_in'&&<CardBalance row={stayBalance(o,balances.get(o.id))} late={late}/>}
 </button>})}</div></section>})}
 {!cards.length&&<p className="sheet">没有符合条件的房间</p>}
 </div>
 {!clean&&!service?<Queue key={b.businessDay} {...props}/>:<aside className="queue"><h3>清扫任务 · {b.cleaningOrders.length}</h3>{b.cleaningOrders.map(t=><button key={t.id} className="task" onClick={()=>open({mode:'service',room:t.roomId})}><strong>{t.roomNo}</strong><span>{t.assignedTo===props.view.id?'分配给我':t.assignedLabel??'待派工'}</span>›</button>)}{!b.cleaningOrders.length&&<p>暂无待清扫房间</p>}</aside>}
 </div></>
}
export function Calendar({b,m,open}:PageProps){
 const counts=calendarInventory(b);
 const dates=Array.from({length:b.days},(_,i)=>plus(b.businessDay,i));
 return <section className="sheet"><p>按营业日汇总，跨日连住须核对全程。待排占位已计入库存占用，尚未指定房号。待扫或阻断故障未解除前不能入住。</p>
 <div className="scroll"><table className="calendar"><thead><tr><th>房号 / 日期</th>{dates.map(d=><th key={d}>{d.slice(5)} <small>{'日一二三四五六'[new Date(d).getUTCDay()]}</small></th>)}</tr>
 <tr><th>全店可订</th>{dates.map((d,i)=><th key={d}>{counts.available[i]}</th>)}</tr></thead><tbody>
 {b.roomTypes.map(t=><React.Fragment key={t.id}><tr className="typeRow"><th>{t.display_name}</th>{dates.map((d,i)=>{
 const g=counts.byType.get(t.id)!;return <td key={d}>{g.available[i]} 可订 · {g.pending[i]} 待排</td>})}</tr>
 {b.rooms.filter(r=>r.room_type_id===t.id).map(r=><tr key={r.id}><th>{r.room_no}</th>{dates.map(d=>{
 const x=m.cells(r,d),os=x.flatMap(k=>k.reservationId?[m.byId.get(k.reservationId)!]:[]);
 const cleaning=x.some(k=>k.kind==='cleaning');
 const fault=d===b.businessDay&&b.faults.some(f=>f.roomId===r.id&&f.impact==='blocking');
 const repair=!r.enabled||r.maintenance_locked||x.some(k=>k.kind==='maintenance');
 return <td key={d}>{os.map(o=><button key={o.id} className={o.status==='checked_in'?'stay':o.assigned_room_id?'arrive':'hold'} onClick={()=>open(openOrder(o))}>
 {orderLabel(o,d)}</button>)}
 {(cleaning||fault)&&<button className={fault?'fix':'dirty'} onClick={()=>open({mode:'service',room:r.id})}>{[cleaning?'待扫':'',fault?'故障禁入':''].filter(Boolean).join(' · ')}</button>}
 {repair?<button className="fix" onClick={()=>open({mode:'service',room:r.id})}>停用 / 维修</button>:!os.length&&<button className={cleaning||fault?'dirty':'slot'} aria-label={d+' '+r.room_no+' 预订'} onClick={()=>open({mode:'book',room:r.id,date:d})}>{cleaning||fault?'查可订时段':'＋'}</button>}</td>
 })}</tr>)}</React.Fragment>)}</tbody></table></div></section>
}
