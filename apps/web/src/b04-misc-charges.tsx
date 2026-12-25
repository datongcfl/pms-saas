import React, { useState } from 'react';
import type { IdentityView } from './identity-client.js';
import { useC09Command, yuan, yuanToCents } from './c09-finance.js';
import { Load, Pair, useC09Read } from './c09-operations.js';

const reasons = {ENTRY_ERROR:'录入错误',DUPLICATE:'费用重复',AMOUNT_CORRECTION:'金额更正',OTHER:'其他'} as const;
type Reason = keyof typeof reasons;
type Item = {
  id:string; kind:'charge'|'void'|'reduce'; originalId:string|null; label:string|null;
  cents:number; businessDay:string; remainingCents:number|null; reasonCode:Reason|null;
};
type Ledger = { businessDay:string; entries:Item[]; netCents:number; suggestions:string[]; settlementClosed:boolean; pendingRefundCents:number };
type Props = {
  view:IdentityView; orderId:string; day:string; writable:boolean; version?:string|null;
  onDirty:(value:boolean)=>void; onSuccess:(message:string)=>void;
};
const kindLabel = {charge:'挂账',void:'当日冲销',reduce:'跨日调减'};

export function B04MiscCharges({view,orderId,day,writable,version,onDirty,onSuccess}:Props) {
  const role=view.selected?.roles[0];
  const base='/reservations/'+encodeURIComponent(orderId)+'/misc-charges';
  const [refresh,setRefresh]=useState(0);
  const read=useC09Read<Ledger>(view,role&&['frontdesk','manager','admin'].includes(role)?base+'?role='+role:null,
    JSON.stringify([day,version,refresh]));
  const ledger=read.data;
  const [label,setLabel]=useState(''),[amount,setAmount]=useState('');
  const [adjust,setAdjust]=useState<{id:string;day:string;remaining:number}|null>(null),[reduce,setReduce]=useState('');
  const [reason,setReason]=useState<Reason|''>('');
  const [action,setAction]=useState<'charge'|'void'|'reduce'>('charge');
  const command=useC09Command(view,()=>{setLabel('');setAmount('');setAdjust(null);setReduce('');setReason('');onDirty(false);});
  const busy=command.busy||!!command.pending||command.storageUnavailable;
  const cents=yuanToCents(amount), down=yuanToCents(reduce);
  const name=label.normalize('NFKC').trim();
  const hasDraft=!!(label||amount||adjust);
  function selectAdjustment(row:Item) {
    if(hasDraft&&!window.confirm('放弃当前未提交的录入，核对此笔原流水？'))return;
    setLabel('');setAmount('');setReduce('');setReason('');setAdjust({id:row.id,day,remaining:row.remainingCents!});onDirty(true);
  }
  function cancelAdjustment(){setAdjust(null);setReduce('');setReason('');onDirty(false);}
  const original=ledger?.entries.find(r=>r.id===adjust?.id&&r.kind==='charge');
  const sameDay=!!original&&original.businessDay===day;
  const current=!!ledger&&ledger.businessDay===day;
  const allowCharge=current&&writable&&ledger?.settlementClosed===false&&!adjust&&!busy&&!!name&&name.length<=60&&cents!==null&&cents>0;
  const allowAdjust=current&&reason!==''&&role==='admin'&&!busy&&!!original&&!!adjust&&
    adjust.day===day&&original.remainingCents===adjust.remaining&&adjust.remaining>0&&
    (sameDay?writable&&!ledger?.settlementClosed&&original.cents===adjust.remaining:original.businessDay<day&&down!==null&&down>0&&down<=adjust.remaining);
  const changed=!!adjust&&!!ledger&&(!original||adjust.day!==day||original.remainingCents!==adjust.remaining);
  const originals=new Map((ledger?.entries??[]).filter(row=>row.kind==='charge').map(row=>[row.id,row]));

  return <section className="c09-op-stack" data-testid="b04-misc" aria-label="手工杂费">
    <header className="c09-op-card">
      <h3>手工杂费</h3>
      <div data-testid="b04-net"><Pair label="本单杂费净额" value={yuan(ledger?.netCents)}/></div>
      <p>记入本单应收，不是收款。冲销和调减也不改变现金。</p>
      {ledger?.settlementClosed&&<><p>原退房已结清。跨日调减只记待退款，不重新结账，不自动退钱。</p>
        <div data-testid="b04-pending-refund"><Pair label="退房后新增待退款（未支付）" value={yuan(ledger.pendingRefundCents)}/></div></>}
      <Load results={[read]}/>
      {ledger&&!current&&<p role="alert">营业日已变化，请刷新房态后重新核对。</p>}
      <button type="button" disabled={busy} onClick={()=>setRefresh(n=>n+1)}>刷新杂费明细</button>
    </header>
    {writable&&ledger?.settlementClosed!==true&&!adjust&&<form className="c09-op-card" onSubmit={async e=>{
      e.preventDefault();if(!allowCharge)return;setAction('charge');
      if(await command.submit(base,'misc.charge',{role,businessDay:day,label:name,cents}))
        onSuccess('杂费已挂入客账，未登记收款。');
    }}>
      <h4>房账加项</h4>
      <label>杂费项目<input data-testid="b04-label" value={label} required maxLength={60} autoComplete="off"
        list="b04-store-labels" placeholder="输入本次消费项目" onChange={e=>{setLabel(e.target.value);onDirty(!!(e.target.value||amount));}}/></label>
      <datalist id="b04-store-labels">{[...new Set(ledger?.suggestions??[])].map(s=><option key={s} value={s}/>)}</datalist>
      <label>杂费金额（元）<input data-testid="b04-amount" inputMode="decimal" autoComplete="off" required value={amount}
        placeholder="0.00" onChange={e=>{setAmount(e.target.value);onDirty(!!(label||e.target.value));}}/></label>
      <small>仅填项目名称，不填客人姓名、联系方式或证件。</small>
      <button data-testid="b04-charge" type="submit" disabled={!allowCharge}>确认挂账{cents!==null&&cents>0?' '+yuan(cents):''}</button>
    </form>}
    {adjust&&<form className="c09-op-card" onSubmit={async e=>{
      e.preventDefault();if(!allowAdjust||!original)return;
      const kind=sameDay?'void':'reduce';setAction(kind);
      if(await command.submit(base+'/'+encodeURIComponent(original.id)+'/'+kind,sameDay?'misc.void':'misc.reduce',
        {role,businessDay:day,reasonCode:reason,...(sameDay?{}:{cents:down})}))
        onSuccess(sameDay?'已追加冲销流水，原流水保留，未退款。':ledger?.settlementClosed?'调减已记入本营业日，形成待退款，未支付。':'调减已记入本营业日，旧夜审与现金不变。');
    }}>
      <h4>{sameDay?'核对当日冲销':'核对本日调减'}</h4>
      {original&&<><Pair label="原项目" value={original.label}/><Pair label="原营业日" value={original.businessDay}/>
        <Pair label="本次入账日" value={day}/><Pair label="可调整余额" value={yuan(original.remainingCents)}/>
        <small className="b04-id">原流水号 {original.id}</small></>}
      {sameDay?<p>将一次性冲销整笔原杂费，不删除原记录。</p>:<label>本日调减金额（元）<input
        data-testid="b04-adjust-amount" value={reduce} inputMode="decimal" autoComplete="off" required
        onChange={e=>setReduce(e.target.value)}/></label>}
      <label>调整原因<select data-testid="b04-adjust-reason" required value={reason} onChange={e=>setReason(e.target.value as Reason|'')}>
        <option value="">选择原因</option>{Object.entries(reasons).map(([value,text])=><option value={value} key={value}>{text}</option>)}
      </select></label>
      {changed&&<p role="alert">原流水可调余额或营业日已变化，请取消后重新选择原流水。</p>}
      <div className="c09-op-inline"><button type="button" disabled={busy} onClick={cancelAdjustment}>取消调整</button>
        <button type="submit" data-testid="b04-adjust-submit" disabled={!allowAdjust}>
          {sameDay?'确认冲销':'确认调减'}{original&&sameDay?' '+yuan(original.remainingCents):down!==null?' '+yuan(down):''}</button></div>
    </form>}
    <p role="status" aria-live="polite">{command.busy?'正在提交'+kindLabel[action]+'…':command.message}</p>
    {ledger&&<section className="c09-op-card"><h4>杂费流水</h4>
      {!ledger.entries.length?<p>本单暂无手工杂费。</p>:
        <ul className="b04-ledger">{ledger.entries.map(row=>{
          const origin=row.originalId?originals.get(row.originalId):undefined;
          return <li key={row.id} data-testid={'b04-entry-'+row.id}>
            <Pair label={row.label??origin?.label??'杂费'} value={yuan(row.cents)}/>
            <span>{kindLabel[row.kind]} · 入账日 {row.businessDay}</span>
            <small className="b04-id">流水号 {row.id}</small>
            {row.reasonCode&&<small>调整原因：{reasons[row.reasonCode]}</small>}
            {row.originalId&&<small className="b04-id">原流水 {row.originalId}{origin?' · 原营业日 '+origin.businessDay:''}</small>}
            {row.kind==='charge'&&<small>可调整余额 {yuan(row.remainingCents)}</small>}
            {role==='admin'&&(row.businessDay<day||writable&&!ledger.settlementClosed)&&row.kind==='charge'&&row.remainingCents!==null&&row.remainingCents>0&&row.businessDay<=day&&
              <button data-testid={'b04-adjust-'+row.id} type="button" disabled={!current||busy} onClick={()=>selectAdjustment(row)}>
                {row.businessDay===day?'全额冲销':'本日调减'}</button>}
          </li>;})}</ul>}
    </section>}
  </section>;
}

