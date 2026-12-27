import React,{useState} from 'react';
import {useC09Read} from '../src/c09-operations';
import {useC09Command} from '../src/c09-finance';
import {hotelMinute,hotelInput} from '../src/b01-time';
import type {IdentityView} from '../src/identity-client';
import {channels,money,plus,type Board,type Target} from './model';

type Quote={totalCents:number|null;ready?:boolean;missingDates?:string[];nights?:{date:string;cents:number}[];
  end?:string;blockedUntil?:string;overstayAt?:string;rule?:{revision:number}};
export function Booking({b,view,target,dirty,done}:{b:Board;view:IdentityView;target:Target;dirty:(v:boolean)=>void;done:(v?:Target)=>void}){
 const date=target.date??b.businessDay;
 const [type,setType]=useState(b.rooms.find(r=>r.id===target.room)?.room_type_id??b.roomTypes[0]?.id??'');
 const [room,setRoom]=useState(target.room??''),[lock,setLock]=useState(false);
 const [start,setStart]=useState(date),[end,setEnd]=useState(plus(date,1));
 const [hour,setHour]=useState(false),[time,setTime]=useState('12:00');
 const [channel,setChannel]=useState('DIRECT'),[ref,setRef]=useState('');
 const [retry,setRetry]=useState(0);
 const cmd=useC09Command(view,result=>{
   dirty(false);
   const id=(result as {id?:string})?.id;
   done(id?{mode:'order',room:room||undefined,id}:undefined);
 });
 const kind=hour?'hourly':'overnight',begin=hour?start+'T'+time:start;
 const valid=type&&start>=b.businessDay&&(hour?!!hotelInput(begin):end>start&&end<=plus(start,31));
 const request={kind,roomTypeId:type,begin};
 const revision=b.version+':'+retry;
 const quote=useC09Read<Quote>(view,valid?'/price-preview?'+new URLSearchParams({...request,...(!hour?{end}:{})}):null,revision);
 const q=quote.data;
 const until=hour?(q?.end?hotelMinute(q.end).replace(' ','T'):''):end;
 const available=useC09Read<{available:number;rooms:{id:string;room_no:string}[]}>(view,
   valid&&until?'/availability?'+new URLSearchParams({...request,end:until}):null,revision);
 const free=available.data?.rooms??[];
 const ok=!!(valid&&q&&q.ready!==false&&Number.isSafeInteger(q.totalCents)&&(!hour||q.rule?.revision)&&
    free.length&&(!room||free.some(r=>r.id===room))&&(!ref||ref.trim())&&!cmd.pending&&!cmd.busy&&!cmd.storageUnavailable);
 const roomName=b.rooms.find(r=>r.id===room)?.room_no;
 return <form className="booking" onChange={()=>dirty(true)} onSubmit={e=>{
   e.preventDefault();
   if(ok&&q)void cmd.submit('/reservations','inventory.book',{...request,end:until,channel,channelOrderNo:ref||null,
     roomId:room||null,...(room?{roomLocked:lock}:{}),expectedPriceCents:q.totalCents,...(hour?{expectedHourlyRuleRevision:q.rule!.revision}:{})});
 }}>
 <fieldset disabled={cmd.busy}>
 <div className="split"><label>入住类型<select value={kind} onChange={e=>setHour(e.target.value==='hourly')}><option value="overnight">过夜房</option><option value="hourly">钟点房</option></select></label>
 <label>预订房型<select value={type} onChange={e=>{setType(e.target.value);setRoom('');setLock(false);}}>{b.roomTypes.map(t=><option value={t.id} key={t.id}>{t.display_name}</option>)}</select></label>
 <label>到店日期<input type="date" min={b.businessDay} value={start} onChange={e=>{const s=e.target.value;setStart(s);if(s&&s>=end)setEnd(plus(s,1));}}/></label>
 {hour?<label>开始时间（北京时间）<input type="time" value={time} onChange={e=>setTime(e.target.value)}/></label>:
 <label>离店日期<input type="date" min={start?plus(start,1):undefined} value={end} onChange={e=>setEnd(e.target.value)}/></label>}</div>
 <h3>排房方式 <small>{available.data?'全程可用 '+free.length+' 间':''}</small></h3>
 <div className="chips">{[{id:'',room_no:'暂不指定房号'},...free].map(r=><button key={r.id} type="button" aria-pressed={room===r.id} onClick={()=>{setRoom(r.id);setLock(false);dirty(true);}}>{r.room_no}</button>)}</div>
 {room?<label className="row"><input type="checkbox" checked={lock} onChange={e=>setLock(e.target.checked)}/>锁定 {roomName} 房，限制后续调房</label>:<p>按房型保留一间连续库存，到店前仍需排房。</p>}
 {room&&available.data&&!free.some(r=>r.id===room)&&<p role="alert">{roomName} 在所选时段不可订，请重新选房。</p>}
 <div className="split"><label>来源<select value={channel} onChange={e=>setChannel(e.target.value)}>{Object.entries(channels).map(([k,v])=><option value={k} key={k}>{v}</option>)}</select></label>
 <label>渠道订单号<input maxLength={128} value={ref} onChange={e=>setRef(e.target.value)} placeholder="选填，不填住客资料"/></label></div>
 </fieldset>
 <section className="quote">
 {!valid?'请核对日期，过夜订单最多 31 晚。':quote.error||available.error?<p role="alert">{quote.error||available.error} <button type="button" onClick={()=>setRetry(n=>n+1)}>重新核价</button></p>:
 quote.pending||available.pending?'正在核对价格与连续库存…':q?.ready===false?'缺少门市价 '+q.missingDates?.join('、'):!free.length?'没有全程可用的房间':<>
 {q?.nights?.map(n=><div key={n.date}>{n.date}　{money(n.cents)}</div>)}
 {hour&&q?.end&&q.blockedUntil&&<div>预计结束 {hotelMinute(q.end)}　清扫缓冲至 {hotelMinute(q.blockedUntil)}{q.overstayAt?'　超时阈值 '+hotelMinute(q.overstayAt):''}</div>}
 <strong>房费合计　{money(q?.totalCents)}</strong></>}
 </section>
 <p role="status">{cmd.message}</p>
 <button className="primary" disabled={!ok}>{cmd.busy?'正在确认…':'确认预订'}</button>
 </form>
}
