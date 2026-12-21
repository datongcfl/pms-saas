import { randomUUID } from 'node:crypto';
import { uid } from '../../identity/src/types.js';
import { PricingError, validatedBusinessDate } from '../../pricing/src/calendar.js';
import { editStoredRate } from '../../pricing/src/persistence.js';
import { parsePostgresCents } from '../../pricing/src/postgres-cents.js';
import { runPropertyCommand } from './command.js';
import { lockRoomNights, lockRoomType } from './inventory-locks.js';
import type { Database } from './postgres.js';
import { withEmployeeScope } from './scope.js';
type Scope=Parameters<typeof withEmployeeScope>[1];
export function setDailyRate(db:Database,scope:Scope,operationId:string,input:Record<string,unknown>) {
  const {cents,revision}=input;
  if(typeof cents!=='number'||!Number.isSafeInteger(cents)||cents<0||
    (revision!==null&&(typeof revision!=='number'||!Number.isInteger(revision)||revision<1||revision>=2147483647))) {
    throw new PricingError('INVALID_PRICING_INPUT');
  }
  const date=validatedBusinessDate(input.date),roomTypeId=uid(input.roomTypeId);
  return runPropertyCommand(db,scope,{name:'pricing.daily.set',roles:['admin'],async execute(tx) {
    const begin=new Date(date+'T00:00:00+08:00').toISOString();
    const end=new Date(Date.parse(begin)+86400000).toISOString();
    await lockRoomType(tx,scope,roomTypeId);
    await lockRoomNights(tx,scope,roomTypeId,begin,end);
    const {id,revision:next}=await editStoredRate(tx,{...scope,roomTypeId},date,cents,randomUUID(),revision);
    return {receipt:{id,revision:next,roomTypeId,date,cents},event:{topic:'pricing.daily.changed',subjectId:id}};
  }},operationId,{date,roomTypeId,cents,revision});
}
export async function nightlyPrices(db:Database,scope:Scope,id:string) {
  return withEmployeeScope(db,scope,async tx=>{
    const args=[scope.tenantId,scope.propertyId,id];
    const found=await tx.query('SELECT 1 FROM pms_app.reservations WHERE (tenant_id,property_id,id)=($1,$2,$3)',args);
    if(!found.rowCount)return null;
    const {rows}=await tx.query<{date:string;cents:string;currency:string;source:string;rateId:string;revision:number}>(`
      SELECT to_char(stay_date,'YYYY-MM-DD') AS date,cents::text,currency,source,
        rate_id AS "rateId",rate_revision AS revision
      FROM pms_app.reservation_nightly_prices WHERE (tenant_id,property_id,reservation_id)=($1,$2,$3) ORDER BY stay_date`,args);
    if(!rows.length)return {status:'not_captured'};
    return {status:'captured',nights:rows.map(row=>({...row,cents:parsePostgresCents(row.cents)}))};
  });
}
