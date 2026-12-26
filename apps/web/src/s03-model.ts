// Only the digest crosses the network. Never include the secret in a command,
// idempotency record, URL, audit event, persistent browser store, or logger.
export type Tool='list_rooms'|'assign_room';
export type Grant={grantId:string;displayName:string;tools:Tool[];expiresAt:string;createdAt:string;status:'active'|'expired'|'revoked'};
export type Approval={approvalId:string;grantId:string;displayName:string;operationId:string;grantStatus:Grant['status'];grantExpiresAt:string;tool:'assign_room';reservationId:string;roomId:string;revision:number;status:'pending'|'approved'|'executed';createdAt:string};
export const toolLabel:Record<Tool,string>={list_rooms:'读取房号、房型与房态',assign_room:'申请排房（逐笔审批）'};
const id=(v:unknown)=>typeof v==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(v);
const date=(v:unknown)=>typeof v==='string'&&Number.isFinite(Date.parse(v));
export const validName=(v:unknown)=>typeof v==='string'&&v.trim().length>0&&v.trim().length<=64&&!Array.from(v,c=>c.charCodeAt(0)).some(n=>n<32||n===127);
export function pageValid<T>(p:{items:T[];nextBefore:string|null},row:(v:T)=>boolean,cursor:string|null){return !!p&&Array.isArray(p.items)&&p.items.length<=50&&p.items.every(row)&&(p.nextBefore===null||(id(p.nextBefore)&&p.nextBefore!==cursor&&p.items.length>0));}
export function toolsValid(t:unknown):t is Tool[]{
 return Array.isArray(t)&&t.includes('list_rooms')&&t.every(x=>x==='list_rooms'||x==='assign_room')&&new Set(t).size===t.length;
}
export function grantValid(g:Grant){return !!g&&id(g.grantId)&&validName(g.displayName)&&toolsValid(g.tools)&&date(g.createdAt)&&date(g.expiresAt)&&['active','expired','revoked'].includes(g.status);}
export function approvalValid(a:Approval){return !!a&&id(a.approvalId)&&id(a.grantId)&&id(a.operationId)&&id(a.roomId)&&id(a.reservationId)&&validName(a.displayName)&&Number.isSafeInteger(a.revision)&&a.revision>=1&&a.revision<=2147483646&&date(a.grantExpiresAt)&&['active','expired','revoked'].includes(a.grantStatus)&&a.tool==='assign_room'&&['pending','approved','executed'].includes(a.status)&&date(a.createdAt);}
export function canApprove(a:Approval|undefined,g:Grant|undefined,now=Date.now()){
 return !!a&&a.status==='pending'&&a.grantStatus==='active'&&Date.parse(a.grantExpiresAt)>now&&(!g||(a.grantId===g.grantId&&g.status==='active'&&g.tools.includes('assign_room')&&Date.parse(g.expiresAt)>now));
}
export async function newCredential(){
 const hex=(bytes:Uint8Array)=>Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('');
 const secret='s03_'+hex(crypto.getRandomValues(new Uint8Array(32)));
 const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(secret));
 return {secret,credentialHash:hex(new Uint8Array(hash))};
}
