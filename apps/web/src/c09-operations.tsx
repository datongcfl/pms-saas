import React, { useEffect, useRef, useState, type ReactNode } from 'react';
import { ClientIdentityError, type IdentityView } from './identity-client.js';
import { c09Request, c09ScopeKey, c09CommitEvent, c09OperationStorageKey, useC09Command, useC09Pending, checkC09Pending, methods, categories, collectionMethods, isCollectionMethod, operationMessage,
  yuan, yuanToCents, type Category, type Method } from './c09-finance.js';
import { C09Linked, C09Checkout, type C09MemberOption } from './c09-linked.js';
import './c09-actions.css';
import {ReceiptPaper} from './c09-receipt-paper.js';
import {B07Request} from './b07-approvals.js';
import {B01PriceAdjustment,B01Convert} from './b01-order-actions.js';
import {hotelMinute,hotelInput} from './b01-time.js';
import {OrderInvoice} from './order-invoice.js';
import {B04DailyMisc,B04MiscCharges} from './b04-misc-charges.js';
import {B02OrderAction,type B02Action} from './b02-order-actions.js';

type Room = { id: string; number: string; typeId: string };
export type OperationsProps = {
  view: IdentityView; b01?: boolean; b02?: boolean; b04?:boolean; b07?:boolean; paymentMethodsV2?:boolean; invoiceNotes?:boolean; businessDay: string; room: Room | null; reservationId: string | null; day: string;
  mode: 'room' | 'audit'; onChange: () => void; onDirty: (dirty: boolean) => void; onClose: () => void;
  rooms?: Room[]; boardVersion?:string|null; invoiceRefresh?:number; hourlyThreshold?:string; linkedGroupId?: string | null; reservationOptions?: C09MemberOption[]; canCheckInRoom?:boolean;
};
export type Account = { id: string; status: string; roomId: string | null; plannedCents: number; chargedCents: number;
  externalCents: number; roomPaymentCents: number; bookingDepositHeldCents: number; stayDepositHeldCents: number;
  depositAppliedCents: number; postedBalanceCents: number; miscNetCents?:number; pendingCollectionCents?:number; pendingRefundCents?:number; settlementClosed?:boolean; earlyCheckoutFeeCents?: number; depositWaived?: boolean; legacyHourly?:boolean; };
export type Entry = { id: string; category: Category; cents: string; method: Method | null; original_id: string | null; transfer_id: string | null };
type Night = { date: string; cents: number; source?: string };
type Reservation = { id: string; kind?:string; status: string; revision: number; room_type_id: string; assigned_room_id: string | null;
  begin_at: string; end_at: string; room_locked: boolean; linked_group_id?: string | null; channel: string; channel_order_no: string | null };
type TaskPanel = B02Action | 'misc' | 'price-adjust' | 'convert' | 'check-in' | 'assign' | 'folio' | 'checkout' | 'linked' | 'receipt' | 'invoice';
const reservationPath = (id: string) => '/reservations/' + encodeURIComponent(id);
const plusDay = (date: string) => date ? new Date(Date.parse(date + 'T00:00:00Z') + 86400000).toISOString().slice(0,10) : '';
function businessDate(iso: string): string { return new Date(Date.parse(iso) + 28800000).toISOString().slice(0, 10); }
export const canBook = (view: IdentityView) => view.selected?.roles.some(r => ['frontdesk', 'manager', 'admin'].includes(r)) ?? false;
const canAudit = (view: IdentityView) => view.selected?.roles.some(r => ['manager', 'admin'].includes(r)) ?? false;
const stateTitle: Record<string,string> = { confirmed:'已预订', checked_in:'在住', checked_out:'已退房', cancelled:'已取消', no_show:'未到' };

type Read<T> = { data: T | null; error: string; pending: boolean };
export function useC09Read<T>(view: IdentityView, path: string | null, refresh: number|string = 0, preserveDraft=false, followLocalMutations=true): Read<T> {
  const scope = c09ScopeKey(view);
  const [mutation, onMutation] = useState(0);
  useEffect(() => {
    if(!followLocalMutations)return;
    const invalidate = (event: Event) => {
      if ((event as CustomEvent<string>).detail === scope) onMutation(x=>x+1);
    };
    const crossTab = (event: StorageEvent) => {
      if (!event.newValue && (event.key === c09OperationStorageKey(view) || event.key === null)) onMutation(x=>x+1);
    };
    addEventListener(c09CommitEvent, invalidate); addEventListener('storage', crossTab);
    return () => { removeEventListener(c09CommitEvent, invalidate); removeEventListener('storage', crossTab); };
  }, [scope,followLocalMutations]);
  const resource=JSON.stringify([scope,view.selectionVersion,view.selected?.roles??[],path]);
  const key=JSON.stringify([resource,mutation,refresh]);
  // Only a mounted, same-scope draft may retain its backing data while a new
  // read is pending. A changed role/store/order never inherits that snapshot.
  const last=useRef<{resource:string;data:T}|null>(null);
  const [state,setState] = useState<{key: string; data: T | null; error: string}>({key:'',data:null,error:''});
  useEffect(() => {
    if (path === null) return;
    const abort = new AbortController();
    void c09Request<T>(view,path,{signal:AbortSignal.any([abort.signal,AbortSignal.timeout(10000)])}).then(data => {
      if (!abort.signal.aborted) {if(preserveDraft)last.current={resource,data};setState({key,data,error:''});}
    }).catch(err => {
      if(abort.signal.aborted)return;
      const denied=err instanceof ClientIdentityError&&([401,403,404].includes(err.status)||err.code==='STORE_SELECTION_CHANGED');
      if(denied)last.current=null;
      setState({key,data:preserveDraft&&last.current?.resource===resource?last.current.data:null,error:operationMessage(err)});
    });
    return () => abort.abort();
  }, [key]);
  return { data: state.key === key ? state.data : preserveDraft&&last.current?.resource===resource?last.current.data:null, error: state.key === key ? state.error : '',
    pending: path !== null && state.key !== key };
}

