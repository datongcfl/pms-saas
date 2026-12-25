import React,{useEffect,useRef,useState} from 'react';
import {B08ExportsPanel} from './b08-exports.js';
import type {IdentityView} from './identity-client.js';
import {useC09Read} from './c09-operations.js';
import {useC09Command} from './c09-finance.js';
import {yuan,yuanToCents} from './c09-math.js';
import {matchesScope,useCheckReportScope,type BoundReport} from './b06-validation.js';
import {isoDay} from './b06-dates.js';

const channelCode=/^[A-Z0-9][A-Z0-9_-]{0,31}$/;
const reference=(v:string)=>!!v.trim()&&v.length<=128&&!/[\x00-\x1f\x7f]/.test(v);
const statusLabels={date_mismatch:'离店日期不一致 · 待核对',platform_only:'平台有单，本店无原单',expected_unknown:'预计回款未登记',unsettled:'未见平台回款',matched:'金额一致',short:'少回款',over:'多回款'};
type Status=keyof typeof statusLabels;
type Line={actualRef:string;actualCents:number;settledDay:string;departureDay:string};
type Row={reservationId:string|null;channel:string;channelOrderNo:string;departureDay:string;saleCents:number|null;commissionCents:number|null;
  subsidyCents:number|null;expectedSettlementCents:number|null;expectedDay:string|null;actualSettlementCents:number|null;differenceCents:number|null;status:Status;lineCount:number;linesTruncated:boolean;lines:Line[]};
type Page=BoundReport&{from:string;to:string;channel:string|null;cursor:string|null;items:Row[];nextCursor:string|null};
type Props={view:IdentityView;role:'admin'|'manager';from:string;to:string;revision:number;onDirty:(x:boolean)=>void;onScopeChanged:()=>void};
type Edit={kind:'actual'|'expected';row:Row|null};
const amountKeys=['saleCents','commissionCents','subsidyCents','expectedSettlementCents','actualSettlementCents','differenceCents'] as const;
function validPage(v:Page,from:string,to:string,channel:string,cursor:string,view:IdentityView,role:Props['role']){
  if(!matchesScope(v,view,role)||v.from!==from||v.to!==to||v.channel!==(channel||null)||v.cursor!==(cursor||null)||!Array.isArray(v.items)||
    v.items.length>50||!(v.nextCursor===null||typeof v.nextCursor==='string'&&v.nextCursor.length>0&&v.nextCursor!==v.cursor))return false;
  const seen=new Set<string>();
  return v.items.every(r=>{
    if(!r||!channelCode.test(r.channel)||channel&&r.channel!==channel||typeof r.channelOrderNo!=='string'||!reference(r.channelOrderNo)||
      !isoDay(r.departureDay)||r.status!=='date_mismatch'&&(r.departureDay<from||r.departureDay>to)||
      !(r.reservationId===null||typeof r.reservationId==='string'&&r.reservationId.length>0)||!Object.hasOwn(statusLabels,r.status)||
      !amountKeys.every(k=>r[k]===null||Number.isSafeInteger(r[k])&&(k==='differenceCents'||r[k]!>=0))||!Array.isArray(r.lines)||
      !Number.isSafeInteger(r.lineCount)||r.lineCount<0||r.lines.length!==Math.min(r.lineCount,50)||r.linesTruncated!==(r.lineCount>r.lines.length))return false;
    const id=JSON.stringify([r.channel,r.channelOrderNo]);if(seen.has(id))return false;seen.add(id);
    const expected=r.expectedSettlementCents,actual=r.actualSettlementCents;
    if(expected===null){
      if([r.saleCents,r.commissionCents,r.subsidyCents,r.expectedDay].some(x=>x!==null))return false;
    }else if(!r.reservationId||!isoDay(r.expectedDay??'')||r.saleCents===null||r.commissionCents===null||r.subsidyCents===null||
      BigInt(expected)!==BigInt(r.saleCents)-BigInt(r.commissionCents)+BigInt(r.subsidyCents))return false;
    if((r.lineCount===0)!==(actual===null)||(!r.reservationId&&actual===null))return false;
    const refs=new Set<string>();let sum=0n,wrongDate=false;
    for(const l of r.lines){
      if(!l||typeof l.actualRef!=='string'||!reference(l.actualRef)||refs.has(l.actualRef)||!Number.isSafeInteger(l.actualCents)||l.actualCents<0||
        !isoDay(l.settledDay)||!isoDay(l.departureDay))return false;
      refs.add(l.actualRef);sum+=BigInt(l.actualCents);wrongDate||=l.departureDay!==r.departureDay;
    }
    if(actual!==null&&(sum>BigInt(actual)||!r.linesTruncated&&sum!==BigInt(actual)))return false;
    if((expected===null||actual===null)?r.differenceCents!==null:
      r.differenceCents===null||BigInt(r.differenceCents)!==BigInt(actual)-BigInt(expected))return false;
    if(wrongDate||r.status==='date_mismatch')return r.status==='date_mismatch'&&(wrongDate||r.linesTruncated);
    return r.status===(r.reservationId===null?'platform_only':expected===null?'expected_unknown':actual===null?'unsettled':
      actual===expected?'matched':actual<expected?'short':'over');
  });
}
function amount(n:number|null){return n===null?'未登记':yuan(n);}

