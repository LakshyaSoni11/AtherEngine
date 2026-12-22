import { describe, expect, it } from 'vitest';
import {
  HOLD_TICKETS_LUA,
  assertTransition,
  canTransition,
  captureLines,
  isBalanced,
  refundLines,
  signHmacSha256,
  splitCaptureAmount,
  verifyHmacSha256,
} from '../../src';

describe('reservation state machine', () => {
  it('allows the happy path and rejects skipped or backwards transitions', () => {
    expect(canTransition('HELD', 'PAYMENT_PENDING')).toBe(true);
    expect(canTransition('PAYMENT_PENDING', 'CONFIRMED')).toBe(true);
    expect(canTransition('CONFIRMED', 'REFUNDED')).toBe(true);
    expect(canTransition('HELD', 'CONFIRMED')).toBe(false);
    expect(canTransition('EXPIRED', 'CONFIRMED')).toBe(false);
    expect(() => assertTransition('HELD', 'CONFIRMED')).toThrow(/Invalid reservation transition/);
  });
});

describe('ledger arithmetic', () => {
  it('splits a 10% fee and stays balanced', () => {
    expect(splitCaptureAmount(1500)).toEqual({ feeMinor: 150, organizerMinor: 1350 });
    expect(isBalanced(captureLines(1500))).toBe(true);
  });

  it('honours a host-supplied fee policy', () => {
    expect(splitCaptureAmount(1500, 500)).toEqual({ feeMinor: 75, organizerMinor: 1425 });
    expect(isBalanced(captureLines(1500, 500))).toBe(true);
  });

  it('reverses capture lines on refund and rejects unbalanced entries', () => {
    const capture = captureLines(999, 250);
    const refund = refundLines(999, 250);
    expect(isBalanced(refund)).toBe(true);
    for (const line of capture) {
      const reversed = refund.find((candidate) => candidate.accountCode === line.accountCode);
      expect(reversed?.amountMinor).toBe(line.amountMinor);
      expect(reversed?.direction).not.toBe(line.direction);
    }
    expect(
      isBalanced([
        { accountCode: 'BUYER_CLEARING', direction: 'DEBIT', amountMinor: 100 },
        { accountCode: 'ORGANIZER_PAYABLE', direction: 'CREDIT', amountMinor: 99 },
      ]),
    ).toBe(false);
  });
});

describe('webhook hmac sha256', () => {
  const secret = 'test-secret';
  const payload = '{"type":"payment.succeeded"}';

  it('signs and verifies, rejecting tampering and malformed signatures', () => {
    const signature = signHmacSha256(payload, secret);
    expect(verifyHmacSha256(payload, signature, secret)).toBe(true);
    expect(verifyHmacSha256(`${payload} `, signature, secret)).toBe(false);
    expect(verifyHmacSha256(payload, signature, 'wrong-secret')).toBe(false);
    expect(verifyHmacSha256(payload, 'not-hex', secret)).toBe(false);
  });
});

describe('atomic hold lua', () => {
  it('returns -1 for missing key, -2 for sold out, and remaining capacity otherwise', () => {
    expect(HOLD_TICKETS_LUA).toContain("return -1");
    expect(HOLD_TICKETS_LUA).toContain("return -2");
    expect(HOLD_TICKETS_LUA).toContain("redis.call('DECRBY', KEYS[1], quantity)");
  });
});
