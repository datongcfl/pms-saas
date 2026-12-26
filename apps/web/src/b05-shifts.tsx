import React, { useEffect, useRef, useState } from 'react';
import { type IdentityView } from './identity-client.js';
import { c09CommitEvent, c09OperationStorageKey, c09ScopeKey, c09Request, methods, operationMessage, useC09Command, yuan, yuanToCents } from './c09-finance.js';
import { Load, Pair, useC09Read } from './c09-operations.js';
import { hotelMinute } from './b01-time.js';
import { downloadShiftCsv } from './b08-client.js';

type StaffOption={userId:string;label:string};
type MethodTotals={method:string;receivedCents:number;refundedCents:number;netCents:number;count:number};
type Summary=Omit<MethodTotals,'method'>&{cashNetCents:number;byMethod:MethodTotals[]};
type Preview={
  state:'unopened'|'sealed'|'open';shiftId:string|null;ownerId:string|null;canOperate:boolean;pendingSummary:Summary|null;
  businessDay:string;pendingCount?:number;takeoverRequired?:boolean;version:string|null;openingCashCents:number|null;successors:StaffOption[];
  summary:Summary|null;unattributedPrior:boolean;
};
type Closed={shiftId:string;ownerId:string;actorId:string;takeoverReason:'owner_ineligible'|null;successorId:string|null;closedAt:string;businessDay:string;
  openingCashCents:number;expectedCashCents:number;countedCashCents:number;varianceCents:number;netCents:number;cashNetCents:number;kind:'handover'|'seal';summary?:Summary|null};
type History={items:Closed[];nextCursor:string|null};
type Props={view:IdentityView;day:string;onDirty:(next:boolean)=>void;onChange:()=>void};
const reasonLabels={count_short:'实点短款，已复点',count_over:'实点长款，已复点',other:'其他差异，已复点'};
const integer=(n:unknown):n is number=>typeof n==='number'&&Number.isSafeInteger(n);
const validSummary=(s:Summary|null):s is Summary=>!!s&&[s.count,s.receivedCents,s.refundedCents,s.netCents,s.cashNetCents].every(integer)
  &&Array.isArray(s.byMethod)&&s.byMethod.every(m=>m&&typeof m.method==='string'&&[m.count,m.receivedCents,m.refundedCents,m.netCents].every(integer));
const validPreview=(v:Preview,day:string)=>v&&['unopened','sealed','open'].includes(v.state)&&v.businessDay===day
  &&typeof v.canOperate==='boolean'&&Array.isArray(v.successors)&&v.successors.every(e=>e&&typeof e.userId==='string'&&typeof e.label==='string')
  &&(!v.canOperate||(typeof v.version==='string'&&v.version.length>0))
  &&(!v.canOperate||(v.state==='open'?(validSummary(v.summary)&&integer(v.openingCashCents)):
    validSummary(v.pendingSummary)&&v.pendingSummary.count===v.pendingCount));
function difference(a:number,b:number):number|null {
  const n=Number(BigInt(a)-BigInt(b));return integer(n)?n:null;
}
function expectedCash(base:number,net:number):number|null {
  const n=Number(BigInt(base)+BigInt(net));return integer(n)?n:null;
}
// The full stable ID is always used to select a person, even when display labels coincide.
function staffOption(s:StaffOption,all:StaffOption[]) {
  const candidates=all.filter(x=>x.label===s.label&&x.userId!==s.userId);
  let n=6;while(n<s.userId.length&&candidates.some(x=>x.userId.slice(0,n)===s.userId.slice(0,n)))n++;
  return s.label+' · '+s.userId.slice(0,n);
}

function ChannelSummary({sum,gap=false}:{sum:Summary;gap?:boolean}) {
  return <section className={gap?'b05-gap-block':'c09-op-card'} data-testid={gap?'b05-gap-summary':undefined} aria-label={gap?'开班待归集流水':'本班实收核对'}>
    <h3>{gap?'开班时归入的空档流水':'本班实收'}</h3>
    <div className="b05-metrics">
      <Pair label="实际收入" value={yuan(sum.receivedCents)}/><Pair label="实际退款" value={yuan(sum.refundedCents)}/>
      <Pair label="净实收" value={yuan(sum.netCents)}/>
    </div>
    {gap&&<div data-testid="b05-gap-cash"><Pair label="其中：待归入现金净额" value={yuan(sum.cashNetCents)}/></div>}
    <small>只算实际对外收退。消费应收、押金内部抵扣和待退款不计实收。</small>
    {sum.byMethod.length>0?<ul className="b05-channels">{sum.byMethod.map(m=><li key={m.method}>
      <Pair label={methods[m.method as keyof typeof methods]??m.method} value={yuan(m.netCents)}/>
      <small>收 {yuan(m.receivedCents)} · 退 {yuan(m.refundedCents)} · {m.count} 笔</small></li>)}</ul>:<p>{gap?'没有待归入的实际收退款。':'暂无本班收退款。'}</p>}
  </section>;
}

