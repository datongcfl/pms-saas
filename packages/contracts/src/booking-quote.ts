/** The server prices again under inventory locks. This version identifies the
 * exact selection and prices displayed by the desk, and grants no authority. */
export type BookingContext = {
  tenantId:string; propertyId:string; actorId:string; role:string|null; selectionVersion:number;
  roomTypeId:string; begin:string; end:string; blockedUntil:string;
};
export type BookingNight = {
  date:string; cents:number; source:'public_calendar'; rateId:string; revision:number;
};
type PricedStay = BookingContext & {totalCents:number} & (
  | {kind:'overnight'; nights:readonly BookingNight[]}
  | {kind:'hourly'; overstayAt:string; rule:{
      revision:number; baseMinutes:number; bufferMinutes:number; graceMinutes:number; cents:number;
    }}
);

// Use the same field order in PostgreSQL-backed reads, immutable snapshots and the browser.
// Never hash raw request objects, which may contain unrelated data or arbitrary key order.
export async function bookingQuoteVersion(stay:PricedStay):Promise<string> {
  const prices=stay.kind==='overnight'
    ?stay.nights.map(n=>[n.date,n.cents,n.source,n.rateId,n.revision])
    :[stay.overstayAt,stay.rule.revision,stay.rule.baseMinutes,stay.rule.bufferMinutes,
      stay.rule.graceMinutes,stay.rule.cents];
  const data=JSON.stringify(['inventory.book.v1',stay.tenantId,stay.propertyId,stay.actorId,stay.role,
    stay.selectionVersion,stay.roomTypeId,stay.kind,stay.begin,stay.end,stay.blockedUntil,
    'CNY',stay.totalCents,prices]);
  const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(data));
  return Array.from(new Uint8Array(digest),byte=>byte.toString(16).padStart(2,'0')).join('');
}