export function C09PendingRecovery({view,onChange}: {view:IdentityView;onChange:()=>void}) {
  const { pending,storageUnavailable } = useC09Pending(view);
  const identity=c09ScopeKey(view)+':'+view.selectionVersion+':'+(view.selected?.roles??[]).join(',');
  const active=useRef(identity);
  active.current=identity;
  useEffect(()=>{active.current=identity;return()=>{active.current='';};},[identity]);
  const [state,setState] = useState<{id:string;message:string;busy:boolean} | null>(null);
  if (storageUnavailable) return <p className="c09-op-notice" role="alert">操作号存储不可用。为防止重收，暂不能提交登记。</p>;
  if (!pending) return state?.message === '已查回原操作成功回执。' ? <p className="c09-op-notice" role="status">{state.message}</p> : null;
  const status = state?.id === pending.id ? state : null;
  return <section className="c09-op-notice" data-testid="c09-pending" aria-label="未确认操作">
    <strong>有一笔操作结果未确认</strong><p>操作号 <code>{pending.id}</code></p>
    <p>未查回前不要重复办理、不要换号重收。</p>
    <button type="button" disabled={status?.busy} onClick={() => {
      const current=()=>active.current===identity;
      setState({id:pending.id,message:'正在查原操作号…',busy:true});
      void checkC09Pending(view,pending).then(result => {
        if(!current())return;
        if (result === 'completed') { setState({id:pending.id,message:'已查回原操作成功回执。',busy:false}); onChange(); }
        else setState({id:pending.id,message:result === 'unknown' ? '暂未确认。原操作号已保留，不要重复办理。' : '当前操作已变化，请重新核对。',busy:false});
      }).catch(() => {if(current())setState({id:pending.id,message:'暂未查回，原操作号仍保留。',busy:false});});
    }}>查原操作号</button>
    <p role="status">{status?.message}</p>
  </section>;
}
export function Amount({ label, value, set, disabled = false }: {label:string; value:string; set:(v:string)=>void; disabled?:boolean}) {
  return <label>{label}<input inputMode="decimal" value={value} onChange={e=>set(e.target.value)}
    autoComplete="off" disabled={disabled} placeholder="0.00" /></label>;
}
export function MethodPicker({label,value,set,disabled=false,paymentMethodsV2=false}:{label:string;value:Method|'';set:(v:Method|'')=>void;disabled?:boolean;paymentMethodsV2?:boolean}) {
  return <label>{label}<select aria-label={label} value={isCollectionMethod(value,paymentMethodsV2)?value:''} disabled={disabled} onChange={e=>set(e.target.value as Method|'')}>
    <option value="">请选择</option>{collectionMethods(paymentMethodsV2).map(v=><option key={v} value={v}>{methods[v]}</option>)}
  </select></label>;
}
export function Pair({label,value}:{label:string;value:ReactNode}) { return <div className="c09-op-pair"><span>{label}</span><strong>{value}</strong></div>; }
export function Load({results}:{results:readonly Pick<Read<unknown>,'error'|'pending'>[]}) {
  const errors = results.map(x=>x.error).filter(Boolean);
  return errors.length ? <p className="c09-op-notice" role="alert">{[...new Set(errors)].join(' ')}</p> :
    results.some(x=>x.pending) ? <p role="status">正在核对门店数据…</p> : null;
}
export function refundableEntries(entries: readonly Entry[], statuses: readonly Category[]) {
  return entries.flatMap(entry => {
    if (!entry.method || !(entry.method in methods) || entry.transfer_id !== null || Number(entry.cents) <= 0) return [];
    const transferred = entry.category === 'booking_deposit' && entries.some(e=>e.original_id===entry.id && e.transfer_id!==null && e.category==='stay_deposit');
    const category:Category = transferred ? 'stay_deposit' : entry.category;
    if (!statuses.includes(category)) return [];
    const left = Number(entry.cents) + entries.filter(e=> e.original_id===entry.id && e.transfer_id===null).reduce((sum,e)=>sum+Number(e.cents),0);
    return Number.isSafeInteger(left) && left > 0 ? [{ ...entry, category, left, method:entry.method }] : [];
  });
}

