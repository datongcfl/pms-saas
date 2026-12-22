import React, { useEffect, useRef, useState } from 'react';
import { ClientIdentityError, type IdentityView } from './identity-client.js';
import { Amount, Pair } from './c09-operations.js';
import { c09Request, c09ScopeKey, operationMessage, useC09Command, yuan, yuanToCents, methods, type Method } from './c09-finance.js';

export type B02Action = 'move' | 'reschedule' | 'extend' | 'cancel' | 'no_show';
export type B02Reservation = { id:string; status:string; kind?:string; revision:number; room_type_id:string;
  assigned_room_id:string|null; begin_at:string; end_at:string; room_locked:boolean };
type Room = {id:string;number:string;typeId:string};
type Props = {view:IdentityView;res:B02Reservation;rooms:Room[];businessDay:string;boardVersion?:string|null;
  action:B02Action;onDirty:(dirty:boolean)=>void;onChange:()=>void};
type Preview = {id:string;action:B02Action;revision:number;businessDay:string;quoteVersion:string;
  expectedTotalCents:number|null;beforeTotalCents:number|null;deltaCents:number|null;pricingUnavailable?:boolean;roomId:string|null;oldRoomId:string|null;
  roomTypeId:string;begin:string;end:string;bookingDepositHeldCents:number;
  refundableOriginals:{id:string;method:Method;remainingCents:number}[];nights?:{date:string;cents:number;posted:boolean;source:string}[]};
const titles:Record<B02Action,string>={move:'换房',reschedule:'改期',extend:'续住',cancel:'取消预订',no_show:'标记未到'};
const dateOf=(stamp:string)=>new Date(Date.parse(stamp)+8*3600000).toISOString().slice(0,10);
const validDate=(day:string)=>/^\d{4}-\d{2}-\d{2}$/.test(day)&&Number.isFinite(Date.parse(day+'T00:00:00Z'))&&new Date(day+'T00:00:00Z').toISOString().slice(0,10)===day;
function addDays(day:string,count:number):string {
  if(!validDate(day)||!Number.isSafeInteger(count))return '';
  const next=new Date(Date.parse(day+'T00:00:00Z')+count*86400000);
  // An empty/native-invalid date or the upper year boundary is not an
  // input constraint; keep the form rendered and let validation block preview.
  return next.getUTCFullYear()>=0&&next.getUTCFullYear()<=9999?next.toISOString().slice(0,10):'';
}
const plusDay=(day:string)=>addDays(day,1);
const nightsBetween=(begin:string,end:string)=>validDate(begin)&&validDate(end)?
  (Date.parse(end+'T00:00:00Z')-Date.parse(begin+'T00:00:00Z'))/86400000:NaN;
function validPreview(value:Preview,id:string,action:B02Action,businessDay:string):boolean {
  const unknownPrice=!!value&&['cancel','no_show'].includes(action)&&value.pricingUnavailable===true&&
    value.expectedTotalCents===null&&value.beforeTotalCents===null&&value.deltaCents===null;
  const priced=!!value&&value.pricingUnavailable!==true&&typeof value.expectedTotalCents==='number'&&typeof value.beforeTotalCents==='number'&&
    Number.isSafeInteger(value.expectedTotalCents)&&value.expectedTotalCents>=0&&Number.isSafeInteger(value.beforeTotalCents)&&value.beforeTotalCents>=0&&
    Number.isSafeInteger(value.deltaCents)&&value.deltaCents===value.expectedTotalCents-value.beforeTotalCents;
  return !!value&&value.id===id&&value.action===action&&value.businessDay===businessDay&&
    Number.isSafeInteger(value.revision)&&value.revision>=0&&typeof value.quoteVersion==='string'&&!!value.quoteVersion&&
    (unknownPrice||priced)&&Number.isSafeInteger(value.bookingDepositHeldCents)&&value.bookingDepositHeldCents>=0&&
    typeof value.begin==='string'&&typeof value.end==='string'&&
    Array.isArray(value.refundableOriginals)&&value.refundableOriginals.every(r=>!!r&&typeof r.id==='string'&&r.method in methods&&Number.isSafeInteger(r.remainingCents)&&r.remainingCents>=0)&&
    new Set(value.refundableOriginals.map(r=>r.id)).size===value.refundableOriginals.length&&
    value.refundableOriginals.reduce((sum,r)=>sum+BigInt(r.remainingCents),0n)===BigInt(value.bookingDepositHeldCents)&&
    (value.nights===undefined||Array.isArray(value.nights)&&value.nights.every(n=>validDate(n.date)&&Number.isSafeInteger(n.cents)&&n.cents>=0&&typeof n.posted==='boolean'));
}

