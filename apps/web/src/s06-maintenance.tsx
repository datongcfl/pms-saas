import React, {useEffect, useRef, useState} from 'react';
import {c09Request, operationMessage} from './c09-finance.js';
import {ClientIdentityError, identityRequest, type IdentityView} from './identity-client.js';
import {boundary, watchBoundary} from './session-boundary.js';
import {freshAt, grantFreshMs, grantRefreshMs, uuid} from './s02-model.js';
import './s06-maintenance.css';

type Status = {enabled:boolean; version:number};
type Decision = {enabled:boolean; expectedVersion:number};
type Attempt = Decision & {id:string};
const valid=(x:Status):boolean=>!!x&&typeof x.enabled==='boolean'&&Number.isSafeInteger(x.version)&&x.version>=0;
const pendingPrefix='pms.s06.maintenance.pending.v1:';
function readAttempt(key:string):Attempt|null{
 const raw=sessionStorage.getItem(key);if(raw===null)return null;
 const a=JSON.parse(raw) as Attempt;
 if(!a||typeof a!=='object'||Object.keys(a).length!==3||!uuid(a.id)||typeof a.enabled!=='boolean'||
    !Number.isSafeInteger(a.expectedVersion)||a.expectedVersion<0||a.expectedVersion>=2147483647)throw Error('invalid pending maintenance attempt');
 return {id:a.id,enabled:a.enabled,expectedVersion:a.expectedVersion};
}
function writeAttempt(key:string,a:Attempt|null){
 if(a)sessionStorage.setItem(key,JSON.stringify({id:a.id,enabled:a.enabled,expectedVersion:a.expectedVersion}));
 else sessionStorage.removeItem(key);
 const stored=readAttempt(key);
 if(a?(stored?.id!==a.id||stored.enabled!==a.enabled||stored.expectedVersion!==a.expectedVersion):stored!==null)throw Error('pending maintenance storage did not confirm');
}
// A refresh retains this tab's exact current identity/selection/role. Other
// scopes in that tab are never promoted into the current role or property.
function discardOtherAttempts(current:string|null){
 const keys:string[]=[];for(let i=0;i<sessionStorage.length;i++){const k=sessionStorage.key(i);if(k?.startsWith(pendingPrefix)&&k!==current)keys.push(k);}
 for(const k of keys)sessionStorage.removeItem(k);
}
const storageFailure='无法可靠保存本店维护操作号。暂不发送新变更，请核对浏览器存储权限。';

