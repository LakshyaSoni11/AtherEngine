import { Prisma } from '@prisma/client';
import {
  AppError,
  DEFAULT_FEE_BPS,
  HOLD_TICKETS_LUA,
  assertTransition,
  captureLines,
  refundLines,
  tierKey,
} from './pure';
import type {
  EngineDeps,
  FeeContext,
  HoldInput,
  PaymentWebhookPayload,
  WebhookResult,
} from './types';

type ReservationAmount = {
  id: string;
  userId: string;
  tierId: string;
  quantity: number;
  unitPriceMinor: number;
};

export function createCore(deps: EngineDeps) {
  const { db, redis } = deps;

  async function feeBpsFor(
    tx: Prisma.TransactionClient,
    reservation: ReservationAmount,
  ): Promise<number> {
    if (!deps.feePolicy) return DEFAULT_FEE_BPS;
    const tier = await tx.ticketTier.findUnique({
      where: { id: reservation.tierId },
      select: { eventId: true },
    });
    const ctx: FeeContext = {
      eventId: tier?.eventId ?? '',
      tierId: reservation.tierId,
      userId: reservation.userId,
      reservationId: reservation.id,
      totalMinor: reservation.quantity * reservation.unitPriceMinor,
    };
    return deps.feePolicy(ctx);
  }

  async function postCapture(tx: Prisma.TransactionClient, reservation: ReservationAmount) {
    const feeBps = await feeBpsFor(tx, reservation);
    const totalMinor = reservation.quantity * reservation.unitPriceMinor;
    return tx.ledgerJournal.create({
      data: {
        reservationId: reservation.id,
        type: 'CAPTURE',
        description: `Capture for reservation ${reservation.id}`,
        entries: {
          create: captureLines(totalMinor, feeBps).map((line) => ({
            accountCode: line.accountCode,
            direction: line.direction,
            amountMinor: line.amountMinor,
          })),
        },
      },
      include: { entries: true },
    });
  }

  async function postRefund(tx: Prisma.TransactionClient, reservation: ReservationAmount) {
    const feeBps = await feeBpsFor(tx, reservation);
    const totalMinor = reservation.quantity * reservation.unitPriceMinor;
    return tx.ledgerJournal.create({
      data: {
        reservationId: reservation.id,
        type: 'REFUND',
        description: `Full refund for reservation ${reservation.id}`,
        entries: {
          create: refundLines(totalMinor, feeBps).map((line) => ({
            accountCode: line.accountCode,
            direction: line.direction,
            amountMinor: line.amountMinor,
          })),
        },
      },
      include: { entries: true },
    });
  }

  async function getEvent(id: string) {
    const event = await db.event.findUnique({
      where: { id },
      include: { tiers: { orderBy: { priceMinor: 'asc' } } },
    });
    if (!event) throw new AppError(404, 'Event not found');

    return {
      id: event.id,
      title: event.title,
      status: event.status,
      starts_at: event.startsAt,
      sale_opens_at: event.saleOpensAt,
      hold_ttl_seconds: event.holdTtlSeconds,
      tiers: event.tiers.map((tier) => ({
        id: tier.id,
        name: tier.name,
        total_capacity: tier.totalCapacity,
        available_capacity: tier.availableCapacity,
        price_minor: tier.priceMinor,
      })),
    };
  }

  async function loadSellableTier(input: HoldInput) {
    const tier = await db.ticketTier.findFirst({
      where: { id: input.tierId, eventId: input.eventId },
      include: { event: true },
    });
    if (!tier) throw new AppError(404, 'Ticket tier not found for this event');
    if (tier.event.status !== 'PUBLISHED') throw new AppError(409, 'Event is not published');
    if (tier.event.saleOpensAt.getTime() > Date.now()) throw new AppError(409, 'Sale has not opened yet');
    if (tier.event.startsAt.getTime() <= Date.now()) throw new AppError(409, 'Event has already started');
    return tier;
  }

  async function persistHold(params: {
    tierId: string;
    userId: string;
    quantity: number;
    unitPriceMinor: number;
    holdTtlSeconds: number;
  }) {
    const expiresAt = new Date(Date.now() + params.holdTtlSeconds * 1000);

    return db.$transaction(async (tx) => {
      const debited = await tx.ticketTier.updateMany({
        where: { id: params.tierId, availableCapacity: { gte: params.quantity } },
        data: { availableCapacity: { decrement: params.quantity }, version: { increment: 1 } },
      });
      if (debited.count === 0) throw new AppError(409, 'Not enough tickets available');

      const reservation = await tx.reservation.create({
        data: {
          userId: params.userId,
          tierId: params.tierId,
          quantity: params.quantity,
          unitPriceMinor: params.unitPriceMinor,
          status: 'HELD',
          expiresAt,
        },
      });

      const tierAfter = await tx.ticketTier.findUniqueOrThrow({
        where: { id: params.tierId },
        select: { availableCapacity: true },
      });
      return { reservation, remainingCapacity: tierAfter.availableCapacity };
    });
  }

  async function createHold(userId: string, input: HoldInput) {
    const tier = await loadSellableTier(input);
    let redisDecremented = false;

    try {
      let remaining = await redis.eval(HOLD_TICKETS_LUA, 1, tierKey(tier.id), input.quantity);

      if (remaining === -1) {
        const fresh = await db.ticketTier.findUnique({
          where: { id: tier.id },
          select: { availableCapacity: true },
        });
        if (fresh) await redis.set(tierKey(tier.id), fresh.availableCapacity, 'NX');
        remaining = await redis.eval(HOLD_TICKETS_LUA, 1, tierKey(tier.id), input.quantity);
      }

      if (remaining === -2) throw new AppError(409, 'Not enough tickets available');
      if (remaining >= 0) redisDecremented = true;
    } catch (err) {
      if (err instanceof AppError) throw err;
      console.warn('[engine] Redis fast path unavailable; using DB allocator:', err);
    }

    let persisted: Awaited<ReturnType<typeof persistHold>>;
    try {
      persisted = await persistHold({
        tierId: tier.id,
        userId,
        quantity: input.quantity,
        unitPriceMinor: tier.priceMinor,
        holdTtlSeconds: tier.event.holdTtlSeconds,
      });
    } catch (err) {
      if (redisDecremented) {
        try {
          await redis.incrby(tierKey(tier.id), input.quantity);
        } catch (compensationErr) {
          console.error('[engine] Redis compensation failed; DB remains source of truth', compensationErr);
        }
      }
      throw err;
    }

    if (!redisDecremented) {
      try {
        await redis.set(tierKey(tier.id), persisted.remainingCapacity);
      } catch (err) {
        console.error('[engine] failed to sync redis mirror', err);
      }
    }

    try {
      await deps.enqueueHoldExpiry(persisted.reservation.id, tier.event.holdTtlSeconds);
    } catch (err) {
      console.error('[engine] failed to enqueue expiry job (hold still valid in DB)', err);
    }

    return {
      reservation_id: persisted.reservation.id,
      hold_token: persisted.reservation.id,
      expires_at: persisted.reservation.expiresAt,
      unit_price_minor: persisted.reservation.unitPriceMinor,
      quantity: persisted.reservation.quantity,
      status: persisted.reservation.status,
    };
  }

  async function startCheckout(
    userId: string,
    input: { reservationId: string; holdToken: string },
  ) {
    if (input.reservationId !== input.holdToken) {
      throw new AppError(400, 'hold_token does not match reservation_id');
    }

    const reservation = await db.reservation.findUnique({
      where: { id: input.reservationId },
    });
    if (!reservation) throw new AppError(404, 'Reservation not found');
    if (reservation.userId !== userId) throw new AppError(403, 'Reservation belongs to another user');

    let status = reservation.status;
    if (status === 'HELD') {
      if (reservation.expiresAt.getTime() <= Date.now()) throw new AppError(410, 'Hold has expired');
      assertTransition(status, 'PAYMENT_PENDING');
      const updated = await db.reservation.updateMany({
        where: { id: reservation.id, userId, status: 'HELD', expiresAt: { gt: new Date() } },
        data: { status: 'PAYMENT_PENDING', version: { increment: 1 } },
      });
      if (updated.count === 0) throw new AppError(409, 'Reservation state changed, retry');
      status = 'PAYMENT_PENDING';
    } else if (status !== 'PAYMENT_PENDING') {
      if (status === 'EXPIRED') throw new AppError(410, 'Hold has expired');
      assertTransition(status, 'PAYMENT_PENDING');
    }

    const intent = await deps.createPaymentIntent({
      id: reservation.id,
      userId: reservation.userId,
      tierId: reservation.tierId,
      quantity: reservation.quantity,
      unitPriceMinor: reservation.unitPriceMinor,
    });

    return {
      reservation_id: reservation.id,
      reservation_status: status,
      payment_intent_id: intent.paymentIntentId,
      amount_minor: intent.amountMinor,
      currency: intent.currency ?? deps.currency ?? 'usd',
    };
  }

  async function processPaymentWebhook(
    payload: PaymentWebhookPayload,
    provider: string,
  ): Promise<WebhookResult> {
    let result: WebhookResult;

    try {
      result = await db.$transaction(
        async (tx): Promise<WebhookResult> => {
          const seen = await tx.webhookEvent.findUnique({
            where: { externalEventId: payload.external_event_id },
          });
          if (seen) return { received: true, duplicate: true };

          await tx.webhookEvent.create({
            data: {
              externalEventId: payload.external_event_id,
              provider,
              payload: payload as unknown as Prisma.InputJsonValue,
            },
          });

          const reservation = await tx.reservation.findUnique({
            where: { id: payload.reservation_id },
          });
          if (!reservation) throw new AppError(404, 'Reservation not found');

          if (payload.type === 'payment.failed') {
            const cancelled = await tx.reservation.updateMany({
              where: { id: reservation.id, status: 'PAYMENT_PENDING' },
              data: { status: 'CANCELLED', version: { increment: 1 } },
            });
            if (cancelled.count === 0) return { received: true, duplicate: false, ignored: true };

            const tier = await tx.ticketTier.update({
              where: { id: reservation.tierId },
              data: {
                availableCapacity: { increment: reservation.quantity },
                version: { increment: 1 },
              },
            });
            return {
              received: true,
              duplicate: false,
              reservation_status: 'CANCELLED',
              tier_id: tier.id,
              available_capacity: tier.availableCapacity,
            };
          }

          if (reservation.status === 'CONFIRMED' || reservation.status === 'REFUNDED') {
            return { received: true, duplicate: false, ignored: true };
          }
          if (reservation.status !== 'PAYMENT_PENDING') {
            throw new AppError(
              409,
              `Reservation ${reservation.id} is ${reservation.status}; expected PAYMENT_PENDING`,
            );
          }

          const expectedAmount = reservation.quantity * reservation.unitPriceMinor;
          if (payload.amount_minor !== expectedAmount) {
            throw new AppError(
              400,
              `Amount mismatch: got ${payload.amount_minor}, expected ${expectedAmount}`,
            );
          }
          if (payload.payment_intent_id) {
            const expectedIntent = await deps.createPaymentIntent({
              id: reservation.id,
              userId: reservation.userId,
              tierId: reservation.tierId,
              quantity: reservation.quantity,
              unitPriceMinor: reservation.unitPriceMinor,
            });
            if (payload.payment_intent_id !== expectedIntent.paymentIntentId) {
              throw new AppError(400, 'Payment intent does not match reservation');
            }
          }

          const confirmed = await tx.reservation.updateMany({
            where: { id: reservation.id, status: 'PAYMENT_PENDING' },
            data: { status: 'CONFIRMED', confirmedAt: new Date(), version: { increment: 1 } },
          });
          if (confirmed.count === 0) {
            throw new AppError(409, 'Reservation state changed during webhook processing');
          }

          const journal = await postCapture(tx, reservation);
          return {
            received: true,
            duplicate: false,
            reservation_status: 'CONFIRMED',
            journal_id: journal.id,
          };
        },
      );
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        return { received: true, duplicate: true };
      }
      throw err;
    }

    if (result.tier_id !== undefined && result.available_capacity !== undefined) {
      try {
        await redis.set(tierKey(result.tier_id), result.available_capacity);
      } catch (err) {
        console.error('[engine] failed to sync redis mirror', err);
      }
    }
    return result;
  }

  async function refundReservation(actor: { userId: string; role: string }, id: string) {
    return db.$transaction(async (tx) => {
      const reservation = await tx.reservation.findUnique({ where: { id } });
      if (!reservation) throw new AppError(404, 'Reservation not found');
      if (actor.role !== 'admin' && reservation.userId !== actor.userId) {
        throw new AppError(403, 'Not allowed to refund this reservation');
      }
      if (reservation.status !== 'CONFIRMED') {
        throw new AppError(
          409,
          `Only CONFIRMED reservations can be refunded (current: ${reservation.status})`,
        );
      }

      const updated = await tx.reservation.updateMany({
        where: { id: reservation.id, status: 'CONFIRMED' },
        data: { status: 'REFUNDED', version: { increment: 1 } },
      });
      if (updated.count === 0) throw new AppError(409, 'Reservation state changed, retry');

      const journal = await postRefund(tx, reservation);
      return {
        reservation_id: reservation.id,
        status: 'REFUNDED',
        journal_id: journal.id,
        refunded_amount_minor: reservation.quantity * reservation.unitPriceMinor,
      };
    });
  }

  async function auditLedger() {
    const journals = await db.ledgerJournal.findMany({
      include: { entries: true },
      orderBy: { createdAt: 'asc' },
    });

    const issues: string[] = [];
    let totalDebitsMinor = 0;
    let totalCreditsMinor = 0;

    for (const journal of journals) {
      let debits = 0;
      let credits = 0;
      for (const entry of journal.entries) {
        if (entry.amountMinor <= 0) {
          issues.push(`Journal ${journal.id} has a non-positive entry ${entry.id}`);
        }
        if (entry.direction === 'DEBIT') debits += entry.amountMinor;
        else credits += entry.amountMinor;
      }
      if (journal.entries.length < 2) issues.push(`Journal ${journal.id} has fewer than 2 entries`);
      if (debits !== credits) {
        issues.push(`Journal ${journal.id} unbalanced: debits=${debits}, credits=${credits}`);
      }
      totalDebitsMinor += debits;
      totalCreditsMinor += credits;
    }

    const balanced = issues.length === 0 && totalDebitsMinor === totalCreditsMinor;
    return {
      balanced,
      journal_count: journals.length,
      total_debits_minor: totalDebitsMinor,
      total_credits_minor: totalCreditsMinor,
      issues,
      journals: journals.map((journal) => ({
        id: journal.id,
        reservation_id: journal.reservationId,
        type: journal.type,
        description: journal.description,
        created_at: journal.createdAt,
        entries: journal.entries.map((entry) => ({
          id: entry.id,
          account_code: entry.accountCode,
          direction: entry.direction,
          amount_minor: entry.amountMinor,
        })),
      })),
    };
  }

  async function expireHold(reservationId: string): Promise<void> {
    const now = new Date();

    const outcome = await db.$transaction(async (tx) => {
      const reservation = await tx.reservation.findUnique({ where: { id: reservationId } });
      if (!reservation || reservation.status !== 'HELD') return { kind: 'noop' as const };

      if (reservation.expiresAt.getTime() > now.getTime()) {
        return {
          kind: 'reschedule' as const,
          delayMs: reservation.expiresAt.getTime() - now.getTime() + 100,
          expiresAtMs: reservation.expiresAt.getTime(),
        };
      }

      const expired = await tx.reservation.updateMany({
        where: { id: reservationId, status: 'HELD', expiresAt: { lte: now } },
        data: { status: 'EXPIRED', version: { increment: 1 } },
      });
      if (expired.count === 0) return { kind: 'noop' as const };

      const tier = await tx.ticketTier.update({
        where: { id: reservation.tierId },
        data: {
          availableCapacity: { increment: reservation.quantity },
          version: { increment: 1 },
        },
      });
      return {
        kind: 'expired' as const,
        tierId: reservation.tierId,
        availableCapacity: tier.availableCapacity,
      };
    });

    if (outcome.kind === 'reschedule') {
      await deps.enqueueHoldExpiry(
        reservationId,
        outcome.delayMs / 1000,
        String(outcome.expiresAtMs),
      );
      return;
    }

    if (outcome.kind === 'expired') {
      try {
        await redis.set(tierKey(outcome.tierId), outcome.availableCapacity);
      } catch (err) {
        console.error('[engine] failed to sync redis mirror', err);
      }
    }
  }

  return {
    getEvent,
    createHold,
    startCheckout,
    processPaymentWebhook,
    refundReservation,
    auditLedger,
    expireHold,
  };
}

export type AetherCore = ReturnType<typeof createCore>;
