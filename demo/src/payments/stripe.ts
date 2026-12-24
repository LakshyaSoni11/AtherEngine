import Stripe from 'stripe';
import { AppError, type EngineDeps } from '@aeterticket/engine';
import { config } from '../adapters';

let stripe: Stripe | null = null;

function client(): Stripe {
  if (!config.stripeSecretKey) throw new AppError(500, 'Stripe client is not configured');
  if (!stripe) stripe = new Stripe(config.stripeSecretKey);
  return stripe;
}

export const stripeCreatePaymentIntent: EngineDeps['createPaymentIntent'] = async (reservation) => {
  const amountMinor = reservation.quantity * reservation.unitPriceMinor;
  const intent = await client().paymentIntents.create(
    {
      amount: amountMinor,
      currency: config.currency,
      metadata: { reservationId: reservation.id, userId: reservation.userId },
      automatic_payment_methods: { enabled: true },
    },
    { idempotencyKey: `checkout-${reservation.id}` },
  );
  return {
    paymentIntentId: intent.id,
    amountMinor,
    currency: intent.currency,
  };
};

export function stripeVerifyWebhook(raw: Buffer, signature: string): Stripe.Event {
  try {
    return client().webhooks.constructEvent(raw, signature, config.stripeWebhookSecret);
  } catch {
    throw new AppError(400, 'Invalid Stripe webhook signature');
  }
}

export function normalizeStripeEvent(event: Stripe.Event): Record<string, unknown> | null {
  if (event.type !== 'payment_intent.succeeded' && event.type !== 'payment_intent.payment_failed') {
    return null;
  }
  const intent = event.data.object as Stripe.PaymentIntent;
  const reservationId = intent.metadata?.reservationId;
  if (!reservationId) return null;
  return {
    external_event_id: event.id,
    type: event.type === 'payment_intent.succeeded' ? 'payment.succeeded' : 'payment.failed',
    reservation_id: reservationId,
    amount_minor: intent.amount,
    payment_intent_id: intent.id,
  };
}
