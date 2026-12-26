export const methods = { cash: '现金', wechat: '微信', alipay: '支付宝', card: '银行卡（历史未细分）', pos_card: 'POS 机刷卡', bank_transfer: '银行卡转账' } as const;
export const categories = { booking_deposit: '预订定金', stay_deposit: '入住押金', room_payment: '房款' } as const;
export type Method = keyof typeof methods;
export type Category = keyof typeof categories;

// The board advertises the schema capability, not a user preference. All
// historic methods remain readable/refundable; only new collections differ.
const legacyCollectionMethods: readonly Method[] = ['cash','wechat','alipay','card'];
const currentCollectionMethods: readonly Method[] = ['cash','wechat','alipay','pos_card','bank_transfer'];
export function collectionMethods(paymentMethodsV2=false): readonly Method[] {
  return paymentMethodsV2 ? currentCollectionMethods : legacyCollectionMethods;
}
export function isCollectionMethod(value: Method|'', paymentMethodsV2=false): value is Method {
  return collectionMethods(paymentMethodsV2).some(method=>method===value);
}

export function yuanToCents(text: string): number | null {
  if (!/^\d{1,14}(?:\.\d{1,2})?$/.test(text.trim())) return null;
  const [whole, fraction = ''] = text.trim().split('.');
  const cents = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
  return cents > BigInt(Number.MAX_SAFE_INTEGER) ? null : Number(cents);
}

// Prefilled controls must round-trip through yuanToCents, including near MAX_SAFE_INTEGER.
export function centsText(n: number): string {
  if (!Number.isSafeInteger(n) || n < 0) return '';
  const exact = BigInt(n);
  const whole = (exact / 100n).toString();
  const fraction = (exact % 100n).toString().padStart(2, '0').replace(/0+$/, '');
  return fraction ? whole + '.' + fraction : whole;
}

export function yuan(cents: number | string | null | undefined): string {
  if (cents == null || !/^-?\d+$/.test(String(cents))) return '未确认';
  const n = BigInt(cents), abs = n < 0n ? -n : n;
  return (n < 0n ? '−' : '') + '¥' + abs / 100n + '.' + String(abs % 100n).padStart(2, '0');
}

export type Share = { reservationId: string; dueCents: number };
export function splitCents(total: number, rows: readonly Share[], equal = false): Record<string, number> | null {
  if (!Number.isSafeInteger(total) || total <= 0 || !rows.length || new Set(rows.map(r => r.reservationId)).size !== rows.length) return null;
  if (rows.some(row => !Number.isSafeInteger(row.dueCents))) return null;
  const weighted = rows.map(row => ({ id: row.reservationId, weight: BigInt(equal ? 1 : Math.max(0, row.dueCents)) }));
  const sum = weighted.reduce((amount, row) => amount + row.weight, 0n);
  if (sum === 0n) return null;
  const partitions = weighted.map(r => ({ id: r.id, cents: Number(BigInt(total) * r.weight / sum), rem: BigInt(total) * r.weight % sum }));
  let left = total - partitions.reduce((n, r) => n + r.cents, 0);
  partitions.sort((a, b) => a.rem === b.rem ? a.id < b.id ? -1 : a.id > b.id ? 1 : 0 : a.rem > b.rem ? -1 : 1);
  for (const part of partitions) if (left > 0 && part.rem > 0n) { part.cents++; left--; }
  return Object.fromEntries(partitions.map(r => [r.id, r.cents]));
}

export type Refund = { category: 'room_payment' | 'stay_deposit'; originalId: string; cents: number; method: Method };
type GroupRefund = Refund & { reservationId: string };
type GroupFee = { reservationId: string; cents: number };
export type GroupCheckoutInput = { reservationIds: string[]; quoteVersion: string; refunds: GroupRefund[]; earlyCheckoutFees: GroupFee[] };
const bytes = (data: object) => new TextEncoder().encode(JSON.stringify(data)).length;
// Match the command contract, which embeds normalized array JSON as strings.
// Do not infer a size error from shared validation error codes.
export function groupCheckoutOversize(id: string, input: GroupCheckoutInput, selectionVersion: number): boolean {
  if (input.reservationIds.length > 30 || input.refunds.length > 60 || input.earlyCheckoutFees.length > 30) return true;
  const members = [...input.reservationIds].sort();
  const refunds = [...input.refunds].sort((a, b) => a.reservationId.localeCompare(b.reservationId) || a.originalId.localeCompare(b.originalId))
    .map(({ category, reservationId, originalId, cents, method }) => ({ category, reservationId, originalId, cents, method }));
  const fees = [...input.earlyCheckoutFees].sort((a, b) => a.reservationId.localeCompare(b.reservationId))
    .map(({ reservationId, cents }) => ({ reservationId, cents }));
  return bytes({ ...input, selectionVersion }) > 8192 || bytes({ id, members: JSON.stringify(members),
    quote: input.quoteVersion, refunds: JSON.stringify(refunds), ...(fees.length ? { earlyFees: JSON.stringify(fees) } : {}) }) > 4096;
}

export const c09BatchWarning = '每批独立提交生效；前一批退房成功后不会随下一批失败回滚。';
