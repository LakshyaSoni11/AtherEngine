import { Worker } from 'bullmq';
import IORedis from 'ioredis';
import { config, holdExpiryQueue, redis } from './adapters';
import { db, engine } from './index';

const connection = new IORedis(config.bullmqRedisUrl, { maxRetriesPerRequest: null });

const worker = new Worker<{ reservationId: string }>(
  config.holdQueueName,
  async (job) => {
    await engine.expireHold(job.data.reservationId);
  },
  { connection, concurrency: 5 },
);

worker.on('completed', (job) => console.log(`[worker] job ${job.id} completed`));
worker.on('failed', (job, err) => console.error(`[worker] job ${job?.id} failed: ${err.message}`));
worker.on('error', (err) => console.error('[worker] listener error:', err.message));

console.log(`[worker] hold-expiry listener started using ${config.bullmqRedisUrl}`);

const shutdown = async (signal: string): Promise<void> => {
  console.log(`[worker] ${signal} received, shutting down`);
  await worker.close();
  await Promise.allSettled([
    holdExpiryQueue.close(),
    connection.quit(),
    redis.quit(),
    db.$disconnect(),
  ]);
  process.exit(0);
};

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
