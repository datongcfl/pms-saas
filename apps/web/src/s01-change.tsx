import React,{useEffect,useRef,useState,type FormEvent} from 'react';
import {ClientIdentityError,identityRequest} from './identity-client.js';
import {actionNames,blankFields,buildChange,dateText,type Action,type Change,type Fields} from './s01-form.js';
import {customerPath,subscriptionError,type Detail} from './s01-client.js';

import {pendingChange,trackChange,type PendingChange} from './s01-pending.js';

const capacity=(n:number|null|undefined)=>n===null?'不设上限':String(n??'—');
export function SubscriptionChange({customer,onChange,onDenied}:{customer:Detail;onChange:()=>void;onDenied:()=>void}){
  const [pending,setPending]=useState<PendingChange|null>(()=>pendingChange(customer.tenantId));
  const [action,setAction]=useState<Action>(()=>pendingChange(customer.tenantId)?.action??'trial'),[fields,setFields]=useState<Fields>({...blankFields});
  const [proposal,setProposal]=useState<{id:string;body:Change}|null>(null),[uncertain,setUncertain]=useState(false);
  const [busy,setBusy]=useState(false),[notice,setNotice]=useState(''); const lock=useRef(false);
  const [checking,setChecking]=useState(false);
  const stillMounted=useRef(true);
  useEffect(()=>{stillMounted.current=true;return()=>{stillMounted.current=false;};},[]);
  const savePending=(p:PendingChange|null)=>{trackChange(customer.tenantId,p);setPending(p);};
  useEffect(()=>{
    if(!pending||!customer.ledger.some(r=>r.operationId===pending.id))return;
    trackChange(customer.tenantId,null);setPending(null);setProposal(null);setUncertain(false);setFields({...blankFields});setNotice('已从订阅审计核对成功，未重复办理。');
  },[customer.tenantId,customer.ledger,pending]);
  async function reconcile(){
    if(!pending||lock.current)return;
    setChecking(true);lock.current=true;
    try{
      const r=await identityRequest<Detail>(customerPath(customer.tenantId)+'?beforeVersion='+(pending.expectedVersion+2));
      if(!stillMounted.current)return;
      if(r.tenantId!==customer.tenantId||!Array.isArray(r.ledger))throw new Error('unconfirmed');
      if(r.ledger.some(x=>x.operationId===pending.id)){savePending(null);setProposal(null);setUncertain(false);setFields({...blankFields});setNotice('已从订阅审计核对成功，未重复办理。');onChange();}
      else if(r.version>pending.expectedVersion){savePending(null);setProposal(null);setUncertain(false);setNotice('原操作没有写入该版本；档案已由其他操作更新。请核对档案再办理。');onChange();}
      else setNotice('暂未查到成功记录。请按原来的事项、期限、额度和凭证，使用原操作号重试。');
    }catch(e){if(stillMounted.current){if(e instanceof ClientIdentityError&&[401,403].includes(e.status))onDenied();else setNotice(subscriptionError(e));}}finally{lock.current=false;if(stillMounted.current)setChecking(false);}
  }
  const changeField=<K extends keyof Fields>(key:K,val:Fields[K])=>setFields(current=>({...current,[key]:val}));
  function stage(e:FormEvent){
    e.preventDefault();setNotice('');
    try{setProposal({id:pending?.id??crypto.randomUUID(),body:buildChange(pending?.action??action,fields,{...customer,version:pending?.expectedVersion??customer.version})});}catch(err){setNotice(err instanceof Error?err.message:'输入有误。');}
  }
  async function confirm(){
    if(!proposal||lock.current)return;
    lock.current=true;setBusy(true);setNotice('');
    savePending({id:proposal.id,action:proposal.body.action,expectedVersion:proposal.body.expectedVersion});
    try{
      const receipt=await identityRequest<{operationId:string;tenantId:string;version:number}>(customerPath(customer.tenantId)+'/commands',proposal.body,undefined,proposal.id);
      if(!stillMounted.current)return;
      if(receipt.operationId!==proposal.id||receipt.tenantId!==customer.tenantId)throw new Error('unconfirmed');
      savePending(null);setUncertain(false);setProposal(null);setFields({...blankFields});setNotice('已办理。操作号：'+receipt.operationId);onChange();
    }catch(e){
      if(!stillMounted.current)return;
      if(e instanceof ClientIdentityError&&(e.status===401||e.status===403)){onDenied();return;}
      if(e instanceof ClientIdentityError&&e.status>=400&&e.status<500){
        if(e.code!=='OPERATION_CONFLICT')savePending(null);
        setUncertain(false);setProposal(null);setNotice(subscriptionError(e));if(e.code==='SUBSCRIPTION_VERSION_CONFLICT')onChange();
      }else{setUncertain(true);setNotice('结果未确认。请保留这个操作号，原号核对，不要重新办理。');}
    }finally{lock.current=false;setBusy(false);}
  }
  return <section className="s01-change" aria-label="人工办理"><h3>人工办理</h3>
    {pending&&<div><p>待核对原操作：{actionNames[pending.action]} · {pending.id}</p>
      <button type="button" disabled={busy||checking} onClick={()=>void reconcile()}>核对原操作记录</button></div>}
    {!proposal?<form onSubmit={stage}><label>办理事项<select disabled={!!pending||checking} value={pending?.action??action} onChange={e=>{setAction(e.target.value as Action);setFields({...blankFields});setNotice('');}}>
      {Object.entries(actionNames).map(([key,text])=><option key={key} value={key}>{text}</option>)}</select></label>
      {['trial','activate','restore','renew','grace'].includes(action)&&<><label>{action==='grace'?'宽限截止':'服务有效至'}（北京时间）
        <input type="datetime-local" disabled={fields.noEnd} required={!fields.noEnd} value={action==='grace'?fields.graceUntil:fields.validUntil} onChange={e=>changeField(action==='grace'?'graceUntil':'validUntil',e.target.value)}/></label>
        {(action==='activate'||action==='restore')&&<label className="s01-check"><input type="checkbox" checked={fields.noEnd} onChange={e=>setFields(f=>({...f,noEnd:e.target.checked,graceUntil:e.target.checked?'':f.graceUntil}))}/>不设到期时间</label>}</>}
      {['trial','activate','restore','renew'].includes(action)&&!fields.noEnd&&<label>到期后宽限截止（选填，北京时间）<input type="datetime-local" value={fields.graceUntil} onChange={e=>changeField('graceUntil',e.target.value)}/></label>}
      {action==='limits'&&<>{(['Properties','Rooms'] as const).map(kind=>{const key=kind==='Rooms'?'maxRooms':'maxProperties',unlimited=kind==='Rooms'?'noRoomLimit':'noPropertyLimit',name=kind==='Rooms'?'房间':'门店';return <div key={kind}><label>{name}额度<input required={!fields[unlimited]} disabled={fields[unlimited]} inputMode="numeric" value={fields[key]} onChange={e=>changeField(key,e.target.value)}/></label><label className="s01-check"><input type="checkbox" checked={fields[unlimited]} onChange={e=>changeField(unlimited,e.target.checked)}/>{name}不设上限</label></div>;})}</>}
      <label>凭证编号<input type="text" required maxLength={160} value={fields.reference} autoComplete="off" onChange={e=>changeField('reference',e.target.value)} placeholder="只填凭证编号，不填住客资料"/></label>
      <button disabled={checking} type="submit">核对变更</button></form>:
      <section aria-label="确认订阅变更"><p><strong>{customer.displayName} · {actionNames[proposal.body.action]}</strong></p>
        {'validUntil' in proposal.body&&<p>服务有效至：{dateText(proposal.body.validUntil??null)}</p>}
        {proposal.body.graceUntil&&<p>宽限截止：{dateText(proposal.body.graceUntil)}</p>}
        {proposal.body.action==='limits'&&<p>门店：{capacity(proposal.body.maxProperties)}；房间：{capacity(proposal.body.maxRooms)}</p>}
        <p>凭证编号：{proposal.body.reference}</p><small>操作号：{proposal.id}</small>
        <div className="s01-buttons"><button disabled={busy||checking} onClick={()=>void confirm()}>{busy?'正在核对…':uncertain?'按原操作号核对':'确认办理'}</button>
        {!uncertain&&<button disabled={busy} onClick={()=>{setProposal(null);setNotice('');}}>返回修改</button>}</div>
      </section>}
    <p role="status">{notice}</p>
  </section>;
}
