import {validReport,validRange,useCheckReportScope,scopeStamp,type Metrics,type Store,type Summary,type Range} from './b06-validation.js';
import {isoDay} from './b06-dates.js';
import React, { useEffect, useState } from 'react';
import { identityRequest, type IdentityView } from './identity-client.js';
import { methods,yuan } from './c09-math.js';
import { B06Channel } from './b06-channel.js';
import { B08ExportsPanel } from './b08-exports.js';
import './b06-reports.css';

type Props = {view:IdentityView;role:'admin'|'manager';day:string|null;onDirty:(dirty:boolean)=>void;onScopeChanged:()=>void};
const stateText={archived:'已夜审',unclosed:'未夜审',legacy_unknown:'已夜审 · 旧日缺快照'};
const yesterday=(s:string|null)=>s&&isoDay(s)?new Date(Date.parse(s+'T00:00:00Z')-86400000).toISOString().slice(0,10):'';
const percent=(v:number|null)=>v===null?'无可比值':(BigInt(v)/100n)+'.'+String(BigInt(v)%100n).padStart(2,'0')+'%';
const ratioYuan=(v:number|null)=>v===null?'无可比值':yuan(v);
const units=(n:number|null|undefined)=>n??'—';
function Totals({value:m}:{value:Metrics|null}) {
  if(!m)return <p>这个区间没有可比的已结记录。</p>;
  return <><dl className="b06-kpis">
    {[['过夜房费',yuan(m.roomRevenueCents)],['出租率',percent(m.occupancyBps)],['平均房价 ADR',ratioYuan(m.adrCents)],['每可售房收益 RevPAR',ratioYuan(m.revparCents)]].map(([label,v])=><div key={label}><dt>{label}</dt><dd>{v}</dd></div>)}
  </dl><p>已售 {m.soldRoomNights} 房晚 / 可售 {m.sellableRooms} 房晚，另有零价过夜 {m.zeroRoomNights} 房晚。钟点 {m.hourlyPostingsCount} 笔，房费 {yuan(m.hourlyRevenueCents)}，单独列示。</p></>;
}
function StoreDays({store}:{store:Store}) {
  return <section><h3>{store.displayName}</h3>
    <div className="b06-scroll" tabIndex={0} aria-label={store.displayName+'经营明细，可横向滚动'}><table><thead><tr>
      {['营业日','状态','物理房','停用','维修','可售','已售','过夜房费','零价房晚','出租率','ADR','RevPAR','钟点笔数','钟点房费','外部收退净额（按支付方式）'].map(s=><th key={s} scope="col">{s}</th>)}
    </tr></thead><tbody>{store.days.map(d=><tr key={d.businessDay}><th scope="row">{d.businessDay}</th><td>{stateText[d.status]}</td>
      {[d.metrics?.physicalRooms,d.metrics?.disabledRooms,d.metrics?.maintenanceRooms,d.metrics?.sellableRooms,d.metrics?.soldRoomNights].map((n,i)=><td key={i}>{units(n)}</td>)}
      <td>{d.metrics?yuan(d.metrics.roomRevenueCents):d.archivedRoomRevenueCents!==null?'已归档 '+yuan(d.archivedRoomRevenueCents):d.archivedTotalPostedCents!==null?'旧版归档总额 '+yuan(d.archivedTotalPostedCents)+'（未区分过夜）':'—'}</td>
      <td>{units(d.metrics?.zeroRoomNights)}</td><td>{d.metrics?percent(d.metrics.occupancyBps):'—'}</td><td>{d.metrics?ratioYuan(d.metrics.adrCents):'—'}</td><td>{d.metrics?ratioYuan(d.metrics.revparCents):'—'}</td><td>{units(d.metrics?.hourlyPostingsCount)}</td>
      <td>{d.metrics?yuan(d.metrics.hourlyRevenueCents):'—'}</td>
      <td>{d.externalByMethod.length?d.externalByMethod.map(x=>(methods[x.method as keyof typeof methods]??x.method)+' '+yuan(x.cents)).join(' · '):d.status==='archived'?'无外部收退':'—'}</td>
    </tr>)}</tbody></table></div>{store.days.length>1&&<details><summary>查看本店区间小计</summary><Totals value={store.totals}/></details>}</section>;
}
function Operating({view,role,range,scope,revision,onScopeChanged}:{view:IdentityView;role:Props['role'];range:Range;scope:Summary['scope'];revision:number;onScopeChanged:()=>void}) {
  const q=new URLSearchParams({...range,role,selectionVersion:String(view.selectionVersion)});
  const path=(scope==='store'?'/properties/'+encodeURIComponent(view.selected!.property_id):'/me')+'/reports/operating?'+q;
  const [state,setState]=useState<{key:string;data?:Summary;error?:boolean}>({key:''});
  const [recheck,setRecheck]=useState(0);
  useEffect(()=>{
    const onVisible=()=>{if(document.visibilityState==='visible')setRecheck(v=>v+1);};
    document.addEventListener('visibilitychange',onVisible);
    return()=>document.removeEventListener('visibilitychange',onVisible);
  },[]);
  const key=JSON.stringify([path,revision,view.selected!.tenant_id,view.selected!.property_id,scopeStamp(view),recheck]);
  useCheckReportScope(view,state.key===key&&!!state.error,onScopeChanged);
  useEffect(()=>{
    const controller=new AbortController();
    void identityRequest<Summary>(path,undefined,AbortSignal.any([controller.signal,AbortSignal.timeout(12000)])).then(data=>{
      if(!validReport(data,range,scope,view,role))throw new Error('INVALID_REPORT');
      if(!controller.signal.aborted)setState({key,data});
    }).catch(()=>{if(!controller.signal.aborted)setState({key,error:true});});
    return()=>controller.abort();
  },[key]);
  if(state.key!==key)return <p role="status">正在读取已夜审记录…</p>;
  if(state.error||!state.data)return <p role="alert">没有取得当前范围的完整响应。请重新查询，不以零代替。</p>;
  const data=state.data;
  return <div data-testid="b06-result"><h3 className="b06-caption">{data.from} 至 {data.to} · {data.stores.length} 家门店</h3>{scope==='group'&&<p><small>仅含本客户内已授予你管理权限的门店。</small></p>}
    <section data-testid="b06-total"><h3>{data.complete?'已结汇总':'已结可比部分小计'}</h3>
      {!data.complete&&<p className="b06-warning">有营业日未结或缺历史快照，以下不是所选区间的完整业绩。</p>}
      <Totals value={data.totals}/></section>
    <details><summary>指标怎么算？</summary><p>出租率＝正价已售过夜房晚 ÷ 可售房晚；平均房价＝过夜房费 ÷ 正价已售过夜房晚；每可售房收益＝过夜房费 ÷ 可售房晚。跨店先加分子、分母，再计算；分母为零不报百分比或均价。押金、渠道回款不是房费收入。未夜审或缺历史快照的营业日不参与小计。停用、维修分别统计；已售后封修仍计入当日可售。</p></details>
    <p className="b06-swipe"><small>左右滑动表格可查看全部指标。</small></p>
    <div data-testid="b06-days">{data.stores.map(store=><StoreDays store={store} key={store.propertyId}/>)}</div></div>;
}

