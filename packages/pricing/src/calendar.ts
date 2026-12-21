/** Pure V1.1 calendar pricing candidate. No database, auth, availability or booking side effects. */
export type RateScope = Readonly<{ tenantId: string; propertyId: string; roomTypeId: string }>;
export type DailyPublicRate = RateScope & Readonly<{
  date: string; cents: number; rateId: string; revision: number;
}>;
export type PriceSnapshot = RateScope & Readonly<{
  currency: 'CNY'; begin: string; end: string; totalCents: number;
  nights: readonly Readonly<{
    date: string; cents: number; source: 'public_calendar'; rateId: string; revision: number;
  }>[];
}>;

export class PricingError extends Error {
  code: string;
  constructor(code: string) { super(code); this.name = 'PricingError'; this.code = code; }
}
function reject(code = 'INVALID_PRICING_INPUT'): never { throw new PricingError(code); }
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) reject();
  return value as Record<string, unknown>;
}
function scope(value: unknown): RateScope {
  const input = object(value);
  for (const key of ['tenantId', 'propertyId', 'roomTypeId']) {
    if (typeof input[key] !== 'string' || !uuid.test(input[key])) reject();
  }
  return { tenantId: input.tenantId as string, propertyId: input.propertyId as string,
    roomTypeId: input.roomTypeId as string };
}
function civilDate(value: unknown): number {
  if (typeof value !== 'string' || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value)) reject();
  const ms = Date.parse(value + 'T00:00:00Z');
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== value) reject();
  return ms;
}
function integer(value: unknown, minimum: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum) reject();
  return value;
}

/** Caller supplies already authorized, transaction-consistent rates for exactly one scope.
 * Persistence integration must atomically store this snapshot with the reservation.
 * No hourly/member/corporate pricing or automatic fallback is implied.
 */
export function quotePublicCalendar(inputValue: unknown, ratesValue: unknown): PriceSnapshot {
  const input = object(inputValue), target = scope(input);
  const start = civilDate(input.begin), finish = civilDate(input.end), day = 86400000;
  if (finish <= start || (finish - start) / day > 31) reject();
  if (!Array.isArray(ratesValue)) reject();
  const rates = new Map<string, { cents: number; rateId: string; revision: number }>();
  for (const rowValue of ratesValue) {
    const row = object(rowValue), identity = scope(row);
    if (identity.tenantId !== target.tenantId || identity.propertyId !== target.propertyId
      || identity.roomTypeId !== target.roomTypeId) reject('RATE_SCOPE_MISMATCH');
    civilDate(row.date);
    const date = row.date as string;
    if (rates.has(date)) reject('DUPLICATE_DAILY_RATE');
    if (typeof row.rateId !== 'string' || !uuid.test(row.rateId)) reject();
    rates.set(date, { cents: integer(row.cents, 0), rateId: row.rateId, revision: integer(row.revision, 1) });
  }
  let totalCents = 0;
  const nights: Array<PriceSnapshot['nights'][number]> = [];
  for (let ms = start; ms < finish; ms += day) {
    const date = new Date(ms).toISOString().slice(0, 10), rate = rates.get(date);
    if (!rate) reject('RATE_NOT_CONFIGURED');
    totalCents += rate.cents;
    if (!Number.isSafeInteger(totalCents)) reject('PRICE_TOTAL_OUT_OF_RANGE');
    nights.push(Object.freeze({ date, ...rate, source: 'public_calendar' as const }));
  }
  return Object.freeze({ ...target, currency: 'CNY' as const, begin: input.begin as string,
    end: input.end as string, totalCents, nights: Object.freeze(nights) });
}

export function validatedBusinessDate(value: unknown): string {
  civilDate(value);
  return value as string;
}
