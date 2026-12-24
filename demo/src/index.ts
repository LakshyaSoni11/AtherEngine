import express from 'express';
import cors from 'cors';
import { createAetherEngine } from '@aeterticket/engine';
import {
  config,
  createPaymentIntent,
  db,
  enqueueHoldExpiry,
  feePolicy,
  holdExpiryQueue,
  identifyUser,
  redis,
  redisMirror,
  verifyWebhook,
} from './adapters';
import authRoutes from './auth/auth.routes';
import gateRoutes from './gate/gate.routes';
import { rateLimit, requireAdmission } from './gate/admission';
import { healthRoutes } from './observability/health';
import { inc, renderMetrics } from './observability/metrics';

export { db };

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

  app.use((req, res, next) => {
    res.on('finish', () =>
      inc('http_requests_total', { method: req.method, status: String(res.statusCode) }),
    );
    next();
  });

  app.get('/health', (_req, res) => {
    res.status(200).json({ status: 'ok', service: 'aeterticket-demo' });
  });
  healthRoutes(app);
  app.get('/metrics', (_req, res) => res.type('text/plain').send(renderMetrics()));

  app.use('/api/v1/webhooks', engine.webhookRouter);
  app.use(express.json({ limit: '1mb' }));

  app.use('/api/v1/auth', rateLimit(config.authRateLimit, 60_000, 'auth'), authRoutes);
  app.use('/api/v1/queue', rateLimit(config.queueRateLimit, 60_000, 'queue'), gateRoutes);
  app.post(
    '/api/v1/holds',
    rateLimit(config.holdsRateLimit, 60_000, 'holds'),
    requireAdmission,
    (_req, _res, next) => next(),
  );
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
