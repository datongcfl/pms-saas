import React,{useState,useEffect,useCallback,useRef} from 'react';
import {createRoot} from 'react-dom/client';
import {identityRequest,identityMessage,roleLabel,ClientIdentityError,type IdentityView,type PropertyItem} from '../src/identity-client';
import {boundary,beginLogout,hasSharedBoundaryStorage,publishIdentity,watchBoundary} from '../src/session-boundary';
import {approvalFeedbackEvent,approvalOutcome,c09ScopeKey,c09Request,useC09Pending,operationMessage} from '../src/c09-finance';
import {C09PendingRecovery,useC09Read} from '../src/c09-operations';
import {OfflineGuide} from '../src/c09-offline-guide';
import {followProperty} from '../src/b07-live';
import {Rooms,Orders,Calendar} from './Board';
import {Tasks,Drawer,Setup} from './Tasks';
import {project,validate,validBalances,type Target,type Board,type Summary} from './model';
import {hotelMinute} from '../src/b01-time';
import {StoreMaintenance} from '../src/s06-maintenance';
import './style.css';

declare const __PMS_BUILD__:string;
const revision=__PMS_BUILD__.split('+').at(-1)??'local';
function BuildLabel(){
 const label=__PMS_BUILD__.includes('-dev+')?'开发版':'版本';
 return <small className="buildLabel" title={__PMS_BUILD__}>{label} · <code>{revision}</code></small>;
}

function BusinessDate({day}:{day?:string}){
 // The browser clock is for orientation only. All queries and actions use the store's business day.
 const beijing=hotelMinute(new Date().toISOString()).slice(0,10);
 return <span className="businessDate">营业日 <strong>{day??'待核对'}</strong>
  {day&&day!==beijing&&<small title="今日房态和跟进按门店营业日统计，夜审后推进营业日">北京日期 {beijing}</small>}
 </span>;
}

