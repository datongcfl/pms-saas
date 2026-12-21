import test from 'node:test';
import assert from 'node:assert/strict';
import { quotePublicCalendar, PricingError } from '../../dist/server/packages/pricing/src/calendar.js';

const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const scope = { tenantId: id(1), propertyId: id(2), roomTypeId: id(3) };
const input = () => ({ ...scope, begin: '2027-01-08', end: '2027-01-10' }); // Fri/Sat
const rates = () => [
  { ...scope, date: '2027-01-08', cents: 12050, rateId: id(10), revision: 1 },
  { ...scope, date: '2027-01-09', cents: 16050, rateId: id(11), revision: 2 },
];
const code = expected => error => error instanceof PricingError && error.code === expected;

test('Friday/Saturday nightly cents and stable source identities total 28100', () => {
  const snapshot = quotePublicCalendar(input(), rates());
  assert.equal(snapshot.totalCents, 28100);
  assert.equal(snapshot.currency, 'CNY');
  assert.deepEqual(snapshot.nights, [
    { date: '2027-01-08', cents: 12050, rateId: id(10), revision: 1, source: 'public_calendar' },
    { date: '2027-01-09', cents: 16050, rateId: id(11), revision: 2, source: 'public_calendar' },
  ]);
  assert.deepEqual({ tenantId: snapshot.tenantId, propertyId: snapshot.propertyId,
    roomTypeId: snapshot.roomTypeId }, scope);
});
test('missing any night explicitly refuses quote, never silently uses manual/default rate', () => {
  assert.throws(() => quotePublicCalendar(input(), rates().slice(0, 1)), code('RATE_NOT_CONFIGURED'));
  assert.throws(() => quotePublicCalendar(input(), []), code('RATE_NOT_CONFIGURED'));
});
test('calendar edits create a new quote without altering the previous snapshot', () => {
  const source = rates(), previous = quotePublicCalendar(input(), source);
  source[0].cents = 50000; source[0].revision = 2;
  const next = quotePublicCalendar(input(), source);
  assert.equal(previous.totalCents, 28100); assert.equal(previous.nights[0].revision, 1);
  assert.equal(next.totalCents, 66050); assert.equal(next.nights[0].revision, 2);
  assert.throws(() => { previous.nights[0].cents = 0; }, TypeError);
  assert.throws(() => { previous.nights.push({}); }, TypeError);
  assert.throws(() => { previous.totalCents = 0; }, TypeError);
});
test('input dates and identities are copied and source rows are not modified', () => {
  const request = input(), rows = rates(), before = structuredClone(rows);
  const result = quotePublicCalendar(request, rows);
  request.begin = '2027-02-01'; request.propertyId = id(99);
  assert.equal(result.begin, '2027-01-08'); assert.equal(result.propertyId, scope.propertyId);
  assert.deepEqual(rows, before);
});
test('other tenants, stores and room types cannot enter a quote', () => {
  for (const key of ['tenantId', 'propertyId', 'roomTypeId']) {
    const rows = rates(); rows[0][key] = id(99);
    assert.throws(() => quotePublicCalendar(input(), rows), code('RATE_SCOPE_MISMATCH'));
  }
});
test('duplicate daily rows refuse rather than select arbitrary first or last', () => {
  assert.throws(() => quotePublicCalendar(input(), [...rates(), { ...rates()[0], cents: 99 }]),
    code('DUPLICATE_DAILY_RATE'));
});
test('cents reject booleans, arrays, numeric strings, negative, fractional and unsafe values', () => {
  for (const cents of [true, false, [12050], '12050', null, undefined, -1, 0.1, NaN, Infinity, 2 ** 53]) {
    const rows = rates(); rows[0].cents = cents;
    assert.throws(() => quotePublicCalendar(input(), rows), code('INVALID_PRICING_INPUT'));
  }
});
test('zero cents is an explicitly configured rate, not missing', () => {
  const rows = rates(); rows.forEach(r => { r.cents = 0; });
  assert.equal(quotePublicCalendar(input(), rows).totalCents, 0);
});
test('total overflow refuses even if individual nights are safe integers', () => {
  const rows = rates(); rows.forEach(r => { r.cents = Number.MAX_SAFE_INTEGER; });
  assert.throws(() => quotePublicCalendar(input(), rows), code('PRICE_TOTAL_OUT_OF_RANGE'));
});
test('invalid dates, empty/reversed stays and ranges longer than 31 nights refuse', () => {
  for (const [begin, end] of [['2027-02-29', '2027-03-01'], ['2027-01-08', '2027-01-08'],
    ['2027-01-09', '2027-01-08'], ['2027-01-08', '2027-02-09'], ['2027-1-08', '2027-01-10'],
    ['2027-01-08T12:00', '2027-01-10'], [null, '2027-01-10']]) {
    assert.throws(() => quotePublicCalendar({ ...input(), begin, end }, rates()),
      code('INVALID_PRICING_INPUT'));
  }
});
test('dates cross month/leap day by civil date, without timezone or weekday inference', () => {
  const request = { ...input(), begin: '2028-02-28', end: '2028-03-01' };
  const rows = rates().map((r, i) => ({ ...r, date: i ? '2028-02-29' : '2028-02-28' }));
  assert.deepEqual(quotePublicCalendar(request, rows).nights.map(x => x.date), ['2028-02-28', '2028-02-29']);
});
test('missing/malformed source version and identity refuse with sanitized codes', () => {
  for (const revision of [0, -1, '1', true, 1.5, null, 2 ** 53]) {
    const rows = rates(); rows[0].revision = revision;
    assert.throws(() => quotePublicCalendar(input(), rows), code('INVALID_PRICING_INPUT'));
  }
  const rows = rates(); rows[0].rateId = 'private raw contents';
  assert.throws(() => quotePublicCalendar(input(), rows), error =>
    error.message === 'INVALID_PRICING_INPUT' && !error.message.includes('private'));
});
test('half-open checkout date is not charged and row order is irrelevant', () => {
  const rows = rates().reverse(); rows.push({ ...rows[0], date: '2027-01-10', cents: 999999, rateId: id(12) });
  assert.equal(quotePublicCalendar(input(), rows).totalCents, 28100);
});
test('malformed outer inputs and rows refuse instead of coercing', () => {
  for (const bad of [null, [], 'request', 1]) {
    assert.throws(() => quotePublicCalendar(bad, rates()), code('INVALID_PRICING_INPUT'));
    assert.throws(() => quotePublicCalendar(input(), bad),
      code(Array.isArray(bad) ? 'RATE_NOT_CONFIGURED' : 'INVALID_PRICING_INPUT'));
  }
  assert.throws(() => quotePublicCalendar(input(), [null]), code('INVALID_PRICING_INPUT'));
});
