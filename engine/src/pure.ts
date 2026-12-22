import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

export class AppError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export const DEFAULT_FEE_BPS = 1000;
export const DEFAULT_HOLD_TTL_SECONDS = 300;
export const DEFAULT_MAX_HOLD_QUANTITY = 10;

export const HOLD_TICKETS_LUA = `
local available = tonumber(redis.call('GET', KEYS[1]))
if available == nil then
  return -1
end
local quantity = tonumber(ARGV[1])
if available < quantity then
  return -2
end
local remaining = redis.call('DECRBY', KEYS[1], quantity)
if remaining < 0 then
  redis.call('INCRBY', KEYS[1], quantity)
  return -2
end
return remaining
`;

export const tierKey = (tierId: string): string => `tier:${tierId}:available`;

export type ReservationStatusValue =
  | 'HELD'
  | 'PAYMENT_PENDING'
  | 'CONFIRMED'
  | 'EXPIRED'
  | 'REFUNDED'
  | 'CANCELLED';

export const RESERVATION_TRANSITIONS: Record<
  ReservationStatusValue,
  readonly ReservationStatusValue[]
> = {
  HELD: ['PAYMENT_PENDING', 'EXPIRED', 'CANCELLED'],
  PAYMENT_PENDING: ['CONFIRMED', 'CANCELLED'],
  CONFIRMED: ['REFUNDED'],
  EXPIRED: [],
  REFUNDED: [],
  CANCELLED: [],
};

export function canTransition(from: ReservationStatusValue, to: ReservationStatusValue): boolean {
  return RESERVATION_TRANSITIONS[from].includes(to);
}

export function assertTransition(from: ReservationStatusValue, to: ReservationStatusValue): void {
  if (!canTransition(from, to)) {
    throw new AppError(409, `Invalid reservation transition: ${from} -> ${to}`);
  }
}

export type LedgerAccountValue =
  | 'BUYER_CLEARING'
  | 'ORGANIZER_PAYABLE'
  | 'PLATFORM_REVENUE'
  | 'REFUNDS_EXPENSE';

export type LedgerDirectionValue = 'DEBIT' | 'CREDIT';

export type LedgerLine = {
  accountCode: LedgerAccountValue;
  direction: LedgerDirectionValue;
  amountMinor: number;
};

export function splitCaptureAmount(
  totalMinor: number,
  feeBps: number = DEFAULT_FEE_BPS,
): { feeMinor: number; organizerMinor: number } {
  if (!Number.isInteger(totalMinor) || totalMinor <= 0) {
    throw new Error('totalMinor must be a positive integer');
  }
  if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps >= 10_000) {
    throw new Error('feeBps must be an integer in [0, 9999]');
  }
  const feeMinor = Math.floor((totalMinor * feeBps) / 10_000);
  if (feeMinor >= totalMinor) throw new Error('feeBps must leave a positive organizer amount');
  return { feeMinor, organizerMinor: totalMinor - feeMinor };
}

export function captureLines(
  totalMinor: number,
  feeBps: number = DEFAULT_FEE_BPS,
): LedgerLine[] {
  const { feeMinor, organizerMinor } = splitCaptureAmount(totalMinor, feeBps);
  const lines: LedgerLine[] = [
    { accountCode: 'BUYER_CLEARING', direction: 'DEBIT', amountMinor: totalMinor },
    { accountCode: 'ORGANIZER_PAYABLE', direction: 'CREDIT', amountMinor: organizerMinor },
  ];
  if (feeMinor > 0) {
    lines.push({ accountCode: 'PLATFORM_REVENUE', direction: 'CREDIT', amountMinor: feeMinor });
  }
  return lines;
}

export function refundLines(
  totalMinor: number,
  feeBps: number = DEFAULT_FEE_BPS,
): LedgerLine[] {
  const { feeMinor, organizerMinor } = splitCaptureAmount(totalMinor, feeBps);
  const lines: LedgerLine[] = [
    { accountCode: 'BUYER_CLEARING', direction: 'CREDIT', amountMinor: totalMinor },
    { accountCode: 'ORGANIZER_PAYABLE', direction: 'DEBIT', amountMinor: organizerMinor },
  ];
  if (feeMinor > 0) {
    lines.push({ accountCode: 'PLATFORM_REVENUE', direction: 'DEBIT', amountMinor: feeMinor });
  }
  return lines;
}

export function isBalanced(lines: LedgerLine[]): boolean {
  let debits = 0;
  let credits = 0;
  for (const line of lines) {
    if (line.amountMinor <= 0) return false;
    if (line.direction === 'DEBIT') debits += line.amountMinor;
    else credits += line.amountMinor;
  }
  return debits === credits;
}

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const object = value as Record<string, unknown>;
  return `{${Object.keys(object)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(object[key])}`)
    .join(',')}}`;
}

export function hashRequest(body: unknown): string {
  return createHash('sha256').update(stableStringify(body ?? {})).digest('hex');
}

export function signHmacSha256(payload: string | Buffer, secret: string): string {
  return createHmac('sha256', secret).update(payload).digest('hex');
}

export function verifyHmacSha256(
  payload: string | Buffer,
  signatureHex: string,
  secret: string,
): boolean {
  if (!/^[0-9a-f]{64}$/i.test(signatureHex)) return false;
  const expected = Buffer.from(signHmacSha256(payload, secret), 'hex');
  const provided = Buffer.from(signatureHex, 'hex');
  return expected.length === provided.length && timingSafeEqual(expected, provided);
}

export const uuidSchema = z.string().uuid();
export const idParamSchema = z.object({ id: uuidSchema });
export const holdBodySchema = (maxQuantity = DEFAULT_MAX_HOLD_QUANTITY) =>
  z.object({
    event_id: uuidSchema,
    tier_id: uuidSchema,
    quantity: z.number().int().min(1).max(maxQuantity),
  });
export const checkoutBodySchema = z.object({
  reservation_id: uuidSchema,
  hold_token: uuidSchema,
});
export const refundBodySchema = z.object({ reservation_id: uuidSchema });
export const paymentWebhookSchema = z.object({
  external_event_id: z.string().min(1).max(255),
  type: z.enum(['payment.succeeded', 'payment.failed']),
  reservation_id: uuidSchema,
  amount_minor: z.number().int().positive(),
  payment_intent_id: z.string().min(1).optional(),
});
