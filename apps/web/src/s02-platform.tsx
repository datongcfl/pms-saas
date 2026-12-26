import React,{useCallback,useEffect,useRef,useState,type FormEvent} from 'react';
import {beginLogout,boundary,hasSharedBoundaryStorage,publishIdentity,watchBoundary} from './session-boundary.js';
import {ClientIdentityError,identityRequest} from './identity-client.js';
import {dateText,statusNames} from './s01-form.js';
import {action,freshAt,grantFreshMs,grantFreshUntil,grantRefreshMs,grantShape,inScope,usable,uuid,validPage,type Grant} from './s02-model.js';
import {message,Pages,usePages,useRead,type Page} from './s02-common.js';
import './s01.css';
import './s02.css';

type Operator={operatorId:string;displayName:string};
type Result={grantId:string;tenantId:string;propertyId:string;action:string;diagnostics:{roomCount:number}};
function StatusLookup(){
 const [value,set]=useState(''),[id,check]=useState(''),[i,repeat]=useState(0);
 const status=useRead<{status:string}>(id?'/platform/support/status/'+encodeURIComponent(id):null,i,r=>{if(!Object.hasOwn(statusNames,r.status))throw Error('service status');});
 return <form aria-label="服务状态查询" onSubmit={e=>{e.preventDefault();check(value.trim());repeat(n=>n+1);}}><label>客户编号<input value={value} onChange={e=>{set(e.target.value);check('');}}/></label>
 <button disabled={!uuid(value.trim())}>查询服务状态</button>{status.data&&<p>服务状态：{statusNames[status.data.status]}</p>}{status.error&&<p role="alert">{status.error}</p>}</form>;
}
function SupportWork({me,deny}:{me:Operator;deny:()=>void}){
 const pages=usePages(),cursor=pages.cursor;
 const [rows,setRows]=useState<Page<Grant>|null>(null),[out,setOut]=useState<Result|null>(null),[note,setNote]=useState(''),[busy,setBusy]=useState(false);
 const generation=useRef(0),readGen=useRef(0),fetchGen=useRef(0),readLock=useRef(false),fetchPending=useRef(false);
 const deadline=useRef(0),leaseTimer=useRef<ReturnType<typeof setTimeout>|undefined>(undefined);
 const listPath='/platform/support/grants'+(cursor?'?before='+encodeURIComponent(cursor):'');
 const clean=useCallback(()=>{clearTimeout(leaseTimer.current);leaseTimer.current=undefined;deadline.current=0;++readGen.current;++fetchGen.current;fetchPending.current=false;setOut(null);setRows(null);readLock.current=false;setBusy(false);},[]);
 const load=useCallback(async(signal?:AbortSignal)=>{
  const n=++fetchGen.current,g=generation.current,started=Date.now(),startedMonotonic=performance.now();fetchPending.current=true;const still=()=>!signal?.aborted&&n===fetchGen.current&&g===generation.current;
  try{
   const r=await identityRequest<Page<Grant>>(listPath,undefined,AbortSignal.any([...(signal?[signal]:[]),AbortSignal.timeout(7000)]));
   if(!still())return;
   validPage(r,x=>grantShape(x)&&x.operatorId===me.operatorId&&x.status==='active');
   const items=r.items.filter(x=>usable(x));const until=grantFreshUntil(items,started);
   const remaining=Math.min(until-Date.now(),grantFreshMs-(performance.now()-startedMonotonic));
   if(remaining<=0)throw Error('authorization check is stale');
   clearTimeout(leaseTimer.current);deadline.current=until;
   leaseTimer.current=setTimeout(()=>{clean();setNote('授权已到期或未能持续核对，诊断已隐藏。');},remaining);
   setNote('');setRows({...r,items});
   setOut(old=>old&&items.some(x=>x.grantId===old.grantId&&inScope(x,old))?old:null);
   return items;
  }catch(e){if(!still())return;clean();setNote(message(e));if(e instanceof ClientIdentityError&&e.status===401)deny();}
  finally{if(n===fetchGen.current)fetchPending.current=false;}
 },[listPath,me.operatorId,clean,deny]);
 useEffect(()=>{
  const ac=new AbortController();++generation.current;clean();setNote('');
  const poll=()=>{if(!ac.signal.aborted&&!document.hidden&&navigator.onLine&&!readLock.current&&!fetchPending.current)void load(ac.signal);};
  const timer=setInterval(poll,grantRefreshMs);
  const change=()=>{clean();poll();};
  const suspended=()=>clean();
  document.addEventListener('visibilitychange',change);addEventListener('focus',change);addEventListener('online',change);addEventListener('offline',suspended);addEventListener('pagehide',suspended);addEventListener('pageshow',change);
  poll();
  return()=>{ac.abort();clearInterval(timer);clearTimeout(leaseTimer.current);deadline.current=0;++generation.current;++readGen.current;++fetchGen.current;document.removeEventListener('visibilitychange',change);removeEventListener('focus',change);removeEventListener('online',change);removeEventListener('offline',suspended);removeEventListener('pagehide',suspended);removeEventListener('pageshow',change);};
 },[load,clean]);
 async function read(g:Grant){
  if(readLock.current||!freshAt(deadline.current)||!usable(g))return;
  const n=++readGen.current,stamp=generation.current;const current=()=>n===readGen.current&&stamp===generation.current;
  readLock.current=true;setOut(null);setBusy(true);setNote('');
  try{
   const r=await identityRequest<Result>('/platform/support/grants/'+encodeURIComponent(g.grantId)+'/read',
     {action,tenantId:g.tenantId,propertyId:g.propertyId},AbortSignal.timeout(10000));
   if(!current())return;
   if(!inScope(r,g)||r.grantId!==g.grantId||r.action!==action||!Number.isSafeInteger(r.diagnostics?.roomCount)||r.diagnostics.roomCount<0)throw Error('unconfirmed projection');
   // A read response may be late. Reconfirm the currently valid, same-scope grant.
   const active=await load();if(!current())return;
   if(!freshAt(deadline.current)||!active?.some(x=>x.grantId===g.grantId&&inScope(x,g)&&usable(x))){setNote('当前授权未能核对，未显示诊断结果。');return;}
   setOut({grantId:g.grantId,tenantId:g.tenantId,propertyId:g.propertyId,action,diagnostics:{roomCount:r.diagnostics.roomCount}});
  }catch(e){if(current()){clean();setNote(message(e));if(e instanceof ClientIdentityError&&e.status===401)deny();else void load();}}
  finally{if(current()){readLock.current=false;setBusy(false);}}
 }
 return <section aria-label="客服工作台"><p>客服：{me.displayName} · 客服编号：{me.operatorId}</p>
 <div className="s01-layout"><section className="s01-list"><h2>服务状态</h2><p>没有本店授权时，只能凭客户编号核对服务状态。</p><StatusLookup/></section>
 <section className="s01-detail" data-testid="s02-support-grants"><header className="s01-heading"><h2>我的门店授权</h2><button onClick={()=>{clean();setNote('');void load();}}>刷新授权</button></header>
 {!rows?<p role="status">{note||'正在核对有效授权…'}</p>:rows.items.length?<ul>{rows.items.map(g=><li key={g.grantId}>客户：{g.tenantId}<br/>门店：{g.propertyId}<br/>房间目录诊断 · 有效至 {dateText(g.expiresAt)}（北京时间）<br/>
 <button type="button" data-testid="s02-read-diagnostic" disabled={busy||!usable(g)} onClick={()=>void read(g)}>读取脱敏诊断</button></li>)}</ul>:<p>暂无有效授权。</p>}
 <Pages p={pages} next={rows?.nextBefore} label="客服授权分页"/>
 {out&&freshAt(deadline.current)&&rows?.items.some(g=>g.grantId===out.grantId&&inScope(g,out)&&usable(g))&&<section aria-label="脱敏运行诊断"><h3>脱敏运行诊断</h3><p>门店：{out.propertyId}<br/>房间数量：{out.diagnostics.roomCount}</p></section>}
 {note&&rows&&<p role="status">{note}</p>}</section></div></section>;
}

