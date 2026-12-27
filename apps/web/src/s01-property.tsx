import React,{useCallback,useEffect,useRef,useState} from 'react';
import {identityRequest} from './identity-client.js';
import {statusNames} from './s01-form.js';
type View={tenantId:string;propertyId:string;status:string;salesAllowed:boolean;notice:string|null};
export function PropertyService({tenantId,propertyId,selectionVersion,role}:{tenantId:string;propertyId:string;selectionVersion:number;role:string}){
  const [state,setState]=useState<View|null>(null),[error,setError]=useState(false),[busy,setBusy]=useState(false);
  const [rev,setRev]=useState(0);const latest=useRef(0);
  const refresh=useCallback(()=>setRev(n=>n+1),[]);
  useEffect(()=>{
    const abort=new AbortController(),seq=++latest.current;
    const path='/properties/'+encodeURIComponent(propertyId)+'/subscription?selectionVersion='+selectionVersion+'&role='+encodeURIComponent(role);
    async function load(){
      setBusy(true);
      try{
        const r=await identityRequest<View>(path,undefined,abort.signal);
        if(abort.signal.aborted||latest.current!==seq)return;
        if(r.tenantId!==tenantId||r.propertyId!==propertyId||typeof r.salesAllowed!=='boolean'||!Object.hasOwn(statusNames,r.status))throw new Error('unconfirmed');
        setState(r);setError(false);
      }catch{
        if(abort.signal.aborted||latest.current!==seq)return;
        setState(null);
        setError(true);
      }finally{if(!abort.signal.aborted&&latest.current===seq)setBusy(false);}
    }
    void load(); return()=>abort.abort();
  },[tenantId,propertyId,selectionVersion,role,rev]);
  useEffect(()=>{
    const visible=()=>{if(document.visibilityState==='visible')refresh();};
    const tick=setInterval(visible,60000);
    addEventListener('focus',visible);document.addEventListener('visibilitychange',visible);addEventListener('online',visible);
    return()=>{clearInterval(tick);removeEventListener('focus',visible);document.removeEventListener('visibilitychange',visible);removeEventListener('online',visible);};
  },[refresh]);
  if(!state&&!error)return null;
  const calm=!!state&&state.salesAllowed&&state.status==='active';
  return <section className="s01-property" data-restricted={state?.salesAllowed===false} data-calm={calm} aria-label="本店服务状态"><span role="status">
    {state?<><strong>本店服务：{statusNames[state.status]}</strong> · {state.salesAllowed?'可办理新增销售':'新增销售受限'}
      {!state.salesAllowed&&<>{role==='housekeeping'?'。可继续处理已派房务。':'。不能新增订单或房晚（含续住）；原有效预订履约、退房、退款、交班、导出和核账仍按原岗位权限办理。'} 请联系门店负责人核对续期。</>}
      {state.salesAllowed&&state.status==='grace'&&'。请联系负责人核对续期。'}</>:'服务状态未能核对。请刷新；已办业务仍按原权限处理。'}
  </span><button type="button" disabled={busy} onClick={refresh}>刷新服务状态</button></section>;
}