const icons:Record<string,string>={
 今日房态:'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
 排房日历:'M3 6h18v15H3zM3 11h18M8 3v5m8-5v5M7 15h2m3 0h2',
 有效订单:'M5 3h14v18H5zM9 8h6m-6 4h6m-6 4h3',
 历史订单:'M3 5v5h5M3 10a9 9 0 1 1 2 8M12 7v5l4 2',
 房务中心:'M3 18h18M5 18v-4a7 7 0 0 1 14 0v4M12 7V4M9 4h6M2 21h20',
 未结与待退:'M20 8H4a2 2 0 0 1 0-4h13v4M2 6v12a2 2 0 0 0 2 2h16V8m0 4h-6v4h6',
 交接班:'M3 8h17l-5-5M21 16H4l5 5',
 夜审:'M21 15A10 10 0 0 1 9 3a9.5 9.5 0 1 0 12 12Z',
 业务审批:'M5 4h14v17H5zM9 3h6v3H9zm-1 10 3 3 5-6',
 经营报表:'M4 20V10m6 10V4m6 16v-7m5 7H2',
 门店管理:'M4 9h16v12H4zM2 9l3-6h14l3 6M9 21v-7h6v7',
 问题反馈:'M3 4h18v13H9l-6 4zM7 9h10m-10 4h6',
 更多服务:'M4 6h16M4 12h16M4 18h16',
 刷新:'M20 4v6h-6M4 20v-6h6M4 10a8 8 0 0 1 15-2m1 6a8 8 0 0 1-15 2'
};
function Icon({name}:{name:string}){return <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d={icons[name]}/></svg>}
function Logo(){return <div className="logo"><svg width="32" height="32" viewBox="0 0 36 36" fill="none" aria-hidden="true"><circle cx="26" cy="9" r="5" fill="#ffc273"/><path d="M2 26 13 7l10 17H10l4-7 6 10h13" stroke="currentColor" strokeWidth="3.3" strokeLinejoin="round" strokeLinecap="round"/></svg>栖云智宿</div>}
function Login({run,busy,reauth=false}:{run:(p:string,b:object)=>void;busy:boolean;reauth?:boolean}){
 const [mode,set]=useState('登录');
 const login=mode==='登录',invite=mode==='接受邀请';
 return <>{!reauth&&<h1>{login?'登录门店':mode}</h1>}
 {invite&&<p>首次入职请设置密码。已有账号请先登录，在「选择门店与岗位」领取邀请，无需改密码。</p>}
 <form key={mode} aria-label={login?'员工登录':mode} onSubmit={e=>{e.preventDefault();run('/auth/'+(login?'login':invite?'invitations/claim':'recovery/claim'),Object.fromEntries(new FormData(e.currentTarget)));}}>
 <label>{login?'账号':invite?'邀请码':'找回码'}<input required autoComplete={login?'username':'one-time-code'} name={login?'account':'code'}/></label>
 <label>{login?'密码':'设置新密码'}<input required name="password" type="password" autoComplete={login?'current-password':'new-password'}/></label>
 <button className="primary" disabled={busy}>{mode}</button></form>
 {!reauth&&<div className="chips">{['登录','接受邀请','找回密码'].filter(x=>x!==mode).map(x=><button key={x} onClick={()=>set(x)}>{x}</button>)}</div>}</>
}
const me=()=>identityRequest<IdentityView>('/me/properties',undefined,AbortSignal.timeout(9000));
function Root(){
 const [v,show]=useState<IdentityView|null>(null),[role,choose]=useState(''),[busy,wait]=useState(true);
 const [error,warn]=useState(''),[notice,notify]=useState(''),[locked,lock]=useState(!!boundary().pending);
 const [reauth,authenticate]=useState(false);
 const stamp=useRef(boundary().stamp),epoch=useRef(0);
 const restore=useCallback(async()=>{
   const task=++epoch.current;
   show(null);choose('');wait(true);warn('');notify('');authenticate(false);
   try{
     const s=boundary();stamp.current=s.stamp;
     const blocked=!!s.pending||!hasSharedBoundaryStorage();
     lock(blocked);
     if(blocked||s.phase==='signed-out')return;
     const entry=await me();
     if(task!==epoch.current)return;
     show(entry);
     if(entry.selected?.roles.length===1)choose(entry.selected.roles[0]);
   }catch(e){if(task===epoch.current&&!(e instanceof ClientIdentityError&&e.status===401))warn(identityMessage(e));}
   finally{if(task===epoch.current)wait(false);}
 },[]);
 useEffect(()=>{
   void restore();
   const stop=watchBoundary(()=>{if(boundary().stamp!==stamp.current)void restore();});
   return ()=>{++epoch.current;stop();};
 },[restore]);
 async function change(path:string,data:object,selectedRole?:string){
   if(busy)return;
   const logout=path==='/auth/logout',login=path==='/auth/login',invite=path==='/auth/invitations/claim';
   if(stamp.current!==boundary().stamp||((locked||boundary().pending)&&!logout&&!login)){void restore();return;}
   const task=++epoch.current;
   wait(true);warn('');notify('');choose('');show(null);
   const marker=logout?beginLogout():boundary().pending;
   stamp.current=boundary().stamp;
   if(logout){lock(true);authenticate(false);}
   try{
    await identityRequest(path,data,AbortSignal.timeout(10000));
    if(task!==epoch.current)return;
    if(!publishIdentity(logout||path==='/auth/recovery/claim'?'signed-out':'refresh',marker)){void restore();return;}
    stamp.current=boundary().stamp;lock(false);authenticate(false);
    if(logout)return;
    if(path==='/auth/recovery/claim'||(invite&&!v)){notify('验证已完成，请登录。');return;}
    const next=await me();
    if(task!==epoch.current)return;
    show(next);
    if(invite)notify('邀请已领取，请选择门店与岗位。');
    if(selectedRole&&next.selected?.roles.includes(selectedRole))choose(selectedRole);
   }catch(e){
    if(task!==epoch.current)return;
    if(stamp.current!==boundary().stamp){void restore();return;}
    if(invite&&v&&e instanceof ClientIdentityError&&['INVITATION_NOT_USABLE','INVITATION_ACCOUNT_REQUIRED','ACTIVATION_REQUIRED','INVALID_PASSWORD_LENGTH'].includes(e.code))show(v);
    warn(logout?'退出尚未确认，请重试退出或重新认证。':identityMessage(e));
   }finally{if(task===epoch.current)wait(false);}
 }
 const logout=()=>void change('/auth/logout',{});
 const select=(p:PropertyItem,r:string)=>void change('/me/properties/select',{tenantId:p.tenant_id,propertyId:p.property_id},r);
 if(!locked&&v&&role&&v.selected?.roles.includes(role)){
   const scoped={...v,selected:{...v.selected,roles:[role]}};
   return <Work key={[v.id,v.selectionVersion,v.selected.tenant_id,v.selected.property_id,role].join(':')} view={scoped} reset={restore} pick={()=>{choose('');notify('');}} logout={logout}/>;
 }
 return <div className="welcome"><section><Logo/>{busy?<p>正在核对账号和门店…</p>:locked?<><h1>工作台已锁定</h1>
 <p>{boundary().pending?'尚未确认上一位员工退出。':'浏览器无法保存换班状态，请重新认证。'}</p>
 <div className="chips"><button onClick={logout}>重新确认退出</button><button onClick={()=>authenticate(true)}>重新认证</button></div>
 {reauth&&<Login run={change} busy={busy} reauth/>}</>:v?<><h1>选择门店与岗位</h1>
 <p>当前账号　{v.account}</p>
 {v.properties.map(p=><div className="property" key={p.tenant_id+':'+p.property_id}><h3>{p.display_name}</h3><div className="chips">{p.roles.map(r=><button key={r} onClick={()=>select(p,r)}>{roleLabel[r]??r}　→</button>)}</div></div>)}
 {!v.properties.length&&<p>当前账号没有可用门店</p>}
 <details><summary>领取员工邀请</summary>
 <form aria-label="领取员工邀请" onSubmit={e=>{e.preventDefault();void change('/auth/invitations/claim',{code:String(new FormData(e.currentTarget).get('code')??'').trim()});}}>
 <label>邀请码<input name="code" required autoComplete="off"/></label>
 <button className="primary">领取邀请</button></form></details>
 <div className="chips"><button onClick={logout}>退出账号</button></div></>:<Login run={change} busy={busy}/>}
 {notice&&<p role="status">{notice}</p>}
 {error&&<p role="alert">{error}</p>}<div className="loginFoot"><small>仅限授权员工使用</small><BuildLabel/></div></section></div>
}

