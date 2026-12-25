import React,{useState} from 'react';
import {type IdentityView} from './identity-client.js';
import {Amount, Load,Pair,useC09Read} from './c09-operations.js';
import {useC09Command,yuan,yuanToCents} from './c09-finance.js';
import {B07Request} from './b07-approvals.js';
import {hotelMinute} from './b01-time.js';

type Props={view:IdentityView;path:string;onDirty:(d:boolean)=>void;onChange:()=>void};
export function B01PriceAdjustment({view,path,onDirty,onChange,b07}:Props&{b07?:boolean}) {
  const role=view.selected?.roles[0];
  const data=useC09Read<{currentTotalCents:number|null;accumulatedAbsCents:number;callerLimitCents:number|null;zeroWeightSplitRequired?:boolean;adjustments?:{deltaCents:number;operationId:string}[]}>(view,role?path+'/price-adjustments?role='+encodeURIComponent(role):null);
  const [direction,setDirection]=useState<'raise'|'lower'>('raise');
  const [consent,setConsent]=useState<string|null>(null);
  const [input,setInput]=useState(''),[reason,setReason]=useState('');
  const done=()=>{setInput('');setReason('');setConsent(null);onDirty(false);onChange();};
  const cmd=useC09Command(view,done);
  const cents=yuanToCents(input), signed=cents===null?null:direction==='lower'?-cents:cents;
  const amountAfter=data.data&&data.data.currentTotalCents!==null&&signed!==null?data.data.currentTotalCents+signed:null;
  const absAfter=data.data&&cents!==null?data.data.accumulatedAbsCents+cents:null;
  const exceeds=!!data.data&&data.data.callerLimitCents!==null&&absAfter!==null&&absAfter>data.data.callerLimitCents;
  const needsSplit=data.data?.zeroWeightSplitRequired===true&&signed!==null&&signed!==0;
  const intent=JSON.stringify([view.selected?.tenant_id,view.selected?.property_id,view.selectionVersion,role,path,signed,reason,data.data?.currentTotalCents,data.data?.accumulatedAbsCents]);
  const splitConfirmed=needsSplit&&consent===intent;
  const valid=!!data.data&&cents!==null&&cents>0&&amountAfter!==null&&Number.isSafeInteger(amountAfter)&&amountAfter>=0&&
    absAfter!==null&&Number.isSafeInteger(absAfter)&&!!reason.trim();
  return <><form data-testid="b01-price-adjust" className="c09-op-card" onChange={()=>onDirty(true)} onSubmit={e=>{e.preventDefault();if(valid&&!exceeds&&(!needsSplit||splitConfirmed))void cmd.submit(path+'/price-adjustments','b01.price_adjust',{deltaCents:signed,reason:reason.trim(),role,...(splitConfirmed?{confirmZeroWeightSplit:true}:{})});}}>
    <h3>手工改价</h3><Load results={[data]}/>
    {data.data&&<><Pair label="当前订单应收" value={yuan(data.data.currentTotalCents)}/><Pair label="累计手工差额绝对值" value={yuan(data.data.accumulatedAbsCents)}/>
      <Pair label="本岗免批额度" value={data.data.callerLimitCents===null?'本店管理员授权':yuan(data.data.callerLimitCents)}/></>}
    <label>改价方向<select value={direction} onChange={e=>{setConsent(null);setDirection(e.target.value as typeof direction);}}><option value="raise">加价</option><option value="lower">减价</option></select></label>
    <Amount label="差额（元）" value={input} set={v=>{setConsent(null);setInput(v);}}/>
    <label>改价原因<input aria-label="改价原因" required maxLength={120} value={reason} onChange={e=>{setConsent(null);setReason(e.target.value);}}/></label>
    <small>只填写改价原因，不填客人姓名或联系方式。加价和减价都占用累计额度。{b07?'此文本仅供直接改价；走审批时按申请编号留痕。':''}</small>
    {amountAfter!==null&&<Pair label="改价后应收" value={yuan(amountAfter)}/>}
    {absAfter!==null&&<Pair label="本次提交后的累计额度" value={yuan(absAfter)}/>}
    {exceeds&&<p role="alert">超过本岗免批额度。请本店有足够额度的值班经理或管理员在自己的会话中核对并办理，不可借用账号。</p>}
    {needsSplit&&<label className="c09-op-check"><input type="checkbox" checked={splitConfirmed} onChange={e=>setConsent(e.target.checked?intent:null)}/> 原冻结房晚全部为 0 元，确认将改价后总额按房晚均分（余分按日期顺序分配）</label>}
    <button type="submit" disabled={!valid||exceeds||(needsSplit&&!splitConfirmed)||cmd.busy||!!cmd.pending}>确认改价</button><p role="status">{cmd.message}</p>
  </form>
  {b07&&<B07Request key={JSON.stringify([signed,splitConfirmed,path])} view={view}
    input={{kind:'price-adjust',reservationId:path.slice(path.lastIndexOf('/')+1),deltaCents:signed??0,...(splitConfirmed?{confirmZeroWeightSplit:true}:{})}}
    disabled={!data.data||signed===null||signed===0||amountAfter===null||!Number.isSafeInteger(amountAfter)||amountAfter<0||(needsSplit&&!splitConfirmed)}
    onChange={done}/>}</>;
}
export function B01Convert({view,path,threshold,onDirty,onChange}:Props&{threshold?:string}) {
  const [confirm,setConfirm]=useState(false);
  const cmd=useC09Command(view,()=>{setConfirm(false);onDirty(false);onChange();});
  return <form data-testid="b01-convert" className="c09-op-card" onSubmit={e=>{e.preventDefault();if(confirm)void cmd.submit(path+'/convert-overnight','hourly.convert',{});}}>
    <h3>钟点超时转全天</h3>{threshold&&<Pair label="冻结转全天阈值" value={hotelMinute(threshold)}/>}
    <p>按当前营业日门市价重新核对应收，不叠加钟点费，保留原房款和押金。服务端会复核超时时点与房间占用。</p>
    <label className="c09-op-check"><input type="checkbox" checked={confirm} onChange={e=>{setConfirm(e.target.checked);onDirty(e.target.checked);}}/> 确认按门市价转全天</label>
    <button disabled={!confirm||cmd.busy||!!cmd.pending}>确认转全天</button><p role="status">{cmd.message}</p>
  </form>;
}
