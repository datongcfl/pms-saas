import {useEffect} from 'react';
import {identityRequest,type IdentityView} from './identity-client.js';
import {isoDay} from './b06-dates.js';
export type ReportRole='admin'|'manager';
export type BoundReport={tenantId:string;propertyId:string;role:ReportRole;selectionVersion:number;authorizationVersion:number;propertyVersion:number};
export type Metrics = {
  physicalRooms:number; disabledRooms:number; maintenanceRooms:number; sellableRooms:number; soldRoomNights:number;
  roomRevenueCents:number; hourlyRevenueCents:number; zeroRoomNights:number; hourlyPostingsCount:number; occupancyBps:number|null; adrCents:number|null; revparCents:number|null;
};
type Day = {businessDay:string; status:'archived'|'unclosed'|'legacy_unknown'; metrics:Metrics|null;
  externalByMethod:{method:string;cents:number}[];archivedRoomRevenueCents:number|null;archivedTotalPostedCents:number|null};
export type Store = {propertyId:string;authorizationVersion:number;propertyVersion:number;displayName:string;days:Day[];totals:Metrics|null};
export type Summary = BoundReport & {authorizedPropertyIds:string[];scope:'store'|'group';from:string;to:string;canGroup:boolean;complete:boolean;stores:Store[];totals:Metrics|null};
export type Range = {from:string;to:string};
const metricKeys=['physicalRooms','disabledRooms','maintenanceRooms','sellableRooms','soldRoomNights','roomRevenueCents','hourlyRevenueCents','zeroRoomNights','hourlyPostingsCount'] as const;
const ratioKeys=['occupancyBps','adrCents','revparCents'] as const;

const span=(r:Range)=>(Date.parse(r.to)-Date.parse(r.from))/86400000+1;
export const validRange=(r:Range)=>isoDay(r.from)&&isoDay(r.to)&&r.from<=r.to&&span(r)<=366;

const safe=(n:unknown):n is number=>typeof n==='number'&&Number.isSafeInteger(n);
const nonnegative=(n:unknown):n is number=>safe(n)&&n>=0;
export function matchesScope(r:BoundReport,view:IdentityView,role:ReportRole){
  const p=view.selected;
  return !!r&&!!p&&r.tenantId===p.tenant_id&&r.propertyId===p.property_id&&r.role===role&&
    nonnegative(r.selectionVersion)&&r.selectionVersion===view.selectionVersion&&
    nonnegative(r.authorizationVersion)&&r.authorizationVersion===p.membership_version&&
    nonnegative(r.propertyVersion)&&r.propertyVersion===p.property_version;
}
export const scopeStamp=(v:IdentityView)=>JSON.stringify([v.id,v.selectionVersion,v.selected?.tenant_id,v.selected?.property_id,v.selected?.property_version,v.selected?.membership_version,
  v.properties.map(p=>JSON.stringify([p.tenant_id,p.property_id,p.property_version,p.membership_version,[...p.roles].sort()])).sort()]);
