import React,{useState} from 'react';
import {calendarInventory} from '../src/calendar-inventory';
import {hotelMinute} from '../src/b01-time';
import {useC09Read} from '../src/c09-operations';
import type {IdentityView} from '../src/identity-client';
import {channels,dateText,day,labels,money,openOrder,orderLabel,orderState,plus,status,type Board,type Model,type Order,type Open,type Summary} from './model';

export type PageProps={b:Board;m:Model;open:Open;view:IdentityView;summary?:Summary;retry:()=>void};
export function Orders({b,m,open,view,history=false}:{history?:boolean}&PageProps){
 const [stack,setStack]=useState<string[]>([]),[q,search]=useState(''),[filter,set]=useState('');
 const [all,toggle]=useState(false);
 const cursor=stack.at(-1),paged=history||all;
 const page=useC09Read<{reservations:Order[];nextCursor:string|null}>(view,paged?(history?'/history':'/reservations')+(cursor?'?cursor='+cursor:''):null,b.version);
 const items=paged?page.data?.reservations??[]:m.orders;
 const rows=items.filter(o=>(!filter||(filter==='pending'?o.status==='confirmed'&&!o.assigned_room_id:o.status===filter))&&[m.name(o),o.channel_order_no,o.id].join(' ').toLowerCase().includes(q.toLowerCase().trim()));
 return <section className="sheet">
 {!history&&<div className="chips"><button aria-pressed={!all} onClick={()=>{toggle(false);set('');setStack([]);}}>近 30 天有效订单</button>
 <button aria-pressed={all} onClick={()=>{toggle(true);set('');setStack([]);}}>全部日期与状态</button></div>}
 <div className="tools"><input type="search" value={q} placeholder="本页房号、订单号或渠道单号" onChange={e=>search(e.target.value)}/>
 <select aria-label="订单状态" value={filter} onChange={e=>set(e.target.value)}><option value="">全部状态</option>
 {Object.entries(status).filter(([k])=>all||history!==['checked_in','confirmed'].includes(k)).map(([k,v])=><option key={k} value={k}>{v}</option>)}
 {!history&&<option value="pending">待排房</option>}</select>
 <small>{paged?(history?'历史第 ':'全部订单第 ')+(stack.length+1)+' 页':'营业日起 30 天内的有效订单'} · {rows.length} 笔</small></div>
 {page.error?<p role="alert">{page.error}</p>:page.pending?<p>正在读取订单…</p>:!rows.length?<p>当前条件下没有订单</p>:rows.map(o=><button key={o.id} className="orderRow" onClick={()=>open(openOrder(o))}>
 <strong>{m.name(o)}</strong><span>{m.types.get(o.room_type_id)}<small>{o.kind==='hourly'?'钟点房':'过夜房'} {o.room_locked?' · 已锁房':''}</small></span>
 <span>{dateText(o)}<small>{channels[o.channel]??o.channel} · {o.channel_order_no??o.id.slice(-8)}</small></span>
 <span>{status[o.status]??o.status}　›</span></button>)}
 {paged&&<div className="row"><button disabled={!stack.length} onClick={()=>setStack(s=>s.slice(0,-1))}>上一页</button>
 <button disabled={!page.data?.nextCursor} onClick={()=>setStack(s=>[...s,page.data!.nextCursor!])}>下一页</button></div>}
 </section>
}

