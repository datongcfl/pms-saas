import React,{useEffect,useMemo,useState} from 'react';
import {bookingQuoteVersion} from '../../../packages/contracts/src/booking-quote';
import {useC09Read} from '../src/c09-operations';
import {useC09Command} from '../src/c09-finance';
import {hotelMinute,hotelInput} from '../src/b01-time';
import type {IdentityView} from '../src/identity-client';
import {channels,money,plus,type Board,type Target} from './model';
import {bookingQuote,bookingRooms,type ReadyQuote} from './booking-quote';

// Ignore late digest checks just like late price and inventory responses.
function useQuoteCheck(q:ReadyQuote|null) {
 const [verified,setVerified]=useState<{quote:ReadyQuote;valid:boolean}>();
 useEffect(()=>{
   if(!q)return;
   let active=true;
   void bookingQuoteVersion(q).then(value=>{
     if(active)setVerified({quote:q,valid:value===q.quoteVersion});
   },()=>{if(active)setVerified({quote:q,valid:false});});
   return ()=>{active=false;};
 },[q]);
 return verified?.quote===q?verified.valid:null;
}

export function Booking({b,view,target,dirty,done}:{b:Board;view:IdentityView;target:Target;dirty:(v:boolean)=>void;done:(v?:Target)=>void}){
 const date=target.date??b.businessDay;
 const [type,setType]=useState(b.rooms.find(r=>r.id===target.room)?.room_type_id??b.roomTypes[0]?.id??'');
 const [room,setRoom]=useState(target.room??''),[lock,setLock]=useState(false);
 const [start,setStart]=useState(date),[end,setEnd]=useState(plus(date,1));
 const [hour,setHour]=useState(false),[time,setTime]=useState('12:00');
 const [channel,setChannel]=useState('DIRECT'),[ref,setRef]=useState('');
 const [retry,setRetry]=useState(0);
 const [rejected,setRejected]=useState(false);
 const refresh=()=>{setRetry(n=>n+1);setRejected(false);};
 const cmd=useC09Command(view,result=>{
   dirty(false);
   const id=(result as {id?:string})?.id;
   done(id?{mode:'order',room:room||undefined,id}:undefined);
 });
 const kind=hour?'hourly':'overnight',begin=hour?start+'T'+time:start;
 const valid=b.roomTypes.some(t=>t.id===type)&&start>=b.businessDay&&(hour?!!hotelInput(begin):end>start&&end<=plus(start,31));
 const request=useMemo(()=>({kind,role:b.role,roomTypeId:type,begin,...(!hour?{end}:{})} as const),
   [kind,b.role,type,begin,hour,end]);
 // Price changes must not silently replace what the clerk saw. Refresh only
 // availability in the background. An explicit input change or retry reprices.
 const quote=useC09Read<unknown>(view,valid?'/price-preview?'+new URLSearchParams(request):null,retry,false,false);
 const q=useMemo(()=>valid?bookingQuote({...request,tenantId:b.tenantId,propertyId:b.propertyId,
   actorId:view.id,selectionVersion:view.selectionVersion},quote.data):null,
   [valid,request,b.tenantId,b.propertyId,view.id,view.selectionVersion,quote.data]);
 const checked=useQuoteCheck(q?.ready?q:null);
 const until=hour?(q?.ready&&q.kind==='hourly'?hotelMinute(q.end).replace(' ','T'):''):end;
 const available=useC09Read<unknown>(view,
   valid&&until?'/availability?'+new URLSearchParams({...request,end:until,checkQuote:'1'}):null,b.version+':'+retry);
 const free=q?.ready&&checked?bookingRooms(q,b.rooms,available.data):null;
 const error=quote.error||available.error||(rejected?(cmd.pending?'请先按原操作号查回预订结果。':'上次预订未完成，请重新核价并核对明细。'):
   !quote.pending&&!q||checked===false?'报价与当前预订不一致。':
   checked&&!available.pending&&!free?'库存信息不完整，或房价、时段已变化。请重新核价并核对明细。':'');
 const ok=!!(valid&&!error&&!quote.pending&&!available.pending&&q?.ready&&checked&&
    free?.length&&(!room||free.some(r=>r.id===room))&&(!ref||ref.trim())&&!cmd.pending&&!cmd.busy&&!cmd.storageUnavailable);
 const roomName=b.rooms.find(r=>r.id===room)?.room_no;
 return <form className="booking" onChange={()=>dirty(true)} onSubmit={e=>{
   e.preventDefault();
   if(ok&&q?.ready)void cmd.submit('/reservations','inventory.book',{
     quotedKind:q.kind,role:b.role,roomTypeId:type,begin,end:until,quoteVersion:q.quoteVersion,channel,channelOrderNo:ref||null,
     roomId:room||null,...(room?{roomLocked:lock}:{}),expectedPriceCents:q.totalCents,...(q.kind==='hourly'?{expectedHourlyRuleRevision:q.revision}:{})})
     .then(saved=>{if(!saved)setRejected(true);});
 }}>
 <fieldset disabled={cmd.busy}>
 <div className="split" onChange={refresh}><label>入住类型<select value={kind} onChange={e=>setHour(e.target.value==='hourly')}><option value="overnight">过夜房</option><option value="hourly">钟点房</option></select></label>
 <label>预订房型<select value={type} onChange={e=>{setType(e.target.value);setRoom('');setLock(false);}}>{b.roomTypes.map(t=><option value={t.id} key={t.id}>{t.display_name}</option>)}</select></label>
 <label>到店日期<input type="date" min={b.businessDay} value={start} onChange={e=>{const s=e.target.value;setStart(s);if(s&&s>=end)setEnd(plus(s,1));}}/></label>
 {hour?<label>开始时间（北京时间）<input type="time" value={time} onChange={e=>setTime(e.target.value)}/></label>:
 <label>离店日期<input type="date" min={start?plus(start,1):undefined} value={end} onChange={e=>setEnd(e.target.value)}/></label>}</div>
 <h3>排房方式 <small>{free?'全程可用 '+free.length+' 间':''}</small></h3>
 <div className="chips">{[{id:'',room_no:'暂不指定房号'},...(free??[])].map(r=><button key={r.id} type="button" aria-pressed={room===r.id} onClick={()=>{setRoom(r.id);setLock(false);dirty(true);}}>{r.room_no}</button>)}</div>
 {room?<label className="row"><input type="checkbox" checked={lock} onChange={e=>setLock(e.target.checked)}/>锁定 {roomName} 房，限制后续调房</label>:<p>按房型保留一间连续库存，到店前仍需排房。</p>}
 {room&&free&&!free.some(r=>r.id===room)&&<p role="alert">{roomName} 在所选时段不可订，请重新选房。</p>}
 <div className="split"><label>来源<select value={channel} onChange={e=>setChannel(e.target.value)}>{Object.entries(channels).map(([k,v])=><option value={k} key={k}>{v}</option>)}</select></label>
 <label>渠道订单号<input maxLength={128} value={ref} onChange={e=>setRef(e.target.value)} placeholder="选填，不填住客资料"/></label></div>
 </fieldset>
 <section className="quote">
 {!valid?'请核对房型和时段，过夜订单最多 31 晚。':error?<p role="alert">{error} {!cmd.pending&&<button type="button" onClick={refresh}>重新核价</button>}</p>:
 quote.pending||available.pending||(q?.ready&&checked===null)?'正在核对价格与连续库存…':
 q?.ready===false?<>缺少门市价 {q.missingDates.join('、')} <button type="button" onClick={refresh}>重新核价</button></>:
 !free?.length?'没有全程可用的房间':q?.ready&&<>
 {q.kind==='overnight'?q.nights.map(n=><div key={n.date}>{n.date}　{money(n.cents)}</div>):
 <div>预计结束 {hotelMinute(q.end)}　清扫缓冲至 {hotelMinute(q.blockedUntil)}　超时阈值 {hotelMinute(q.overstayAt)}</div>}
 <strong>房费合计　{money(q.totalCents)}</strong></>}
 </section>
 <p role="status">{(rejected||cmd.pending)&&cmd.message}</p>
 <button className="primary" disabled={!ok}>{cmd.busy?'正在确认…':'确认预订'}</button>
 </form>
}
