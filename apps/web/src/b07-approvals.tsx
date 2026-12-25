import React, { useState } from 'react';
import type {IdentityView} from './identity-client.js';
import { useC09Command, yuan } from './c09-finance.js';
import { useC09Read } from './c09-operations.js';

type Kind='price-adjust'|'night-audit';
type RequestInputs={kind:'night-audit'}|{kind:'price-adjust';reservationId:string;deltaCents:number;confirmZeroWeightSplit?:true};
type Preview={businessDay:string;previewVersion:string;beforeCents?:number;afterCents?:number;count?:number;postedCents?:number};
type Approval={id:string;kind:Kind;status:'pending'|'approved'|'rejected';requesterId:string;requesterRole:string;businessDay:string;previewVersion:string;reservationId?:string;deltaCents?:number;beforeCents?:number;afterCents?:number;count?:number;postedCents?:number};
const typeName:Record<Kind,string>={'price-adjust':'订单改价','night-audit':'夜审日结'};
const resultName={pending:'待审批',approved:'已批准并执行',rejected:'已拒绝，未执行'};
const id=(v:unknown):v is string=>typeof v==='string'&&/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(v);
const day=(v:unknown):v is string=>typeof v==='string'&&/^\d{4}-\d\d-\d\d$/.test(v);
const ver=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{64}$/i.test(v);
const receiptBlocked=(c:ReturnType<typeof useC09Command>)=>c.busy||!!c.pending||c.storageUnavailable;
const signed=(v:number)=>v>0?'+'+yuan(v):v<0?'−'+yuan(-v):yuan(0);
function validRow(v:Approval):boolean {
  return !!v&&id(v.id)&&day(v.businessDay)&&id(v.requesterId)&&ver(v.previewVersion)&&
    ['pending','approved','rejected'].includes(v.status)&&
    ((v.kind==='night-audit'&&Number.isSafeInteger(v.count)&&Number.isSafeInteger(v.postedCents))||(v.kind==='price-adjust'&&id(v.reservationId)&&Number.isSafeInteger(v.deltaCents)&&Number.isSafeInteger(v.beforeCents)&&Number.isSafeInteger(v.afterCents)));
}

// Separate actions: a preview has no side effects, a submitted request is not
// an adjustment/payment/night audit. No guest names, notes or credentials copied.
export function B07Request({view,input,disabled=false,onChange}:{view:IdentityView;input:RequestInputs;disabled?:boolean;onChange:()=>void}){
  const role=view.selected!.roles[0];
  const params=new URLSearchParams({kind:input.kind,role});
  if(input.kind==='price-adjust'){
    params.set('reservationId',input.reservationId);params.set('deltaCents',String(input.deltaCents));
    if(input.confirmZeroWeightSplit)params.set('confirmZeroWeightSplit','true');
  }
  const query=params.toString();
  const [previewFor,setPreviewFor]=useState(''),[generation,refresh]=useState(0);
  const command=useC09Command(view,onChange);
  const open=!disabled&&previewFor===query;
  const read=useC09Read<Preview>(view,open?'/approvals/preview?'+query:null,generation);
  const p=read.data;
  const valid=p&&day(p.businessDay)&&ver(p.previewVersion)&&(input.kind==='price-adjust'
    ?Number.isSafeInteger(p.beforeCents)&&Number.isSafeInteger(p.afterCents)
    :Number.isSafeInteger(p.postedCents)&&Number.isSafeInteger(p.count));
  async function request(){
    if(!open||!p||!valid||receiptBlocked(command))return;
    const ok=await command.submit('/approvals','approval.request',{...input,role,businessDay:p.businessDay,previewVersion:p.previewVersion});
    if(ok)setPreviewFor('');
  }
  return <div className="b07-request">
    <button type="button" data-testid={input.kind==='price-adjust'?'b07-request-price':'b07-request-audit'} disabled={disabled||receiptBlocked(command)}
      onClick={()=>{setPreviewFor(query);refresh(n=>n+1);}}>预览{input.kind==='price-adjust'?'改价':'夜审'}申请</button>
    {open&&<section className="c09-note" aria-label="申请预览">
      {read.pending?<p>正在读取本店预览…</p>:!valid?<p role="alert">{read.error||'预览未确认，不可提交申请。'}</p>:<>
        <strong>{typeName[input.kind]} · {p.businessDay}</strong>
        <p>{input.kind==='price-adjust'?'订单应收：'+yuan(p.beforeCents)+' → '+yuan(p.afterCents):'将归档 '+p.count+' 个房晚，待挂房费 '+yuan(p.postedCents)}</p>
        <p>仅提交申请，不会立即{input.kind==='price-adjust'?'改价':'日结'}。须由本店其他有权员工核准。{input.kind==='price-adjust'?'审批按申请编号追溯，不提交直接改价的原因文字。':''}</p>
        <button type="button" data-testid="b07-confirm-request" disabled={receiptBlocked(command)} onClick={()=>void request()}>确认提交申请</button>
        <button type="button" onClick={()=>setPreviewFor('')}>取消</button>
      </>}
    </section>}
    <p role="status">{command.message==='已确认办理成功。'?'':command.message}</p>
  </div>;
}