function ClosedHistory({view,role,refresh}:{view:IdentityView;role:string;refresh:number}){
  const [expanded,setExpanded]=useState(false),[cursor,setCursor]=useState<string|null>(null);
  const path='/shifts/history?role='+encodeURIComponent(role)+(cursor?'&cursor='+encodeURIComponent(cursor):'');
  const read=useC09Read<History>(view,expanded?path:null,refresh);
  const all=role==='admin'||role==='manager';
  const rows=read.data?.items;
  return <section className="c09-op-card" data-testid="b05-history">
    <button className="b05-disclose" type="button" aria-expanded={expanded} onClick={()=>{setCursor(null);setExpanded(b=>!b);}}>
      {all?'本店交班记录':'本人交班记录'}{expanded?' ▴':' ▾'}</button>
    {expanded&&<>
      <small>{all?'仅当前授权门店。':'只显示本人交出或接收的班次。'}</small>
      <Load results={[read]}/>
      {read.data&&!Array.isArray(rows)&&<p role="alert">记录格式未确认，请重新查询。</p>}
      {Array.isArray(rows)&&(rows.length===0?<p>暂无交班记录。</p>:<ul className="b05-history">{rows.map(r=><li key={r.shiftId}>
        <strong>{hotelMinute(r.closedAt)} · {r.kind==='seal'?'封班':'交班'}</strong>
        <span>营业日 {r.businessDay} · {r.ownerId===view.id?'本人交出':r.successorId===view.id?'本人接班':'本店班次'}</span>
        <small>原当班员工编号 {r.ownerId}</small>
        {r.actorId&&r.actorId!==r.ownerId&&<small>实际办理员工编号 {r.actorId} · 原当班人已失去资格</small>}{r.successorId&&<small>接班员工编号 {r.successorId}</small>}
        <Pair label="班次净实收" value={yuan(r.netCents)}/><Pair label="应有现金 / 实点" value={yuan(r.expectedCashCents)+' / '+yuan(r.countedCashCents)}/>
        <Pair label="长短款（实点 − 应有）" value={yuan(r.varianceCents)}/>
        {validSummary(r.summary??null)&&<ChannelSummary sum={r.summary!}/>}
        <ShiftDetailPanel view={view} role={role} shiftId={r.shiftId}/>
      </li>)}</ul>)}
      <div className="c09-op-inline">{cursor&&<button type="button" onClick={()=>setCursor(null)}>回到第一页</button>}
        {read.data?.nextCursor&&<button data-testid="b05-history-next" type="button" onClick={()=>setCursor(read.data!.nextCursor)}>下一页</button>}</div>
    </>}
  </section>;
}