/** Read the reconciliation cut; never reconstruct a past day from today's ledger. */
export function B04DailyMisc({view,day,version}:{view:IdentityView;day:string;version?:string|null}) {
  const [open,setOpen]=useState(false),[date,setDate]=useState(day);
  const [query,setQuery]=useState({date:day,revision:0});
  const result=useC09Read<{status:'live'|'archived';businessDay:string;miscNetCents?:number;miscEntryCount?:number}>(
    view,open?'/day-reconciliation?businessDay='+encodeURIComponent(query.date):null,JSON.stringify([version,query.revision]));
  const cut=result.data;
  return <details className="c09-op-card" data-testid="b04-daily" onToggle={e=>setOpen(e.currentTarget.open)}>
    <summary>按营业日核对杂费</summary>
    <form className="c09-op-inline" onSubmit={e=>{e.preventDefault();if(date&&date<=day)setQuery(q=>({date,revision:q.revision+1}));}}>
      <label>核对营业日<input type="date" required max={day} value={date} onChange={e=>setDate(e.target.value)}/></label>
      <button type="submit" disabled={!date||date>day}>读取日账</button>
    </form>
    <Load results={[result]}/>
    {cut&&<><p>{cut.businessDay} · {cut.status==='archived'?'已封存的夜审快照':'当前营业日，尚未封存'}</p>
      {cut.miscNetCents===undefined?<p>此版历史快照未记录杂费分项，不按零元推算。</p>:
        <><Pair label="当日手工杂费净额（非现金）" value={yuan(cut.miscNetCents)}/>
          <Pair label="挂账与调整流水" value={cut.miscEntryCount===undefined?'未记录':cut.miscEntryCount+' 笔'}/></>}
    </>}
  </details>;
}