export function B07Approvals({view,version,onChange}:{view:IdentityView;version:number;onChange:()=>void}){
  const role=view.selected!.roles[0], reviewer=role==='admin'||role==='manager';
  const [refresh,setRefresh]=useState(0),[choice,setChoice]=useState<{id:string;preview:string;mode:'approve'|'reject'}|null>(null);
  const epoch=version+':'+refresh;
  const [page,setPage]=useState<{epoch:string;trail:string[]}>({epoch:'',trail:[]});
  const trail=page.epoch===epoch?page.trail:[], position=trail.at(-1);
  const read=useC09Read<{approvals:Approval[];hasMore:boolean;nextCursor:string|null}>(view,
    '/approvals?role='+encodeURIComponent(role)+(position?'&cursor='+encodeURIComponent(position):''),epoch);
  const command=useC09Command(view,()=>{setChoice(null);setRefresh(v=>v+1);onChange();});
  const rows=read.data?.approvals;
  const more=read.data?.hasMore===true&&typeof read.data.nextCursor==='string'&&read.data.nextCursor.length>0?read.data.nextCursor:null;
  const valid=Array.isArray(rows)&&rows.length<=50&&rows.every(v=>validRow(v)&&(reviewer||v.requesterId===view.id));
  const selected=valid&&choice?rows.find(v=>v.id===choice.id&&v.previewVersion===choice.preview&&v.status==='pending'&&v.requesterId!==view.id):undefined;
  const needsLimit=role==='manager'&&choice?.mode==='approve'&&selected?.kind==='price-adjust';
  const limit=useC09Read<{callerLimitCents:number|null;accumulatedAbsCents:number}>(view,
    needsLimit?'/reservations/'+encodeURIComponent(selected!.reservationId!)+'/price-adjustments?role=manager':null,epoch);
  const allowed=!needsLimit||!!(limit.data&&Number.isSafeInteger(limit.data.callerLimitCents)&&limit.data.callerLimitCents!==null&&
    Number.isSafeInteger(limit.data.accumulatedAbsCents)&&BigInt(limit.data.accumulatedAbsCents)+BigInt(Math.abs(selected!.deltaCents!))<=BigInt(limit.data.callerLimitCents));
  async function decide(){
    if(!reviewer||!choice||!selected||!allowed||receiptBlocked(command))return;
    const approved=choice.mode==='approve';
    const ok=await command.submit('/approvals/'+encodeURIComponent(selected.id)+'/'+choice.mode,approved?'approval.approve':'approval.reject',
      {role,previewVersion:selected.previewVersion});
    if(!ok)setRefresh(v=>v+1);
  }
  return <section data-testid="b07-approvals-panel" className="c09-op-card">
    <div className="c09-row"><h3>{reviewer?'本店审批记录':'我的申请'}</h3>
      <button type="button" onClick={()=>{setChoice(null);setRefresh(v=>v+1);}}>刷新记录</button></div>
    {read.pending?<p>正在读取审批…</p>:!valid?<p role="alert">{read.error||'审批记录未确认，暂不可办理。'}</p>:
      rows.length===0?<p>暂无申请。</p>:<ul className="c09-list">{rows.map(r=><li key={r.id} data-testid={'b07-approval-'+r.id}>
        <div><strong>{typeName[r.kind]}</strong> · {r.businessDay} · {resultName[r.status]} {r.requesterId===view.id?'（本人申请）':''}
          {reviewer&&<p>申请员工编号 <span className="b07-actor-id">{r.requesterId}</span></p>}
          {r.kind==='price-adjust'&&<p>订单尾号 {r.reservationId!.slice(-8)} · 差额 {signed(r.deltaCents!)} · 应收 {yuan(r.beforeCents)} → {yuan(r.afterCents)}</p>}
          {r.kind==='night-audit'&&<p>待挂房费 {yuan(r.postedCents)} · {r.count} 个房晚</p>}
        </div>
        {reviewer&&r.requesterId!==view.id&&r.status==='pending'&&<div className="c09-row">
          {(['approve','reject'] as const).map(mode=><button key={mode} type="button" data-testid={'b07-'+mode+'-'+r.id}
            disabled={receiptBlocked(command)} onClick={()=>{setChoice({id:r.id,mode,preview:r.previewVersion});}}>{mode==='approve'?'核对并批准':'拒绝申请'}</button>)}
        </div>}
        {selected?.id===r.id&&choice&&<div role="group" aria-label="确认审批"><p>{choice.mode==='approve'
          ?'确认后会立即'+(r.kind==='price-adjust'?'执行该笔改价':'日结并推进营业日')+'。已过期的预览不会执行。':'仅拒绝本申请，不改变房账或营业日。'}</p>
          {!allowed&&<p role="status">{limit.pending?'正在核对本岗改价额度…':limit.error?'未能核实本岗额度，暂不可批准。':'超过本岗累计改价额度，不能批准。'}</p>}
          <button type="button" data-testid="b07-confirm-decision" disabled={!allowed||receiptBlocked(command)} onClick={()=>void decide()}>
            {choice.mode==='approve'?'确认批准并执行':'确认拒绝'}</button> <button type="button" onClick={()=>setChoice(null)}>返回</button></div>}
      </li>)}</ul>}
    {valid&&(more||trail.length>0)&&<nav className="c09-row" aria-label="审批记录分页"><small>第 {trail.length+1} 页 · 待审批优先，新通知到达后从首页重新核对</small>
      <button type="button" disabled={!trail.length} onClick={()=>{setChoice(null);setPage({epoch,trail:trail.slice(0,-1)});}}>上一页</button>
      <button type="button" disabled={!more} onClick={()=>{if(more){setChoice(null);setPage({epoch,trail:[...trail,more]});}}}>下一页</button></nav>}
    <p role="status">{command.message==='已确认办理成功。'?'':command.message}</p>
  </section>;
}
