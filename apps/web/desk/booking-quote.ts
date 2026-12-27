type Request = {kind:'overnight'|'hourly'; roomTypeId:string; begin:string; end?:string};
type Room = {id:string; room_no:string};
type BoardRoom = Room & {room_type_id:string; enabled:boolean; maintenance_locked:boolean};

const record=(v:unknown):v is Record<string,unknown>=>!!v && typeof v==='object' && !Array.isArray(v);
const amount=(v:unknown):v is number=>typeof v==='number' && Number.isSafeInteger(v) && v>=0;
const positive=(v:unknown):v is number=>amount(v) && v>0;
const isoAt=(v:unknown,ms:number)=>Number.isFinite(new Date(ms).valueOf()) && v===new Date(ms).toISOString();

// Only a complete B01 preview for the current selection can supply the booking payload.
export function bookingQuote(input:Request, q:unknown) {
  if(!record(q) || q.kind!==input.kind || q.roomTypeId!==input.roomTypeId)return null;
  if(input.kind==='hourly'){
    const r=q.rule;
    if(q.ready!==true || !record(r) || r.roomTypeId!==input.roomTypeId || !positive(r.revision) ||
       !positive(r.baseMinutes) || !amount(r.bufferMinutes) || !amount(r.graceMinutes) ||
       !amount(q.totalCents) || r.cents!==q.totalCents)return null;
    const start=Date.parse(input.begin+':00+08:00'), finish=start+r.baseMinutes*60000;
    if(typeof q.end!=='string'||typeof q.blockedUntil!=='string'||typeof q.overstayAt!=='string'||
       !isoAt(q.begin,start)||!isoAt(q.end,finish)||!isoAt(q.blockedUntil,finish+r.bufferMinutes*60000)||
       !isoAt(q.overstayAt,finish+r.graceMinutes*60000))return null;
    return {kind:input.kind,ready:true,totalCents:q.totalCents,revision:r.revision,
      end:q.end,blockedUntil:q.blockedUntil,overstayAt:q.overstayAt} as const;
  }

  if(!input.end || q.begin!==input.begin || q.end!==input.end ||
     !Array.isArray(q.nights) || !Array.isArray(q.missingDates))return null;
  const first=Date.parse(input.begin), count=(Date.parse(input.end)-first)/86400000;
  if(count<=0 || q.nights.length!==count)return null;
  const nights:{date:string;cents:number}[]=[], missingDates:string[]=[];
  let totalCents=0;
  for(const [i,n] of q.nights.entries()){
    const date=new Date(first+i*86400000).toISOString().slice(0,10);
    if(!record(n) || n.date!==date)return null;
    if(n.cents===null){missingDates.push(date);continue;}
    if(!amount(n.cents))return null;
    totalCents+=n.cents;
    nights.push({date,cents:n.cents});
  }
  const missing=q.missingDates;
  if(missing.length!==missingDates.length || missingDates.some((d,i)=>d!==missing[i]))return null;
  if(missingDates.length)return q.ready===false && q.totalCents===null ? {ready:false,missingDates} as const : null;
  if(q.ready!==true || !amount(q.totalCents) || q.totalCents!==totalCents)return null;
  return {kind:input.kind,ready:true,totalCents,nights} as const;
}

// Do not infer continuity from calendar cells. An inconsistent response is not a sell-out.
export function bookingRooms(type:string, rooms:readonly BoardRoom[], result:unknown):Room[]|null {
  if(!record(result) || !Array.isArray(result.rooms) || result.available!==result.rooms.length)return null;
  const eligible=new Map(rooms.filter(r=>r.room_type_id===type && r.enabled && !r.maintenance_locked)
    .map(r=>[r.id,r.room_no]));
  const free:Room[]=[];
  for(const r of result.rooms){
    if(!record(r) || typeof r.id!=='string' || typeof r.room_no!=='string' || eligible.get(r.id)!==r.room_no)return null;
    eligible.delete(r.id);
    free.push({id:r.id,room_no:r.room_no});
  }
  return free;
}