// The preview binds to this exact scope and user intent. A delayed old response
// or a changed board can never become the quote for a new action.
function usePreview(view:IdentityView,id:string,action:B02Action,businessDay:string,body:Record<string,unknown>,boardVersion?:string|null) {
  const intent=JSON.stringify([c09ScopeKey(view),view.selectionVersion,view.selected?.roles,body,businessDay,boardVersion]);
  const active=useRef(intent);active.current=intent;
  const running=useRef<AbortController|null>(null);
  const [state,setState]=useState<{intent:string;busy:boolean;data:Preview|null;message:string}|null>(null);
  useEffect(()=>()=>{active.current='';running.current?.abort();},[]);
  const current=state?.intent===intent?state:null;
  async function load() {
    running.current?.abort();
    const controller=new AbortController();running.current=controller;
    const requested=intent;
    setState({intent:requested,busy:true,data:null,message:''});
    try {
      const result=await c09Request<Preview>(view,'/reservations/'+encodeURIComponent(id)+'/change-preview',
        {body,signal:AbortSignal.any([controller.signal,AbortSignal.timeout(10000)])});
      if(controller.signal.aborted||active.current!==requested)return;
      if(!validPreview(result,id,action,businessDay))throw new Error('INVALID_B02_PREVIEW');
      setState({intent:requested,busy:false,data:result,message:''});
    } catch(error) {
      if(!controller.signal.aborted&&active.current===requested)setState({intent:requested,busy:false,data:null,
        message:error instanceof Error&&error.message==='INVALID_B02_PREVIEW'?'预览数据不完整，不能确认变更，请重新核对。':error instanceof ClientIdentityError?operationMessage(error):'连接未确认，未执行变更；请重新预览。'});
    }
  }
  return {intent,data:current?.data??null,busy:current?.busy??false,message:current?.message??'',stale:!!state&&state.intent!==intent,load};
}

