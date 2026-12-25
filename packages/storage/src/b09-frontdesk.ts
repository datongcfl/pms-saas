import type { Database } from './postgres.js';
import { withEmployeeScope } from './scope.js';
import { InventoryError, bookingRoles } from './inventory.js';
import { stayAccount } from './settlement.js';

type Scope = Parameters<typeof withEmployeeScope>[1];
const dateRe = /^\d{4}-\d{2}-\d{2}$/;
const fail = (status: number, code: string) => new InventoryError(status, code);
const validDay = (day: string) => { if (!dateRe.test(day)) return false; try { return new Date(day + 'T00:00:00Z').toISOString().slice(0, 10) === day; } catch { return false; } };

// Read-only landing counts and active stay accounts for the working role.
// "Arrivals" uses the frozen arrival date; "departures" uses the settlement
// business day. Both are counts, never inferred from the current room status.
export async function frontdeskOverview(database: Database, s: Scope, day: string) {
  if (!s.activeRole || !(bookingRoles as readonly string[]).includes(s.activeRole)) throw fail(403, 'STORE_ROLE_REQUIRED');
  if (!validDay(day)) throw fail(422, 'INVALID_DAY');
  const base = await withEmployeeScope(database, s, async tx => {
    await tx.query("SELECT set_config('pms.active_role',$1,true)", [s.activeRole]);
    const counts = await tx.query(`SELECT
      (SELECT count(*)::int FROM pms_app.reservations r WHERE (r.tenant_id,r.property_id)=($1,$2)
        AND r.status IN ('checked_in','checked_out')
        AND (r.begin_at AT TIME ZONE 'Asia/Shanghai')::date=$3::date) AS "arrivalsCount",
      (SELECT count(*)::int FROM pms_app.stay_settlements st WHERE (st.tenant_id,st.property_id)=($1,$2)
        AND st.business_day=$3::date) AS "departuresCount",
      (SELECT count(*)::int FROM pms_app.reservations r WHERE (r.tenant_id,r.property_id)=($1,$2)
        AND r.status='checked_in') AS "unsettledTotal"`, [s.tenantId, s.propertyId, day]);
    const active = await tx.query(`SELECT r.id AS "reservationId",r.held_room_id AS "roomId",rm.room_no AS "roomNo",
        r.channel_order_no AS "channelOrderNo",r.kind
      FROM pms_app.reservations r LEFT JOIN pms_app.rooms rm
        ON (rm.tenant_id,rm.property_id,rm.id)=(r.tenant_id,r.property_id,r.held_room_id)
      WHERE (r.tenant_id,r.property_id)=($1,$2) AND r.status='checked_in'
      ORDER BY r.begin_at,r.id LIMIT 100`, [s.tenantId, s.propertyId]);
    return { ...counts.rows[0], active: active.rows };
  });
  const unsettled: unknown[] = [];
  for (const row of base.active) {
    const account = await stayAccount(database, s, row.reservationId);
    unsettled.push({ ...row, postedBalanceCents: account.postedBalanceCents,
      plannedBalanceCents: account.plannedBalanceCents ?? null, settlementClosed: account.settlementClosed === true });
  }
  return { businessDay: day, arrivalsCount: base.arrivalsCount as number, departuresCount: base.departuresCount as number,
    unsettledTotal: base.unsettledTotal as number, unsettledTruncated: (base.unsettledTotal as number) > unsettled.length, unsettled };
}