function Work({view,reset,pick,logout}:{view:IdentityView;reset:()=>void;pick:()=>void;logout:()=>void}){
 const property=view.selected!,role=property.roles[0],clean=role==='housekeeping',admin=role==='admin',lead=admin||role==='manager';
 const home=clean?'房务中心':'今日房态';
 const [feedbackSource,setFeedbackSource]=useState(home);
 const [page,setPage]=useState(home),[range,span]=useState(7),[t,target]=useState<Target>();
 const [recovery,renew]=useState(0);
 const [epoch,bump]=useState(0),[snapshot,setBoard]=useState<Board>(),[error,warn]=useState('');
 const [live,setLive]=useState('connecting'),[busy,wait]=useState(true),[notice,say]=useState('');
 const [dirty,onDirty]=useState(false),[formDirty,form]=useState(false);
 const [approval,showApproval]=useState('');
 useEffect(()=>{
   const notify=(event:Event)=>{
     const d=(event as CustomEvent).detail;
     if(!d||d.scope!==c09ScopeKey(view)||d.selection!==view.selectionVersion||d.role!==role)return;
     if(d.message===''||Object.values(approvalOutcome).includes(d.message))showApproval(d.message);
   };
   addEventListener(approvalFeedbackEvent,notify);
   return ()=>removeEventListener(approvalFeedbackEvent,notify);
 },[view,role]);
 useEffect(()=>{
   if(!approval)return;
   const timer=setTimeout(()=>showApproval(''),10000);
   return ()=>clearTimeout(timer);
 },[approval]);
 const pending=useC09Pending(view);
 const days=page==='排房日历'?range:page==='有效订单'?30:1;
 const reload=useCallback(()=>bump(n=>n+1),[]);
 const changed=useCallback(()=>{reload();say('正在同步最新业务记录。');},[reload]);
 useEffect(()=>{if(notice){const timer=setTimeout(()=>say(''),4000);return()=>clearTimeout(timer);}},[notice]);
 const id=property.property_id;
 useEffect(()=>{
  const ac=new AbortController();
  void followProperty({signal:ac.signal,position:{current:undefined},selectionVersion:view.selectionVersion,role,path:'/properties/'+id+'/realtime',
   status:setLive,invalidate:reload,revoked:reset});
  const refresh=()=>{if(!document.hidden)reload();};
  const offline=()=>{warn('网络中断，房态暂时无法确认。未提交内容已关闭，已发出的操作请先查原操作号。');setBoard(undefined);showApproval('');target(undefined);form(false);onDirty(false);};
  addEventListener('focus',refresh);addEventListener('online',reload);addEventListener('offline',offline);
  const timer=setInterval(refresh,60000);
  return()=>{ac.abort();clearInterval(timer);removeEventListener('focus',refresh);removeEventListener('online',reload);removeEventListener('offline',offline);};
 },[id,role,view.selectionVersion,reload,reset]);
 useEffect(()=>{
   const ac=new AbortController();wait(true);
   void c09Request<Board>(view,'/workbench?role='+role+'&days='+days,{signal:AbortSignal.any([ac.signal,AbortSignal.timeout(10000)])})
    .then(data=>{if(!ac.signal.aborted&&navigator.onLine){const next=validate(data,view,days);setBoard(next);warn('');}})
    .catch(e=>{
      if(ac.signal.aborted)return;
      setBoard(undefined);showApproval('');target(undefined);form(false);onDirty(false);
      if(e instanceof ClientIdentityError&&[401,403,409].includes(e.status)&&e.code!=='BUSINESS_DAY_UNSET'){reset();return;}
      warn(e instanceof ClientIdentityError&&e.code==='BUSINESS_DAY_UNSET'?'unset':'房态未确认，暂时不能办理业务。'+(e instanceof ClientIdentityError?operationMessage(e):'请检查连接并重试。'));
    }).finally(()=>{if(!ac.signal.aborted)wait(false);});
   return()=>ac.abort();
 },[epoch,days]);
 const b=snapshot?.days===days?snapshot:undefined;
 const needsSummary=!!b&&!clean&&(page===home||t?.mode==='order');
 const sum=useC09Read<Summary>(view,needsSummary?'/shifts/overview?role='+role+'&day='+b.businessDay:null,epoch);
 const summary=needsSummary&&sum.data&&sum.data.businessDay===b.businessDay&&
   validBalances(sum.data,sum.data.unsettledTruncated)?sum.data:undefined;
 const leave=()=>!(dirty||formDirty)||confirm('还有未提交的内容，确认放弃？');
 function route(next:string,calendarDays?:number){
   if(!leave())return;
   if(next==='问题反馈'&&page!==next)setFeedbackSource(page);
   if(calendarDays!==undefined)span(calendarDays);
   onDirty(false);form(false);target(undefined);setPage(next);say('');showApproval('');}
 function open(x:Target){if(!leave())return;onDirty(false);form(false);showApproval('');target(x);}
 function close(){if(!leave())return;form(false);target(undefined);}
 useEffect(()=>{const check=(e:BeforeUnloadEvent)=>{if(dirty||formDirty){e.preventDefault();e.returnValue=true;}};addEventListener('beforeunload',check);return()=>removeEventListener('beforeunload',check);},[dirty,formDirty]);
 const manage=[...(admin?['门店档案','房价设置','员工权限']:[]),...(lead?['数据恢复']:[])];
 const services=['服务状态',...(!clean?['断网指引',...(b?.s04?['门店助手']:[])]:[]),...(admin?['支持授权','应用授权']:[])];
 const nav=clean?[home]:['今日房态','排房日历','有效订单','历史订单','房务中心','未结与待退','交接班',...(lead?['夜审']:[]),'业务审批',...(lead?['经营报表','门店管理']:[])];
 const base=manage.includes(page)?'门店管理':services.includes(page)?'更多服务':page;
 const p=b?{b,view,approval,m:project(b),open,summary,retry:reload,onChange:changed,onDirty,version:epoch,reset,back:()=>route(home)}:null;
 return <div className="shell"><nav><Logo/><div className="navItems">{[...nav,'更多服务','问题反馈'].map(name=><button key={name} aria-current={name===base?'page':undefined} onClick={()=>route(name==='门店管理'?manage[0]:name==='更多服务'?services[0]:name)}><Icon name={name}/>{name}</button>)}</div><BuildLabel/></nav>
 <main><header className="top"><button disabled={!!pending.pending} onClick={()=>{if(leave())pick();}}>{property.display_name}　⌄</button>
 <BusinessDate day={b?.businessDay}/><div className="grow"/>
 <small title="门店业务数据连接状态" className={'live '+live}>{live==='live'?'实时同步':live==='retrying'?'重连中':'连接中'}</small>
 <button title="刷新" aria-label="刷新" disabled={busy} onClick={reload}><Icon name="刷新"/></button>
 <span className="profile">{roleLabel[role]} · {view.account}</span><button onClick={()=>{if(leave())logout();}}>退出</button><BuildLabel/></header>
 <div className="content">
 <div className="title"><h1>{page}</h1>
 {['今日房态','排房日历'].includes(page)&&<div className="tabs">{[1,7,30].map(n=><button key={n} aria-pressed={n===days} onClick={()=>route(n===1?home:'排房日历',n)}>{n===1?'今日':n+' 天'}</button>)}</div>}
 <div className="grow"/>{!clean&&b&&['今日房态','排房日历','有效订单'].includes(page)&&<button className="primary" onClick={()=>open({mode:'book'})}>＋ 新建预订</button>}</div>
 {['门店管理','更多服务'].includes(base)&&<div className="chips">{(base==='门店管理'?manage:services).map(x=><button key={x} aria-pressed={page===x} onClick={()=>route(x)}>{x}</button>)}</div>}
 {!t&&approval&&<p className="toast approvalNotice" role="status">{approval}</p>}
 <StoreMaintenance view={view} role={role}/>
 {!t&&<C09PendingRecovery view={view} onChange={reload}/>}
 {needsSummary&&!sum.pending&&!summary&&<p role="alert">账务概览未确认，请勿依据房卡收款。<button onClick={reload}>重试</button></p>}
 {error==='unset'?<Setup view={view} reload={reload}/>:error?<section className="sheet" role="alert">{error} <button onClick={reload}>重试</button>
   {!clean&&<div>
     <h2>断网指引</h2>
     <p>若刚提交过业务，请勿重复收款或重新建单。恢复连接后，先用原操作号核对结果。</p>
     <p>需要临时登记时，请使用空表。恢复后由两人核对原单，再按表内指引处理。</p>
     <OfflineGuide/>
   </div>}
 </section>:!p?<p>正在读取本店房态…</p>:
 <>{page==='今日房态'||page==='房务中心'?<Rooms key={page} {...p} showUnsettled={()=>route('未结与待退')} service={page==='房务中心'}/>:page==='排房日历'?<Calendar {...p}/>:page==='有效订单'||page==='历史订单'?<Orders key={page} {...p} history={page==='历史订单'}/>:<div className="sheet modules"><Tasks key={page} {...p} page={page} feedbackSource={feedbackSource}/></div>}
 {t&&<Drawer key={JSON.stringify(t)+recovery} p={{...p,onDirty:form}} recovered={()=>{form(false);renew(i=>i+1);target(undefined);say('已查回原操作成功回执，请核对最新记录。');reload();}} t={t} close={close} done={x=>{target(x);changed();}}/>}</>}
 {notice&&!approval&&!t&&<div role="status" className="toast">{notice}</div>}
 </div></main></div>
}
class SafetyBoundary extends React.Component<React.PropsWithChildren,{failed:boolean}>{
 state={failed:false};
 static getDerivedStateFromError(){return {failed:true};}
 render(){
  if(!this.state.failed)return this.props.children;
  return <div className="welcome"><section><Logo/><h2>页面无法继续显示</h2>
   <p>请重新载入。如果刚才提交过业务，请先核对原单和操作号，避免重复收款。</p>
   <button className="primary" onClick={()=>location.reload()}>重新载入</button></section></div>;
 }
}
// Keep the existing, separately authorized platform deep links when the store entry changes.
const Platform=React.lazy(()=>import('../src/s01-platform').then(m=>({default:m.PlatformDesk})));
const Support=React.lazy(()=>import('../src/s02-platform').then(m=>({default:m.SupportDesk})));
function Entry(){
 const [hash,setHash]=useState(location.hash);
 useEffect(()=>{
   const update=()=>setHash(location.hash);
   addEventListener('hashchange',update);
   update();
   return ()=>removeEventListener('hashchange',update);
 },[]);
 return <React.Suspense fallback={<p role="status">正在载入工作台…</p>}>
   {hash==='#/platform'?<Platform/>:hash==='#/support'?<Support/>:<Root/>}
 </React.Suspense>;
}
createRoot(document.getElementById('root')!).render(<SafetyBoundary><Entry/></SafetyBoundary>);