function Book({view,b01,businessDay,day,room,rooms=[],onDirty,onChange}:OperationsProps) {
  const [roomId,setRoomId]=useState(room?.id ?? '');
  const [kind,setKind]=useState<'overnight'|'hourly'>('overnight');
  const [hourlyBegin,setHourlyBegin]=useState('');
  const [begin,setBegin]=useState(day||businessDay);
  const [end,setEnd]=useState(plusDay(day||businessDay));
  const [channel,setChannel]=useState('DIRECT');
  const [external,setExternal]=useState('');
  const [locked,setLocked]=useState(false);
  const [version,setVersion]=useState(0);
  const command=useC09Command(view,()=>{onDirty(false);onChange();});
  const selected = rooms.find(item=>item.id===roomId) ?? (room?.id===roomId ? room : null);
  const validRange = !!selected && begin >= businessDay && end > begin && Date.parse(end)-Date.parse(begin)<=31*86400000;
  const hourly=!!b01&&kind==='hourly';
  const hourlyStart=hotelInput(hourlyBegin)&&hourlyBegin.slice(0,10)>=businessDay?hourlyBegin:null;
  const q=selected ? new URLSearchParams({kind:hourly?'hourly':'overnight',begin:hourly?hourlyStart??'':begin,...(!hourly?{end}:{}),roomTypeId:selected.typeId}) : null;
  const rates=useC09Read<{totalCents:number|null;nights?:Night[];ready?:boolean;missingDates?:string[];end?:string;blockedUntil?:string;overstayAt?:string;rule?:{revision:number}}>(view,
    q&&(hourly?!!hourlyStart:validRange)?(b01?'/price-preview?':'/reservation-price-preview?')+q:null,version);
  const quotedEnd=hourly&&rates.data?.end?hotelMinute(rates.data.end).replace(' ','T'):'';
  const availability=hourly&&selected&&hourlyStart&&hotelInput(quotedEnd)?new URLSearchParams({kind:'hourly',roomTypeId:selected.typeId,begin:hourlyStart,end:quotedEnd}):q;
  const results = useC09Read<{available:number;rooms:{id:string;room_no:string}[]}>(view,availability&&(hourly?!!quotedEnd:validRange)?'/availability?'+availability:null,version);
  const quoteReady=!!rates.data&&rates.data.ready!==false&&Number.isSafeInteger(rates.data.totalCents)&&(!hourly||Number.isSafeInteger(rates.data.rule?.revision));
  const alternatives = results.data?.rooms.filter(r=>r.id!==roomId) ?? [];
  const free=!!results.data?.rooms.some(r=>r.id===roomId);
  return <form data-testid="c09-book" className="c09-op-columns"
    onChange={()=>onDirty(true)} onSubmit={e=>{e.preventDefault(); if(selected && free && quoteReady && rates.data) void command.submit('/reservations','inventory.book',
      { kind:hourly?'hourly':'overnight',begin:hourly?hourlyStart:begin,end:hourly?quotedEnd:end,roomTypeId:selected.typeId,roomId:selected.id,roomLocked:locked,channel,channelOrderNo:channel==='OTA'?external:null,
        expectedPriceCents:rates.data.totalCents,...(hourly?{expectedHourlyRuleRevision:rates.data.rule?.revision}:{}) });}}>
    <section className="c09-op-card"><h3>新建预订</h3>
      {b01&&<label>预订类别<select data-testid="b01-kind" value={kind} onChange={e=>setKind(e.target.value as typeof kind)}><option value="overnight">过夜</option><option value="hourly">钟点房</option></select></label>}
      {hourly?<label>钟点开始（北京时间）<input data-testid="b01-hourly-begin" type="datetime-local" min={businessDay+"T00:00"} required value={hourlyBegin} onChange={e=>setHourlyBegin(e.target.value)}/></label>:<>
      <label>入住日期<input type="date" min={businessDay} value={begin} required onChange={e=>{setBegin(e.target.value); if(end<=e.target.value)setEnd(plusDay(e.target.value));}} /></label>
      <label>离店日期<input type="date" min={plusDay(begin)} required value={end} onChange={e=>setEnd(e.target.value)} /></label>
      </>}
      <label>房号<select aria-label="房号" value={roomId} required onChange={e=>setRoomId(e.target.value)}>
        <option value="">请选择房间</option>{(rooms.length?rooms:room?[room]:[]).map(r=><option key={r.id} value={r.id}>{r.number} 房</option>)}
      </select></label>
      <label>预订渠道<select aria-label="预订渠道" value={channel} onChange={e=>setChannel(e.target.value)}><option value="DIRECT">直客</option><option value="OTA">平台</option></select></label>
      {channel==='OTA' && <label>平台原单号<input required maxLength={128} value={external} onChange={e=>setExternal(e.target.value)} /></label>}
      <label className="c09-op-check"><input type="checkbox" checked={locked} onChange={e=>setLocked(e.target.checked)} /> 锁定此房</label>
    </section>
    <section className="c09-op-card"><h3>可售与价格核对</h3>
      <Load results={[results,rates]} />
      {results.data && <Pair label="全程可住" value={free ? (selected?.number ?? '')+' 房' : '所选房间有冲突'} />}
      {results.data && !free && alternatives.length>0 && <div>可连住选项：{alternatives.map(r=><button type="button" key={r.id} onClick={()=>setRoomId(r.id)}>{r.room_no} 房</button>)}</div>}
      {results.data && !free && alternatives.length===0 && <p>此房型没有全程连住房，请调整日期或房型。</p>}
      {rates.data?.nights?.map(n=><Pair key={n.date} label={n.date+' 门市价'} value={yuan(n.cents)} />)}
      {!!rates.data?.missingDates?.length&&<p role="alert">未配置门市价：{rates.data.missingDates.join('、')}</p>}
      {hourly&&quoteReady&&rates.data&&<div data-testid="b01-hourly-quote">
        <Pair label="预计退房" value={hotelMinute(rates.data.end??'')}/><Pair label="清扫缓冲截止" value={hotelMinute(rates.data.blockedUntil??'')}/><Pair label="超时转全天阈值" value={hotelMinute(rates.data.overstayAt??'')}/>
      </div>}
      {quoteReady && <Pair label="本次门市价合计"  value={yuan(rates.data?.totalCents)} />}
      <p>未核验会员资格，不套用会员价。只创建预订，不产生收款。</p>
      <button type="button" onClick={()=>setVersion(v=>v+1)}>重新核价</button>
      <button type="submit" disabled={!free||!quoteReady||command.busy||!!command.pending}>确认预订</button>
      <p role="status">{command.message}</p>
    </section>
  </form>;
}