// A rejected/ill-bound response isn't an authority to change scope. Re-read the actual session first.
export function useCheckReportScope(view:IdentityView,bad:boolean,refresh:()=>void){
  const stamp=scopeStamp(view);
  useEffect(()=>{
    if(!bad)return;
    const abort=new AbortController();
    void identityRequest<IdentityView>('/me/properties',undefined,AbortSignal.any([abort.signal,AbortSignal.timeout(8000)]))
      .then(fresh=>{if(!abort.signal.aborted&&scopeStamp(fresh)!==stamp)refresh();}).catch(()=>{});
    return()=>abort.abort();
  },[bad,stamp,refresh]);
}
const sameIds=(a:unknown,expected:Set<string>)=>Array.isArray(a)&&a.length===expected.size&&new Set(a).size===a.length&&a.every(id=>typeof id==='string'&&expected.has(id));
const ratio=(n:bigint,d:number)=>d===0?null:(n+BigInt(d)/2n)/BigInt(d);
function validMeasures(m:Metrics):boolean {
  if(!m||!metricKeys.every(k=>nonnegative(m[k]))||!ratioKeys.every(k=>m[k]===null||nonnegative(m[k]))||
    m.disabledRooms>m.physicalRooms||m.maintenanceRooms>m.physicalRooms||m.sellableRooms>m.physicalRooms||
    m.soldRoomNights>m.sellableRooms||BigInt(m.soldRoomNights)+BigInt(m.zeroRoomNights)>BigInt(m.physicalRooms))return false;
  const values=[ratio(BigInt(m.soldRoomNights)*10000n,m.sellableRooms),ratio(BigInt(m.roomRevenueCents),m.soldRoomNights),ratio(BigInt(m.roomRevenueCents),m.sellableRooms)];
  return ratioKeys.every((k,i)=>values[i]===(m[k]===null?null:BigInt(m[k])));
}
function aggregateEquals(total:Metrics|null,parts:Metrics[]):boolean{
  if(parts.length===0)return total===null;
  return !!total&&validMeasures(total)&&metricKeys.every(k=>BigInt(total[k])===parts.reduce((s,p)=>s+BigInt(p[k]),0n));
}
export function validReport(data:Summary,range:Range,scope:Summary['scope'],view:IdentityView,role:ReportRole):boolean{
  if(!matchesScope(data,view,role)||data.scope!==scope||data.from!==range.from||data.to!==range.to||
     data.canGroup!==(role==='admin')||!Array.isArray(data.stores))return false;
  const selected=view.selected!;
  const allowed=new Set(scope==='store'?[selected.property_id]:view.properties.filter(p=>p.tenant_id===selected.tenant_id&&p.roles.includes('admin')).map(p=>p.property_id));
  if(!allowed.size||!sameIds(data.authorizedPropertyIds,allowed)||!sameIds(data.stores.map(s=>s?.propertyId),allowed))return false;
  const allTotals:Metrics[]=[];let complete=true;
  for(const store of data.stores){
    const grant=view.properties.find(p=>p.tenant_id===selected.tenant_id&&p.property_id===store.propertyId);
    if(!grant||!nonnegative(store.authorizationVersion)||store.authorizationVersion!==grant.membership_version||
       !nonnegative(store.propertyVersion)||store.propertyVersion!==grant.property_version||typeof store.displayName!=='string'||!store.displayName.trim()||!Array.isArray(store.days)||store.days.length!==span(range))return false;
    const days=new Set<string>(),parts:Metrics[]=[];
    for(const d of store.days){
      if(!d||!isoDay(d.businessDay)||d.businessDay<range.from||d.businessDay>range.to||days.has(d.businessDay)||
        !Array.isArray(d.externalByMethod)||!d.externalByMethod.every(x=>x&&typeof x.method==='string'&&safe(x.cents))||
        ![d.archivedRoomRevenueCents,d.archivedTotalPostedCents].every(x=>x===null||nonnegative(x)))return false;
      days.add(d.businessDay);
      if(d.status==='archived'){
        if(!d.metrics||!validMeasures(d.metrics)||d.archivedRoomRevenueCents!==d.metrics.roomRevenueCents||d.archivedTotalPostedCents===null||
          BigInt(d.archivedTotalPostedCents)!==BigInt(d.metrics.roomRevenueCents)+BigInt(d.metrics.hourlyRevenueCents))return false;
        parts.push(d.metrics);
      }else{
        complete=false;
        if(d.metrics!==null||
          (d.status==='unclosed'?(d.archivedRoomRevenueCents!==null||d.archivedTotalPostedCents!==null||d.externalByMethod.length!==0):
            d.status!=='legacy_unknown'||d.archivedTotalPostedCents===null))return false;
      }
    }
    if(!aggregateEquals(store.totals,parts))return false;
    if(store.totals)allTotals.push(store.totals);
  }
  return data.complete===complete&&aggregateEquals(data.totals,allTotals);
}