type ShiftDetailLine={folioId:string;reservationId:string;roomId:string;category:string;method:string|null;cents:number;createdAt:string};
type ShiftDetailData={shiftId:string;businessDay:string;closedAt:string;ownerId:string;actorId:string;successorId:string|null;lines:ShiftDetailLine[]};
function ShiftDetailPanel({view,role,shiftId}:{view:IdentityView;role:string;shiftId:string}){
  const [open,setOpen]=useState(false),[data,setData]=useState<ShiftDetailData|null>(null),[loading,setLoading]=useState(false),[error,setError]=useState('');
  const [downloading,setDownloading]=useState(false),[downloadError,setDownloadError]=useState('');
  useEffect(()=>{
    setData(null); setDownloadError('');
    if(!open)return;
    const controller=new AbortController();setLoading(true);setError('');
    void c09Request<ShiftDetailData>(view,'/shifts/'+encodeURIComponent(shiftId)+'?role='+encodeURIComponent(role),{signal:controller.signal})
      .then(setData).catch(e=>{if(!controller.signal.aborted)setError(operationMessage(e));}).finally(()=>{if(!controller.signal.aborted)setLoading(false);});
    return()=>controller.abort();
  },[open,shiftId,role,view.selectionVersion,view.selected?.property_id]);
  if(!open)return <button type="button" data-testid={'b05-detail-open-'+shiftId} onClick={()=>setOpen(true)}>查看班次明细</button>;
  async function exportCsv(){
    if(downloading)return; setDownloading(true); setDownloadError('');
    try{await downloadShiftCsv(view,role,shiftId);}catch(e){setDownloadError(operationMessage(e));}finally{setDownloading(false);}
  }
  return <div className="c09-op-card" data-testid="b05-shift-detail">
    <div className="c09-row"><b>本班逐笔归集明细</b><button type="button" onClick={()=>setOpen(false)}>收起明细</button></div>
    {loading&&!data&&<p role="status">正在读取班次明细…</p>}
    {error&&<p role="alert">{error} <button type="button" onClick={()=>setOpen(false)}>关闭</button></p>}
    {data&&<>
      <p><small>营业日 {data.businessDay} · 原当班员工编号 {data.ownerId}</small></p>
      {data.lines.length===0?<p>本班没有归集的对外收退明细。</p>:<div className="c09-table-scroll" tabIndex={0} aria-label="本班逐笔归集明细">
        <table><thead><tr>{['发生时间','类别','支付方式','金额','订单ID','房间ID'].map(x=><th key={x} scope="col">{x}</th>)}</tr></thead>
          <tbody>{data.lines.map(line=><tr key={line.folioId}><th scope="row">{hotelMinute(line.createdAt)}</th><td>{line.category}</td><td>{line.method===null?'内部结转':methods[line.method as keyof typeof methods]??line.method}</td>
            <td>{yuan(line.cents)}</td><td>{line.reservationId}</td><td>{line.roomId}</td></tr>)}</tbody></table></div>}
      <p><button type="button" disabled={downloading} data-testid="b05-shift-export" onClick={()=>void exportCsv()}>{downloading?'正在导出…':'下载本班明细（CSV）'}</button></p>
      {downloadError&&<p role="alert" data-testid="b05-shift-export-error">{downloadError}</p>}
    </>}
  </div>;
}