function Assign({view,res,room,rooms,onDirty,onChange}:{view:IdentityView;res:Reservation;room:Room|null;rooms:Room[];onDirty:OperationsProps['onDirty'];onChange:()=>void}) {
  const [roomId,setRoomId]=useState(res.assigned_room_id??room?.id??'');
  const [locked,setLocked]=useState(res.room_locked);
  const command=useC09Command(view,()=>{onDirty(false);onChange();});
  const choices=rooms.filter(r=>r.typeId===res.room_type_id);
  return <form className="c09-op-card" onChange={()=>onDirty(true)} onSubmit={e=>{e.preventDefault();
    if(roomId)void command.submit(reservationPath(res.id)+'/assign','inventory.assign',{roomId,revision:res.revision,roomLocked:locked});}}>
    <h3>单笔排房</h3><p>只改本单。提交时复核全程可用；不会移动其他订单。</p>
    <label>目标房号<select aria-label="目标房号" value={roomId} disabled={res.room_locked} required onChange={e=>setRoomId(e.target.value)}>
      <option value="">请选择房间</option>{(choices.length?choices:room?[room]:[]).map(r=><option key={r.id} value={r.id}>{r.number} 房</option>)}
    </select></label>
    <label className="c09-op-check"><input type="checkbox" checked={locked} onChange={e=>setLocked(e.target.checked)} /> 锁房</label>
    <button disabled={!roomId||command.busy||!!command.pending}>确认本单排房</button><p role="status">{command.message}</p>
  </form>;
}

function CheckIn({view,b01,res,booked,account,nights,onDirty,onChange,canCheckInRoom,paymentMethodsV2}:{view:IdentityView;b01?:boolean;res:Reservation;booked:string;account:Account;nights:Night[];paymentMethodsV2?:boolean; invoiceNotes?:boolean;
  onDirty:OperationsProps['onDirty'];onChange:()=>void;canCheckInRoom?:boolean}) {
  const [deposit,setDeposit]=useState('0'), [roomPayment,setRoomPayment]=useState('0');
  const [depositMethod,setDepositMethod]=useState<Method|''>(''),[roomMethod,setRoomMethod]=useState<Method|''>('');
  const [waived,setWaived]=useState(false);
  const command=useC09Command(view,()=>{onDirty(false);onChange();});
  const held=account.bookingDepositHeldCents;
  const dg=yuanToCents(deposit),rm=yuanToCents(roomPayment);
  const hourly=!!b01&&res.kind==='hourly';
  const quote=b01?account.plannedCents:nights.reduce((sum,n)=>sum+n.cents,0);
  const possible=!account.legacyHourly && canCheckInRoom!==false && booked===businessDate(res.begin_at) && !!res.assigned_room_id && (hourly||nights.length>0) && dg!==null && rm!==null &&
    (held>0 || dg>0 || waived) && (!waived||held===0&&dg===0) && (dg===0||isCollectionMethod(depositMethod,paymentMethodsV2)) && (rm===0||isCollectionMethod(roomMethod,paymentMethodsV2));
  return <form className="c09-op-columns" data-testid="c09-check-in" onChange={()=>onDirty(true)} onSubmit={e=>{e.preventDefault();
    if(possible)void command.submit(reservationPath(res.id)+'/check-in','folio.check_in',{
      roomId:res.assigned_room_id,revision:res.revision,quotedCents:quote,
      depositCents:dg,roomPaymentCents:rm,depositMethod:dg?depositMethod:null,roomPaymentMethod:rm?roomMethod:null,depositWaived:waived,
    });}}>
    <section className="c09-op-card"><h3>原单办理入住</h3>
      <Pair label="可转入原定金" value={yuan(held)} />
      {held>0 && <p>原定金将自动结转为入住押金，不算作再次实收。</p>}
      <Amount label="入住押金" value={deposit} set={setDeposit} disabled={waived} />
      <MethodPicker label="押金渠道" value={depositMethod} set={setDepositMethod} disabled={!dg} paymentMethodsV2={paymentMethodsV2} />
      <label className="c09-op-check"><input type="checkbox" checked={waived} disabled={held>0||dg!==0}
        onChange={e=>{setWaived(e.target.checked);if(e.target.checked)setDepositMethod('');}} /> 免押金入住</label>
      <Amount label="房款" value={roomPayment} set={setRoomPayment} />
      <MethodPicker label="房款渠道" value={roomMethod} set={setRoomMethod} disabled={!rm} paymentMethodsV2={paymentMethodsV2} />
    </section>
    <section className="c09-op-card"><h3>核对冻结房价与实收</h3>
      {nights.map(n=><Pair key={n.date} label={n.date+' 房晚'} value={yuan(n.cents)} />)}
      {account.legacyHourly&&<p role="alert">旧钟点单没有冻结价格，不能按 0 元办理，请核对原始凭证。</p>}
      {b01&&!account.legacyHourly&&<Pair label={hourly?"本单钟点应收":"本单应收（含有效改价）"} value={yuan(quote)}/>}
      <Pair label="本次押金实收" value={yuan(dg)} /><Pair label="本次房款实收" value={yuan(rm)} />
      {!res.assigned_room_id && <p className="c09-op-notice">请先给本单排房。</p>}
      {res.assigned_room_id&&canCheckInRoom===false && <p className="c09-op-notice">当前房态暂不允许入住，请核对清扫、维修与实际占用。</p>}
      {booked!==businessDate(res.begin_at) && <p className="c09-op-notice">不是订单到店营业日，不能办理入住。</p>}
      <p>选择渠道不算收款，仅登记实际已收到的钱。</p>
      <button type="submit" disabled={!possible||command.busy||!!command.pending}>确认入住</button><p role="status">{command.message}</p>
    </section>
  </form>;
}

