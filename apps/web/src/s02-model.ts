// S02 displays allowlisted service metadata only. An old receipt is never an access decision.
export const purpose='catalog_diagnosis', action='read_service_diagnostics';
export const uuid=(v:unknown):v is string=>typeof v==='string'&&/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(v);
export type Scope={tenantId:string;propertyId:string};
export type Grant=Scope&{grantId:string;operatorId:string;displayName:string;purpose:string;actions:string[];expiresAt:string;createdAt:string;status:'active'|'expired'|'revoked'};
export type Audit=Scope&{id:string;grantId:string;actorId:string;event:'granted'|'revoked'|'read'|'read_denied';createdAt:string;operationId:string|null};
export type Receipt=Scope&{operationId:string;grantId:string;event:'granted'|'revoked'};
export const inScope=(a:Scope,b:Scope)=>a.tenantId===b.tenantId&&a.propertyId===b.propertyId;
export const exactAction=(g:Grant)=>g.purpose===purpose&&Array.isArray(g.actions)&&g.actions.length===1&&g.actions[0]===action;
export const usable=(g:Grant,now=Date.now())=>g.status==='active'&&Date.parse(g.expiresAt)>now&&exactAction(g);
export const eventText:Record<Audit['event'],string>={granted:'客户授权',revoked:'客户撤销',read:'客服读取脱敏诊断',read_denied:'诊断读取被拒'};
export function toExpiry(input:string,now=Date.now()){
 if(!/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(input))throw Error('请填写具体截止时间（北京时间）。');
 const ms=Date.parse(input+':00+08:00');
 if(!Number.isFinite(ms)||new Date(ms+28800000).toISOString().slice(0,16)!==input||ms<=now)throw Error('截止时间必须是真实且尚未到达的北京时间。');
 return new Date(ms).toISOString();
}
export function validPage<T>(r:{items:T[];nextBefore:string|number|null},accept:(row:T)=>boolean){
 if(!r||!Array.isArray(r.items)||r.items.length>50||!r.items.every(accept)||
  !(r.nextBefore===null||((typeof r.nextBefore==='string'||Number.isSafeInteger(r.nextBefore))&&/^\d+$/.test(String(r.nextBefore)))))throw Error('invalid support list');
 return r;
}
export const grantShape=(g:Grant)=>!!g&&uuid(g.grantId)&&uuid(g.tenantId)&&uuid(g.propertyId)&&uuid(g.operatorId)&&typeof g.displayName==='string'&&exactAction(g)&&
 ['active','expired','revoked'].includes(g.status)&&Number.isFinite(Date.parse(g.expiresAt))&&Number.isFinite(Date.parse(g.createdAt));

// Bound presentation freshness by the START of successful authorization check,
// not its response arrival. A delayed response cannot extend stale visibility.
export const grantRefreshMs=3000;
export const grantFreshMs=5000;
export function grantFreshUntil(grants:readonly Grant[],started:number){
 return Math.min(started+grantFreshMs,...grants.map(g=>Date.parse(g.expiresAt)));
}
export const freshAt=(until:number,now=Date.now())=>Number.isFinite(until)&&now<until;
