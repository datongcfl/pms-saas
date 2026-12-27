import React,{useEffect,useRef,useState,type FormEvent} from 'react';
import {ClientIdentityError,identityRequest,type PropertyItem} from './identity-client.js';
import {dateText} from './s01-form.js';
import {action,eventText,grantShape,inScope,purpose,toExpiry,usable,uuid,validPage,type Audit,type Grant,type Receipt} from './s02-model.js';
import {message,Pages,usePages,useRead,type Page} from './s02-common.js';
import {boundary} from './session-boundary.js';
import './s02.css';

type Person={operatorId:string;displayName:string};
type Choice={event:'granted';person:Person;expiresAt:string}|{event:'revoked';grant:Grant};
type Props={property:PropertyItem;selectionVersion:number;open?:boolean;onClose?:()=>void};
export function PropertySupport(props:Props){
 const [localOpen,setLocalOpen]=useState(false);
 const controlled=props.open!==undefined;
 const open=controlled?props.open:localOpen;
 if(controlled) return open?<div className="s02-local s02-embedded"><SupportForm key={props.property.property_id+':'+props.selectionVersion} {...props}/></div>:null;
 return <section className="s02-local"><button type="button" data-testid="s02-property-open" aria-expanded={open} onClick={()=>setLocalOpen(v=>!v)}>{open?'收起客服授权':'客服授权与记录'}</button>
 {open&&<SupportForm key={props.property.property_id+':'+props.selectionVersion} {...props}/>}</section>;
}
function SupportForm({property,selectionVersion}:Props){
 const scope={tenantId:property.tenant_id,propertyId:property.property_id},base='/properties/'+encodeURIComponent(scope.propertyId)+'/support';
 const query='?role=admin&selectionVersion='+selectionVersion;
 const [epoch,refresh]=useState(0),gp=usePages(),ap=usePages();
 const withPage=(cursor:string|null)=>cursor?'&before='+encodeURIComponent(cursor):'';
 const grants=useRead<Page<Grant>>(base+'/grants'+query+withPage(gp.cursor),epoch,r=>validPage(r,g=>grantShape(g)&&inScope(g,scope)));
 const audit=useRead<Page<Audit>>(base+'/audit'+query+withPage(ap.cursor),epoch,r=>validPage(r,x=>x&&inScope(x,scope)&&Object.hasOwn(eventText,x.event)&&uuid(x.actorId)&&uuid(x.grantId)));
 const [enter,setEnter]=useState(''),[lookup,setLookup]=useState(''),[expiry,setExpiry]=useState(''),[reason,setReason]=useState(''),[allowed,setAllowed]=useState(false);
 const person=useRead<Person>(lookup?base+'/operators/'+encodeURIComponent(lookup)+query:null,epoch,r=>{if(r.operatorId!==lookup||!r.displayName)throw Error('scope');});
 const [choice,setChoice]=useState<Choice|null>(null),[info,setInfo]=useState(''),[busy,setBusy]=useState(false);
 const active=useRef(true),locked=useRef(false);
 const pendingKey='pms.s02.pending:'+boundary().stamp+':'+scope.tenantId+':'+scope.propertyId;
 type Pending={id:string;event:'granted'|'revoked'};
 const [pending,setPending]=useState<Pending|null>(()=>{try{const p=JSON.parse(sessionStorage.getItem(pendingKey)??'null');return p&&uuid(p.id)&&['granted','revoked'].includes(p.event)?p:null;}catch{return null;}});
 const save=(value:Pending|null)=>{setPending(value);try{if(value)sessionStorage.setItem(pendingKey,JSON.stringify(value));else sessionStorage.removeItem(pendingKey);}catch{/* Same open form still retains its operation number. */}};
 useEffect(()=>{active.current=true;return()=>{active.current=false;};},[]);
 useEffect(()=>{
  if(!pending||locked.current||!audit.data?.items.some(row=>row.operationId===pending.id&&row.event===pending.event))return;
  save(null);setChoice(null);setInfo('已从支持记录核对原操作；请以授权列表的当前状态为准。');
 },[audit.data,pending]);
 const reload=()=>{gp.reset();ap.reset();refresh(x=>x+1);};
 const ready=!!grants.data&&!!audit.data;
 function stage(e:FormEvent){
  e.preventDefault();setInfo('');
  if(!person.data||person.data.operatorId!==enter.trim().toLowerCase()||!allowed||reason!==purpose)return;
  try{setChoice({event:'granted',person:person.data,expiresAt:toExpiry(expiry)});}catch(e){setInfo((e as Error).message);}
 }
 async function commit(){
  if(!ready||!choice||locked.current||(pending&&pending.event!==choice.event))return;
  if(choice.event==='granted'&&(!person.data||choice.person.operatorId!==person.data.operatorId||Date.parse(choice.expiresAt)<=Date.now())){setChoice(null);setInfo('客服身份或截止时间需重新核对。');return;}
  const id=pending?.id??crypto.randomUUID();const cmd=choice;locked.current=true;setBusy(true);setInfo('');save({id,event:cmd.event});
  try{
   const endpoint=base+'/grants'+(cmd.event==='revoked'?'/'+encodeURIComponent(cmd.grant.grantId)+'/revoke':'');
   const fields=cmd.event==='granted'?{operatorId:cmd.person.operatorId,purpose,actions:[action],expiresAt:cmd.expiresAt}:{};
   const r=await identityRequest<Receipt>(endpoint,{selectionVersion,role:'admin',...fields},AbortSignal.timeout(12000),id);
   if(!active.current)return;
   if(!inScope(r,scope)||r.operationId!==id||r.event!==cmd.event||!uuid(r.grantId)||(cmd.event==='revoked'&&r.grantId!==cmd.grant.grantId))throw Error('receipt mismatch');
   save(null);setChoice(null);setInfo(cmd.event==='granted'?'授权操作已登记；有效范围以最新列表为准。':'撤销已登记，客服不能再凭此授权读取。');
   setEnter('');setLookup('');setReason('');setAllowed(false);setExpiry('');reload();
  }catch(err){
   if(!active.current)return;
   if(err instanceof ClientIdentityError&&err.status>=400&&err.status<500&&err.code!=='OPERATION_CONFLICT'){
    save(null);setChoice(null);setInfo(message(err));reload();
   }else{setInfo('结果未确认。请用原操作号查看支持记录，或以原参数重试；不另开操作。');}
  }finally{locked.current=false;if(active.current)setBusy(false);}
 }
 return <section aria-label="本店客服授权" className="s02-work"><header className="s01-heading"><h2>本店客服授权</h2><button type="button" onClick={reload} disabled={busy}>刷新授权与记录</button></header>
 <p>当前门店：{property.display_name} · {scope.propertyId}</p>
 <p>仅授权指定客服查看本店的房间数量，不开放订单、财务或业务操作。可随时撤销。</p>
 {pending&&<p role="status">待核对操作号：{pending.id}。请先刷新记录；未确认时只能用原号办理同一事项。</p>}
 {ready&&!choice&&pending?.event!=='revoked'&&<form onSubmit={stage}>
 <label>客服编号<input value={enter} autoComplete="off" onChange={e=>{setEnter(e.target.value);setLookup('');setInfo('');}}/></label>
 <button type="button" disabled={!uuid(enter.trim())||busy} onClick={()=>{setLookup(enter.trim().toLowerCase());setInfo('');}}>核对客服</button>
 {person.data&&<p>指定客服：<strong>{person.data.displayName}</strong> · {person.data.operatorId}</p>}{person.error&&<p role="alert">{person.error}</p>}
 <label>支持用途<select value={reason} onChange={e=>setReason(e.target.value)} required><option value="">请选择用途</option><option value={purpose}>房间目录诊断</option></select></label>
 <label>截止时间（北京时间）<input type="datetime-local" required value={expiry} onChange={e=>setExpiry(e.target.value)}/></label>
 <label className="s01-check"><span><input type="checkbox" checked={allowed} onChange={e=>setAllowed(e.target.checked)}/> 允许读取脱敏运行诊断（仅房间数量）</span></label>
 <button type="submit" disabled={!person.data||!expiry||!allowed||!reason||busy}>核对授权</button></form>}
 {choice&&ready&&<section aria-label={choice.event==='granted'?'确认客服授权':'确认撤销客服授权'}><h3>{choice.event==='granted'?'确认授权范围':'确认撤销范围'}</h3>
 <p>{property.display_name} · {scope.propertyId}</p>
 {choice.event==='granted'?<p>{choice.person.displayName} · {choice.person.operatorId}<br/>房间目录诊断 · 仅查看房间数量<br/>有效至 {dateText(choice.expiresAt)}（北京时间）</p>:<p>指定客服：{choice.grant.displayName} · {choice.grant.operatorId}<br/>将撤销授权 {choice.grant.grantId}，不可继续读取。</p>}
 <button type="button" disabled={busy} onClick={()=>void commit()}>{choice.event==='granted'?'确认授权':'确认撤销'}</button><button type="button" disabled={busy} onClick={()=>setChoice(null)}>返回</button></section>}
 <h3>授权列表</h3>{grants.error&&<p role="alert">{grants.error}</p>}{grants.data?grants.data.items.length?<ul>{grants.data.items.map(g=><li key={g.grantId}><strong>{g.displayName}</strong> · {g.operatorId}<br/>授权编号：{g.grantId} · 建立于 {dateText(g.createdAt)}<br/>仅房间数量 · {dateText(g.expiresAt)} 截止 · {g.status==='revoked'?'已撤销':usable(g)?'有效':'已到期'}
 {usable(g)&&<button type="button" data-testid="s02-revoke" disabled={busy||!ready||pending?.event==='granted'} onClick={()=>{setChoice({event:'revoked',grant:g});setInfo('');}}>撤销授权</button>}</li>)}</ul>:<p>本店暂无授权。</p>:!grants.error&&<p role="status">正在核对授权…</p>}<Pages p={gp} next={grants.data?.nextBefore} label="授权列表分页"/>
 <section aria-label="本店支持记录"><h3>本店支持记录</h3>{audit.error&&<p role="alert">{audit.error}</p>}{audit.data?audit.data.items.length?<ol>{audit.data.items.map(x=><li key={x.id}><strong>{eventText[x.event]}</strong> · {dateText(x.createdAt)}<br/>经办人：{x.actorId} · 授权编号：{x.grantId}{x.operationId&&<> · 操作号：{x.operationId}</>}</li>)}</ol>:<p>暂无支持记录。</p>:!audit.error&&<p role="status">正在核对记录…</p>}<Pages p={ap} next={audit.data?.nextBefore} label="支持记录分页"/></section>
 {info&&<p role="status">{info}</p>}</section>;
}
