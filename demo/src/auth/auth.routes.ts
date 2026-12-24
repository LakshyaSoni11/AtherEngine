import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { AppError } from '@aeterticket/engine';
import { config, db } from '../adapters';
import { hashPassword, verifyPassword } from './password';
import { issueAccessToken, issueRefreshToken, verifyRefreshToken } from './tokens';

const router = Router();

const credentialsSchema = z.object({
  email: z.string().email().max(255).transform((v) => v.toLowerCase()),
  password: z.string().min(12).max(128),
});

const refreshSchema = z.object({ refresh_token: z.string().min(1) });

function asyncRoute(
  fn: (req: Request, res: Response) => Promise<void>,
): (req: Request, res: Response, next: NextFunction) => void {
  return (req, res, next) => {
    fn(req, res).catch(next);
  };
}

async function createSession(userId: string, role: 'user' | 'admin') {
  const { token, jti } = issueRefreshToken(userId, role);
  await db.session.create({
    data: {
      jti,
      userId,
      expiresAt: new Date(Date.now() + config.refreshTokenTtlSeconds * 1000),
    },
  });
  return token;
}

router.post(
  '/register',
  asyncRoute(async (req, res) => {
    const { email, password } = credentialsSchema.parse(req.body);
    const passwordHash = await hashPassword(password);
    try {
      const user = await db.user.create({
        data: { email, passwordHash, role: 'USER' },
        select: { id: true, email: true, role: true },
      });
      const role = 'user' as const;
      const accessToken = issueAccessToken(user.id, role);
      const refreshToken = await createSession(user.id, role);
      res.status(201).json({ user, access_token: accessToken, refresh_token: refreshToken });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new AppError(409, 'Email already registered');
      }
      throw err;
    }
  }),
);

router.post(
  '/login',
  asyncRoute(async (req, res) => {
    const { email, password } = credentialsSchema.parse(req.body);
    const user = await db.user.findUnique({ where: { email } });
    if (!user || !(await verifyPassword(password, user.passwordHash))) {
      throw new AppError(401, 'Invalid email or password');
    }
    const role = user.role === 'ADMIN' ? ('admin' as const) : ('user' as const);
    const accessToken = issueAccessToken(user.id, role);
    const refreshToken = await createSession(user.id, role);
    res.status(200).json({
      user: { id: user.id, email: user.email, role: user.role },
      access_token: accessToken,
      refresh_token: refreshToken,
    });
  }),
);

router.post(
  '/refresh',
  asyncRoute(async (req, res) => {
    const { refresh_token } = refreshSchema.parse(req.body);
    let claims;
    try {
      claims = verifyRefreshToken(refresh_token);
    } catch {
      throw new AppError(401, 'Invalid refresh token');
    }
    const rotated = await db.session.updateMany({
      where: { jti: claims.jti, userId: claims.sub, revokedAt: null, expiresAt: { gt: new Date() } },
      data: { revokedAt: new Date() },
    });
    if (rotated.count === 0) throw new AppError(401, 'Session revoked or expired');

    const user = await db.user.findUniqueOrThrow({ where: { id: claims.sub } });
    const role = user.role === 'ADMIN' ? ('admin' as const) : ('user' as const);
    const accessToken = issueAccessToken(user.id, role);
    const refreshToken = await createSession(user.id, role);
    res.status(200).json({ access_token: accessToken, refresh_token: refreshToken });
  }),
);

router.post(
  '/logout',
  asyncRoute(async (req, res) => {
    const { refresh_token } = refreshSchema.parse(req.body);
    let claims;
    try {
      claims = verifyRefreshToken(refresh_token);
    } catch {
      throw new AppError(401, 'Invalid refresh token');
    }
    await db.session.updateMany({
      where: { jti: claims.jti, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    res.status(200).json({ logged_out: true });
  }),
);

export default router;
