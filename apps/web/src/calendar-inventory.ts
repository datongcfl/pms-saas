// Summarise the complete, scoped C09 board snapshot, never the filtered list of visible cards.
// Its room blocks already include each private held room, unreleased maintenance, the
// hourly cleaning buffer and still-in-house occupancy. Do not subtract unassigned twice.
type CalendarBoard = {
  businessDay:string|null;begin:string|null;days:number;b01?:true;
  roomTypes:{id:string}[];
  rooms:{id:string;room_type_id:string;enabled:boolean;maintenance_locked:boolean;status:string;overduePhysicalHold:boolean}[];
  reservations?:{id:string;room_type_id:string;held_room_id:string|null;assigned_room_id:string|null;status:string;kind:string;begin_at:string;end_at:string;blocked_until?:string|null}[];
  blocks:{roomId:string;begin:string;end:string;kind:string;reservationId?:string}[];
};
export type CalendarCounts = {
  available:number[];
  byType:Map<string,{available:number[];pending:number[]}>;
};
const fail=():never=>{throw new Error('INVALID_CALENDAR_INVENTORY');};
const DAY_MS=86400000;
const validDate=(value:unknown):value is string=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString().slice(0,10)===value;
function civil(value:unknown,end=false):string {
  if(validDate(value))return value;
  // Workbench serializes PostgreSQL timestamptz as ISO timestamps; reproduce its
  // Shanghai civil-day conversion, rounding a timed end up, never guessing UTC.
  if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}T/.test(value)||!validDate(value.slice(0,10))||!/(?:Z|[+-]\d{2}:\d{2})$/.test(value))return fail();
  const time=Date.parse(value)+8*3600000;
  if(!Number.isFinite(time))return fail();
  return new Date(time+(end&&time%DAY_MS!==0?DAY_MS:0)).toISOString().slice(0,10);
}
export function calendarInventory(board:CalendarBoard):CalendarCounts {
  // C09 requests days and role but no explicit begin; it is anchored to the
  // returned business day. A differently anchored projection is unknown.
  if(!validDate(board.begin)||board.begin!==board.businessDay||!Array.isArray(board.reservations)||
     !Number.isSafeInteger(board.days)||board.days<1||board.days>30)return fail();
  const start=Date.parse(board.begin+'T00:00:00Z');
  const dates=Array.from({length:board.days},(_,i)=>new Date(start+i*DAY_MS).toISOString().slice(0,10));
  const intervalEnd=new Date(start+board.days*DAY_MS).toISOString().slice(0,10);
  if(!validDate(intervalEnd))return fail();
  const zeros=()=>dates.map(()=>0);
  const byType:CalendarCounts['byType']=new Map();
  const total=zeros();
  for(const type of board.roomTypes){
    if(!type?.id||byType.has(type.id))return fail();
    byType.set(type.id,{available:zeros(),pending:zeros()});
  }
  const rooms=new Map(board.rooms.map(room=>[room.id,room]));
  if(rooms.size!==board.rooms.length||board.rooms.some(r=>!r.id||!byType.has(r.room_type_id)))return fail();
  const orders=new Map(board.reservations.map(order=>[order.id,order]));
  if(orders.size!==board.reservations.length)return fail();
  const heldBlocks=new Set<string>(), occupiedRooms=new Set<string>();
  const unavailable=dates.map(()=>new Set<string>());
  for(const b of board.blocks){
    const room=rooms.get(b.roomId);
    if(!room||!['cleaning','maintenance','reserved','occupied'].includes(b.kind)||
      !validDate(b.begin)||!validDate(b.end)||b.begin>=b.end||b.begin>=intervalEnd||b.end<=board.begin)return fail();
    // A dirty room is not ready for check-in but is still bookable (B02/B10).
    if(b.kind==='cleaning')continue;
    let pending=false;
    if(b.kind==='reserved'||b.kind==='occupied'){
      const o=b.reservationId?orders.get(b.reservationId):undefined;
      if(!o||!o.id||o.held_room_id!==room.id||o.room_type_id!==room.room_type_id||
        (o.assigned_room_id!==null&&o.assigned_room_id!==room.id)||heldBlocks.has(o.id)||
        o.status!==(b.kind==='reserved'?'confirmed':'checked_in'))return fail();
      if(!['overnight','hourly'].includes(o.kind)||b.begin!==civil(o.begin_at))return fail();
      const contractEnd=civil(o.end_at,true);
      if(Date.parse(o.begin_at)>=Date.parse(o.end_at)||civil(o.begin_at)>=contractEnd)return fail();
      if(b.kind==='occupied'){
        if(b.end!==intervalEnd||occupiedRooms.has(room.id)||
           room.overduePhysicalHold!==(Date.parse(o.end_at)<=Date.parse(board.begin+'T00:00:00+08:00')))return fail();
        occupiedRooms.add(room.id);
      }else{
        const heldUntil=board.b01&&o.kind==='hourly'?o.blocked_until:o.end_at;
        if(b.end!==civil(heldUntil,true)||Date.parse(heldUntil!)<Date.parse(o.end_at))return fail();
      }
      heldBlocks.add(o.id);
      pending=o.status==='confirmed'&&o.assigned_room_id===null;
    }
    const group=byType.get(room.room_type_id)!;
    dates.forEach((date,i)=>{
      if(b.begin<=date&&date<b.end){unavailable[i].add(room.id);if(pending)group.pending[i]++;}
    });
  }
  if(heldBlocks.size!==orders.size||board.rooms.some(r=>(r.status==='occupied')!==occupiedRooms.has(r.id)||(r.overduePhysicalHold&&!occupiedRooms.has(r.id))))return fail();
  for(const room of board.rooms){
    if(!room.enabled||room.maintenance_locked)continue;
    const group=byType.get(room.room_type_id)!;
    dates.forEach((_,i)=>{if(!unavailable[i].has(room.id)){group.available[i]++;total[i]++;}});
  }
  return {available:total,byType};
}