export function B02OrderAction(props:Props) {
  return props.action==='cancel'||props.action==='no_show'?<Cancellation {...props}/>:<StayChange {...props}/>;
}
function StayChange({view,res,rooms,businessDay,boardVersion,action,onDirty,onChange}:Props) {
  const currentRoom=res.assigned_room_id??'';
  const [roomId,setRoomId]=useState('');
  const [mode,setMode]=useState<'keep_rate'|'recalculate'>('keep_rate');
  const [begin,setBegin]=useState(dateOf(res.begin_at)),[end,setEnd]=useState(dateOf(res.end_at));
  const [unlock,setUnlock]=useState(false),[roomLocked,setRoomLocked]=useState(res.room_locked);
  const [identity,setIdentity]=useState<string|null>(null),[consent,setConsent]=useState<string|null>(null);
  const cmd=useC09Command(view,()=>{onDirty(false);onChange();});
  const move=action==='move',extend=action==='extend',inHouse=res.status==='checked_in';
  const changeRoom=move||!!roomId&&roomId!==currentRoom;
  const needsUnlock=res.room_locked&&changeRoom;
  const body:Record<string,unknown>={action,...(roomId?{roomId}:{}),...(move?{priceMode:mode}:{newBegin:begin,newEnd:end}),
    ...(needsUnlock?{unlockConfirmed:unlock,roomLocked}:{} )};
  const quote=usePreview(view,res.id,action,businessDay,body,boardVersion);
  const originalBegin=dateOf(res.begin_at),currentEnd=dateOf(res.end_at);
  const dated=validDate(begin)&&validDate(end)&&end>begin;
  const extensionWithinLimits=nightsBetween(currentEnd,end)<=31&&nightsBetween(businessDay,end)<=31&&nightsBetween(originalBegin,end)<=366;
  const extensionMin=[plusDay(currentEnd),plusDay(businessDay)].sort().at(-1)??'';
  // These are bounded-request safety limits, not a hotel's pricing policy.
  // The server's accepted date range ends before 9999-12-31.
  const extensionMax=[addDays(currentEnd,31)||'9999-12-30',addDays(businessDay,31)||'9999-12-30',
    addDays(originalBegin,366)||'9999-12-30','9999-12-30'].sort()[0];
  const departureMin=extend?extensionMin:plusDay(begin);
  const departureMax=extend?extensionMax:undefined;
  const valid=move?!!roomId&&roomId!==currentRoom:dated&&(extend?
    begin===originalBegin&&end>currentEnd&&end>businessDay&&extensionWithinLimits&&end<='9999-12-30':
    begin>=businessDay&&Date.parse(end)-Date.parse(begin)<=31*86400000);
  const accepted=consent===quote.intent,identityChecked=identity===quote.intent;
  const canConfirm=valid&&!!quote.data&&accepted&&(!inHouse||identityChecked)&&(!needsUnlock||unlock)&&!cmd.busy&&!cmd.pending;
  function dirty(){setConsent(null);setIdentity(null);onDirty(true);}
  const changed=()=>{dirty();};
  return <form data-testid="b02-stay-change" className="c09-op-columns" onSubmit={event=>{event.preventDefault();if(!canConfirm||!quote.data)return;
    void cmd.submit('/reservations/'+encodeURIComponent(res.id)+'/'+action,('b02.'+action) as 'b02.move'|'b02.reschedule'|'b02.extend',
      {...body,revision:quote.data.revision,quoteVersion:quote.data.quoteVersion,expectedTotalCents:quote.data.expectedTotalCents});}}>
    <section className="c09-op-card"><h3>{titles[action]}</h3>
      <p>只变更此原单，不移动其他订单。已夜审房晚及历史流水保持原样。</p>
      {move?<><label>目标房号<select aria-label="换房目标房号" value={roomId} required onChange={e=>{setRoomId(e.target.value);changed();}}>
        <option value="">请选择目标房间</option>{rooms.filter(r=>r.id!==currentRoom).map(r=><option key={r.id} value={r.id}>{r.number} 房</option>)}</select></label>
        <label>换房计价<select aria-label="换房计价" value={mode} onChange={e=>{setMode(e.target.value as typeof mode);changed();}}>
          <option value="keep_rate">保留原价（默认差价 0）</option>{res.kind!=='hourly'&&<option value="recalculate">重算未夜审房晚门市价</option>}</select></label>
        <p>免费平换或系统核价都不占用手工改价额度，原已用额度保留。</p></>:<>
        <label>新入住日期<input type="date" aria-label="新入住日期" value={begin} min={businessDay} disabled={extend} required
          onChange={e=>{setBegin(e.target.value);changed();}}/></label>
        <label>新离店日期<input type="date" aria-label="新离店日期" value={end} min={departureMin} max={departureMax} required
          onChange={e=>{setEnd(e.target.value);changed();}}/></label>
        {!extend&&<label>改期排房<select aria-label="改期排房" value={roomId} onChange={e=>{setRoomId(e.target.value);changed();}}>
          <option value="">保留原排房 / 核对连续房</option>{rooms.map(r=><option key={r.id} value={r.id}>{r.number} 房</option>)}</select></label>}
        <p>{extend?'只为新增房晚冻结日历价；在住缩期请走提前退房。技术上限：单次续住最多 31 晚，距当前营业日最多 31 晚，总住期最多 366 晚。':'新区间按房型日历价重新核价；没有全程连住房将拒绝，不挪动他单。'}</p>
        {!valid&&<p role="alert" data-testid="b02-invalid-dates">{extend?'请填写有效的离店日期并延后离店日。单次续住不得超过 31 晚，距当前营业日不得超过 31 晚，总住期不得超过 366 晚。':'请填写有效的入住及离店日期；离店须晚于入住，改期不得早于营业日且最多 31 晚。'}</p>}
      </>}
      {needsUnlock&&<fieldset><legend>原单已锁房</legend><label className="c09-op-check"><input type="checkbox" checked={unlock}
        onChange={e=>{setUnlock(e.target.checked);changed();}}/> 明确确认解除原房锁定并改排</label>
        <label className="c09-op-check"><input type="checkbox" checked={roomLocked} onChange={e=>{setRoomLocked(e.target.checked);changed();}}/> 变更后锁定目标房</label></fieldset>}
      <button type="button" data-testid="b02-preview" disabled={!valid||needsUnlock&&!unlock||quote.busy||cmd.busy||!!cmd.pending}
        onClick={()=>{dirty();void quote.load();}}>预览变更</button>
    </section>
    <section className="c09-op-card"><h3>变更核对</h3>
      {quote.busy&&<p role="status">正在核对本店可售与价格…</p>}
      {quote.message&&<p role="alert">{quote.message}</p>}
      {quote.stale&&<p role="alert">订单、门店数据或录入已变化，请重新预览后确认。</p>}
      {quote.data&&<><Pair label="营业日" value={quote.data.businessDay}/><Pair label="变更前订单应收" value={yuan(quote.data.beforeTotalCents)}/>
        <Pair label="变更后订单应收" value={yuan(quote.data.expectedTotalCents)}/><Pair label="本次系统差额" value={yuan(quote.data.deltaCents)}/>
        <Pair label="变更后住期" value={quote.data.begin+' 至 '+quote.data.end}/>
        <Pair label="目标房号" value={rooms.find(r=>r.id===quote.data?.roomId)?.number??'未排房（连续占用已核对）'}/>
        {quote.data.nights?.map(n=><Pair key={n.date} label={n.date+(n.posted?' 已夜审（保持原账）':' 未夜审房晚')} value={yuan(n.cents)}/>)}
        {inHouse&&move&&<p>成功后原房转待扫；未确认清扫前不可接续入住。</p>}
        {inHouse&&<label className="c09-op-check"><input type="checkbox" data-testid="b02-identity-confirm" checked={identityChecked}
          onChange={e=>{setIdentity(e.target.checked?quote.intent:null);onDirty(true);}}/> 已在线下核对住客身份与原单，不在系统录入电话或证件原文</label>}
        <label className="c09-op-check"><input type="checkbox" data-testid="b02-change-confirm" checked={accepted}
          onChange={e=>{setConsent(e.target.checked?quote.intent:null);onDirty(true);}}/> 已核对目标房、日期及上述报价</label>
      </>}
      <button type="submit" data-testid="b02-change-submit" disabled={!canConfirm}>确认{titles[action]}</button>
      <p role="status">{cmd.message}</p>
    </section>
  </form>;
}

