import { Router } from 'express';
import { z } from 'zod';
import { AppError } from '@aeterticket/engine';
import { db } from '../adapters';
import { consumeBucket, issueAdmissionToken, rateLimit, requireAuthGate } from './admission';

const router = Router();

const tokenBodySchema = z.object({ user_id: z.string().uuid() });
const eventParamSchema = z.object({ eventId: z.string().uuid() });

router.post(
  '/:eventId/token',
  requireAuthGate,
  rateLimit(30, 60_000, 'queue'),
  async (req, res, next) => {
    try {
      const { eventId } = eventParamSchema.parse(req.params);
      const { user_id } = tokenBodySchema.parse(req.body);
      if (user_id !== req.user!.userId) throw new AppError(403, 'Cannot request admission for another user');

      const event = await db.event.findUnique({
        where: { id: eventId },
        include: { tiers: { select: { totalCapacity: true } } },
      });
      if (!event || event.status !== 'PUBLISHED') throw new AppError(404, 'Event not open');
      if (event.saleOpensAt.getTime() > Date.now()) throw new AppError(409, 'Sale has not opened yet');
      if (event.startsAt.getTime() <= Date.now()) throw new AppError(409, 'Event has already started');

      const totalCapacity = event.tiers.reduce((sum, t) => sum + t.totalCapacity, 0);
      const refillPerSec = Math.max(1, Math.ceil(totalCapacity / 60));
      const admitted = await consumeBucket(
        `admit:${eventId}`,
        Math.max(10, refillPerSec * 5),
        refillPerSec,
      );
      if (!admitted) throw new AppError(429, 'Waiting room is full; retry shortly');

      res.status(200).json({
        admission_token: issueAdmissionToken(user_id, eventId, 600),
        retry_after_seconds: 600,
      });
    } catch (err) {
      next(err);
    }
  },
);

export default router;