function Queue({b,m,summary,open,retry}:PageProps){
 const refunds=summary?.unsettled.filter(a=>a.settlementClosed&&a.pendingRefundCents>0)??[];
 const [choice,select]=useState('');
 const tab=choice||(refunds.length?'待退':m.depart.length?'预离':'预抵');
 const rows=tab==='预抵'?m.arrival:m.depart;
 return <aside className="queue"><h3>今日跟进</h3>
 <div className="tabs">{['预抵','预离','待退'].map((t,i)=><button key={t} aria-pressed={tab===t} onClick={()=>select(t)}>{t} {[m.arrival.length,m.depart.length,summary?.pendingRefundTotal??'—'][i]}</button>)}</div>
 {tab==='待退'?(!summary?<button onClick={retry}>待退款未读取，重试</button>:!refunds.length?<p>没有退房后待退款</p>:refunds.map(a=><button className="task" key={a.reservationId} onClick={()=>open({mode:'order',id:a.reservationId,room:a.roomId??undefined})}>
 <strong>{a.roomNo??'原单'}</strong><span>退房后待退<small>{money(a.pendingRefundCents)}</small></span>›</button>)):
 rows.length?rows.map(o=><button className="task" key={o.id} onClick={()=>open(openOrder(o))}><strong>{m.name(o)}</strong><span>{channels[o.channel]??o.channel}<small>{o.kind==='hourly'?'钟点房 ':''}{tab==='预离'?(day(o.end_at)<b.businessDay?'逾期未退':'今日离店'):o.room_locked?'已锁房':o.assigned_room_id?'已排房':'请先排房'}</small></span>›</button>):<p>今日暂无{tab}</p>}
 {summary?.unsettledTruncated&&<small>未结列表仅含前 100 笔，先列待退款。</small>}
 {summary&&['admin','manager'].includes(b.role)&&<div className="counts"><small>本营业日已办理</small><div>入住 <b>{summary.arrivalsCount}</b>　退房 <b>{summary.departuresCount}</b></div></div>}
 </aside>
}
export function Rooms(props:PageProps&{service?:boolean}){
 const {b,m,open,summary,service}=props,clean=b.role==='housekeeping';
 const [q,search]=useState(''),[filter,set]=useState('all'),[floor,floorSet]=useState(''),[type,typeSet]=useState('');
 const balances=new Map(summary?.unsettled.map(a=>[a.reservationId,a]));
 const visible=m.cards.filter(c=>(!floor||c.r.floor_id===floor)&&(!type||c.r.room_type_id===type)&&
   [c.r.room_no,c.type,...c.active.flatMap(o=>[o.channel_order_no,o.id])].join(' ').toLowerCase().includes(q.toLowerCase().trim()));
 const cards=visible.filter(c=>filter==='all'||c.states.has(filter));
 const label=(key:string)=>clean&&key==='hold'?'预订占用':labels[key];
 return <>
 <div className="tools"><input type="search" value={q} onChange={e=>search(e.target.value)} placeholder={clean?'搜索房号或房型':'搜索房号、房型、订单号'}/>
 <select aria-label="楼层" value={floor} onChange={e=>floorSet(e.target.value)}><option value="">全部楼层</option>{b.floors.map(x=><option value={x.id} key={x.id}>{x.display_name}</option>)}</select>
 <select aria-label="房型" value={type} onChange={e=>typeSet(e.target.value)}><option value="">全部房型</option>{b.roomTypes.map(x=><option value={x.id} key={x.id}>{x.display_name}</option>)}</select>
 <div className="grow"/>{(q||floor||type||filter!=='all')&&<button onClick={()=>{search('');floorSet('');typeSet('');set('all');}}>清除筛选</button>}</div>
 <div className="boardWrap"><div className="roomArea">
 <div className="filters">{Object.keys(labels).map(k=>{
 const count=k==='all'?visible.length:visible.filter(c=>c.states.has(k)).length;
 return ((k==='hold'||k==='buffer')&&!count||k==='arrive'&&clean)?null:<button key={k} className={k==='buffer'?'hold':k} aria-pressed={filter===k} onClick={()=>set(k)}><i/>{label(k)} <b>{count}</b></button>
 })}</div>
 {visible.some(c=>c.states.size>1)&&<small>同一房间可同时符合多项筛选，全部按房间计数。</small>}
 {b.floors.map(f=>{
 const group=cards.filter(c=>c.r.floor_id===f.id);
 return !group.length?null:<section key={f.id}><h3 className="floor">{f.display_name}<small>{group.length} 间</small></h3>
 <div className="grid">{group.map(({r,state,states,order,task,fault,blocked,rate,type,active})=>{
 const o=active.find(x=>filter==='hold'?!x.assigned_room_id:orderState(x,b.businessDay)===filter)??order;
 const badge=(k:string)=>k!=='fix'?label(k):!r.enabled?'停用':fault?.impact==='blocking'?'故障禁入':'维修';
 const due=o&&balances.get(o.id)?.plannedBalanceCents;
 const late=o?.status==='checked_in'&&day(o.end_at)<b.businessDay;
 const today=o?.status==='checked_in'&&day(o.end_at)===b.businessDay;
 const info=service||clean?task?(task.assignedTo===props.view.id?'分配给我':task.assignedLabel??'待派工'):fault?.summary??'查看房务':
    o?late?'逾期未退':o.status==='checked_in'?
     o.kind==='hourly'?'钟点预离 '+hotelMinute(o.end_at).slice(5):today?'今日预离':day(o.end_at).slice(5)+' 离':
     orderLabel(o,b.businessDay):blocked?fault?.summary??'不可入住':task?'清扫工单':
    rate!=null?'门市 '+money(rate):'缺门市价';
 const action=()=>open(service||clean||filter==='dirty'||filter==='fix'||!o&&(!!task||blocked)?{mode:'service',room:r.id}:o?openOrder(o):{mode:'book',room:r.id});
 return <button className={'room '+(state==='buffer'?'hold':state)} data-room={r.room_no} key={r.id} onClick={action}>
 <span><strong>{r.room_no}</strong><em>{badge(state)}</em></span>
 <small>{[type,...[...states].slice(1).map(badge),active.length>1?active.length+' 笔':''].filter(Boolean).join(' · ')}</small><span className={'info '+(late||today?'hot':'')}>{info}{!clean&&!service&&due!=null&&due>0&&<b title="预计待补，结账金额以退房预览为准">预计差 {money(due)}</b>}</span>
 </button>})}</div></section>})}
 {!cards.length&&<p className="sheet">没有符合条件的房间</p>}
 </div>
 {!clean&&!service?<Queue {...props}/>:<aside className="queue"><h3>清扫任务 · {b.cleaningOrders.length}</h3>{b.cleaningOrders.map(t=><button key={t.id} className="task" onClick={()=>open({mode:'service',room:t.roomId})}><strong>{t.roomNo}</strong><span>{t.assignedTo===props.view.id?'分配给我':t.assignedLabel??'待派工'}</span>›</button>)}{!b.cleaningOrders.length&&<p>暂无待清扫房间</p>}</aside>}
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
