import { createHmac, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { AppError } from '@aeterticket/engine';
import { config, identifyUser, redis } from '../adapters';
import { FIXED_WINDOW_LUA, TOKEN_BUCKET_LUA } from './lua';

export type AdmissionClaims = { sub: string; eventId: string; exp: number };

function sign(data: string): string {
  return createHmac('sha256', config.admissionSecret).update(data).digest('base64url');
}

export function issueAdmissionToken(sub: string, eventId: string, ttlSeconds = 600): string {
  const payload = Buffer.from(
    JSON.stringify({ sub, eventId, exp: Math.floor(Date.now() / 1000) + ttlSeconds }),
  ).toString('base64url');
  return `${payload}.${sign(payload)}`;
}

export function verifyAdmissionToken(token: string): AdmissionClaims {
  const [payload, signature] = token.split('.');
  if (!payload || !signature) throw new AppError(403, 'Missing admission token');
  const expected = Buffer.from(sign(payload));
  const provided = Buffer.from(signature);
  if (expected.length !== provided.length || !timingSafeEqual(expected, provided)) {
    throw new AppError(403, 'Invalid admission token');
  }
  let claims: AdmissionClaims;
  try {
    claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as AdmissionClaims;
  } catch {
    throw new AppError(403, 'Invalid admission token');
  }
  if (
    typeof claims.sub !== 'string' ||
    typeof claims.eventId !== 'string' ||
    typeof claims.exp !== 'number' ||
    claims.exp < Date.now() / 1000
  ) {
    throw new AppError(403, 'Expired admission token');
  }
  return claims;
}

export async function consumeBucket(
  key: string,
  capacity: number,
  refillPerSec: number,
): Promise<boolean> {
  const result = await redis.eval(TOKEN_BUCKET_LUA, 1, key, capacity, refillPerSec, Date.now() / 1000);
  return Number(result) === 1;
}

export async function allowRequest(key: string, limit: number, windowMs: number): Promise<boolean> {
  const result = await redis.eval(FIXED_WINDOW_LUA, 1, key, limit, windowMs);
  return Number(result) === 1;
}

export function rateLimit(limit: number, windowMs: number, scope: string) {
  return async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    if (limit <= 0) {
      next();
      return;
    }
    try {
      const identity = req.user?.userId ?? req.ip ?? 'anonymous';
      const ok = await allowRequest(`rl:${scope}:${identity}`, limit, windowMs);
      if (!ok) throw new AppError(429, 'Too many requests');
      next();
    } catch (err) {
      next(err);
    }
  };
}

export function requireAuthGate(req: Request, _res: Response, next: NextFunction): void {
  try {
    req.user = identifyUser(req);
    next();
  } catch (err) {
    next(err);
  }
}

export function requireAdmission(req: Request, _res: Response, next: NextFunction): void {
  try {
    req.user = identifyUser(req);
    const token = req.header('x-admission-token');
    if (!token) throw new AppError(403, 'Waiting room admission token required');
    const claims = verifyAdmissionToken(token);
    const body = req.body as { event_id?: string };
    if (claims.sub !== req.user.userId) throw new AppError(403, 'Admission token belongs to another user');
    if (body?.event_id !== claims.eventId) throw new AppError(403, 'Admission token is for another event');
    next();
  } catch (err) {
    next(err);
  }
}
