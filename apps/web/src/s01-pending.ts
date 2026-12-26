import type {Action} from './s01-form.js';
import {actionNames} from './s01-form.js';
import {boundary} from './session-boundary.js';

// Only a reference survives a reload. Do not store account names, commercial terms,
// dates, evidence text, access tokens or whole request bodies on a shared terminal.
export type PendingChange={id:string;action:Action;expectedVersion:number};
const memory=new Map<string,PendingChange>();
const key=(tenant:string)=>'pms.s01.pending.v1:'+boundary().stamp+':'+tenant;
export function pendingChange(tenant:string):PendingChange|null{
  const k=key(tenant);
  try{
    const p=JSON.parse(sessionStorage.getItem(k)??'null');
    if(p&&typeof p.id==='string'&&/^[0-9a-f-]{36}$/i.test(p.id)&&Object.hasOwn(actionNames,p.action)&&Number.isSafeInteger(p.expectedVersion)&&p.expectedVersion>=1)return p;
  }catch{/* still keep an in-memory copy if storage is blocked */}
  return memory.get(k)??null;
}
export function trackChange(tenant:string,p:PendingChange|null){
  const k=key(tenant);
  if(p)memory.set(k,p);else memory.delete(k);
  try{if(p)sessionStorage.setItem(k,JSON.stringify(p));else sessionStorage.removeItem(k);}catch{/* same-tab recovery still uses memory */}
}