export function B05Shifts({view,day,onDirty,onChange}:Props) {
  const role=view.selected?.roles[0]??'';
  const [revision,setRevision]=useState(0),[counted,setCounted]=useState(''),[opening,setOpening]=useState('');
  const [successor,setSuccessor]=useState(''),[nextFloat,setNextFloat]=useState(''),[reason,setReason]=useState('');
  const [confirmed,setConfirmed]=useState(''),[passwordPresent,hasPassword]=useState(false);
  const password=useRef<HTMLInputElement>(null);
  const [notice,setNotice]=useState(''),[handoffAuthority,setHandoffAuthority]=useState(false);
  const scope=[view.id,view.selected?.tenant_id,view.selected?.property_id,view.selectionVersion,role,day].join(':');
  const liveScope=useRef(scope);liveScope.current=scope;
  useEffect(()=>()=>{liveScope.current='';},[]);
  const path='/shifts/preview?role='+encodeURIComponent(role);
  // Only explicit refresh replaces the shift snapshot. A changing ledger must not silently
  // substitute a new version into a cash count or a handover that someone already checked.
  const [read,setRead]=useState<{key:string;data:Preview|null;error:string}>({key:'',data:null,error:''});
  const key=scope+':'+revision;
  useEffect(()=>{
    const c=new AbortController();
    void c09Request<Preview>(view,path,{signal:AbortSignal.any([c.signal,AbortSignal.timeout(10000)])}).then(v=>{
      if(c.signal.aborted)return;
      setRead(validPreview(v,day)?{key,data:v,error:''}:{key,data:null,error:'返回的班次或营业日不完整，请刷新门店并重新核对。'});
    }).catch(e=>{if(!c.signal.aborted)setRead({key,data:null,error:operationMessage(e)});});
    return()=>c.abort();
  },[key,path]);
  const p=read.key===key?read.data:null;
  function clearPassword(){if(password.current)password.current.value='';hasPassword(false);}
  function reset(){clearPassword();setHandoffAuthority(false);setConfirmed('');setReason('');setCounted('');setOpening('');setNextFloat('');setSuccessor('');onDirty(false);}
  function reload(){reset();setNotice('');setRevision(r=>r+1);}
  const command=useC09Command(view,()=>{reset();setRevision(r=>r+1);onChange();});
  // Recovery is performed by the workbench-wide original-operation lookup. Its
  // receipt must also refresh this drawer, even when the normal submit callback
  // never ran. Do not replace a reviewed cash sheet on unrelated ledger writes.
  useEffect(()=>{
    const pendingKey=c09OperationStorageKey(view);
    function shiftOnly(raw:string|null){
      if(!raw)return false;
      try{return ['shift.open','shift.seal','shift.handover'].includes(JSON.parse(raw)?.command);}catch{return false;}
    }
    function changed(){reset();setRevision(r=>r+1);}
    const receipt=(e:Event)=>{
      if((e as CustomEvent<string>).detail!==c09ScopeKey(view))return;
      try{if(shiftOnly(localStorage.getItem(pendingKey)))changed();}
      catch{/* A disabled storage area prevents new submissions via useC09Command. */}
    };
    const otherTab=(e:StorageEvent)=>{if(e.key===pendingKey&&e.newValue===null&&shiftOnly(e.oldValue))changed();};
    addEventListener(c09CommitEvent,receipt);addEventListener('storage',otherTab);
    return ()=>{removeEventListener(c09CommitEvent,receipt);removeEventListener('storage',otherTab);};
  },[scope]);
  const blocked=command.busy||!!command.pending||command.storageUnavailable||!navigator.onLine;
  function edit(){setConfirmed('');onDirty(true);setNotice('');}
  const expected=integer(p?.openingCashCents)&&p?.summary&&integer(p.summary.cashNetCents)?expectedCash(p.openingCashCents,p.summary.cashNetCents):null;
  const actual=yuanToCents(counted),base=yuanToCents(opening),next=yuanToCents(nextFloat);
  const delta=expected!==null&&actual!==null?difference(actual,expected):null;
  const takeover=p?.state==='open'&&p.canOperate&&p.takeoverRequired===true&&p.ownerId!==view.id&&(role==='admin'||role==='manager');
  const owned=p?.state==='open'&&p.canOperate&&(p.ownerId===view.id||takeover);
  const mode=p?.successors.length?'handover':'seal';
  const chosen=p?.successors.find(s=>s.userId===successor);
  const confirmKey=JSON.stringify([scope,p?.version,counted,reason,mode,successor,nextFloat]);
  const allowed=!!p&&!blocked&&owned&&delta!==null&&(delta===0||!!reason)&&confirmed===confirmKey
    &&(!takeover||handoffAuthority)&&(mode==='seal'||(!!chosen&&next!==null&&passwordPresent));
  async function sendClose(e:React.FormEvent) {
    e.preventDefault();if(!allowed||!p||!p.version)return;
    const common={role,version:p.version,countedCashCents:actual,...(takeover?{takeoverConfirmed:true}:{}),...(delta!==0?{discrepancyReason:reason}:{})};
    const body=mode==='seal'?{...common,closeReason:'no_successor'}:
      {...common,successorId:chosen!.userId,successorPassword:password.current?.value,nextOpeningCashCents:next};
    clearPassword();setConfirmed('');
    const ok=await command.submit('/shifts/'+mode,mode==='seal'?'shift.seal':'shift.handover',body);
    if(ok&&liveScope.current===scope)setNotice(mode==='seal'?'本班已封存。空档中实际收退只归下一班一次。':'交接成功，接班人的新班已开始。');
  }
  return <section className="c09-op-stack" data-testid="b05-shift" aria-label="门店交接班">
    <div className="c09-op-inline"><button type="button" data-testid="b05-refresh" disabled={blocked} onClick={reload}>重新核对</button>
      {p&&<small>{p.state==='open'?(takeover?'原当班人失去资格，待接管':owned?'本人当班':'他人当班'):p.state==='sealed'?'已封班 · 等待开新班':'尚未开班'}</small>}</div>
    <Load results={[{pending:read.key!==key,error:read.key===key?read.error:''}]}/>
    {notice&&<p role="status">{notice}</p>}
    {p?.unattributedPrior&&<p className="c09-op-notice">启用交班前的历史流水不归入个人班次。</p>}
    {p&&p.state!=='open'&&p.canOperate&&<form className="c09-op-card" onSubmit={async e=>{
      e.preventDefault();if(blocked||base===null||!p.version||!p.pendingSummary||expectedCash(base,p.pendingSummary.cashNetCents)===null)return;
      if(await command.submit('/shifts/open','shift.open',{role,version:p.version,openingCashCents:base})&&liveScope.current===scope)setNotice('本人的新班已开始。');
    }}>
      <h3>本人开新班</h3>{integer(p.pendingCount)&&<Pair label="待归入新班的收退款流水" value={p.pendingCount+' 笔'}/>}
      {p.state==='sealed'&&<p>封班空档的实际收退款将归入新班，不计入已封班记录。</p>}
      {p.pendingSummary&&<ChannelSummary sum={p.pendingSummary} gap/>}
      <p id="b05-opening-help">备用金只填另行交入的钱，不填钱箱实点总额，也不含上列空档收退款。空档现金会自动计入一次。</p>
      <label>本班期初备用金（元）<input aria-describedby="b05-opening-help" data-testid="b05-opening-cash" inputMode="decimal" autoComplete="off" value={opening}
        placeholder="按实际交入金额填写，可为 0" onChange={e=>{edit();setOpening(e.target.value);}}/></label>
      <div data-testid="b05-opening-expected"><Pair label="开班预计应有现金（备用金＋待归入现金净额）" value={base!==null&&p.pendingSummary?yuan(expectedCash(base,p.pendingSummary.cashNetCents)):'待填写备用金'}/></div>
      <button type="submit" data-testid="b05-open-submit" disabled={blocked||base===null||!p.pendingSummary||expectedCash(base,p.pendingSummary.cashNetCents)===null}>确认本人开班</button>
    </form>}
    {owned&&p?.summary&&<>
      <ChannelSummary sum={p.summary}/>
      <form className="c09-op-card" onSubmit={sendClose} autoComplete="off">
        {takeover&&<div className="c09-op-notice" data-testid="b05-takeover"><strong>原当班人已失去本店交接资格</strong>
          <p>原当班员工编号 <code>{p.ownerId}</code></p><p>实际办理员工编号 <code>{view.id}</code></p>
          <label className="c09-op-check"><input type="checkbox" data-testid="b05-takeover-confirm" checked={handoffAuthority} onChange={e=>{edit();setHandoffAuthority(e.target.checked);}}/>
            确认以本人身份代办收口，保留原当班人记录</label></div>}
        <h3>点清现金</h3><Pair label="期初备用金" value={yuan(p.openingCashCents)}/><Pair label="本班现金净实收" value={yuan(p.summary.cashNetCents)}/>
        <Pair label="应有现金" value={yuan(expected)}/>
        <label>实际点钞金额（元）<input data-testid="b05-counted" inputMode="decimal" value={counted} placeholder="按钱箱实点填写"
          onChange={e=>{edit();setCounted(e.target.value);setReason('');}}/></label>
        {delta!==null&&<Pair label={delta===0?'现金相符':delta>0?'现金长款':'现金短款'} value={yuan(delta)}/>}
        {delta!==null&&delta!==0&&<label>差异说明<select required data-testid="b05-reason" value={reason} onChange={e=>{edit();setReason(e.target.value);}}>
          <option value="">请选择已核实的原因</option><option value={delta>0?'count_over':'count_short'}>{reasonLabels[delta>0?'count_over':'count_short']}</option>
          <option value="other">{reasonLabels.other}</option></select></label>}
        {mode==='handover'?<>
          <h3>交给下一位员工</h3>
          <label>接班人<select data-testid="b05-successor" value={successor} onChange={e=>{edit();setSuccessor(e.target.value);clearPassword();}}>
            <option value="">选择本店接班人</option>{p.successors.map(s=><option value={s.userId} key={s.userId}>{staffOption(s,p.successors)}</option>)}</select></label>
          <label>下一班期初备用金（元）<input inputMode="decimal" data-testid="b05-next-opening" value={nextFloat} placeholder="按实际交付填写，可为 0"
            onChange={e=>{edit();setNextFloat(e.target.value);}}/></label>
          <label>接班人本人确认<input type="password" data-testid="b05-password" ref={password} autoComplete="off" disabled={!chosen}
            placeholder="请接班员工本人输入登录密码" onChange={e=>{edit();hasPassword(e.target.value.length>0);}}/></label>
        </>:<><h3>无人接班，封存本班</h3><p>本店没有其他可选接班人员。封班不停止收退款，空档流水由下一班归集。</p></>}
        <label className="c09-op-check"><input type="checkbox" data-testid="b05-confirm-reviewed" checked={confirmed===confirmKey} onChange={e=>{onDirty(true);setConfirmed(e.target.checked?confirmKey:'');}}/>
          已核对 {view.selected?.display_name} · {day} 的实收、实点现金与{mode==='seal'?'封班原因':'接班信息'}</label>
        <button type="submit" data-testid={'b05-'+mode} disabled={!allowed}>{mode==='seal'?'确认封班':'确认交班'}</button>
      </form>
    </>}
    {p?.state==='open'&&!owned&&<p className="c09-op-card">本店已有当班人。不能代交班、代点现金。</p>}
    {command.message&&<p role="status" className="c09-op-notice">{command.message}</p>}
    <ClosedHistory view={view} role={role} refresh={revision}/>
  </section>;
}
