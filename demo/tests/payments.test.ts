import { describe, expect, it } from 'vitest';
import type Stripe from 'stripe';
import { normalizeStripeEvent } from '../src/payments/stripe';

const event = (type: string, intent: Record<string, unknown>) =>
  ({ id: 'evt_test_1', type, data: { object: intent } }) as unknown as Stripe.Event;

describe('stripe webhook normalization', () => {
  it('maps succeeded and failed payment intents into engine payloads', () => {
    const base = {
      id: 'pi_test_1',
      amount: 1500,
      metadata: { reservationId: '11111111-1111-4111-8111-111111111111' },
    };
    expect(normalizeStripeEvent(event('payment_intent.succeeded', base))).toEqual({
      external_event_id: 'evt_test_1',
      type: 'payment.succeeded',
      reservation_id: '11111111-1111-4111-8111-111111111111',
      amount_minor: 1500,
      payment_intent_id: 'pi_test_1',
    });
    expect(normalizeStripeEvent(event('payment_intent.payment_failed', base))?.type).toBe('payment.failed');
  });

  it('ignores unrelated events and intents without reservation metadata', () => {
    expect(normalizeStripeEvent(event('customer.created', {}))).toBeNull();
    expect(normalizeStripeEvent(event('payment_intent.succeeded', { id: 'pi_1', amount: 100, metadata: {} }))).toBeNull();
  });
});
