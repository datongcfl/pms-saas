import type {BookingContext,BookingNight} from '../../../packages/contracts/src/booking-quote.js';

type Identity=Pick<BookingContext,'tenantId'|'propertyId'|'actorId'|'role'|'selectionVersion'|'roomTypeId'>;
type Request=Identity & {kind:'overnight'|'hourly';begin:string;end?:string};
type Room={id:string;room_no:string};
type BoardRoom=Room & {room_type_id:string;enabled:boolean;maintenance_locked:boolean};

const record=(v:unknown):v is Record<string,unknown>=>!!v && typeof v==='object' && !Array.isArray(v);
const amount=(v:unknown):v is number=>typeof v==='number' && Number.isSafeInteger(v) && v>=0;
const positive=(v:unknown):v is number=>amount(v) && v>0;
const version=(v:unknown):v is string=>typeof v==='string' && /^[a-f0-9]{64}$/.test(v);
const rateId=(v:unknown):v is string=>typeof v==='string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v);
const isoAt=(v:unknown,ms:number)=>Number.isFinite(new Date(ms).valueOf()) && v===new Date(ms).toISOString();
const civil=(d:string)=>/^[1-9]\d{3}-\d{2}-\d{2}$/.test(d) && isoAt(d+'T00:00:00.000Z',Date.parse(d));

function matches(input:Identity,q:Record<string,unknown>) {
  return !!input.tenantId&&!!input.propertyId&&!!input.actorId&&!!input.roomTypeId&&positive(input.selectionVersion)&&
    !!input.role&&['admin','manager','frontdesk'].includes(input.role)&&
    q.tenantId===input.tenantId&&q.propertyId===input.propertyId&&q.actorId===input.actorId&&q.role===input.role&&
    q.selectionVersion===input.selectionVersion&&q.roomTypeId===input.roomTypeId;
}

// Retain the exact source rows for the browser's independent digest check.
export function bookingQuote(input:Request,q:unknown) {
  if(!record(q)||q.kind!==input.kind||!matches(input,q))return null;
  if(input.kind==='hourly'){
    const r=q.rule;
    if(q.ready!==true||!version(q.quoteVersion)||!record(r)||r.roomTypeId!==input.roomTypeId||!positive(r.revision)||
       !positive(r.baseMinutes)||!amount(r.bufferMinutes)||!amount(r.graceMinutes)||
       !amount(q.totalCents)||r.cents!==q.totalCents)return null;
    const start=Date.parse(input.begin+':00+08:00'),finish=start+r.baseMinutes*60000;
    if(typeof q.begin!=='string'||typeof q.end!=='string'||typeof q.blockedUntil!=='string'||typeof q.overstayAt!=='string'||
       !isoAt(q.begin,start)||!isoAt(q.end,finish)||!isoAt(q.blockedUntil,finish+r.bufferMinutes*60000)||
       !isoAt(q.overstayAt,finish+r.graceMinutes*60000))return null;
    const rule={revision:r.revision,baseMinutes:r.baseMinutes,bufferMinutes:r.bufferMinutes,graceMinutes:r.graceMinutes,cents:q.totalCents};
    return {...input,kind:input.kind,ready:true,totalCents:q.totalCents,revision:r.revision,rule,quoteVersion:q.quoteVersion,
      begin:q.begin,end:q.end,blockedUntil:q.blockedUntil,overstayAt:q.overstayAt} as const;
  }

  if(!input.end||!civil(input.begin)||!civil(input.end)||q.begin!==input.begin||q.end!==input.end||
     typeof q.blockedUntil!=='string'||!isoAt(q.blockedUntil,Date.parse(input.end+'T00:00:00+08:00'))||
     !Array.isArray(q.nights)||!Array.isArray(q.missingDates))return null;
  const first=Date.parse(input.begin),count=(Date.parse(input.end)-first)/86400000;
  if(count<1||count>31||q.nights.length!==count)return null;
  const nights:BookingNight[]=[],missingDates:string[]=[];
  let totalCents=0;
  for(const [i,n] of q.nights.entries()){
    const date=new Date(first+i*86400000).toISOString().slice(0,10);
    if(!record(n)||n.date!==date)return null;
    if(n.cents===null){
      if(n.source!==null||n.rateId!==null||n.revision!==null)return null;
      missingDates.push(date);
      continue;
    }
    if(!amount(n.cents)||n.source!=='public_calendar'||!rateId(n.rateId)||!positive(n.revision))return null;
    totalCents+=n.cents;
    nights.push({date,cents:n.cents,source:n.source,rateId:n.rateId,revision:n.revision});
  }
  const missing=q.missingDates;
  if(missing.length!==missingDates.length||missingDates.some((d,i)=>d!==missing[i]))return null;
  if(missingDates.length)return q.ready===false&&q.totalCents===null&&q.quoteVersion===null?{ready:false,missingDates} as const:null;
  if(q.ready!==true||!amount(q.totalCents)||q.totalCents!==totalCents||!version(q.quoteVersion))return null;
  return {...input,kind:input.kind,ready:true,end:input.end,blockedUntil:q.blockedUntil,
    quoteVersion:q.quoteVersion,totalCents,nights} as const;
}

export type ReadyQuote=Extract<NonNullable<ReturnType<typeof bookingQuote>>,{ready:true}>;

// A stale interval, price or rule is a conflict even when no rooms are returned.
export function bookingRooms(q:ReadyQuote,rooms:readonly BoardRoom[],result:unknown):Room[]|null {
  if(!record(result)||!matches(q,result)||result.kind!==q.kind||result.begin!==q.begin||result.end!==q.end||
     result.blockedUntil!==q.blockedUntil||result.quoteVersion!==q.quoteVersion||
     (q.kind==='hourly'&&(result.ruleRevision!==q.revision||result.overstayAt!==q.overstayAt))||
     !Array.isArray(result.rooms)||result.available!==result.rooms.length)return null;
  const eligible=new Map(rooms.filter(r=>r.room_type_id===q.roomTypeId&&r.enabled&&!r.maintenance_locked)
    .map(r=>[r.id,r.room_no]));
  const free:Room[]=[];
  for(const r of result.rooms){
    if(!record(r)||typeof r.id!=='string'||typeof r.room_no!=='string'||eligible.get(r.id)!==r.room_no)return null;
    eligible.delete(r.id);
    free.push({id:r.id,room_no:r.room_no});
  }
  return free;
}