// The server owns write exclusion; this is only a fresh, scoped status and the
// explicitly confirmed administrator control. Reads/recovery remain available.
export function StoreMaintenance({view,role}:{view:IdentityView;role:string}) {
  const property=view.selected!;
  const [status,setStatus]=useState<Status|null>(null),[error,setError]=useState('');
  const [decision,setDecision]=useState<Decision|null>(null),[attempt,setAttempt]=useState<Attempt|null>(null);
  const [busy,setBusy]=useState(false),[notice,setNotice]=useState('');
  const [validScope,setValidScope]=useState(true),[supported,setSupported]=useState(false),[storageReady,setStorageReady]=useState(false);
  const support=useRef<boolean|null>(null);
  const life=useRef<AbortController|null>(null),stamp=useRef(boundary().stamp),active=useRef(false),waiting=useRef(false);
  const pendingKey=pendingPrefix+JSON.stringify([view.id,property.tenant_id,property.property_id,view.selectionVersion,role,stamp.current]);
  const expiry=useRef(0),currentStatus=useRef<Status|null>(null), refresh=useRef<()=>Promise<Status|null>>(async()=>null);
  const same=()=>active.current&&!boundary().pending&&boundary().stamp===stamp.current;
  const clear=(message:string)=>{
    expiry.current=0;currentStatus.current=null;setStatus(null);setDecision(null);setError(message);
  };
  function forgetAttempt(){
    try{writeAttempt(pendingKey,null);setAttempt(null);return true;}
    catch{setStorageReady(false);return false;}
  }
  useEffect(()=>{
    const abort=new AbortController();life.current=abort;active.current=true;
    try{
      discardOtherAttempts(role==='admin'?pendingKey:null);
      if(role==='admin'){setAttempt(readAttempt(pendingKey));setStorageReady(true);}
    }catch{if(role==='admin'){setStorageReady(false);setNotice(storageFailure);}}
    let seq=0,reading=false,lease:ReturnType<typeof setTimeout>|undefined;
    const cancelRead=()=>{++seq;reading=false;clearTimeout(lease);};
    const invalidate=()=>{if(!same()){active.current=false;abort.abort();cancelRead();clear('');try{writeAttempt(pendingKey,null);}catch{/* inaccessible record cannot be reused across a changed scope */}setAttempt(null);setNotice('');setValidScope(false);}};
    const stop=watchBoundary(invalidate);
    const current=(n:number)=>same()&&!abort.signal.aborted&&n===seq;
    async function load():Promise<Status|null>{
      if(support.current===false||!same()||abort.signal.aborted||document.hidden||!navigator.onLine)return null;
      const n=++seq,started=performance.now(),wall=Date.now();reading=true;
      try{
        const path='/properties/'+encodeURIComponent(property.property_id)+'/store-maintenance?role='+encodeURIComponent(role)+'&selectionVersion='+view.selectionVersion;
        const result=await identityRequest<Status>(path,undefined,AbortSignal.any([abort.signal,AbortSignal.timeout(grantFreshMs)]));
        if(!current(n))return null;
        if(!valid(result))throw Error('invalid maintenance state');
        support.current=true;setSupported(true);
        const remaining=Math.min(grantFreshMs-(performance.now()-started),wall+grantFreshMs-Date.now());
        if(remaining<=0)throw Error('stale maintenance state');
        const prior=currentStatus.current;
        if(prior&&result.version<prior.version)throw Error('stale version');
        clearTimeout(lease);expiry.current=Date.now()+remaining;
        const deadline=expiry.current;
        lease=setTimeout(()=>{if(same()&&!abort.signal.aborted&&expiry.current===deadline)clear('本店维护状态未能持续核对。请刷新后再确认业务。');},remaining);
        if(prior&&(prior.version!==result.version||prior.enabled!==result.enabled))setDecision(null);
        currentStatus.current=result;setStatus(result);setError('');
        setNotice(v=>v==='当前维护权限未确认；旧请求仍不可当作成功或拒绝。'?'':v);return result;
      }catch(e){
        if(current(n)){
          clearTimeout(lease);
          if(support.current===null&&e instanceof ClientIdentityError&&e.status===404){support.current=false;setSupported(false);return null;}
          setSupported(true);clear('暂无法核对本店维护状态，请刷新。');
          if(e instanceof ClientIdentityError&&([401,403].includes(e.status)||e.code==='STORE_SELECTION_CHANGED'))setNotice('当前维护权限未确认；旧请求仍不可当作成功或拒绝。');
        }
        return null;
      }finally{if(current(n))reading=false;}
    }
    refresh.current=load;
    const poll=()=>{if(!reading&&!waiting.current)void load();};
    const suspend=()=>{cancelRead();clear('本店维护状态需要重新核对。');};
    const resume=()=>{suspend();poll();};
    poll();const timer=setInterval(poll,grantRefreshMs);
    addEventListener('online',resume);addEventListener('offline',suspend);addEventListener('pagehide',suspend);addEventListener('pageshow',resume);
    document.addEventListener('visibilitychange',resume);
    return()=>{active.current=false;abort.abort();cancelRead();expiry.current=0;stop();clearInterval(timer);
      // React unmount here means an explicit role/selection/entry departure.
      // Full page reload retains sessionStorage (pagehide only suspends reads).
      try{writeAttempt(pendingKey,null);}catch{/* changed scope cannot read the old key */}
      removeEventListener('online',resume);removeEventListener('offline',suspend);removeEventListener('pagehide',suspend);removeEventListener('pageshow',resume);document.removeEventListener('visibilitychange',resume);};
  },[]);

  const isReady=!!status&&freshAt(expiry.current);
  function stage(){
    const observed=currentStatus.current;
    if(role!=='admin'||!same()||!observed||!freshAt(expiry.current)||waiting.current||attempt||!storageReady)return;
    setNotice('');setDecision({enabled:!observed.enabled,expectedVersion:observed.version});
  }
  async function confirm(){
    if(role!=='admin'||!same()||!life.current||waiting.current||!navigator.onLine||document.hidden||!storageReady)return;
    const observed=currentStatus.current;
    if(!observed||!freshAt(expiry.current))return;
    let a:Attempt;
    try{
      const stored=readAttempt(pendingKey);
      // A retained original is authoritative even if the current render is
      // stale; never replace an unresolved operation with a newly minted ID.
      if(stored){if(!attempt||attempt.id!==stored.id){setAttempt(stored);setDecision(null);return;}a=stored;}
      else{
        if(attempt)throw Error('missing pending attempt');
        if(!decision||observed.version!==decision.expectedVersion||observed.enabled===decision.enabled)return;
        a={...decision,id:crypto.randomUUID()};writeAttempt(pendingKey,a);
      }
    }catch{setStorageReady(false);setNotice(storageFailure);return;}
    waiting.current=true;setBusy(true);setAttempt(a);setDecision(null);setNotice('');
    try{
      const receipt=await c09Request<Status>(view,'/store-maintenance',{body:{role,enabled:a.enabled,expectedVersion:a.expectedVersion,confirmed:true},op:a.id,signal:AbortSignal.any([life.current.signal,AbortSignal.timeout(30000)])});
      if(!same())return;
      if(!valid(receipt)||receipt.enabled!==a.enabled||receipt.version!==a.expectedVersion+1)throw Error('invalid maintenance receipt');
      // A historical replay may describe an older state. The current GET, not
      // that receipt, supplies the visible status and enables the next action.
      clear('正在重新核对本店维护状态。');
      const now=await refresh.current();if(!same())return;
      if(!forgetAttempt()){setNotice('原回执已确认，但无法清除本机操作号。不要另起一笔。');return;}
      setNotice(now&&now.version===receipt.version&&now.enabled===receipt.enabled?'本次维护状态变更已确认。':'原操作已确认；请以最新本店维护状态为准。');
    }catch(e){
      if(!same())return;
      if(e instanceof ClientIdentityError&&[400,409,422].includes(e.status)&&!['STORE_SELECTION_CHANGED','OPERATION_CONFLICT','REQUEST_FAILED','MAINTENANCE_BUSY'].includes(e.code)){
        if(!forgetAttempt()){setNotice(storageFailure);return;}clear('正在重新核对本店维护状态。');setNotice(operationMessage(e));void refresh.current();
      }else{clear('维护状态变更结果未确认，请核对。');setNotice(e instanceof ClientIdentityError&&e.code==='MAINTENANCE_BUSY'?'本店正在处理其他业务；原操作仍需核对，请保留原号稍候重试。':'结果未确认。请以原操作号核对；不要重复变更。');}
    }finally{waiting.current=false;if(same())setBusy(false);}
  }
  if(!supported||!validScope||(!same()&&life.current!==null))return null;
  return <section className="s06-maintenance" aria-label="本店维护状态" data-testid="s06-maintenance" data-state={!isReady?'unknown':status.enabled?'active':'normal'}>
    <div className="s06-maintenance-line"><p role="status">{isReady?
      <><strong>{status.enabled?'本店维护中':'本店未开启维护模式'}</strong>{status.enabled&&'。新增营业写入已暂停；原单查询、历史回执核对仍按岗位权限办理。'}</>:
      error||'正在核对本店维护状态…'}</p>
      <button type="button" disabled={busy} onClick={()=>{setDecision(null);void refresh.current();}}>刷新维护状态</button>
      {role==='admin'&&isReady&&!attempt&&<button type="button" disabled={busy||!!decision||!storageReady} data-testid="s06-maintenance-change" onClick={stage}>{status.enabled?'解除本店维护模式':'开始本店维护模式'}</button>}
    </div>
    {notice&&<p role="status">{notice}</p>}{role==='admin'&&!storageReady&&<p role="alert">{storageFailure}</p>}
    {role==='admin'&&isReady&&decision&&!attempt&&<section className="s06-maintenance-confirm" aria-label="确认维护状态变更">
      <p><strong>{property.display_name}</strong> · 当前状态版本 {decision.expectedVersion}</p>
      <p>{decision.enabled?'确认暂停本店新增营业写入？其他门店不受影响，合法查询与历史回执核对仍可办理。此操作不会恢复数据或切换服务。':'确认解除本店维护模式？系统仍会按原权限、库存和财务规则逐笔核对。'}</p>
      <div className="s06-maintenance-line"><button type="button" data-testid="s06-maintenance-confirm" disabled={busy} onClick={()=>void confirm()}>{decision.enabled?'确认开始维护':'确认解除维护'}</button>
        <button type="button" disabled={busy} onClick={()=>setDecision(null)}>返回</button></div>
    </section>}
    {role==='admin'&&attempt&&<section className="s06-maintenance-confirm" aria-label="未确认维护请求">{isReady?<><p>原操作号 <code>{attempt.id}</code>。不要另起一笔。</p>
      <button type="button" disabled={busy||!storageReady} onClick={()=>void confirm()}>以原操作号核对维护变更</button></>:<p>有一笔维护变更待核对。请先确认本店当前维护权限，勿另起一笔。</p>}</section>}
  </section>;
}