function Folio({view,res,entries,onDirty,onChange,paymentMethodsV2}:{view:IdentityView;res:Reservation;entries:Entry[];onDirty:OperationsProps['onDirty'];onChange:()=>void;paymentMethodsV2?:boolean}) {
  const [amount,setAmount]=useState(''), [method,setMethod]=useState<Method|''>(''), [original,setOriginal]=useState('');
  const [category,setCategory]=useState<Category>(res.status==='confirmed'?'booking_deposit':'room_payment');
  const [mode,setMode]=useState<'collect'|'refund'>('collect');
  const command=useC09Command(view,()=>{setAmount('');onDirty(false);onChange();});
  const options = refundableEntries(entries,res.status==='confirmed'?['booking_deposit']:['room_payment','stay_deposit']);
  const source=options.find(o=>o.id===original),cents=yuanToCents(amount);
  const valid = cents!==null && cents>0 && (mode==='refund'?!!source&&cents<=source.left:isCollectionMethod(method,paymentMethodsV2));
  return <form data-testid="c09-folio" className="c09-op-card" onChange={()=>onDirty(true)} onSubmit={e=>{e.preventDefault();
    if(valid)void command.submit(reservationPath(res.id)+'/folio','folio.post',{
      category: mode==='refund'?source!.category:category,cents,method:mode==='refund'?source!.method:method,
      ...(mode==='refund'?{originalId:source!.id}:{}),
    });}}>
    <h3>客账收退款</h3>
    <div className="c09-op-inline">
      <button type="button" aria-pressed={mode==='collect'} onClick={()=>{setAmount('');setMode('collect');}}>登记收款</button>
      <button type="button" aria-pressed={mode==='refund'} onClick={()=>{setAmount('');setMode('refund');}}>原路退款</button>
    </div>
    {mode==='collect'? <>
      {res.status!=='confirmed' && <label>款项<select aria-label="款项" value={category} onChange={e=>setCategory(e.target.value as Category)}>
        <option value="room_payment">房款</option><option value="stay_deposit">入住押金</option></select></label>}
      <MethodPicker label="支付渠道" value={method} set={setMethod} paymentMethodsV2={paymentMethodsV2} />
    </> : <label>原流水<select aria-label="原流水" value={original} onChange={e=>setOriginal(e.target.value)}>
      <option value="">选择原流水</option>{options.map(e=><option key={e.id} value={e.id}>{categories[e.category]} · {methods[e.method]} · 可退 {yuan(e.left)} · {e.id.slice(0,8)}</option>)}
    </select></label>}
    <Amount label="金额（元）" value={amount} set={setAmount} />
    <p>登记前请确认款项已实际收退。工作台不向支付渠道发起交易。</p>
    <button type="submit" disabled={!valid||command.busy||!!command.pending}>{mode==='collect'?'确认收款':'确认原路退款'}</button>
    <p role="status">{command.message}</p>
  </form>;
}

