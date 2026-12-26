import React,{useCallback,useEffect,useRef,useState,type FormEvent} from 'react';
import {beginLogout,boundary,hasSharedBoundaryStorage,publishIdentity,watchBoundary} from './session-boundary.js';
import {ClientIdentityError,identityRequest} from './identity-client.js';
import {actionNames,dateText,statusNames} from './s01-form.js';
import {customerPath,subscriptionError,type Detail,type RecordRow,type Summary} from './s01-client.js';
import {SubscriptionChange} from './s01-change.js';
import './s01.css';

const stateText=(s:string)=>statusNames[s]??'待核对';
function CustomerDetail({id,onDenied,onUpdate}:{id:string;onDenied:()=>void;onUpdate:()=>void}){
  const [row,setRow]=useState<Detail|null>(null),[older,setOlder]=useState<RecordRow[]>([]),[before,setBefore]=useState<number|null>(null);
  const [rev,setRev]=useState(0),[err,setErr]=useState(''),[loading,setLoading]=useState(false);
  const seq=useRef(0);
  useEffect(()=>{
    const abort=new AbortController(); const gen=++seq.current;
    setErr('');setLoading(true);setOlder([]);setBefore(null);
    void identityRequest<Detail>(customerPath(id),undefined,abort.signal).then(r=>{
      if(abort.signal.aborted||gen!==seq.current)return;
      if(r.tenantId!==id||!Array.isArray(r.ledger))throw new Error('scope mismatch');
      setRow(r);setBefore(r.nextBeforeVersion);
    }).catch(e=>{if(abort.signal.aborted||gen!==seq.current)return;setRow(null);
      if(e instanceof ClientIdentityError&&(e.status===401||e.status===403))onDenied();else setErr(subscriptionError(e));})
      .finally(()=>{if(!abort.signal.aborted&&gen===seq.current)setLoading(false);});
    return()=>{abort.abort();++seq.current;};
  },[id,rev,onDenied]);
  async function more(){
    if(before===null||loading)return;
    const gen=seq.current;setLoading(true);setErr('');
    try{
      const r=await identityRequest<Detail>(customerPath(id)+'?beforeVersion='+before);
      if(gen!==seq.current)return;
      if(r.tenantId!==id||!Array.isArray(r.ledger))throw new Error('scope mismatch');
      setOlder(existing=>[...existing,...r.ledger]);setBefore(r.nextBeforeVersion);
    }catch(e){if(gen===seq.current){if(e instanceof ClientIdentityError&&(e.status===401||e.status===403))onDenied();else setErr(subscriptionError(e));}}
    finally{if(gen===seq.current)setLoading(false);}
  }
  const refresh=()=>{setRev(n=>n+1);onUpdate();};
  return <section aria-label="客户服务详情" className="s01-detail">
    {row?<><header className="s01-heading"><div><small>客户服务档案</small><h2>{row.displayName}</h2></div><button onClick={refresh} disabled={loading}>刷新档案</button></header>
      <p>客户编号：{row.tenantId}</p>
      <dl><dt>服务状态</dt><dd>{stateText(row.status)}</dd><dt>新增销售</dt><dd>{row.salesAllowed?'可办理':'受限'}</dd>
        <dt>有效至（北京时间）</dt><dd>{dateText(row.validUntil)}</dd>
        {row.graceUntil&&<><dt>宽限截止（北京时间）</dt><dd>{dateText(row.graceUntil)}</dd></>}
        <dt>门店额度（已用 / 上限）</dt><dd>{row.propertyCount} / {row.maxProperties??'未设上限'}</dd>
        <dt>房间额度（已用 / 上限）</dt><dd>{row.roomCount} / {row.maxRooms??'未设上限'}</dd></dl>
      <SubscriptionChange customer={row} onDenied={onDenied} onChange={refresh}/>
      <section aria-label="订阅审计"><h3>订阅审计</h3>
        {row.ledger.length===0?<p>暂无人工办理记录。</p>:<ol>{[...row.ledger,...older].map(r=><li key={r.operationId}><strong>{actionNames[r.action]??'服务变更'}</strong> · {dateText(r.createdAt)}<br/>经办人：{r.actorId} · 凭证：{r.reference}<br/><small>操作号：{r.operationId}</small></li>)}</ol>}
        {before!=null&&<button disabled={loading} onClick={()=>void more()}>更早记录</button>}
      </section></>:loading?<p role="status">正在读取客户档案…</p>:<button onClick={()=>setRev(n=>n+1)}>重新读取档案</button>}
    {err&&<p role="alert">{err}</p>}
  </section>;
}
function PlatformSession({sync}:{sync:()=>void}){
  const [items,setItems]=useState<Summary[]|null>(null),[selected,setSelected]=useState(''),[rev,setRev]=useState(0);
  const [pages,setPages]=useState<(string|null)[]>([null]),[nextAfter,setNextAfter]=useState<string|null>(null);
  const after=pages[pages.length-1];
  const [loggedOut,setLoggedOut]=useState(false),[message,setMessage]=useState(''),[busy,setBusy]=useState(false);
  const live=useRef(true);const authStamp=boundary().stamp;
  useEffect(()=>{live.current=true;return()=>{live.current=false;};},[]);
  const denied=useCallback(()=>{setItems(null);setSelected('');setLoggedOut(true);setMessage('请使用获得平台运营权限的账号登录。');},[]);
  useEffect(()=>{
    if(boundary().pending||boundary().phase==='signed-out'||!hasSharedBoundaryStorage()){setLoggedOut(true);return;}
    const abort=new AbortController();
    void identityRequest<{items:Summary[];nextAfter:string|null}>('/platform/subscriptions'+(after?'?after='+encodeURIComponent(after):''),undefined,abort.signal).then(r=>{
      if(abort.signal.aborted)return;
      if(!Array.isArray(r.items))throw new Error('invalid list');
      setNextAfter(r.nextAfter??null);setItems(r.items);setLoggedOut(false);setMessage('');
      setSelected(previous=>r.items.some(x=>x.tenantId===previous)?previous:'');
    }).catch(e=>{
      if(abort.signal.aborted)return;
      setItems(null);setSelected('');
      if(e instanceof ClientIdentityError&&(e.status===401||e.status===403)){setLoggedOut(true);setMessage(e.status===403?subscriptionError(e):'');}
      else setMessage(subscriptionError(e));
    });
    return()=>abort.abort();
  },[rev,after]);
  function turn(next:boolean){
    setItems(null);setSelected('');setNextAfter(null);setMessage('');
    setPages(old=>next&&nextAfter?[...old,nextAfter]:old.length>1?old.slice(0,-1):old);
  }
  async function login(e:FormEvent<HTMLFormElement>){
    e.preventDefault();const fields=new FormData(e.currentTarget),pending=boundary().pending;
    setBusy(true);setMessage('');
    try {
      await identityRequest('/auth/login',{account:String(fields.get('account')??''),password:String(fields.get('password')??'')});
      if(live.current&&boundary().stamp===authStamp&&publishIdentity('refresh',pending))sync();
    }catch(error){if(live.current)setMessage(subscriptionError(error));}finally{if(live.current)setBusy(false);}
  }
  async function logout(){
    const lock=beginLogout();sync();
    try{await identityRequest('/auth/logout',{});if(publishIdentity('signed-out',lock))sync();}
    catch{sync();}
  }
  return <main className="s01-portal"><header className="s01-heading"><div><small>栖云智宿</small><h1>平台运营</h1></div>
    {items&&<button onClick={()=>void logout()}>退出平台</button>}</header>
    {boundary().pending&&<p role="alert">退出尚未确认，已锁屏。 <button onClick={()=>void logout()}>重试退出</button></p>}
    {loggedOut?<form className="s01-login" aria-label="平台运营登录" onSubmit={login}>
      <h2>运营账号登录</h2><p>此入口只办理客户服务。门店岗位不等于平台权限。</p>
      <label>运营账号<input name="account" required autoComplete="username"/></label>
      <label>密码<input name="password" type="password" required autoComplete="current-password"/></label><button disabled={busy}>登录平台</button></form>:
      items?<div className="s01-layout"><section aria-label="客户清单" className="s01-list"><div className="s01-heading"><h2>客户清单</h2><button onClick={()=>setRev(n=>n+1)}>刷新清单</button></div>
        {items.length?<ul>{items.map(r=><li key={r.tenantId}><button aria-pressed={selected===r.tenantId} onClick={()=>setSelected(r.tenantId)}>
          <strong>{r.displayName}</strong><small>{stateText(r.status)}</small></button></li>)}</ul>:<p>暂无已开通客户。客户主体及首店须按受控开通流程创建。</p>}
        {(pages.length>1||nextAfter)&&<nav className="s01-buttons" aria-label="客户清单分页">{pages.length>1&&<button onClick={()=>turn(false)}>上一页客户</button>}{nextAfter&&<button onClick={()=>turn(true)}>下一页客户</button>}</nav>}</section>
        {selected?<CustomerDetail key={selected} id={selected} onDenied={denied} onUpdate={()=>setRev(n=>n+1)}/>:<section className="s01-detail"><h2>客户服务档案</h2><p>从清单选择客户，查看订阅、额度和办理记录。</p></section>}</div>:
      !message&&<p role="status">正在核对运营权限…</p>}
    {message&&<p role="alert">{message} {!loggedOut&&<button onClick={()=>setRev(n=>n+1)}>重试</button>}</p>}
  </main>;
}
export function PlatformDesk(){
  const [stamp,setStamp]=useState(()=>boundary().stamp);
  const sync=useCallback(()=>setStamp(boundary().stamp),[]);
  useEffect(()=>watchBoundary(sync),[sync]);
  return <PlatformSession key={stamp} sync={sync}/>;
}
