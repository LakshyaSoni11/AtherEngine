import express from 'express';
import cors from 'cors';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { PrismaClient } from '@prisma/client';
import { AppError, createAetherEngine } from '@aeterticket/engine';
import {
  config,
  createPaymentIntent,
  enqueueHoldExpiry,
  feePolicy,
  holdExpiryQueue,
  identifyUser,
  redis,
  redisMirror,
  verifyWebhook,
} from './adapters';

export const db = new PrismaClient();

export const engine = createAetherEngine({
  db,
  redis: redisMirror,
  enqueueHoldExpiry,
  identifyUser,
  verifyWebhook,
  createPaymentIntent,
  feePolicy,
  currency: config.currency,
});

export function createApp(): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(cors());

  app.get('/health', (_req, res) => {
    res.status(200).json({ status: 'ok', service: 'aeterticket-demo' });
  });

  const tokenRequestSchema = z.object({
    user_id: z.string().uuid(),
    role: z.enum(['user', 'admin']).default('user'),
  });
  app.use('/api/v1/webhooks', engine.webhookRouter);
  app.use(express.json({ limit: '1mb' }));

  app.post('/api/v1/auth/token', (req, res, next) => {
    try {
      if (config.nodeEnv === 'production') {
        throw new AppError(404, 'Dev token endpoint is disabled in production');
      }
      const { user_id, role } = tokenRequestSchema.parse(req.body);
      const token = jwt.sign({ role }, config.jwtSecret, { subject: user_id, expiresIn: '1h' });
      res.status(201).json({ token, token_type: 'Bearer', expires_in_seconds: 3600, user_id, role });
    } catch (err) {
      next(err);
    }
  });

  app.use('/api/v1', engine.router);

  app.use(engine.notFoundHandler);
  app.use(engine.errorHandler);
  return app;
}

if (require.main === module) {
  const app = createApp();
  const server = app.listen(config.port, () => {
    console.log(`[demo] listening on http://localhost:${config.port}`);
    console.log('[demo] health: GET /health');
  });

  const shutdown = async (signal: string): Promise<void> => {
    console.log(`[demo] ${signal} received, shutting down`);
    server.close(async () => {
      await Promise.allSettled([db.$disconnect(), redis.quit(), holdExpiryQueue.close()]);
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}
