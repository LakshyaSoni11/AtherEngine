import path from 'node:path';
import dotenv from 'dotenv';
import { PrismaClient } from '@prisma/client';
import { Queue } from 'bullmq';
import IORedis from 'ioredis';
import type { Request } from 'express';
import {
  AppError,
  verifyHmacSha256,
  type EngineDeps,
  type RedisMirror,
} from '@aeterticket/engine';
import { verifyAccessToken } from './auth/tokens';

dotenv.config({ path: path.resolve(__dirname, '..', '..', '.env') });

for (const name of ['DATABASE_URL', 'REDIS_URL', 'JWT_SECRET', 'HMAC_SECRET', 'ADMISSION_SECRET'] as const) {
  if (!process.env[name]) throw new Error(`Missing required environment variable: ${name}`);
}

export const db = new PrismaClient();

export const config = {
  nodeEnv: process.env.NODE_ENV ?? 'development',
  port: Number(process.env.PORT ?? 4000),
  databaseUrl: process.env.DATABASE_URL as string,
  redisUrl: process.env.REDIS_URL as string,
  bullmqRedisUrl: process.env.BULLMQ_REDIS_URL ?? (process.env.REDIS_URL as string),
  jwtSecret: process.env.JWT_SECRET as string,
  hmacSecret: process.env.HMAC_SECRET as string,
  admissionSecret: process.env.ADMISSION_SECRET as string,
  issuer: 'aeterticket',
  audience: 'aeterticket-api',
  accessTokenTtlSeconds: 900,
  refreshTokenTtlSeconds: 60 * 60 * 24 * 30,
  platformFeeBps: 1000,
  currency: 'usd',
  holdQueueName: 'hold-expiry',
} as const;

export function identifyUser(req: Request) {
  const header = req.header('authorization');
  if (!header?.startsWith('Bearer ')) {
    throw new AppError(401, 'Missing Authorization: Bearer <token> header');
  }
  try {
    const claims = verifyAccessToken(header.slice(7));
    return { userId: claims.sub, role: claims.role };
  } catch {
    throw new AppError(401, 'Invalid or expired token');
  }
}

export function verifyWebhook(req: Request): string {
  const raw = req.body;
  const signature = req.header('x-webhook-signature');
  if (!Buffer.isBuffer(raw) || !signature || !verifyHmacSha256(raw, signature, config.hmacSecret)) {
    throw new AppError(400, 'Invalid webhook signature');
  }
  return req.header('x-webhook-provider') ?? 'mock';
}

export const createPaymentIntent: EngineDeps['createPaymentIntent'] = (reservation) => ({
  paymentIntentId: `pi_${reservation.id}`,
  amountMinor: reservation.quantity * reservation.unitPriceMinor,
  currency: config.currency,
});

export const feePolicy: EngineDeps['feePolicy'] = async (ctx) => {
  const tier = await db.ticketTier.findUnique({
    where: { id: ctx.tierId },
    select: { event: { select: { feeBps: true } } },
  });
  return tier?.event.feeBps ?? config.platformFeeBps;
};

export const redis = new IORedis(config.redisUrl, {
  maxRetriesPerRequest: 1,
  enableOfflineQueue: false,
  connectTimeout: 2000,
  commandTimeout: 2000,
  retryStrategy: (times) => Math.min(times * 200, 1000),
});
redis.on('error', (err) => console.error('[demo][redis]', err.message));

export const redisMirror: RedisMirror = {
  eval: (script, numKeys, key, quantity) =>
    redis.eval(script, numKeys, key, quantity) as Promise<number>,
  set: (key, value, mode) => (mode ? redis.set(key, value, mode) : redis.set(key, value)),
  incrby: (key, increment) => redis.incrby(key, increment),
};

const queueConnection = new IORedis(config.bullmqRedisUrl, { maxRetriesPerRequest: null });
queueConnection.on('error', (err) => console.error('[demo][bullmq]', err.message));

export const holdExpiryQueue = new Queue<{ reservationId: string }>(config.holdQueueName, {
  connection: queueConnection,
});

export const enqueueHoldExpiry: EngineDeps['enqueueHoldExpiry'] = async (
  reservationId,
  ttlSeconds,
  suffix = '',
) => {
  await holdExpiryQueue.add(
    'expire-hold',
    { reservationId },
    {
      delay: ttlSeconds * 1000 + 100,
      jobId: `hold-expire-${reservationId}${suffix ? `-${suffix}` : ''}`,
      removeOnComplete: 1000,
      removeOnFail: 1000,
    },
  );
};
