import React,{useEffect,useRef,useState} from 'react';
import {identityRequest,ClientIdentityError,type PropertyItem,type Staff} from './identity-client.js';
import {boundary,watchBoundary} from './session-boundary.js';
import {freshAt,grantFreshMs,grantRefreshMs,uuid} from './s02-model.js';
import {archiveValid,recoveryValid,findArchive,canConfirmExit,type Archive,type ArchiveKind,type RecoveryStatus} from './s05-model.js';
import './s05.css';

type Props={property:PropertyItem;selectionVersion:number;role:'admin'|'manager';open?:boolean};
type Grant={userId:string;displayName:string;status:'active'|'revoked';version:number};
type Data=RecoveryStatus&{grants:Grant[];staff:Staff[]};
type Decision={kind:'create';archiveKind:ArchiveKind}|{kind:'verify'|'exit';archive:Archive}|{kind:'grant';user:Staff;enabled:boolean;expectedVersion:number};
type Attempt={id:string;path:string;body:Record<string,unknown>;decision:Decision};

const names:Record<ArchiveKind,string>={backup:'单店备份包',exit:'退出导出包'};
function description(d:Decision){
 if(d.kind==='grant')return (d.enabled?'授权':'撤销')+' '+d.user.account_name+' 的本店独立备份及退出准备权限。';
 if(d.kind==='create')return '生成'+names[d.archiveKind]+'，只在本店建立归档记录。';
 if(d.kind==='verify')return '核对归档摘要和完整性（不恢复营业数据）。';
 return '确认已经校验且实际隔离导出的退出包，记录保留准备。不会正式退出、删除数据或改变营业状态。';
}
function errorText(e:unknown){
 if(e instanceof ClientIdentityError){
  if(e.status===401||e.status===403||e.code==='STORE_SELECTION_CHANGED')return '当前身份或本店备份权限未确认，请核对本店独立授权或重新选择门店。';
  if(e.status===409)return '当前记录、业务一致点或状态已变化，请刷新核对；归档过时需重新备份。原营业数据不动。';
  if(e.status===422)return '未办理，请核对归档和确认内容。原营业数据不动。';
 }
 return '暂时无法核对本店归档。原营业数据不动。';
}
export function PropertyRecovery(props:Props){
 const [localOpen,setLocalOpen]=useState(false),[mounted,setMounted]=useState(false);
 const controlled=props.open!==undefined;
 const open=props.open!==undefined?props.open:localOpen;
 useEffect(()=>{if(open)setMounted(true);},[open]);
 if(controlled) return mounted?<div className="s05-local s05-embedded" hidden={!open}><Manage {...props} open={open}/></div>:null;
 return <section className="s05-local"><button type="button" data-testid="s05-open" aria-expanded={open} onClick={()=>{setMounted(true);setLocalOpen(v=>!v);}}>{open?'收起备份与退出准备':'备份与退出准备'}</button>
 {mounted&&<div hidden={!open}><Manage {...props} open={open}/></div>}</section>;
}
function Manage({property,selectionVersion,role,open}:Props&{open:boolean}){
 const base='/properties/'+encodeURIComponent(property.property_id)+'/recovery',query='?role='+role+'&selectionVersion='+selectionVersion;
 const [data,setData]=useState<Data|null>(null),[error,setError]=useState(''),[notice,setNotice]=useState('');
 const [decision,setDecision]=useState<Decision|null>(null),[retry,setRetry]=useState<Attempt|null>(null);
 const [busy,setBusy]=useState(false),[valid,setValid]=useState(true);
 const live=useRef(true),waiting=useRef(false),stamp=useRef(boundary().stamp),generation=useRef(0),deadline=useRef(0),observedAuthorization=useRef<number|null>(null);
 const life=useRef<AbortController|null>(null),refresh=useRef<()=>Promise<Data|null>>(async()=>null);
 const same=()=>live.current&&!boundary().pending&&stamp.current===boundary().stamp;
 function conceal(note:string,dropAttempt=false){
  generation.current++;deadline.current=0;setData(null);setDecision(null);setNotice('');setError(note);
  if(dropAttempt)setRetry(null);
 }
 useEffect(()=>{
  live.current=true;life.current=new AbortController();
  const invalidate=()=>{if(!same()){live.current=false;life.current?.abort();setValid(false);conceal('',true);}};
  const stop=watchBoundary(invalidate);invalidate();
  return()=>{live.current=false;life.current?.abort();stop();};
 },[]);
 useEffect(()=>{
  const ac=new AbortController();let seq=0,reading=false,lease:ReturnType<typeof setTimeout>|undefined;
  if(!open){conceal('归档状态需要重新核对。');refresh.current=async()=>null;return;}
  async function load():Promise<Data|null>{
   if(!same()||ac.signal.aborted||document.hidden||!navigator.onLine)return null;
   const n=++seq,start=Date.now(),mono=performance.now();reading=true;
   const current=()=>same()&&!ac.signal.aborted&&n===seq;
   try{
    const signal=AbortSignal.any([ac.signal,AbortSignal.timeout(grantFreshMs)]);
    const result=await identityRequest<RecoveryStatus>(base+'/status'+query,undefined,signal);
    let grants:Grant[]=[],staff:Staff[]=[];
    if(role==='admin'){
     const [g,employees]=await Promise.all([identityRequest<{items:Grant[]}>(base+'/grants'+query,undefined,signal),identityRequest<Staff[]>('/me/staff?selectionVersion='+selectionVersion,undefined,signal)]);
     if(!g||!Array.isArray(g.items)||!g.items.every(x=>x&&uuid(x.userId)&&typeof x.displayName==='string'&&['active','revoked'].includes(x.status)&&Number.isSafeInteger(x.version)&&x.version>0)||new Set(g.items.map(x=>x.userId)).size!==g.items.length||
        !Array.isArray(employees)||!employees.every(x=>x&&uuid(x.user_id)&&typeof x.account_name==='string'&&typeof x.enabled==='boolean'&&Array.isArray(x.roles)&&x.roles.every(y=>typeof y==='string')))throw Error('invalid authorization projection');
     grants=g.items;staff=employees.filter(x=>x.enabled&&x.roles.includes('manager'));
    }
    if(!current())return null;
    if(!recoveryValid(result)||(role==='admin'?result.authorizationVersion!==0:result.authorizationVersion<1))throw Error('invalid recovery status');
    if(observedAuthorization.current!==null&&observedAuthorization.current!==result.authorizationVersion){conceal('本店独立授权已变化，旧操作与记录不再沿用。',true);}
    observedAuthorization.current=result.authorizationVersion;
    const remaining=Math.min(start+grantFreshMs-Date.now(),grantFreshMs-(performance.now()-mono));
    if(remaining<=0)throw Error('stale recovery status');
    clearTimeout(lease);deadline.current=Date.now()+remaining;const expiry=deadline.current;
    lease=setTimeout(()=>{if(same()&&!ac.signal.aborted&&deadline.current===expiry)conceal('归档状态未能持续核对，旧记录已隐藏。');},remaining);
    const projection={...result,grants,staff};setError('');setData(projection);return projection;
   }catch(e){
    if(current()){clearTimeout(lease);const lost=e instanceof ClientIdentityError&&(e.status===401||e.status===403||e.code==='STORE_SELECTION_CHANGED');conceal(errorText(e),lost);}
    return null;
   }finally{if(current())reading=false;}
  }
  refresh.current=load;const poll=()=>{if(!reading&&!waiting.current)void load();};
  const suspend=()=>{seq++;reading=false;clearTimeout(lease);conceal('归档状态需要重新核对。');};
  const resume=()=>{suspend();poll();};
  poll();const timer=setInterval(poll,grantRefreshMs);
  document.addEventListener('visibilitychange',resume);addEventListener('online',resume);addEventListener('offline',suspend);addEventListener('pagehide',suspend);addEventListener('pageshow',resume);
  return()=>{ac.abort();seq++;clearInterval(timer);clearTimeout(lease);deadline.current=0;document.removeEventListener('visibilitychange',resume);removeEventListener('online',resume);removeEventListener('offline',suspend);removeEventListener('pagehide',suspend);removeEventListener('pageshow',resume);};
 },[base,query,open]);
 function grantReady(d:Extract<Decision,{kind:'grant'}>){
  const grant=data?.grants.find(g=>g.userId===d.user.user_id);
  return role==='admin'&&data?.staff.some(x=>x.user_id===d.user.user_id)&&(grant?.version??0)===d.expectedVersion&&(grant?.status==='active')!==d.enabled;
 }
 function stage(d:Decision){
  if(!data||!freshAt(deadline.current)||waiting.current||retry)return;
  if(d.kind==='grant'&&!grantReady(d))return;
  if(d.kind==='verify'&&!findArchive(data,d.archive.archiveId,d.archive.sha256))return;
  if(d.kind==='exit'&&!canConfirmExit(data,d.archive))return;
  setNotice('');setDecision(d);
 }
 async function submit(){
  if(waiting.current||!same()||!valid||!life.current||!data||!freshAt(deadline.current))return;
  const d=retry?.decision??decision;if(!d)return;
  if(d.kind==='grant'&&(role!=='admin'||(!retry&&!grantReady(d))))return;
  if(!retry&&d.kind==='verify'&&!findArchive(data,d.archive.archiveId,d.archive.sha256))return;
  if(!retry&&d.kind==='exit'&&!canConfirmExit(data,d.archive))return;
  const body={role,selectionVersion,...(d.kind==='grant'?{}:{authorizationVersion:data.authorizationVersion}),...(d.kind==='grant'?{userId:d.user.user_id,enabled:d.enabled,expectedVersion:d.expectedVersion}:d.kind==='create'?{kind:d.archiveKind}:d.kind==='verify'?{sha256:d.archive.sha256}:{archiveId:d.archive.archiveId,sha256:d.archive.sha256})};
  const path=base+(d.kind==='grant'?'/grants':d.kind==='create'?'/backups':d.kind==='verify'?'/backups/'+encodeURIComponent(d.archive.archiveId)+'/verify':'/exit/confirm');
  const a=retry??{id:crypto.randomUUID(),path,body,decision:d},gen=generation.current;
  if(d.kind!=='grant'&&a.body.authorizationVersion!==data.authorizationVersion)return;
  waiting.current=true;setBusy(true);setRetry(a);setNotice('');
  try{
   const result=await identityRequest<Archive&{state?:string;userId?:string;status?:string;version?:number}>(a.path,a.body,AbortSignal.any([life.current.signal,AbortSignal.timeout(30000)]),a.id);
   if(!same()||gen!==generation.current)return;
   if(d.kind==='grant'?(!result||result.userId!==d.user.user_id||result.status!==(d.enabled?'active':'revoked')||!Number.isSafeInteger(result.version)||result.version!==d.expectedVersion+1):d.kind==='create'?(!archiveValid(result)||result.kind!==d.archiveKind):(!result||result.archiveId!==d.archive.archiveId||result.sha256!==d.archive.sha256||(d.kind==='verify'?result.verified!==true:result.state!=='retention_pending')))throw Error('invalid receipt');
   const current=await refresh.current();
   if(!same()||gen!==generation.current||!current||!freshAt(deadline.current))return;
   if(d.kind==='grant'){if(!current.grants.some(g=>g.userId===d.user.user_id&&g.status===(d.enabled?'active':'revoked')&&g.version===result.version))throw Error('grant receipt not confirmed');}
   else {const row=findArchive(current,result.archiveId,result.sha256);
   if(!row||(d.kind==='verify'&&!row.verified)||(d.kind==='exit'&&current.exitState!=='retention_pending'))throw Error('receipt not confirmed');}
   setRetry(null);setDecision(null);
   setNotice(d.kind==='grant'?(d.enabled?'独立授权已登记。':'独立授权已撤销。'):d.kind==='create'?'归档已确认生成，当前完整性状态见归档列表。':d.kind==='verify'?'归档完整性已核对。这不是实际恢复验收。':'已记录退出保留准备，营业状态与既有数据未改变。');
  }catch(e){
   if(!same()||gen!==generation.current)return;
   if(e instanceof ClientIdentityError&&e.status>=400&&e.status<500&&e.code!=='OPERATION_CONFLICT'){
    setRetry(null);setDecision(null);setNotice(errorText(e));void refresh.current();
   }else setNotice('结果未确认，请保留本页，以原操作号核对；不要另起一笔。原营业数据不动。');
  }finally{waiting.current=false;if(same())setBusy(false);}
 }
 if(!valid)return null;
 const ready=!!data&&freshAt(deadline.current);
 return <section className="s05-panel" aria-label="本店备份与退出准备"><header className="s05-heading"><h2>备份与退出准备</h2><button type="button" disabled={busy} onClick={()=>{setDecision(null);void refresh.current();}}>刷新归档状态</button></header>
 <p>门店：{property.display_name} · {property.property_id} · {role==='admin'?'本店管理员':'本店经理（需独立授权）'}</p>
 <p>仅本店归档、完整性校验与退出保留准备。不提供生产恢复切换、真实退出、删除或外发；隔离恢复需另行核验。正式客户数据下载尚未开放；仅合成隔离演练导出。</p>
 {notice&&<p role="status">{notice}</p>}{error?<p role="alert">{error}</p>:!data&&<p role="status">正在核对本店归档…</p>}
 {ready&&data&&<>{role==='admin'&&<section aria-label="本店经理独立授权"><h3>本店经理独立授权</h3><p>仅当前合法经理，获独立授权方可办理本店归档及退出准备；经理不能自行授权。</p>
 {!data.staff.length?<p>暂无可授权经理。</p>:<ul className="s05-archives">{data.staff.map(user=>{const grant=data.grants.find(g=>g.userId===user.user_id),active=grant?.status==='active';return <li key={user.user_id}><strong>{user.account_name}</strong> · {active?'已授权':'未授权'}<br/>
 <button type="button" disabled={busy||!!retry||!!decision} onClick={()=>stage({kind:'grant',user,enabled:!active,expectedVersion:grant?.version??0})}>{active?'撤销独立授权':'授予独立授权'}</button></li>;})}</ul>}</section>}<p>退出准备：{data.exitState==='retention_pending'?'已记录保留准备，尚未正式退出':'未确认'}</p>
 <div className="s05-actions"><button type="button" disabled={busy||!!retry||!!decision} onClick={()=>stage({kind:'create',archiveKind:'backup'})}>生成单店备份包</button>
 <button type="button" disabled={busy||!!retry||!!decision||data.exitState!=='none'} onClick={()=>stage({kind:'create',archiveKind:'exit'})}>生成退出导出包</button></div>
 <h3>最近归档（最多 50 项）</h3>{!data.backups.length?<p>暂无归档。</p>:<ul className="s05-archives">{data.backups.map(a=><li key={a.archiveId}>
 <strong>{names[a.kind]}</strong> · {a.verified?'完整性已校验':'待校验'} · {a.exported?'已隔离演练导出':'尚未隔离演练导出'}<br/><small>{new Date(a.createdAt).toISOString()} · {a.archiveId}</small><br/>
 <small>摘要：{a.sha256}</small><p>业务表 {Object.keys(a.tableCounts).length} 项 · 附件 {a.attachmentCount} 项</p>
 <div className="s05-actions"><button type="button" disabled={busy||!!retry||!!decision} onClick={()=>stage({kind:'verify',archive:a})}>校验归档</button>
 {a.kind==='exit'&&!a.exported&&<small>须由隔离运维演练实际导出后，刷新方可确认退出保留准备。</small>}{a.kind==='exit'&&<button type="button" disabled={busy||!!retry||!!decision||!canConfirmExit(data,a)} onClick={()=>stage({kind:'exit',archive:a})}>确认退出保留准备</button>}</div>
 </li>)}</ul>}</>}
 {decision&&ready&&!retry&&<section className="s05-confirm" aria-label="归档操作确认"><h3>确认操作</h3><p>{property.display_name}：{description(decision)}</p>{decision.kind!=='create'&&decision.kind!=='grant'&&<p>归档编号 {decision.archive.archiveId}<br/>摘要 {decision.archive.sha256}</p>}
 <div className="s05-actions"><button type="button" disabled={busy} onClick={()=>void submit()}>确认办理</button><button type="button" disabled={busy} onClick={()=>setDecision(null)}>返回</button></div></section>}
 {retry&&<section className="s05-confirm" aria-label="未确认归档请求"><p>原操作号：{retry.id}。结果未确认，不能另起一笔。</p><button type="button" disabled={busy||!ready} onClick={()=>void submit()}>以原操作号重试</button></section>}
 </section>;
}
