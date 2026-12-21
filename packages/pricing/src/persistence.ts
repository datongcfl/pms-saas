import { PricingError, quotePublicCalendar, type PriceSnapshot, type RateScope } from './calendar.js';
import { parsePostgresCents } from './postgres-cents.js';

export type PricingTransaction = {
  query<T extends Record<string, unknown>>(sql: string, args: unknown[]): Promise<{ rows: T[] }>;
};
type Stay = RateScope & { begin: string; end: string };
type CalendarRow = { date: string; cents: string; rate_id: string; revision: number };
const key = (scope: RateScope) => [scope.tenantId, scope.propertyId, scope.roomTypeId];

/** Caller supplies an already authorized C04 transaction, holding type and night locks.
 * begin/end are validated original Beijing business dates, not sliced ISO timestamps.
 */
export async function quoteStoredRates(tx: PricingTransaction, stay: Stay): Promise<PriceSnapshot> {
  const { rows } = await tx.query<CalendarRow>(`SELECT to_char(stay_date,'YYYY-MM-DD') AS date,
    cents::text, id AS rate_id, revision FROM pms_app.room_type_daily_rates
    WHERE (tenant_id,property_id,room_type_id)=($1,$2,$3)
    AND stay_date >= $4::date AND stay_date < $5::date ORDER BY stay_date`,
    [...key(stay), stay.begin, stay.end]);
  return quotePublicCalendar(stay, rows.map(row => ({ ...stay, date: row.date,
    cents: parsePostgresCents(row.cents), rateId: row.rate_id, revision: row.revision })));
}

/** C04 caller inserts reservation first, then this immutable snapshot; caller owns commit and rollback. */
export async function insertNightlyPrices(tx: PricingTransaction, reservationId: string, s: PriceSnapshot) {
  await tx.query(`INSERT INTO pms_app.reservation_nightly_prices
    (tenant_id,property_id,room_type_id,reservation_id,stay_date,cents,source,currency,rate_id,rate_revision)
    SELECT $1,$2,$3,$4,n.stay_date,n.cents,'public_calendar','CNY',n.rate_id,n.revision
    FROM unnest($5::date[],$6::bigint[],$7::uuid[],$8::integer[]) AS n(stay_date,cents,rate_id,revision)`,
    [...key(s), reservationId, s.nights.map(n=>n.date), s.nights.map(n=>String(n.cents)),
     s.nights.map(n=>n.rateId), s.nights.map(n=>n.revision)]);
}

/** Scoped admin command callback only. Caller holds inventory type/day locks, and passes validated date.
 * expectedRevision null means create-only; non-null means exactly-matching update.
 */
export async function editStoredRate(tx: PricingTransaction, scope: RateScope,
  date: string, cents: number, rateId: string, expectedRevision: number | null) {
  if (typeof cents !== 'number' || !Number.isSafeInteger(cents) || cents < 0
    || (expectedRevision !== null && (!Number.isInteger(expectedRevision) || expectedRevision < 1
     || expectedRevision >= 2147483647))) throw new PricingError('INVALID_PRICING_INPUT');
  const fields = [...key(scope),date,String(cents)];
  const { rows: [row] } = expectedRevision === null
    ? await tx.query<{ id: string; revision: number }>(`INSERT INTO pms_app.room_type_daily_rates
         (tenant_id,property_id,room_type_id,stay_date,cents,id) VALUES($1,$2,$3,$4,$5,$6)
         ON CONFLICT(tenant_id,property_id,room_type_id,stay_date) DO NOTHING RETURNING id,revision`,
         [...fields,rateId])
    : await tx.query<{ id: string; revision: number }>(`UPDATE pms_app.room_type_daily_rates
         SET cents=$5,revision=revision+1 WHERE (tenant_id,property_id,room_type_id,stay_date)=($1,$2,$3,$4)
         AND revision=$6 RETURNING id,revision`, [...fields,expectedRevision]);
  if (!row) throw new PricingError('RATE_VERSION_CONFLICT');
  return row;
}
