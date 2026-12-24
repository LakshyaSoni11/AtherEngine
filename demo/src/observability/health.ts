import type { Express } from 'express';
import { db, redis } from '../adapters';

export function healthRoutes(app: Express): void {
  app.get('/health/live', (_req, res) => res.status(200).json({ status: 'ok' }));
  app.get('/health/ready', async (_req, res) => {
    try {
      await Promise.all([db.$queryRaw`SELECT 1`, redis.ping()]);
      res.status(200).json({ status: 'ready' });
    } catch {
      res.status(503).json({ status: 'not_ready' });
    }
  });
}