export function B06Channel({view,role,from,to,revision,onDirty,onScopeChanged}:Props){
  const [input,setInput]=useState(''),[channel,setChannel]=useState(''),[cursor,setCursor]=useState(''),[version,setVersion]=useState(0),[edit,setEdit]=useState<Edit|null>(null);
  const [notice,setNotice]=useState('');
  const query=new URLSearchParams({from,to,role,...(channel?{channel}:{}),...(cursor?{cursor}:{})});
  const rows=useC09Read<Page>(view,'/reports/channel?'+query,revision+':'+version);
  const page=rows.data&&validPage(rows.data,from,to,channel,cursor,view,role)?rows.data:null;
  useCheckReportScope(view,!rows.pending&&(!page||!!rows.error),onScopeChanged);
  function updated(){setEdit(null);setNotice('已登记渠道核账凭据，不影响客账、押金或交班实收。');setCursor('');setVersion(n=>n+1);}
  return <section aria-label="本店渠道核账" data-testid="b06-channel">
    <h3 className="b06-caption">{view.selected!.display_name} · 渠道对账</h3>
    <p>按离店日期查原单。差额为平台已登记回款减预计回款；没有资料显示未登记，不算作 0 元。</p>
    <form className="b06-filters" onSubmit={e=>{e.preventDefault();setChannel(input);setCursor('');setVersion(n=>n+1);}}>
      <label>渠道代码<input value={input} maxLength={32} placeholder="如 OTA；留空查全部" onChange={e=>setInput(e.target.value)}/></label>
      <button type="submit" disabled={!!input&&!channelCode.test(input)}>筛选渠道</button><button type="button" data-testid="b06-actual-open" disabled={!page||input!==channel} onClick={()=>{setNotice('');setEdit({kind:'actual',row:null});}}>登记平台回款</button>
    </form>
    {notice&&<p role="status">{notice}</p>}
    {input&&!channelCode.test(input)?<p role="status">渠道代码由大写字母、数字、下划线或连字符组成。</p>:input!==channel?<p role="status">渠道已更改，点击筛选渠道查看结果。</p>:rows.pending?<p role="status">正在核对渠道记录…</p>:!page?<p role="alert">本店渠道对账未能读取，请重新查询。</p>:<>
      {!page.items.length?<p>这个离店区间没有匹配的渠道记录。</p>:<div className="b06-scroll" tabIndex={0} aria-label="渠道账表，可横向滚动"><table><thead><tr>
        {['渠道 / 原单号','离店日','状态','预计回款','实际回款','差额','操作'].map(h=><th key={h} scope="col">{h}</th>)}
      </tr></thead><tbody>{page.items.map(r=><tr key={JSON.stringify([r.channel,r.channelOrderNo,r.departureDay])}><th scope="row">{r.channel}<br/>{r.channelOrderNo}</th>
        <td>{r.departureDay}</td><td>{statusLabels[r.status]}</td><td>{amount(r.expectedSettlementCents)}</td><td>{amount(r.actualSettlementCents)}</td>
        <td>{r.differenceCents===null?'未能比较':yuan(r.differenceCents)}</td><td><details><summary>核对明细</summary>
        <p>卖价 {amount(r.saleCents)} · 佣金 {amount(r.commissionCents)} · 补贴 {amount(r.subsidyCents)}<br/>预计回款日 {r.expectedDay??'未登记'}</p>
        {r.lines.map(l=><p key={l.actualRef}>凭据 {l.actualRef} · 平台离店 {l.departureDay} · 回款 {l.settledDay} · {yuan(l.actualCents)}</p>)}
        {r.linesTruncated&&<p>共有 {r.lineCount} 笔回款，展示前 {r.lines.length} 笔，合计按全部凭据计算。</p>}
        {r.reservationId&&r.expectedSettlementCents===null&&<button type="button" onClick={()=>setEdit({kind:'expected',row:r})}>登记原单预计回款</button>}
        <button type="button" onClick={()=>setEdit({kind:'actual',row:r})}>补录本单回款</button></details></td></tr>)}</tbody></table></div>}
      {(cursor||page.nextCursor)&&<p className="c09-row">{!!cursor&&<button type="button" onClick={()=>setCursor('')}>回第一页</button>}
        {page.nextCursor&&<button type="button" onClick={()=>setCursor(page.nextCursor!)}>下一页</button>}</p>}
    </>}
    <B08ExportsPanel view={view} role={role} kind="channel" from={from} to={to} scope="store" channel={channel}/>
    {edit&&<Editor edit={edit} view={view} role={role} done={updated} close={()=>setEdit(null)} onDirty={onDirty}/>}
  </section>;
}
type EditorProps={edit:Edit;view:IdentityView;role:Props['role'];done:()=>void;close:()=>void;onDirty:Props['onDirty']};
function Editor({edit:{kind,row},view,role,done,close,onDirty}:EditorProps){
  const dialog=useRef<HTMLDialogElement>(null);
  const [dirty,setDirty]=useState(false),[confirmed,setConfirmed]=useState(false);
  const [channel,setChannel]=useState(row?.channel??''),[no,setNo]=useState(row?.channelOrderNo??''),[ref,setRef]=useState('');
  const [departure,setDeparture]=useState(''),[recordDay,setRecordDay]=useState('');
  const [sale,setSale]=useState(''),[commission,setCommission]=useState(''),[subsidy,setSubsidy]=useState(''),[actual,setActual]=useState('');
  const values=[sale,commission,subsidy].map(yuanToCents);
  const expected=values.every((n):n is number=>n!==null)?BigInt(values[0]!)-BigInt(values[1]!)+BigInt(values[2]!):null;
  const validExpected=expected!==null&&expected>=0n&&expected<=BigInt(Number.MAX_SAFE_INTEGER);
  const cents=yuanToCents(actual);
  const action=useC09Command(view,done);
  const valid=isoDay(recordDay)&&(kind==='expected'?!!row?.reservationId&&validExpected:channelCode.test(channel)&&reference(no)&&reference(ref)&&isoDay(departure)&&cents!==null);
  useEffect(()=>{const d=dialog.current;d?.showModal();return()=>{if(d?.open)d.close();onDirty(false);};},[onDirty]);
  function cancel(){if(action.busy)return;if(action.pending||!dirty||window.confirm('放弃这笔未提交的核账登记？'))close();}
  return <dialog className="c09-panel" ref={dialog} aria-labelledby="b06-editor-title" onCancel={e=>{e.preventDefault();cancel();}}>
    <div className="c09-panel-head"><div><small>{view.selected!.display_name}</small><h2 id="b06-editor-title">{kind==='expected'?'登记原单预计回款':'登记平台回款'}</h2></div><button type="button" disabled={action.busy} onClick={cancel}>关闭</button></div>
    <div className="c09-panel-body"><p>{kind==='actual'?'按平台凭据登记对账事实，不会发起收款，也不会增加本班实收。本版不能覆盖更正，请照平台凭据抄录日期和金额。':'按原单结算约定登记预计回款，不代表钱已到账。本版不支持覆盖更正，确认前请逐项核对。'}</p>
    <form className="b06-entry" onChange={()=>{setDirty(true);onDirty(true);}} onSubmit={e=>{e.preventDefault();if(!valid||!confirmed)return;
      if(kind==='expected')void action.submit('/reports/channel/expected','report.channel_expected',{role,reservationId:row!.reservationId,
        saleCents:values[0],commissionCents:values[1],subsidyCents:values[2],expectedSettlementCents:Number(expected),expectedDay:recordDay});
      else void action.submit('/reports/channel/actual','report.channel_actual',{role,channel,channelOrderNo:no,actualRef:ref,actualCents:cents,departureDay:departure,settledDay:recordDay});
    }}>
      <fieldset disabled={action.busy||!!action.pending} onChange={()=>setConfirmed(false)}>
      <legend>核对原单</legend><label>渠道代码<input required maxLength={32} placeholder="如 OTA" readOnly={!!row} value={channel} onChange={e=>setChannel(e.target.value)}/></label>
      <label>平台原单号<input maxLength={128} required readOnly={!!row} value={no} onChange={e=>setNo(e.target.value)}/></label>
      {kind==='actual'?<>
        {row&&<p>{row.reservationId?'本店原单离店日':'已有凭据离店日'} {row.departureDay}。请按本张凭据填写；日期不同也应如实登记。</p>}
        <label>订单离店日<input type="date" required value={departure} onChange={e=>setDeparture(e.target.value)}/></label>
        <label>平台回款凭据号<input maxLength={128} value={ref} required onChange={e=>setRef(e.target.value)}/></label>
        <label>实际回款（元）<input inputMode="decimal" required value={actual} onChange={e=>setActual(e.target.value)}/></label></>:<>
        {([['渠道卖价（元）',sale,setSale],['平台佣金（元）',commission,setCommission],['平台补贴（元）',subsidy,setSubsidy]] as const).map(([label,value,set])=>
          <label key={label}>{label}<input inputMode="decimal" required value={value} onChange={e=>set(e.target.value)}/></label>)}
        <p>预计回款（卖价 − 佣金 ＋ 补贴）：<strong>{validExpected?yuan(expected!.toString()):'待核对'}</strong></p></>}
      <label>{kind==='actual'?'平台回款日':'预计回款日'}<input type="date" required value={recordDay} onChange={e=>setRecordDay(e.target.value)}/></label></fieldset>
      <label className="c09-op-check"><input type="checkbox" disabled={!valid||action.busy} checked={confirmed} onChange={e=>setConfirmed(e.target.checked)}/>已核对本店、原单号、凭据和金额</label>
      <button type="submit" disabled={!valid||!confirmed||action.busy||!!action.pending}>确认登记</button>
      <p role="status">{action.message}{action.pending?' 请关闭此页，回工作台查原操作号。':''}</p>
    </form></div>
  </dialog>;
}