function Cancellation({view,res,rooms,businessDay,boardVersion,action,onDirty,onChange}:Props) {
  const body={action};
  const quote=usePreview(view,res.id,action,businessDay,body,boardVersion);
  const [refunds,setRefunds]=useState<Record<string,string>>({}),[selected,setSelected]=useState<Record<string,boolean>>({});
  const [forfeit,setForfeit]=useState(''),[consent,setConsent]=useState<string|null>(null);
  const cmd=useC09Command(view,()=>{onDirty(false);onChange();});
  const sources=(quote.data?.refundableOriginals??[]).filter(source=>source.remainingCents>0);
  const inputRefunds=sources.filter(r=>selected[r.id]).map(r=>({originalId:r.id,method:r.method,cents:yuanToCents(refunds[r.id]??''),remaining:r.remainingCents}));
  const held=quote.data?.bookingDepositHeldCents,forfeited=yuanToCents(forfeit);
  const validRefunds=inputRefunds.every(r=>r.cents!==null&&r.cents>0&&r.cents<=r.remaining);
  const total=inputRefunds.reduce((n,r)=>n+BigInt(r.cents??0),0n);
  const balanced=held!==undefined&&forfeited!==null&&validRefunds&&total+BigInt(forfeited)===BigInt(held);
  const formIntent=JSON.stringify([quote.intent,inputRefunds,forfeited]);
  const accepted=consent===formIntent;
  const dateAllowed=action!=='no_show'||businessDay>=dateOf(res.begin_at);
  const possible=!!quote.data&&balanced&&accepted&&dateAllowed&&!cmd.busy&&!cmd.pending;
  function dirty(){setConsent(null);onDirty(true);}
  return <form data-testid="b02-cancel" className="c09-op-columns" onSubmit={event=>{event.preventDefault();if(!possible||!quote.data)return;
    void cmd.submit('/reservations/'+encodeURIComponent(res.id)+(action==='no_show'?'/no-show':'/cancel'),action==='no_show'?'b02.no_show':'b02.cancel',
      {quoteVersion:quote.data.quoteVersion,refunds:inputRefunds.map(({originalId,method,cents})=>({originalId,method,cents})),forfeitedCents:forfeited});}}>
    <section className="c09-op-card"><h3>{titles[action]}</h3>
      <p>此操作进入永久终态，释放原占用；不能从旧单重新入住。只处理预订定金，不抵入住押金。</p>
      {!dateAllowed&&<p role="alert">尚未到订单到店营业日，不能标记未到。</p>}
      <button type="button" data-testid="b02-preview" disabled={!dateAllowed||quote.busy||cmd.busy||!!cmd.pending}
        onClick={()=>{dirty();void quote.load();}}>预览变更</button>
      {quote.busy&&<p role="status">正在核对原定金流水…</p>}{quote.message&&<p role="alert">{quote.message}</p>}
      {quote.stale&&<p role="alert">订单或门店数据已变化，请重新预览，不要使用旧退款额度。</p>}
      {quote.data&&<>{quote.data.pricingUnavailable&&<p className="c09-op-notice" data-testid="b02-pricing-unknown">本单房价未定价，合同应收未知。本次仅核对真实预订定金退扣，不猜价、不收取房费。</p>}<Pair label="预订定金在押" value={yuan(held)}/>
        {sources.length>0&&<fieldset><legend>逐笔原路退预订定金</legend>{sources.map(source=><div key={source.id}>
          <label className="c09-op-check"><input type="checkbox" checked={selected[source.id]===true} onChange={e=>{setSelected({...selected,[source.id]:e.target.checked});dirty();}}/>
            {methods[source.method]} · 原流水 {source.id.slice(0,8)} · 可退 {yuan(source.remainingCents)}</label>
          {selected[source.id]&&<Amount label={'退款金额（元） '+source.id.slice(0,8)} value={refunds[source.id]??''}
            set={value=>{setRefunds({...refunds,[source.id]:value});dirty();}}/>}
        </div>)}</fieldset>}
        <Amount label="违约扣留定金（元，可填 0）" value={forfeit} set={value=>{setForfeit(value);dirty();}}/>
        <p>按本店规则明确填写扣留额，不自动套用比例。原路退款仅登记已实际退还的款项。</p>
      </>}
    </section>
    <section className="c09-op-card"><h3>退扣核对</h3>
      {quote.data&&<><Pair label="原房号" value={rooms.find(r=>r.id===quote.data?.oldRoomId)?.number??'未排房'}/>
        <Pair label="营业日" value={quote.data.businessDay}/><Pair label="原路退款合计" value={yuan(total.toString())}/>
        <Pair label="违约扣留（内部核销，非新增实收）" value={yuan(forfeited)}/>
        <Pair label="退扣后待分配定金" value={forfeited===null?'请明确填写扣留金额':yuan((BigInt(held??0)-total-BigInt(forfeited)).toString())}/>
        {!balanced&&<p role="alert">原路退款与扣留合计必须恰好等于在押定金，每笔退款不能超过原流水余量。</p>}
        <label className="c09-op-check"><input type="checkbox" data-testid="b02-cancel-confirm" checked={accepted} disabled={!balanced}
          onChange={e=>{setConsent(e.target.checked?formIntent:null);onDirty(true);}}/> 已核对原单、原路退款与定金扣留，确认{titles[action]}</label>
      </>}
      <button type="submit" data-testid="b02-cancel-submit" disabled={!possible}>确认{titles[action]}</button><p role="status">{cmd.message}</p>
    </section>
  </form>;
}
