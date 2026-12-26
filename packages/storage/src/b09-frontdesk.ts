import type { Database } from './postgres.js';
import { withEmployeeScope } from './scope.js';
import { InventoryError, bookingRoles } from './inventory.js';
import { activeStayAccounts } from './settlement.js';
import { signedCents } from './b04-misc.js';

type Scope = Parameters<typeof withEmployeeScope>[1];
type Counts = { arrivalsCount:number; departuresCount:number; activeTotal:number; pendingRefundTotal:number };
type Candidate = { reservationId:string; roomId:string|null; roomNo:string|null; channelOrderNo:string|null;
  kind:string; status:'checked_in'|'checked_out'; pending:string };
const dateRe = /^\d{4}-\d{2}-\d{2}$/;
const fail = (status: number, code: string) => new InventoryError(status, code);
const validDay = (day: string) => { if (!dateRe.test(day)) return false; try { return new Date(day + 'T00:00:00Z').toISOString().slice(0, 10) === day; } catch { return false; } };

// B04: approved post-checkout reductions mark a pending refund. No actual
// refund/ledger movement is implied. Pre-checkout adjustments never qualify.
const pendingRefunds = `WITH refund_due AS (
  SELECT reservation_id,(-sum(cents))::text pending FROM pms_app.misc_entries
  WHERE (tenant_id,property_id)=($1,$2) AND after_checkout
  GROUP BY reservation_id HAVING sum(cents)<0
)`;

// Read-only landing counts and unsettled/awaiting-refund orders. Counts-only
// mode is used by the owner KPI and never requests individual stay accounts.
export async function frontdeskOverview(database: Database, s: Scope, day: string, summaryOnly=false) {
  const working = s.activeRole;
  if (!working || !(bookingRoles as readonly string[]).includes(working)) throw fail(403, 'STORE_ROLE_REQUIRED');
  if (!validDay(day)) throw fail(422, 'INVALID_DAY');
  const scope = [s.tenantId,s.propertyId];
  return withEmployeeScope(database, s, async (tx,roles) => {
    if (!roles.includes(working)) throw fail(403,'STORE_ROLE_REQUIRED');
    await tx.query("SELECT set_config('pms.active_role',$1,true)", [working]);
    const counts = await tx.query<Counts>(`${pendingRefunds}
      SELECT (SELECT count(*)::int FROM pms_app.reservations r WHERE (r.tenant_id,r.property_id)=($1,$2)
        AND r.status IN ('checked_in','checked_out')
        AND (r.begin_at AT TIME ZONE 'Asia/Shanghai')::date=$3::date) AS "arrivalsCount",
      (SELECT count(*)::int FROM pms_app.stay_settlements st WHERE (st.tenant_id,st.property_id)=($1,$2)
        AND st.business_day=$3::date) AS "departuresCount",
      (SELECT count(*)::int FROM pms_app.reservations r WHERE (r.tenant_id,r.property_id)=($1,$2)
        AND r.status='checked_in') AS "activeTotal",
      (SELECT count(*)::int FROM refund_due d JOIN pms_app.reservations r
        ON (r.tenant_id,r.property_id,r.id)=($1,$2,d.reservation_id)
        WHERE r.status='checked_out') AS "pendingRefundTotal"`, [...scope,day]);
    const countsRow=counts.rows[0];
    const totals={businessDay:day,...countsRow,unsettledTotal:countsRow.activeTotal+countsRow.pendingRefundTotal};
    if(summaryOnly)return totals;
    const candidates = await tx.query<Candidate>(`${pendingRefunds}
      SELECT r.id AS "reservationId",r.held_room_id AS "roomId",rm.room_no AS "roomNo",
        r.channel_order_no AS "channelOrderNo",r.kind,r.status,COALESCE(d.pending,'0') pending
      FROM pms_app.reservations r LEFT JOIN pms_app.rooms rm
        ON (rm.tenant_id,rm.property_id,rm.id)=(r.tenant_id,r.property_id,r.held_room_id)
      LEFT JOIN refund_due d ON d.reservation_id=r.id
      WHERE (r.tenant_id,r.property_id)=($1,$2)
        AND (r.status='checked_in' OR (r.status='checked_out' AND d.reservation_id IS NOT NULL))
      ORDER BY CASE WHEN r.status='checked_out' THEN 0 ELSE 1 END,r.begin_at,r.id LIMIT 100`,scope);
    // Counts, ordered candidates and account balances share this one snapshot.
    // Only the bounded active subset needs the original account projection.
    const accounts=await activeStayAccounts(tx,s,candidates.rows.filter(row=>row.status==='checked_in').map(row=>row.reservationId));
    const unsettled:unknown[]=[];
    for(const {pending,...row} of candidates.rows){
      if(row.status==='checked_out'){
        unsettled.push({...row,settlementClosed:true,postedBalanceCents:null,plannedBalanceCents:null,pendingRefundCents:signedCents(pending)});
        continue;
      }
      const account=accounts.get(row.reservationId);
      if(!account||account.status!=='checked_in')throw fail(409,'OVERVIEW_CHANGED');
      unsettled.push({...row,postedBalanceCents:account.postedBalanceCents,plannedBalanceCents:account.plannedBalanceCents??null,
        settlementClosed:false,pendingRefundCents:0});
    }
    return {...totals,unsettledTruncated:totals.unsettledTotal>unsettled.length,unsettled};
  },true);
}