type MissingPrice = { reservationId:string; roomNo:string; stayDate:string; calendarCents:number|null; previousCents:number|null };
type AuditPreview = { unsettledHourly?:{reservationId:string;roomNo?:string;endAt?:string}[]; hourlyPostedCents?:number;hourlyPostedCount?:number; businessDay:string; ready:boolean; missingPrices:MissingPrice[]; previewVersion:string; count?:number; postedCents?:number };
function LockPrice({row,view,onDirty,onChange}:{row:MissingPrice;view:IdentityView;onDirty:OperationsProps['onDirty'];onChange:()=>void}) {
  const [source,setSource]=useState<'manual'|'calendar'|'previous'>('manual'),[amount,setAmount]=useState('');
  const cents=source==='manual'?yuanToCents(amount):source==='calendar'?row.calendarCents:row.previousCents;
  const [confirmed,setConfirmed]=useState(false);
  const command=useC09Command(view,()=>{setConfirmed(false);onDirty(false);onChange();});
  return <form className="c09-op-card" onChange={()=>onDirty(true)} onSubmit={e=>{e.preventDefault();
    if(cents!==null&&confirmed)void command.submit(reservationPath(row.reservationId)+'/night-price','night.price_lock',{stayDate:row.stayDate,cents});
  }}>
    <h4>{row.roomNo} 房 · {row.stayDate}</h4>
    <Pair label="当日门市价" value={yuan(row.calendarCents)} /><Pair label="上一晚冻结价" value={yuan(row.previousCents)} />
    <label>补锁参考<select aria-label="补锁参考" value={source} onChange={e=>{setConfirmed(false);setSource(e.target.value as typeof source);}}>
      <option value="manual">手填价格</option><option value="calendar" disabled={row.calendarCents===null}>当日门市价</option>
      <option value="previous" disabled={row.previousCents===null}>上一晚冻结价</option>
    </select></label>
    {source==='manual'&&<Amount label="补锁价格（元）" value={amount} set={v=>{setConfirmed(false);setAmount(v);}} />}
    <label className="c09-op-check"><input type="checkbox" checked={confirmed} onChange={e=>setConfirmed(e.target.checked)} /> 确认仅补锁本营业日 {yuan(cents)}</label>
    <button type="submit" disabled={cents===null||!confirmed||command.busy||!!command.pending}>确认补锁</button><p role="status">{command.message}</p>
  </form>;
}
function Audit({view,b04,b07,businessDay,boardVersion,onDirty,onChange}:OperationsProps) {
  const [version,setVersion]=useState(0),[confirmation,setConfirmation]=useState<string|null>(null);
  const preview=useC09Read<AuditPreview>(view,'/night-audit/preview',version);
  const snapshot=preview.data&&preview.data.businessDay>=businessDay?preview.data:null;
  const stamp=snapshot?JSON.stringify([snapshot.businessDay,snapshot.previewVersion]):null;
  const checked=stamp!==null&&confirmation===stamp;
  const lastStamp=useRef<string|null>(null);
  const staleRequest=useRef('');
  useEffect(()=>{
    if (preview.data && preview.data.businessDay < businessDay) {
      const stale=JSON.stringify([businessDay,preview.data.businessDay,preview.data.previewVersion]);
      if (staleRequest.current!==stale) { staleRequest.current=stale;setVersion(n=>n+1); }
    }
    if (stamp!==null&&lastStamp.current!==stamp) {
      if (lastStamp.current!==null) { setConfirmation(null);onDirty(false); }
      lastStamp.current=stamp;
    }
  },[businessDay,preview.data,stamp,onDirty]);
  const refresh=()=>{setConfirmation(null);onDirty(false);setVersion(n=>n+1);};
  // The command already invalidates the authoritative reads. A later board
  // refresh that catches up to that same date must not discard this snapshot.
  const afterCommit=()=>{setConfirmation(null);onDirty(false);onChange();};
  const command=useC09Command(view,afterCommit);
  return <section data-testid="c09-audit" className="c09-op-card">
    <h3>夜审预览</h3><Load results={[preview]} />
    <button type="button" onClick={refresh}>刷新夜审预览</button>
    {preview.data&&!snapshot&&<p role="status">等待当前营业日的夜审预览，暂不能日结。</p>}
    {b04&&<B04DailyMisc key={businessDay} view={view} day={businessDay} version={boardVersion}/>}
    {snapshot && <Pair label="营业日" value={snapshot.businessDay} />}
    {snapshot?.hourlyPostedCents!==undefined&&<Pair label={'已结钟点房应收（'+(snapshot.hourlyPostedCount??0)+' 单）'} value={yuan(snapshot.hourlyPostedCents)}/>}
    {!!snapshot?.unsettledHourly?.length&&<div className="c09-op-notice" role="alert"><b>有未结钟点房，暂不能日结。</b>
      <ul>{snapshot.unsettledHourly.map(r=><li key={r.reservationId}>{r.roomNo??'订单尾号 '+r.reservationId.slice(-8)} {r.endAt?' · 预计退房 '+hotelMinute(r.endAt):''} · 请从原单结账或核对转全天。</li>)}</ul></div>}
    {!!snapshot?.missingPrices.length && <><p className="c09-op-notice" role="alert">有在住房缺当日冻结价，暂不能日结。补锁不是批准续住，后单与维修冲突仍会拦截。</p>
      {snapshot.missingPrices.map(row=><LockPrice key={stamp+':'+row.reservationId+':'+row.stayDate} row={row} view={view} onDirty={onDirty}
        onChange={afterCommit} />)}</>}
    {snapshot?.ready && <form className="c09-op-card" onSubmit={e=>{e.preventDefault();if(checked&&snapshot.ready)
      void command.submit('/night-audit/run','day.audit',{businessDay:snapshot.businessDay,previewVersion:snapshot.previewVersion});}}>
      <Pair label="应挂房晚" value={snapshot.count} /><Pair label="待挂房费" value={yuan(snapshot.postedCents)} />
      <label className="c09-op-check"><input type="checkbox" checked={checked} onChange={e=>{setConfirmation(e.target.checked?stamp:null);onDirty(e.target.checked);}} /> 确认核对当日账目并日结</label>
      <button type="submit" disabled={!checked||command.busy||!!command.pending}>确认执行夜审</button>
    </form>}
    {b07&&snapshot?.ready&&<B07Request key={stamp} view={view} input={{kind:'night-audit'}} onChange={onChange}/>}
    <p role="status">{command.message}</p>
  </section>;
}

