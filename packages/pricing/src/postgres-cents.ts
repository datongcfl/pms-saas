import { PricingError } from './calendar.js';

/** Strict boundary for PostgreSQL bigint returned as canonical decimal text. */
export function parsePostgresCents(raw: unknown): number {
  if (typeof raw !== 'string' || raw.length > 16 || !/^(0|[1-9][0-9]*)$/.test(raw)
    || raw.trim() !== raw || (raw.length === 16 && raw > '9007199254740991')) {
    throw new PricingError('INVALID_STORED_CENTS');
  }
  return Number(raw);
}
