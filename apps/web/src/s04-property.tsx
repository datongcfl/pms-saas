import React,{useEffect,useRef,useState} from 'react';
import {identityRequest,ClientIdentityError,type PropertyItem} from './identity-client.js';
import {boundary,watchBoundary} from './session-boundary.js';
import {grantFreshMs,grantRefreshMs,freshAt} from './s02-model.js';
import {actions,actionLabel,answerText,configValid,statusValid,usageValid,replyValid,limitValid,type Action,type Config,type ModelStatus,type Usage,type Reply} from './s04-model.js';
import './s04.css';

type Props={property:PropertyItem;selectionVersion:number;role:'admin'|'frontdesk'|'manager';onRooms:()=>void;open?:boolean;onClose?:()=>void};
type Draft={enabled:boolean;dailyLimit:number;expectedVersion:number};
type Attempt={kind:'config'|'ask';id:string;body:Record<string,unknown>;scope:string;configVersion:number};
type Data={status:ModelStatus;config:Config|null;usage:Usage|null};
const unavailable='暂时无法确认模拟服务，请继续使用人工工作台。';
function failure(e:unknown){
 if(e instanceof ClientIdentityError){
  if(e.status===401||e.status===403||e.code==='STORE_SELECTION_CHANGED')return '当前身份或门店权限已变化，请重新选择门店。';
  if(e.status===409)return '当前配置或状态已变化，请刷新核对。';
  if(e.status===422)return '未办理；请核对模型配置或调用内容。';
 }
 return unavailable;
}
export function PropertyAI(props:Props){
 const [localOpen,setLocalOpen]=useState(false),[mounted,setMounted]=useState(false);
 const controlled=props.open!==undefined;
 const open=props.open!==undefined?props.open:localOpen;
 useEffect(()=>{if(open)setMounted(true);},[open]);
 const close=()=>{if(controlled)props.onClose?.();else setLocalOpen(false);props.onRooms();};
 if(controlled) return mounted?<div className="s04-local s04-embedded" hidden={!open}><Manage key={props.property.tenant_id+':'+props.property.property_id+':'+props.selectionVersion} {...props} open={open} onRooms={close}/></div>:null;
 return <section className="s04-local"><button type="button" data-testid="s04-open" aria-expanded={open} onClick={()=>{setMounted(true);setLocalOpen(v=>!v);}}>{open?'收起 AI 管家':'AI 管家与模型'}</button>
 {mounted&&<div hidden={!open}><Manage key={props.property.tenant_id+':'+props.property.property_id+':'+props.selectionVersion} {...props} open={open} onRooms={close}/></div>}</section>;
}
function Manage({property,selectionVersion,role,open,onRooms}:Props&{open:boolean}){
 const base='/properties/'+encodeURIComponent(property.property_id)+'/ai',scope={role,selectionVersion};
 const query='?role='+role+'&selectionVersion='+selectionVersion,admin=role==='admin';
 const [data,setData]=useState<Data|null>(null),[error,setError]=useState('');
 const [enabled,setEnabled]=useState(false),[limit,setLimit]=useState('0'),[confirm,setConfirm]=useState<Draft|null>(null);
 const [action,setAction]=useState<Action>('room_status'),[context,setContext]=useState<string|null>(null),[result,setResult]=useState<Reply|null>(null);
 const [notice,setNotice]=useState(''),[retry,setRetry]=useState<Attempt|null>(null),[busy,setBusy]=useState(false),[validScope,setValidScope]=useState(true);
 const observed=useRef<ModelStatus|null>(null),draftDirty=useRef(false),generation=useRef(0);
 const deadline=useRef(0),verification=useRef<()=>Promise<Data|null>>(async()=>null);
 const stamp=useRef(boundary().stamp),live=useRef(true),waiting=useRef(false),life=useRef<AbortController|null>(null);
 const same=()=>live.current&&!boundary().pending&&boundary().stamp===stamp.current;
 function clearContext(){setResult(null);setContext(null);}
 function invalidateContext(dropAttempt:boolean){
  generation.current++;clearContext();setNotice('');
  if(dropAttempt)setRetry(a=>a?.kind==='ask'?null:a);
 }
 function stale(note:string,scopeLost=false){
  deadline.current=0;setData(null);setError(note);setConfirm(null);invalidateContext(scopeLost);
 }
 useEffect(()=>{
  live.current=true;life.current=new AbortController();
  const invalidate=()=>{if(!same()){live.current=false;life.current?.abort();setValidScope(false);setData(null);setConfirm(null);setRetry(null);setNotice('');clearContext();}};
  const stop=watchBoundary(invalidate);invalidate();
  return()=>{live.current=false;life.current?.abort();stop();};
 },[]);
 useEffect(()=>{
  if(!open){stale('模型状态需要重新核对。');verification.current=async()=>null;return;}
  const ac=new AbortController();let sequence=0,checking=false;let leaseTimer:ReturnType<typeof setTimeout>|undefined;
  async function load():Promise<Data|null>{
   if(!same()||ac.signal.aborted||document.hidden||!navigator.onLine)return null;
   const n=++sequence,start=Date.now(),mono=performance.now();checking=true;
   const current=()=>same()&&!ac.signal.aborted&&n===sequence;
   try{
    const signal=AbortSignal.any([ac.signal,AbortSignal.timeout(grantFreshMs)]);
    let config:Config|null=null,usage:Usage|null=null,status:ModelStatus;
    if(admin){
     [config,usage]=await Promise.all([identityRequest<Config>(base+'/config'+query,undefined,signal),identityRequest<Usage>(base+'/usage'+query,undefined,signal)]);
     if(!configValid(config)||!usageValid(usage)||usage.limit!==config.dailyLimit)throw Error('invalid projection');
     status={enabled:config.enabled,configured:config.configured,version:config.version,available:Math.max(0,usage.limit-usage.attempted)};
    }else{
     status=await identityRequest<ModelStatus>(base+'/status'+query,undefined,signal);
     if(!statusValid(status))throw Error('invalid projection');
    }
    if(!current())return null;
    const remaining=Math.min(start+grantFreshMs-Date.now(),grantFreshMs-(performance.now()-mono));
    if(remaining<=0)throw Error('stale projection');
    const old=observed.current;
    if(old&&(old.version!==status.version||old.enabled!==status.enabled||old.configured!==status.configured)){
     // Temporary absence of the local simulator is not a new config or identity.
     invalidateContext(old.version!==status.version||!status.enabled);setConfirm(null);
    }
    if(config&&(!old||!draftDirty.current)){setEnabled(config.enabled);setLimit(String(config.dailyLimit));}
    observed.current=status;
    const fresh={status,config,usage};deadline.current=Date.now()+remaining;
    const lease=deadline.current;clearTimeout(leaseTimer);leaseTimer=setTimeout(()=>{if(same()&&!ac.signal.aborted&&deadline.current===lease)stale('模型状态未能持续核对，旧结果已隐藏。人工营业照常。');},remaining);
    setError('');setData(fresh);return fresh;
   }catch(e){
    if(current()){clearTimeout(leaseTimer);const lost=e instanceof ClientIdentityError&&(e.status===401||e.status===403||e.code==='STORE_SELECTION_CHANGED');stale(failure(e),lost);if(lost)setRetry(null);}
    return null;
   }finally{if(current())checking=false;}
  }
  const poll=()=>{if(!checking)void load();};
  const suspend=()=>{++sequence;checking=false;clearTimeout(leaseTimer);stale('模型状态需要重新核对。');};
  const reopen=()=>{suspend();poll();};
  verification.current=load;poll();
  const timer=setInterval(poll,grantRefreshMs);
  document.addEventListener('visibilitychange',reopen);addEventListener('online',reopen);addEventListener('offline',suspend);addEventListener('pagehide',suspend);addEventListener('pageshow',reopen);
  return()=>{ac.abort();++sequence;clearInterval(timer);clearTimeout(leaseTimer);deadline.current=0;
   document.removeEventListener('visibilitychange',reopen);removeEventListener('online',reopen);removeEventListener('offline',suspend);removeEventListener('pagehide',suspend);removeEventListener('pageshow',reopen);};
 },[base,query,open]);
 function reload(){if(!retry)setConfirm(null);void verification.current();}
 function stage(event:React.FormEvent){
  event.preventDefault();if(!admin||!data?.config||!freshAt(deadline.current)||retry||busy||!limitValid(limit))return;
  setNotice('');setConfirm({enabled,dailyLimit:Number(limit),expectedVersion:data.status.version});
 }
 async function submit(kind:'config'|'ask'){
  if(waiting.current||!same()||!validScope||!data||!freshAt(deadline.current)||!life.current)return;
  if(kind==='config'&&(!admin||!confirm&&!retry))return;
  if(kind==='ask'&&(!data.status.enabled||!data.status.configured||(!retry&&data.status.available<=0)))return;
  const a=retry??{kind,id:crypto.randomUUID(),scope:base,configVersion:data.status.version,body:kind==='config'?{...scope,enabled:confirm!.enabled,endpointId:confirm!.enabled?'local-synthetic':null,dailyLimit:confirm!.dailyLimit,expectedVersion:confirm!.expectedVersion}:{...scope,action,...(context?{context}:{})}};
  if(a.kind!==kind||a.scope!==base||(kind==='ask'&&a.configVersion!==data.status.version))return;
  const gen=generation.current,version=data.status.version;
  const current=()=>same()&&generation.current===gen;
  // Reserve the original identifier in memory before the first network request.
  // A transient visibility/transport change hides context but cannot mint a new ID.
  waiting.current=true;setRetry(a);setBusy(true);setNotice('');setResult(null);
  try{
   const path=base+(kind==='config'?'/config':'/ask'),signal=AbortSignal.any([life.current.signal,AbortSignal.timeout(12000)]);
   if(kind==='config'){
    const response=await identityRequest<Config>(path,a.body,signal,a.id);
    if(!same())return;
    if(!configValid(response)||response.enabled!==a.body.enabled||response.dailyLimit!==a.body.dailyLimit||response.endpointId!==a.body.endpointId)throw Error('invalid receipt');
    draftDirty.current=false;setNotice('模型配置已保存。');setConfirm(null);clearContext();setRetry(null);reload();
   }else{
    const response=await identityRequest<Reply>(path,a.body,signal,a.id);
    if(!current())return; // Original attempt remains until same-scope recovery.
    if(!replyValid(response,a.id,a.body.action as Action))throw Error('invalid reply');
    // Before rendering a late result, reconfirm legal access to the same config.
    const fresh=await verification.current();
    if(!current()||!freshAt(deadline.current)||!fresh||fresh.status.version!==version||!fresh.status.enabled||!fresh.status.configured){if(same())setNotice('模型状态已变化或未确认，旧结果不显示。');return;}
    setResult(response);
    if((response.status==='pending'||response.status==='unknown')){setRetry(a);setNotice(response.status==='unknown'?'实际调用结果未知，已保留用量，请使用原操作号核对，不要换号重新调用。':'本次请求仍待核对，请使用原操作号。');}
    else{setRetry(null);setContext(response.status==='ok'?response.requestId:null);}
   }
  }catch(e){
   if(!same()||(kind==='ask'&&!current()))return;
   if(e instanceof ClientIdentityError&&e.status>=400&&e.status<500){setRetry(null);setConfirm(null);clearContext();setNotice(failure(e));reload();}
   else{setRetry(a);setNotice('调用或保存结果未确认。请不要换号重复办理；保留本页，用原操作号重试。人工营业不受影响。');}
  }finally{waiting.current=false;if(same())setBusy(false);}
 }
 if(!validScope)return null;
 const canAsk=freshAt(deadline.current)&&!!data?.status.enabled&&data.status.configured&&data.status.available>0;
 return <section className="s04-panel" aria-label="本店模型治理">
 <header className="s04-heading"><h2>AI 管家与模型</h2><button type="button" disabled={busy} onClick={reload}>刷新模型状态</button></header>
 <p>门店：{property.display_name} · {property.property_id} · {admin?'本店管理员':role==='manager'?'本店值班经理':'本店前台'}</p>
 <p>仅本地合成模型验证，无真实模型外发、无自动写入。人工营业独立运行。每 3 秒复核，超过 5 秒未能确认则隐藏旧结果。</p>
 {notice&&<p role="status">{notice}</p>}
 {error?<p role="alert">{error}</p>:!data&&<p role="status">正在核对本店模型及用量…</p>}
 {data&&<>
 <div className="s04-summary"><strong>模型{data.status.enabled?'已启用':'已关闭'}</strong><span>{data.status.configured?'本地模拟服务可用':'未配置可用模型'}</span>
 {admin&&data.config&&<span>{data.config.secretRef?'已配置安全引用（不提供密钥值）':'无密钥引用'}</span>}</div>
 {!admin&&<p>可用调用次数：{data.status.available}</p>}
 {admin&&data.config&&data.usage&&<><dl className="s04-usage"><div><dt>额度日期（UTC 自然日，非营业日）</dt><dd>{data.usage.businessDate}</dd></div><div><dt>已用（含失败、超时及过期未决）</dt><dd>{data.usage.used}</dd></div><div><dt>成功</dt><dd>{data.usage.success}</dd></div><div><dt>失败</dt><dd>{data.usage.failed}</dd></div><div><dt>超时</dt><dd>{data.usage.timedOut}</dd></div><div><dt>过期未决</dt><dd>{data.usage.unresolved}</dd></div><div><dt>预留</dt><dd>{data.usage.held}</dd></div><div><dt>每日额度</dt><dd>{data.usage.limit}</dd></div><div><dt>已用与预留合计</dt><dd>{data.usage.attempted}</dd></div></dl>
 {!confirm&&!retry&&<form aria-label="本店模型配置" onSubmit={stage}><h3>模型配置</h3>
 <label className="s04-check"><input type="checkbox" checked={enabled} onChange={e=>{draftDirty.current=true;setEnabled(e.target.checked);}} disabled={busy}/>启用本地模拟模型</label>
 <label>每日调用额度<input type="number" min="0" max="100000" step="1" value={limit} onChange={e=>{draftDirty.current=true;setLimit(e.target.value);}} disabled={busy}/></label>
 <button type="submit" disabled={busy||!limitValid(limit)}>核对模型配置</button></form>}
 {confirm&&!retry&&<section className="s04-confirm" aria-label="核对模型配置"><h3>确认模型配置</h3><p>{property.display_name}：{confirm.enabled?'启用本地模拟模型':'关闭模型'}，每日额度 {confirm.dailyLimit} 次。仅限本店合成任务。</p><div className="s04-actions"><button type="button" disabled={busy} onClick={()=>void submit('config')}>确认保存模型配置</button><button type="button" disabled={busy} onClick={()=>setConfirm(null)}>返回</button></div></section>}</>}
 <section aria-label="模拟 AI 管家"><h3>模拟 AI 管家</h3>
 <button type="button" onClick={onRooms}>当前房态（人工查看，不发送给模型）</button><p>此入口回到已有今日房态工作台，按当前岗位权限显示。下面的模拟任务仅提供操作帮助，不查询或上传实际房务数据。</p>
 <p>只允许结构化模拟任务。不采集住客输入、不推送、不发起或自动执行业务命令。</p>
 <label>模拟任务<select value={action} disabled={!canAsk||busy||!!confirm||!!retry} onChange={e=>setAction(e.target.value as Action)}>{actions.map(a=><option key={a} value={a}>{actionLabel[a]}</option>)}</select></label>
 <div className="s04-actions"><button type="button" disabled={!canAsk||busy||!!confirm||!!retry} onClick={()=>void submit('ask')}>提交模拟任务</button><button type="button" onClick={clearContext} disabled={busy||!!retry}>清空模拟上下文</button></div>
 {!canAsk&&<p role="status">{!data.status.enabled?'模型关闭。':!data.status.configured?'没有可用的模拟模型。':'当日可用额度不足。'}人工营业照常。</p>}
 </section></>}
 {retry&&<section className="s04-confirm" aria-label="未确认请求"><p>原操作号：{retry.id}。结果未确认，请使用原操作号核对，不要另起一次调用。</p><button type="button" onClick={()=>void submit(retry.kind)} disabled={busy||!data||!freshAt(deadline.current)||(retry.kind==='ask'&&(!data.status.enabled||!data.status.configured||data.status.version!==retry.configVersion))}>以原操作号重试</button></section>}
 {result&&freshAt(deadline.current)&&data?.status.enabled&&data.status.configured&&<section className="s04-result" aria-label="模拟任务结果"><h3>模拟结果</h3><p role="status">{answerText(result)}</p><small>请求编号 {result.requestId}</small></section>}
 </section>;
}
