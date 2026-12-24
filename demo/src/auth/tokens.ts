import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { config } from '../adapters';

export type Role = 'user' | 'admin';

export type AccessClaims = { sub: string; role: Role; type: 'access' };
export type RefreshClaims = { sub: string; role: Role; type: 'refresh'; jti: string };

export function issueAccessToken(userId: string, role: Role): string {
  return jwt.sign({ role, type: 'access' }, config.jwtSecret, {
    subject: userId,
    expiresIn: config.accessTokenTtlSeconds,
    issuer: config.issuer,
    audience: config.audience,
  });
}

export function issueRefreshToken(userId: string, role: Role): { token: string; jti: string } {
  const jti = randomUUID();
  const token = jwt.sign({ role, type: 'refresh', jti }, config.jwtSecret, {
    subject: userId,
    expiresIn: config.refreshTokenTtlSeconds,
    issuer: config.issuer,
    audience: config.audience,
  });
  return { token, jti };
}

export function verifyAccessToken(token: string): AccessClaims {
  const payload = jwt.verify(token, config.jwtSecret, {
    issuer: config.issuer,
    audience: config.audience,
  }) as jwt.JwtPayload;
  if (payload.type !== 'access' || typeof payload.sub !== 'string') {
    throw new Error('Not an access token');
  }
  return {
    sub: payload.sub,
    role: payload.role === 'admin' ? 'admin' : 'user',
    type: 'access',
  };
}

export function verifyRefreshToken(token: string): RefreshClaims {
  const payload = jwt.verify(token, config.jwtSecret, {
    issuer: config.issuer,
    audience: config.audience,
  }) as jwt.JwtPayload;
  if (payload.type !== 'refresh' || typeof payload.jti !== 'string' || typeof payload.sub !== 'string') {
    throw new Error('Not a refresh token');
  }
  return {
    sub: payload.sub,
    role: payload.role === 'admin' ? 'admin' : 'user',
    type: 'refresh',
    jti: payload.jti,
  };
}
