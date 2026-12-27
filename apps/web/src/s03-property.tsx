import React,{useEffect,useRef,useState,type FormEvent} from 'react';
import {ClientIdentityError,identityRequest,type PropertyItem} from './identity-client.js';
import {dateText} from './s01-form.js';
import {toExpiry,uuid} from './s02-model.js';
import {Pages,usePages} from './s02-common.js';
import {boundary} from './session-boundary.js';
import {approvalValid,canApprove,grantValid,newCredential,pageValid,validName,toolLabel,type Approval,type Grant,type Tool} from './s03-model.js';
import './s03.css';

type Props={property:PropertyItem;selectionVersion:number;rooms:ReadonlyArray<{id:string;room_no:string}>;open?:boolean};
type Decision={kind:'grant';name:string;expiresAt:string;tools:Tool[]}|{kind:'revoke';grant:Grant}|{kind:'approve';approval:Approval};
type Attempt={id:string;path:string;body:Record<string,unknown>;decision:Decision};
type Receipt={operationId:string;grantId?:string;approvalId?:string;event?:string;status?:string};
type List<T>={items:T[];nextBefore:string|null};
type Data={grants:Grant[];approvals:Approval[];grantNext:string|null;approvalNext:string|null};
function errorText(e:unknown){
 if(e instanceof ClientIdentityError){
  if(e.status===401||e.status===403)return '当前会话或管理员权限已失效，请重新登录或选店。';
  if(e.status===409||e.status===404)return '授权、申请或当前门店已变化，请刷新后核对。';
  if(e.status===422)return '未办理。请核对应用名称、动作范围和截止时间。';
 }
 return '连接未确认，请刷新后重试。';
}
export function PropertyIntegrations(props:Props){
 const [localOpen,setLocalOpen]=useState(false);
 const controlled=props.open!==undefined;
 const open=controlled?props.open:localOpen;
 if(controlled) return open?<div className="s03-local s03-embedded"><Manage key={props.property.tenant_id+':'+props.property.property_id+':'+props.selectionVersion} {...props}/></div>:null;
 return <section className="s03-local"><button data-testid="s03-open" type="button" aria-expanded={open} onClick={()=>setLocalOpen(v=>!v)}>{open?'收起应用授权':'外部应用授权'}</button>
 {open&&<Manage key={props.property.tenant_id+':'+props.property.property_id+':'+props.selectionVersion} {...props}/>}</section>;
}
function Manage({property,selectionVersion,rooms}:Props){
 const roomName=(id:string)=>rooms.find(room=>room.id===id)?.room_no??id;
 const base='/properties/'+encodeURIComponent(property.property_id)+'/integrations', query='?role=admin&selectionVersion='+selectionVersion;
 const gp=usePages(),ap=usePages();
 const before=(c:string|null)=>c?'&before='+encodeURIComponent(c):'';
 const [version,refresh]=useState(0),[data,setData]=useState<Data|null>(null),[readError,setReadError]=useState('');
 // A read can become stale while the tab is idle. The timer is for display
 // only; the server rechecks the grant after acquiring its transaction lock.
 const [now,setNow]=useState(Date.now);
 useEffect(()=>{
  const live=data?[...data.grants.map(g=>Date.parse(g.expiresAt)),...data.approvals.map(a=>Date.parse(a.grantExpiresAt))].filter(t=>t>now):[];
  if(!live.length)return;
  const end=live.reduce((a,b)=>Math.min(a,b));
  const timer=window.setTimeout(()=>setNow(Date.now()),Math.min(2147483647,Math.max(1,end-Date.now())));
  return ()=>clearTimeout(timer);
 },[data,now]);
 const [name,setName]=useState(''),[time,setTime]=useState(''),[tools,setTools]=useState<Tool[]>([]);
 const [decision,setDecision]=useState<Decision|null>(null),[info,setInfo]=useState(''),[busy,setBusy]=useState(false);
 const [shown,setShown]=useState(''),[retry,setRetry]=useState<Attempt|null>(null);
 const active=useRef(true),waiting=useRef(false),visibleKey=useRef(0),oneTime=useRef('');
 const stamp=useRef(boundary().stamp);
 const same=()=>active.current&&boundary().stamp===stamp.current&&!boundary().pending;
 function purge(){visibleKey.current++;oneTime.current='';setShown('');}
 useEffect(()=>{
  active.current=true;
  const conceal=()=>{if(document.hidden)purge();};
  document.addEventListener('visibilitychange',conceal);window.addEventListener('pagehide',purge);
  return ()=>{active.current=false;visibleKey.current++;oneTime.current='';document.removeEventListener('visibilitychange',conceal);window.removeEventListener('pagehide',purge);};
 },[]);
 useEffect(()=>{
  const ac=new AbortController(),sig=AbortSignal.any([ac.signal,AbortSignal.timeout(12000)]);
  setData(null);setReadError('');
  void Promise.all([identityRequest<List<Grant>>(base+'/grants'+query+before(gp.cursor),undefined,sig),identityRequest<List<Approval>>(base+'/approvals'+query+before(ap.cursor),undefined,sig)]).then(([g,a])=>{
   if(ac.signal.aborted||!same())return;
   if(!pageValid(g,grantValid,gp.cursor)||!pageValid(a,approvalValid,ap.cursor))throw Error('invalid');
   setNow(Date.now());setData({grants:g.items,approvals:a.items,grantNext:g.nextBefore,approvalNext:a.nextBefore});
  }).catch(e=>{if(!ac.signal.aborted&&same())setReadError(errorText(e));});
  return ()=>ac.abort();
 },[base,query,version,gp.cursor,ap.cursor]);
 function stage(e:FormEvent){
  e.preventDefault();purge();setInfo('');
  if(!data||!validName(name)||!tools.includes('list_rooms'))return;
  try{setDecision({kind:'grant',name:name.trim(),expiresAt:toExpiry(time),tools:[...tools]});}catch{setInfo('请填写有效的未来截止时间（北京时间）。');}
 }
 function select(d:Decision){purge();setInfo('');setDecision(d);}
 async function commit(){
  if(!decision||!data||waiting.current||!same())return;
  const d=decision;
  if(!retry&&d.kind==='grant'&&Date.parse(d.expiresAt)<=Date.now()){setInfo('截止时间已过，请重新核对。');setDecision(null);return;}
  if(!retry&&d.kind==='approve'&&!canApprove(data.approvals.find(x=>x.approvalId===d.approval.approvalId),data.grants.find(x=>x.grantId===d.approval.grantId))){setInfo('授权或申请已失效，不能批准。');setDecision(null);return;}
  waiting.current=true;setBusy(true);setInfo('');
  const visible=visibleKey.current;let a=retry;
  try{
   if(!a){
    let path='',fields:Record<string,unknown>={};
    if(d.kind==='grant'){
     const pair=await newCredential();if(!same()||visible!==visibleKey.current||document.hidden)return;
     oneTime.current=pair.secret;path='/grants';fields={displayName:d.name,credentialHash:pair.credentialHash,expiresAt:d.expiresAt,tools:d.tools};
    }else path=d.kind==='revoke'?'/grants/'+d.grant.grantId+'/revoke':'/approvals/'+d.approval.approvalId+'/approve';
    a={id:crypto.randomUUID(),path:base+path,body:{role:'admin',selectionVersion,...fields},decision:d};
   }
   const r=await identityRequest<Receipt>(a.path,a.body,AbortSignal.timeout(12000),a.id);
   if(!same())return;
   if(r.operationId!==a.id||(d.kind==='grant'&&(r.event!=='granted'||!uuid(r.grantId)))||(d.kind==='revoke'&&(r.event!=='revoked'||r.grantId!==d.grant.grantId))||(d.kind==='approve'&&(r.status!=='approved'||r.approvalId!==d.approval.approvalId)))throw Error('receipt');
   setRetry(null);setDecision(null);
   if(d.kind==='grant'){
    const secret=visible===visibleKey.current&&!document.hidden?oneTime.current:'';
    setShown(secret);oneTime.current='';setName('');setTools([]);setTime('');
    setInfo(secret?'授权已建立。请现在妥善保存凭据，关闭后不再显示。':'授权已建立，但凭据未保留。请撤销该授权后重新办理。');
   }else setInfo(d.kind==='revoke'?'授权已撤销。':'申请已批准，尚未排房；由原应用持原操作号执行。');
   gp.reset();ap.reset();refresh(v=>v+1);
  }catch(e){
   if(!same())return;
   if(!a||(e instanceof ClientIdentityError&&e.status>=400&&e.status<500&&e.code!=='OPERATION_CONFLICT')){
    purge();setRetry(null);setDecision(null);setInfo(a?errorText(e):'本设备无法安全生成凭据，授权未提交。');refresh(v=>v+1);
   }else{setRetry(a);setInfo('结果未知。不要另办一笔；请保留此页，以原号重试。离开后须先核对授权和审批记录。');}
  }finally{waiting.current=false;if(active.current)setBusy(false);}
 }
 return <section className="s03-work" aria-label="本店外部应用"><header className="s01-heading"><h2>本店外部应用</h2><button type="button" onClick={()=>{if(!retry)setDecision(null);refresh(v=>v+1);}} disabled={busy}>刷新应用记录</button></header>
 <p>门店：{property.display_name} · {property.property_id}</p>
 {info&&<p role="status">{info}</p>}
 {shown&&<section aria-label="一次性应用凭据" className="s03-review"><p>应用凭据（仅此一次）</p><code data-testid="s03-credential">{shown}</code><p><button type="button" onClick={purge}>已保存，隐藏凭据</button></p></section>}
 {readError?<p role="alert">{readError}</p>:!data&&<p role="status">正在核对本店授权与审批…</p>}
 {data&&!decision&&!retry&&<form aria-label="新建应用授权" onSubmit={stage}><h3>新建授权</h3>
 <label>应用名称<input autoComplete="off" maxLength={64} required value={name} onChange={e=>setName(e.target.value)}/></label>
 <fieldset><legend>允许的动作</legend><label className="s03-check"><input type="checkbox" checked={tools.includes('list_rooms')} onChange={e=>setTools(e.target.checked?['list_rooms']:[])}/>{toolLabel.list_rooms}</label>
 <label className="s03-check"><input type="checkbox" checked={tools.includes('assign_room')} disabled={!tools.includes('list_rooms')} onChange={e=>setTools(e.target.checked?['list_rooms','assign_room']:['list_rooms'])}/>{toolLabel.assign_room}</label></fieldset>
 <label>截止时间（北京时间）<input type="datetime-local" required value={time} onChange={e=>setTime(e.target.value)}/></label>
 <button type="submit" disabled={!validName(name)||!time||!tools.includes('list_rooms')||busy}>核对应用授权</button></form>}
 {decision&&data&&<section className="s03-review" aria-label="操作确认"><h3>{decision.kind==='grant'?'核对授权范围':decision.kind==='approve'?'核对排房申请':'核对撤销范围'}</h3><p>{property.display_name} · {property.property_id}</p>
 {decision.kind==='grant'?<p>{decision.name} · {decision.tools.map(t=>toolLabel[t]).join('、')}<br/>有效至 {dateText(decision.expiresAt)}（北京时间）</p>:decision.kind==='revoke'?<p>{decision.grant.displayName} · 授权编号 {decision.grant.grantId}。撤销后禁止继续调用。</p>:<p>{decision.approval.displayName} · 订单 {decision.approval.reservationId} → 房间 {roomName(decision.approval.roomId)}（{decision.approval.roomId}）<br/>订单版本 {decision.approval.revision}，原操作号 {decision.approval.operationId}。批准此申请不等于已排房。</p>}
 {retry&&<p>待核对：{retry.id}</p>}<div className="s03-actions"><button disabled={busy} onClick={()=>void commit()}>{retry?'以原操作号重试':decision.kind==='grant'?'确认创建授权':decision.kind==='approve'?'确认批准此笔排房':'确认撤销应用授权'}</button>
 {!retry&&<button disabled={busy} onClick={()=>setDecision(null)}>返回</button>}</div></section>}
 {data&&<><h3>授权记录</h3>{data.grants.length?<ul>{data.grants.map(g=><li key={g.grantId}><strong>{g.displayName}</strong> · {g.status==='revoked'?'已撤销':g.status==='expired'||Date.parse(g.expiresAt)<=now?'已到期':'有效'}<br/>{g.tools.map(t=>toolLabel[t]).join('、')} · 截止 {dateText(g.expiresAt)}<br/>授权编号 {g.grantId} {g.status==='active'&&Date.parse(g.expiresAt)>now&&<button disabled={busy||!!decision} onClick={()=>select({kind:'revoke',grant:g})}>撤销</button>}</li>)}</ul>:<p>本店还没有应用授权。</p>}
 {!decision&&!busy&&<Pages p={gp} next={data.grantNext} label="授权记录分页"/>}
 <h3>排房申请</h3>{data.approvals.length?<ul>{data.approvals.map(a=><li key={a.approvalId}><strong>{a.displayName}</strong> · {a.status==='executed'?'已执行':(a.grantStatus!=='active'||Date.parse(a.grantExpiresAt)<=now)?'授权已失效，不可执行':a.status==='pending'?'待审批':'已批准（未执行）'}<br/>订单 {a.reservationId} → 房间 {roomName(a.roomId)} · 申请号 {a.approvalId} {canApprove(a,data.grants.find(g=>g.grantId===a.grantId),now)&&<button disabled={busy||!!decision} onClick={()=>select({kind:'approve',approval:a})}>核对排房申请</button>}</li>)}</ul>:<p>暂无排房申请。</p>}{!decision&&!busy&&<Pages p={ap} next={data.approvalNext} label="排房申请分页"/>}</>}
 </section>;
}
