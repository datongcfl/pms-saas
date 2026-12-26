import React,{useEffect,useState} from 'react';
import {ClientIdentityError,identityRequest} from './identity-client.js';

export function message(e:unknown){
 if(e instanceof ClientIdentityError){
  if(e.status===401)return '会话已结束，请重新登录。';
  if(e.status===403||e.status===404)return '当前身份没有这项权限，或授权已失效。';
  if(e.status===409)return '状态或当前门店已变化，请重新核对。';
  if(e.status===422)return '未办理。请核对客服编号、动作及截止时间。';
 }
 return '未能核对，请重试。';
}
export function useRead<T>(path:string|null,epoch:number,validate:(data:T)=>void){
 const key=JSON.stringify([path,epoch]);const [r,set]=useState<{key:string;data:T|null;error:string}|null>(null);
 useEffect(()=>{
  if(!path)return;
  const ac=new AbortController();
  void identityRequest<T>(path,undefined,AbortSignal.any([ac.signal,AbortSignal.timeout(10000)])).then(data=>{
   if(ac.signal.aborted)return;validate(data);set({key,data,error:''});
  }).catch(e=>{if(!ac.signal.aborted)set({key,data:null,error:message(e)});});
  return()=>ac.abort();
 },[key]); // All scope-bound identity values are in the URL or the parent's component key.
 return r?.key===key?r:{data:null,error:''};
}
export type Page<T>={items:T[];nextBefore:string|number|null};
export function usePages(){
 const [pages,set]=useState<(string|null)[]>([null]);
 return {cursor:pages[pages.length-1],prev:pages.length>1?()=>set(s=>s.slice(0,-1)):undefined,next:(v:string|number)=>set(s=>[...s,String(v)]),reset:()=>set([null])};
}
export function Pages({p,next,label}:{p:ReturnType<typeof usePages>;next:string|number|null|undefined;label:string}){
 return p.prev||next!=null?<nav aria-label={label} className="s01-buttons">{p.prev&&<button type="button" onClick={p.prev}>上一页</button>}{next!=null&&<button type="button" onClick={()=>p.next(next)}>下一页</button>}</nav>:null;
}
