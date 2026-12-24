import type { PrismaClient } from '@prisma/client';
import type { Request } from 'express';

export type AuthUser = { userId: string; role: 'user' | 'admin' };

export type RedisMirror = {
  eval(script: string, numKeys: number, key: string, quantity: number): Promise<number>;
  get(key: string): Promise<string | null>;
  set(key: string, value: string | number, mode?: 'NX'): Promise<unknown>;
  incrby(key: string, increment: number): Promise<unknown>;
};

export type FeeContext = {
  eventId: string;
  tierId: string;
  userId: string;
  reservationId: string;
  totalMinor: number;
};

export type PaymentIntentInfo = {
  paymentIntentId: string;
  amountMinor: number;
  currency: string;
};

export type CheckoutReservation = {
  id: string;
  userId: string;
  tierId: string;
  quantity: number;
  unitPriceMinor: number;
};

export type EngineDeps = {
  db: PrismaClient;
  redis: RedisMirror;
  enqueueHoldExpiry: (reservationId: string, ttlSeconds: number, suffix?: string) => Promise<void>;
  identifyUser: (req: Request) => AuthUser | Promise<AuthUser>;
  verifyWebhook: (req: Request) => string | null | Promise<string | null>;
  createPaymentIntent: (reservation: CheckoutReservation) => PaymentIntentInfo | Promise<PaymentIntentInfo>;
  feePolicy?: (ctx: FeeContext) => number | Promise<number>;
  currency?: string;
  maxHoldQuantity?: number;
};

export type HoldInput = { eventId: string; tierId: string; quantity: number };

export type PaymentWebhookPayload = {
  external_event_id: string;
  type: 'payment.succeeded' | 'payment.failed';
  reservation_id: string;
  amount_minor: number;
  payment_intent_id?: string;
};

export type WebhookResult = {
  received: true;
  duplicate: boolean;
  ignored?: boolean;
  reservation_status?: string;
  journal_id?: string;
  tier_id?: string;
  available_capacity?: number;
};