export function B06Reports({view,day,role,onDirty,onScopeChanged}:Props) {
  const initial={from:yesterday(day),to:yesterday(day)};
  const [mode,setMode]=useState<'operating'|'channel'>('operating'),[scope,setScope]=useState<Summary['scope']>('store');
  const [input,setInput]=useState<Range>(initial),[range,setRange]=useState<Range|null>(validRange(initial)?initial:null),[revision,setRevision]=useState(0);
  const active=range&&input.from===range.from&&input.to===range.to?range:null;
  return <section className="b06-report" data-testid="b06-report" aria-label="经营报表与渠道核账">
    <div className="c09-row"><button type="button" aria-pressed={mode==='operating'} onClick={()=>setMode('operating')}>已结经营报表</button>
      <button type="button" data-testid="b06-channel-open" aria-pressed={mode==='channel'} onClick={()=>setMode('channel')}>渠道核账</button></div>
    <form className="b06-filters" onSubmit={e=>{e.preventDefault();if(validRange(input)){setRange({...input});setRevision(n=>n+1);}}}>
      {mode==='operating'&&role==='admin'&&<label>统计门店<select data-testid="b06-scope" value={scope} onChange={e=>{setScope(e.target.value==='group'?'group':'store');}}>
        <option value="store">当前门店</option><option value="group">我管理的门店</option></select></label>}
      <label>{mode==='operating'?'起始营业日':'起始离店日'}<input type="date" required data-testid="b06-from" value={input.from} onChange={e=>setInput({...input,from:e.target.value})}/></label>
      <label>{mode==='operating'?'结束营业日':'结束离店日'}<input type="date" required data-testid="b06-to" value={input.to} onChange={e=>setInput({...input,to:e.target.value})}/></label>
      <button type="submit" className="c09-primary" data-testid="b06-query" disabled={!validRange(input)}>查询</button>
    </form>
    {!validRange(input)&&<p role="status">请选择连续的日期区间，最多 366 天，结束日期不能早于开始日期。</p>}
    {active?(mode==='operating'?<><Operating view={view} role={role} scope={scope} range={active} revision={revision} onScopeChanged={onScopeChanged}/><B08ExportsPanel view={view} role={role} kind="operating" from={active.from} to={active.to} scope={scope}/></>:<><B06Channel key={active.from+':'+active.to} view={view} role={role} from={active.from} to={active.to} revision={revision} onDirty={onDirty} onScopeChanged={onScopeChanged}/><B08ExportsPanel view={view} role={role} kind="channel" from={active.from} to={active.to} scope="store"/></>):validRange(input)&&<p>日期已更改，点击查询查看结果。</p>}
  </section>;
}
