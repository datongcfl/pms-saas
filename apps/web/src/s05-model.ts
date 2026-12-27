import {uuid} from './s02-model.js';

export type ArchiveKind='backup'|'exit';
export type Archive={archiveId:string;kind:ArchiveKind;createdAt:string;sha256:string;tableCounts:Record<string,number>;attachmentCount:number;verified:boolean;exported:boolean};
export type RecoveryStatus={backups:Archive[];exitState:'none'|'retention_pending';authorizationVersion:number};
export const digest=(x:unknown):x is string=>typeof x==='string'&&/^[0-9a-f]{64}$/.test(x);
const count=(x:unknown):x is number=>typeof x==='number'&&Number.isSafeInteger(x)&&x>=0;
export function archiveValid(x:Archive):boolean{
 return !!x&&uuid(x.archiveId)&&['backup','exit'].includes(x.kind)&&typeof x.createdAt==='string'&&Number.isFinite(Date.parse(x.createdAt))&&digest(x.sha256)&&
  !!x.tableCounts&&typeof x.tableCounts==='object'&&!Array.isArray(x.tableCounts)&&Object.values(x.tableCounts).every(count)&&
  count(x.attachmentCount)&&typeof x.verified==='boolean'&&typeof x.exported==='boolean';
}
export function recoveryValid(x:RecoveryStatus):boolean{
 return !!x&&count(x.authorizationVersion)&&['none','retention_pending'].includes(x.exitState)&&Array.isArray(x.backups)&&x.backups.length<=50&&x.backups.every(archiveValid)&&
 new Set(x.backups.map(a=>a.archiveId)).size===x.backups.length;
}
export function findArchive(data:RecoveryStatus|null,id:string,sha:string){return data?.backups.find(a=>a.archiveId===id&&a.sha256===sha);}
export function canConfirmExit(data:RecoveryStatus|null,a:Archive){
 return data?.exitState==='none'&&a.kind==='exit'&&(()=>{const current=findArchive(data,a.archiveId,a.sha256);return current?.verified===true&&current.exported===true;})();
}