function OriginalOrder(props: OperationsProps & {reservationId:string}) {
  const {view,reservationId,onDirty,room,onChange}=props;
  const [panel,setPanel]=useState<TaskPanel|null>(null),[reload,setReload]=useState(0);
  const [dirty,setDirty]=useState(false);
  const [miscSuccess,setMiscSuccess]=useState('');
  const markDirty=(next:boolean)=>{setDirty(next);onDirty(next);};
  const path=reservationPath(reservationId);
  const financeVersion=props.b04?JSON.stringify([reload,props.boardVersion]):reload;
  const order=useC09Read<Reservation>(view,path,props.b07?financeVersion:reload,props.b07);
  const account=useC09Read<Account>(view,path+'/account',financeVersion,props.b07);
  const nights=useC09Read<{status:'captured'|'not_captured';nights?:Night[]}>(view,path+'/nightly-prices',props.b07?financeVersion:reload,props.b07);
  const folio=useC09Read<{entries:Entry[]}>(view,path+'/folio',financeVersion,props.b07);
  const checking=!!props.b07&&[order,account,nights,folio].some(read=>read.pending||!!read.error);
  const res=order.data,acct=account.data;
  const refreshed=()=>{setReload(n=>n+1);onChange();};
  const switchPanel=(next:TaskPanel)=>{
    if (next===panel) return;
    if (dirty && !window.confirm('切换办理步骤会清空这一页尚未提交的录入。继续？')) return;
    markDirty(false);setMiscSuccess('');setPanel(next);
  };
  const hourly=props.b01&&res?.kind==='hourly';
  const b02Panel=panel!==null&&['move','reschedule','extend','cancel','no_show'].includes(panel);
  const b02Available=!!res&&(panel==='move'?['confirmed','checked_in'].includes(res.status):
    panel==='extend'?res.status==='checked_in'&&res.kind!=='hourly':res.status==='confirmed'&&(panel!=='reschedule'||res.kind!=='hourly'));
  const showLink = res && (props.linkedGroupId || res.linked_group_id || (!hourly && ['confirmed','checked_in'].includes(res.status)));
  return <section className="c09-op-stack" aria-label="原单办理" aria-busy={checking}>
    <Load results={[order,account,nights,folio]} />
    {(order.error||account.error||nights.error||folio.error) && <button type="button" onClick={()=>setReload(n=>n+1)}>重新读取原单</button>}
    <div inert={checking}>
    {res && <header className="c09-op-card"><h3>{room?.number?room.number+' 房 · ':''}原单</h3>
      <p>{hourly?hotelMinute(res.begin_at):businessDate(res.begin_at)} 至 {hourly?hotelMinute(res.end_at):businessDate(res.end_at)} · {stateTitle[res.status]??res.status}
        {' · '}{res.channel}{res.channel_order_no ? ' '+res.channel_order_no : ''}</p>
      <small>订单号 {res.id}</small>
      <div className="c09-op-inline" data-testid="c09-order-actions">
        {res.status==='confirmed' && <><button type="button" disabled={checking} onClick={()=>switchPanel('assign')}>单笔排房</button>
          <button type="button" disabled={checking} onClick={()=>switchPanel('check-in')}>原单办理入住</button></>}
        {['confirmed','checked_in'].includes(res.status) && <button type="button" disabled={checking} onClick={()=>switchPanel('folio')}>客账收退款</button>}
        {props.b04&&['checked_in','checked_out'].includes(res.status)&&<button type="button" disabled={checking} data-testid="b04-misc-open" onClick={()=>switchPanel('misc')}>{res.status==='checked_out'?'杂费明细':'手工杂费'}</button>}
        {res.status==='checked_in' && <button type="button" disabled={checking} onClick={()=>switchPanel('checkout')}>退房预览</button>}
        {props.b02&&['confirmed','checked_in'].includes(res.status)&&<button type="button" disabled={checking} data-testid="b02-move-open" onClick={()=>switchPanel('move')}>换房</button>}
        {props.b02&&res.kind!=='hourly'&&res.status==='confirmed'&&<button type="button" disabled={checking} data-testid="b02-reschedule-open" onClick={()=>switchPanel('reschedule')}>改期</button>}
        {props.b02&&res.kind!=='hourly'&&res.status==='checked_in'&&<button type="button" disabled={checking} data-testid="b02-extend-open" onClick={()=>switchPanel('extend')}>续住</button>}
        {props.b02&&res.status==='confirmed'&&<><button type="button" disabled={checking} data-testid="b02-cancel-open" onClick={()=>switchPanel('cancel')}>取消预订</button>
          <button type="button" disabled={checking} data-testid="b02-no-show-open" onClick={()=>switchPanel('no_show')}>标记未到</button></>}
        {props.b01&&['confirmed','checked_in'].includes(res.status)&&<button type="button" disabled={checking} data-testid="b01-price-adjust-open" onClick={()=>switchPanel('price-adjust')}>手工改价</button>}
        {hourly&&res.status==='checked_in'&&<button type="button" disabled={checking} data-testid="b01-convert-open" onClick={()=>switchPanel('convert')}>超时转全天</button>}
        {showLink && <button type="button" disabled={checking} onClick={()=>switchPanel('linked')}>联房办理</button>}
        {props.invoiceNotes&&canBook(view)&&<button type="button" disabled={checking} onClick={()=>switchPanel('invoice')}>开票记录</button>}
        <button type="button" disabled={checking} onClick={()=>switchPanel('receipt')}>打印与凭证</button>
      </div>
    </header>}

    {props.b02&&b02Panel&&!b02Available&&<p role="status">原单状态已变化，当前步骤不可办理，请重新核对。</p>}
    {props.b02&&res&&b02Panel&&b02Available&&panel&&
      <B02OrderAction key={res.id+':'+panel} view={view} res={res} rooms={props.rooms??[]} businessDay={props.businessDay} boardVersion={props.boardVersion}
        action={panel as B02Action} onDirty={markDirty} onChange={refreshed}/>}
    {props.b02&&res?.kind==='hourly'&&['confirmed','checked_in'].includes(res.status)&&!panel&&<p>钟点单不办理跨天改期；超时请核对转全天或退房重开。</p>}
    {props.b02&&res&&['cancelled','no_show'].includes(res.status)&&<p role="status">本单已终结，原占用已释放，不可再次入住或修改。</p>}
    {panel==='misc'&&miscSuccess&&<p role="status" data-testid="b04-success">{miscSuccess}</p>}
    {props.b04&&res&&['checked_in','checked_out'].includes(res.status)&&panel==='misc'&&
      <B04MiscCharges key={[view.selectionVersion,res.id,props.businessDay].join(':')} view={view} day={props.businessDay} orderId={res.id}
        version={props.boardVersion} writable={res.status==='checked_in'} onDirty={v=>{if(v)setMiscSuccess('');markDirty(v);}}
        onSuccess={msg=>{setMiscSuccess(msg);markDirty(false);refreshed();}}/>}
    {acct && !panel && <section className="c09-op-card"><h3>冻结价与客账</h3>
      {acct.legacyHourly&&<p role="alert">旧钟点单没有冻结价格，请核对原始凭证。</p>}
      {props.b01&&!acct.legacyHourly&&<Pair label={props.b04?'合同房费（含有效改价，不含杂费）':hourly?'本单钟点应收':'本单应收（含有效改价）'} value={yuan(acct.plannedCents)}/>}
      {nights.data?.nights?.map(n=><Pair key={n.date} label={n.date+' 冻结房价'} value={yuan(n.cents)} />)}
      <Pair label="客账已发生应收" value={yuan(acct.chargedCents)} />
      {props.b04&&<Pair label="其中：手工杂费净额" value={yuan(acct.miscNetCents)}/>}
      <Pair label="外部实收净额" value={yuan(acct.externalCents)} />
      <Pair label="已收房款" value={yuan(acct.roomPaymentCents)} /><Pair label="预订定金在押" value={yuan(acct.bookingDepositHeldCents)} />
      <Pair label="入住押金在押" value={yuan(acct.stayDepositHeldCents)} /><Pair label="已抵扣押金" value={yuan(acct.depositAppliedCents)} />
      {acct.settlementClosed&&<Pair label="原退房结算" value="已结清"/>}
      {acct.settlementClosed?<Pair label="退房后新增待退款（未支付）" value={yuan(acct.pendingRefundCents)}/>:<Pair label="已记账待补 / 待退" value={yuan(Math.max(0,acct.postedBalanceCents))+' / '+yuan(Math.max(0,-acct.postedBalanceCents))} />}
      {acct.depositWaived&&<p>本单已确认免押。</p>}
      {acct.status==='checked_out'&&<p>已退房，原实收保留，不要重复结账。</p>}
    </section>}
    {res?.status==='checked_out'&&panel&&panel!=='receipt'&&panel!=='invoice'&&panel!=='misc'&&<p className="c09-op-notice" role="status">本单已退房。无需重复结账；原实收可在凭证中核对。</p>}
    {res?.status==='checked_in'&&panel==='check-in'&&<p className="c09-op-notice" role="status">已入住，请勿重复收取押金或房款。</p>}
    {props.b01&&res&&['confirmed','checked_in'].includes(res.status)&&panel==='price-adjust'&&<B01PriceAdjustment b07={props.b07} view={view} path={path} onDirty={markDirty} onChange={refreshed}/>}
    {hourly&&res?.status==='checked_in'&&panel==='convert'&&<B01Convert view={view} path={path} threshold={props.hourlyThreshold} onDirty={markDirty} onChange={()=>{setPanel(null);refreshed();}}/>}
    {res?.status==='confirmed'&&panel==='assign'&&<Assign view={view} res={res} room={room} rooms={props.rooms??[]} onDirty={markDirty} onChange={refreshed} />}
    {res?.status==='confirmed'&&panel==='check-in'&&acct&&(hourly||nights.data)&&<CheckIn view={view} b01={props.b01} paymentMethodsV2={props.paymentMethodsV2} res={res} booked={props.businessDay} account={acct}
      nights={nights.data?.nights??[]} canCheckInRoom={props.canCheckInRoom} onDirty={markDirty} onChange={refreshed} />}
    {res&&['confirmed','checked_in'].includes(res.status)&&panel==='folio'&&folio.data&&acct&&
      <Folio key={res.status} view={view} paymentMethodsV2={props.paymentMethodsV2} res={res} entries={folio.data.entries} onDirty={markDirty} onChange={refreshed} />}
    {res?.status==='checked_in'&&panel==='checkout'&&folio.data&&acct&&<C09Checkout view={view} hourly={hourly} ids={[res.id]} entries={{[res.id]:folio.data.entries}}
      sourceReady={!checking} basis={props.b07?JSON.stringify([props.businessDay,res.revision,acct,folio.data.entries]):undefined}
      roomLabels={{[res.id]:room?.number??res.id.slice(0,8)}} onDirty={markDirty} onChange={refreshed} />}
    {res&&showLink&&panel==='linked'&&<C09Linked view={view} paymentMethodsV2={props.paymentMethodsV2} orderId={res.id} groupId={props.linkedGroupId??res.linked_group_id??null}
      rooms={props.rooms??[]} quoteDay={props.b07?props.businessDay:undefined} boardVersion={props.b01?props.boardVersion:undefined} reservationOptions={props.reservationOptions??[]} onDirty={markDirty} onChange={refreshed} />}
    {res&&panel==='receipt'&&acct&&folio.data&&<ReceiptPaper><h3>客账流水凭证</h3>
      <p>{view.selected?.display_name} · {props.businessDay} · {room?.number??''} 房</p><p>订单号 {res.id}</p>
      <Pair label="外部实收净额" value={yuan(acct.externalCents)} /><Pair label="押金抵扣（不计实收）" value={yuan(acct.depositAppliedCents)} />
      {props.b04&&<><Pair label="客账已发生应收" value={yuan(acct.chargedCents)} /><Pair label="其中：手工杂费净额（非收款）" value={yuan(acct.miscNetCents)} /></>}
      {acct.settlementClosed&&<Pair label="原退房已结清 · 后续新增待退款（未支付）" value={yuan(acct.pendingRefundCents)}/>}
      {folio.data.entries.map(e=><Pair key={e.id} label={categories[e.category]+' · '+(e.method?methods[e.method]:'内部结转')} value={yuan(e.cents)} />)}
    </ReceiptPaper>}
    </div>
    {/* The invoice editor independently checks this original order. Keep its local
        draft outside the inert transaction controls; pass the same commit gate. */}
    {res&&props.invoiceNotes&&canBook(view)&&panel==='invoice'&&<div inert={!!(order.error||account.error||nights.error||folio.error)}><OrderInvoice key={[view.selected?.property_id,view.selectionVersion,view.selected?.roles[0],res.id].join(':')} view={view} id={res.id} refreshEpoch={props.invoiceRefresh} originalChecking={checking} originalReadError={!!(order.error||account.error||nights.error||folio.error)} onDirty={markDirty}/></div>}
  </section>;
}

export function C09Operations(props:OperationsProps) {
  if (props.mode==='audit') return canAudit(props.view) ? <Audit {...props}/> : <p>当前岗位未获夜审权限。</p>;
  if (!canBook(props.view)) return <p>当前岗位不办理预订及客账。</p>;
  if (!props.businessDay) return <p>营业日未确认，不能提交业务。</p>;
  return props.reservationId ? <OriginalOrder {...props} reservationId={props.reservationId} /> : <Book {...props} />;
}
