import express, { type NextFunction, type Request, type Response } from 'express';
import { Prisma } from '@prisma/client';
import { ZodError } from 'zod';
import type { AetherCore } from './core';
import {
  AppError,
  checkoutBodySchema,
  hashRequest,
  holdBodySchema,
  idParamSchema,
  paymentWebhookSchema,
  refundBodySchema,
} from './pure';
import type { AuthUser, EngineDeps } from './types';

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function asyncRoute(
  handler: (req: Request, res: Response, next: NextFunction) => Promise<void>,
): (req: Request, res: Response, next: NextFunction) => void {
  return (req, res, next) => {
    handler(req, res, next).catch(next);
  };
}

export function notFoundHandler(_req: Request, res: Response): void {
  res.status(404).json({ error: 'Route not found' });
}

export function errorHandler(
  err: unknown,
  _req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (res.headersSent) {
    next(err);
    return;
  }

  if (err instanceof AppError) {
    res.status(err.statusCode).json({ error: err.message });
    return;
  }

  if (err instanceof ZodError) {
    res.status(422).json({
      error: 'Validation failed',
      details: err.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    });
    return;
  }

  if (err instanceof SyntaxError && 'body' in err) {
    res.status(400).json({ error: 'Invalid JSON body' });
    return;
  }

  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    if (err.code === 'P2002') {
      res.status(409).json({ error: 'Unique constraint violation' });
      return;
    }
    if (err.code === 'P2025') {
      res.status(404).json({ error: 'Resource not found' });
      return;
    }
    if (err.code === 'P2023') {
      res.status(400).json({ error: 'Invalid UUID format' });
      return;
    }
  }

  console.error('[engine][error]', err);
  res.status(500).json({ error: 'Internal server error' });
}

export function createHttp(core: AetherCore, deps: EngineDeps) {
  const { db } = deps;

  const requireAuth = asyncRoute(async (req, _res, next) => {
    req.user = await deps.identifyUser(req);
    next();
  });

  const requireAdmin = (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.user) {
      next(new AppError(401, 'Authentication required'));
      return;
    }
    if (req.user.role !== 'admin') {
      next(new AppError(403, 'Admin role required'));
      return;
    }
    next();
  };

  const idempotency = asyncRoute(async (req, res, next) => {
    if (!req.user) throw new AppError(401, 'Authentication required before idempotency check');

    const key = req.header('idempotency-key');
    if (!key) throw new AppError(400, 'Idempotency-Key header is required');
    if (!UUID_V4.test(key)) throw new AppError(400, 'Idempotency-Key must be a UUID v4');

    const endpoint = `${req.method} ${req.baseUrl}${req.path === '/' ? '' : req.path}`;
    const requestHash = hashRequest(req.body);

    let record: { id: string };
    try {
      record = await db.idempotencyKey.create({
        data: { key, userId: req.user.userId, endpoint, requestHash },
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const existing = await db.idempotencyKey.findUnique({
          where: { userId_key: { userId: req.user.userId, key } },
        });
        if (!existing) throw new AppError(409, 'Idempotency conflict, retry');
        if (existing.endpoint !== endpoint || existing.requestHash !== requestHash) {
          throw new AppError(409, 'Idempotency-Key was already used with a different request');
        }
        if (existing.responseStatus !== null) {
          res.status(existing.responseStatus).json(existing.responseBody);
          return;
        }
        throw new AppError(409, 'A request with this Idempotency-Key is still in progress');
      }
      throw err;
    }

    const originalJson = res.json.bind(res);
    let finalized = false;
    res.json = ((body?: unknown) => {
      if (finalized) return res;
      finalized = true;
      const status = res.statusCode;
      const jsonBody =
        body === null || body === undefined
          ? Prisma.JsonNull
          : (body as Prisma.InputJsonValue);

      const persist =
        status >= 500
          ? db.idempotencyKey.delete({ where: { id: record.id } })
          : db.idempotencyKey.update({
              where: { id: record.id },
              data: { responseStatus: status, responseBody: jsonBody },
            });

      persist
        .catch((err) => console.error('[engine] failed to persist idempotency response', err))
        .finally(() => {
          originalJson(body);
        });
      return res;
    }) as typeof res.json;

    next();
  });

  const webhookRouter = express.Router();
  webhookRouter.use(express.raw({ type: 'application/json', limit: '1mb' }));
  webhookRouter.post(
    '/payment',
    asyncRoute(async (req, res) => {
      if (!Buffer.isBuffer(req.body)) throw new AppError(400, 'Raw JSON body required');
      const provider = await deps.verifyWebhook(req);
      if (provider === null) {
        res.status(200).json({ received: true, ignored: true });
        return;
      }

      const body = req.body;
      if (!Buffer.isBuffer(body)) throw new AppError(400, 'Raw JSON body required');
      let parsed: unknown;
      try {
        parsed = JSON.parse(body.toString('utf8'));
      } catch {
        throw new AppError(400, 'Invalid webhook JSON');
      }

      const payload = paymentWebhookSchema.parse(parsed);
      res.status(200).json(await core.processPaymentWebhook(payload, provider));
    }),
  );

  const router = express.Router();
  const holdBody = holdBodySchema(deps.maxHoldQuantity);

  router.get(
    '/events/:id',
    asyncRoute(async (req, res) => {
      const { id } = idParamSchema.parse(req.params);
      res.status(200).json(await core.getEvent(id));
    }),
  );
  router.post(
    '/holds',
    requireAuth,
    idempotency,
    asyncRoute(async (req, res) => {
      const body = holdBody.parse(req.body);
      const result = await core.createHold(req.user!.userId, {
        eventId: body.event_id,
        tierId: body.tier_id,
        quantity: body.quantity,
      });
      res.status(201).json(result);
    }),
  );
  router.post(
    '/checkout',
    requireAuth,
    idempotency,
    asyncRoute(async (req, res) => {
      const body = checkoutBodySchema.parse(req.body);
      const result = await core.startCheckout(req.user!.userId, {
        reservationId: body.reservation_id,
        holdToken: body.hold_token,
      });
      res.status(200).json(result);
    }),
  );
  router.post(
    '/refunds',
    requireAuth,
    idempotency,
    asyncRoute(async (req, res) => {
      const body = refundBodySchema.parse(req.body);
      const result = await core.refundReservation(
        { userId: req.user!.userId, role: req.user!.role },
        body.reservation_id,
      );
      res.status(200).json(result);
    }),
  );
  router.get(
    '/admin/ledger/audit',
    requireAuth,
    requireAdmin,
    asyncRoute(async (_req, res) => {
      const audit = await core.auditLedger();
      res.status(audit.balanced ? 200 : 500).json(audit);
    }),
  );

  return { webhookRouter, router, errorHandler, notFoundHandler };
}