function SupportSession({sync}:{sync:()=>void}){
 const [me,setMe]=useState<Operator|null>(null),[checked,setChecked]=useState(false),[err,setErr]=useState(''),[busy,setBusy]=useState(false);
 const [seq,reload]=useState(0),live=useRef(true);
 const deny=useCallback(()=>{setMe(null);setChecked(true);setErr('请使用专用客服账号登录。');},[]);
 useEffect(()=>{live.current=true;return()=>{live.current=false;};},[]);
 useEffect(()=>{
  if(boundary().pending||boundary().phase==='signed-out'||!hasSharedBoundaryStorage()){setChecked(true);return;}
  const ac=new AbortController();
  void identityRequest<{supportOperator?:Operator}>('/me/properties',undefined,AbortSignal.any([ac.signal,AbortSignal.timeout(10000)])).then(r=>{
   if(ac.signal.aborted)return;
   if(!r.supportOperator||!uuid(r.supportOperator.operatorId)||!r.supportOperator.displayName){deny();return;}
   setMe(r.supportOperator);setChecked(true);setErr('');
  }).catch(e=>{if(!ac.signal.aborted){setMe(null);setChecked(true);if(!(e instanceof ClientIdentityError&&e.status===401))setErr(message(e));}});
  return()=>ac.abort();
 },[seq,deny]);
 async function login(e:FormEvent<HTMLFormElement>){
  e.preventDefault();const f=new FormData(e.currentTarget),b=boundary();setBusy(true);setErr('');
  try{await identityRequest('/auth/login',{account:String(f.get('account')??''),password:String(f.get('password')??'')});
   if(live.current&&boundary().stamp===b.stamp&&publishIdentity('refresh',b.pending))sync();
  }catch(e){if(live.current)setErr(message(e));}finally{if(live.current)setBusy(false);}
 }
 async function logout(){const lock=beginLogout();sync();try{await identityRequest('/auth/logout',{});if(publishIdentity('signed-out',lock))sync();}catch{sync();}}
 return <main className="s01-portal s02-portal"><header className="s01-heading"><div><small>栖云智宿</small><h1>平台客服</h1></div>{me&&<button onClick={()=>void logout()}>退出客服台</button>}</header>
 {boundary().pending?<p role="alert">退出尚未确认，已锁屏。 <button onClick={()=>void logout()}>重试退出</button></p>:me?<SupportWork me={me} deny={deny}/>:!checked?<p role="status">正在核对客服身份…</p>:<form aria-label="客服登录" className="s01-login" onSubmit={login}><h2>客服登录</h2><p>客服身份与门店岗位、订阅运营分开。</p>
 <label>账号<input name="account" required autoComplete="username"/></label><label>密码<input name="password" type="password" required autoComplete="current-password"/></label><button disabled={busy}>登录客服台</button></form>}
 {err&&<p role="alert">{err} <button onClick={()=>reload(v=>v+1)}>重新核对身份</button></p>}</main>;
}
export function SupportDesk(){const [stamp,set]=useState(()=>boundary().stamp);const sync=useCallback(()=>set(boundary().stamp),[]);useEffect(()=>watchBoundary(sync),[sync]);return <SupportSession key={stamp} sync={sync}/>;}
