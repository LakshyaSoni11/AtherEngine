# AetherTicket Engine — Complete Build & Production-Completion Guide

This is a **learn-by-building** guide. It lists every file you need, the full code for each, the logic behind it, and the exact command to verify each step. Start from the current repo (engine + demo, phase 5) and work through the phases in order. By the end you will have turned the embeddable engine into a production-complete ticketing platform without ever editing the engine's invariant core.

> **Already built:** Phases A–F are implemented in this repository (commits `f65d2c9`–`9f753f0`). For the ordered master plan from an empty folder to the finished product, see [PROJECT_BLUEPRINT.md](PROJECT_BLUEPRINT.md); for the exact implemented `file:line` map, see [IMPLEMENTATION_GUIDE.md](IMPLEMENTATION_GUIDE.md). Only Phase G (frontend) remains guide-only.

> **Reading order:** Part 0 → Part 1 → Phase A → B → C → D → E → F → G → Checklist.
> **Rule of thumb:** code in `engine/` is never modified to fit one company. Every production feature below is either an adapter in `demo/`, a schema migration, or a host process.

---

## Table of contents

- [Part 0 — What already exists and how to run it](#part-0--what-already-exists-and-how-to-run-it)
- [Part 1 — The invariants you must never break](#part-1--the-invariants-you-must-never-break)
- [Phase A — Real users, password auth and sessions](#phase-a--real-users-password-auth-and-sessions)
- [Phase B — Real payment provider (Stripe) and immutable fee snapshot](#phase-b--real-payment-provider-stripe-and-immutable-fee-snapshot)
- [Phase C — Waiting room, admission tokens and rate limiting](#phase-c--waiting-room-admission-tokens-and-rate-limiting)
- [Phase D — Reconciliation, hold sweeper, logging and metrics](#phase-d--reconciliation-hold-sweeper-logging-and-metrics)
- [Phase E — k6 contention and load testing](#phase-e--k6-contention-and-load-testing)
- [Phase F — Docker images, CI/CD and operations](#phase-f--docker-images-cicd-and-operations)
- [Phase G — Frontend integration](#phase-g--frontend-integration)
- [Final — Complete file tree and production checklist](#final--complete-file-tree-and-production-checklist)

---

## Part 0 — What already exists and how to run it

Before adding anything, make sure you can run and explain the current system.

```bash
cp .env.example .env
docker compose up -d
npm install
npx prisma generate
npm run db:migrate
npm run dev                 # terminal A: demo API
npm run dev:worker          # terminal B: hold-expiry worker
npm run typecheck && npm test && npm run smoke   # terminal C
```

**Existing files and what each teaches you:**

| File | What to learn from it |
|---|---|
| `engine/src/types.ts` | The seam (`EngineDeps`): the only things a company supplies |
| `engine/src/pure.ts` | Pure logic with zero I/O — easiest place to understand state machine, ledger math, HMAC, Lua |
| `engine/src/core.ts` | Every transactional flow: hold, checkout, webhook, refund, audit, expiry |
| `engine/src/http.ts` | Express mounting order, auth middleware, idempotency wrapper, error translation |
| `demo/src/adapters.ts` | The template you will replace piece by piece in Phases A–D |
| `demo/src/index.ts` | How a host composes engine + its own routes |
| `demo/src/worker.ts` | How a queue consumer calls `engine.expireHold` |
| `demo/src/smoke.ts` | The end-to-end contract you must keep green after every phase |
| `prisma/schema.prisma` + `prisma/migrations/` | Data model and DB-level guards |
| `docs/ARCHITECTURE.md` | Flow diagrams and failure-mode matrix |

**Baseline mental model of a request:**

```text
Client ──▶ Host Express app ──▶ engine.webhookRouter (raw body)  [before express.json]
                           └──▶ express.json ──▶ engine.router
                                                   ├── requireAuth  (host adapter)
                                                   ├── idempotency  (DB unique key + body hash)
                                                   └── core.<method> (transactions + Lua + ledger)
```

---

## Part 1 — The invariants you must never break

Every production feature in Phases A–G must preserve these six rules. If a change violates one, it is a bug, not a feature.

1. **Postgres is the source of truth for inventory and money.** Redis is only an atomic fast-path mirror. `ticket_tiers.available_capacity >= 0` is a DB CHECK constraint and every decrement is `UPDATE ... WHERE available_capacity >= quantity`.
2. **Redis fast path must be compensatable.** If Redis decrements and the DB rejects, `INCRBY` restores the mirror (`engine/src/core.ts:194`).
3. **Every reservation status change goes through `assertTransition` and a conditional `updateMany`**, never a blind `update` after a read.
4. **Mutations are idempotent** via `(user_id, key)` + request-body hash; webhooks are deduplicated by `external_event_id` in the same transaction as the state change.
5. **Every capture/refund is a balanced double-entry journal** (`∑ debits = ∑ credits`, all amounts positive).
6. **Holds are time-bounded**: `enqueueHoldExpiry` delivers the ID to a worker that calls `engine.expireHold`, which checks `expires_at` and reschedules if early.

Everything else — auth mechanism, PSP, queue technology, fee values, rate limiting — is a host concern.

---

## Phase A — Real users, password auth and sessions

**Goal:** delete the dev token endpoint and replace it with real registration, login, refresh tokens, and role-based access — without touching `engine/`.

### Why this design

- The engine only needs `identifyUser(req)` to return `{ userId: UUID, role: 'user' | 'admin' }`. So all user storage and token issuance stay in the host.
- Store passwords with Node's built-in `crypto.scrypt` (memory-hard, no native dependency) plus a per-user random salt, and compare with `timingSafeEqual`.
- Use short-lived **access tokens** (15 min) in `Authorization: Bearer`, and long-lived **refresh tokens** stored as rows in `sessions` so logout can revoke them. Refresh tokens are also tied to a `jti` (JWT ID) for replay detection.
- The engine's dev token route is removed; `npm run smoke` uses real buyer registration and admin login in this phase.

### A.1 Database migration: users + sessions

Create `prisma/migrations/20240201000000_users/migration.sql`:

```sql
CREATE TYPE "UserRole" AS ENUM ('USER', 'ADMIN');

CREATE TABLE "users" (
    "id" UUID NOT NULL,
    "email" VARCHAR(255) NOT NULL,
    "password_hash" TEXT NOT NULL,
    "role" "UserRole" NOT NULL DEFAULT 'USER',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "users_email_key" ON "users"("email");

CREATE TABLE "sessions" (
    "id" UUID NOT NULL,
    "jti" VARCHAR(64) NOT NULL,
    "user_id" UUID NOT NULL,
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "revoked_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "sessions_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "sessions_jti_key" ON "sessions"("jti");
CREATE INDEX "sessions_user_id_idx" ON "sessions"("user_id");

ALTER TABLE "sessions" ADD CONSTRAINT "sessions_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
```

Update `prisma/schema.prisma` — append:

```prisma
enum UserRole {
  USER
  ADMIN
}

model User {
  id           String       @id @default(uuid()) @db.Uuid
  email        String       @db.VarChar(255)
  passwordHash String       @map("password_hash") @db.Text
  role         UserRole     @default(USER)
  createdAt    DateTime     @default(now()) @map("created_at") @db.Timestamptz(6)
  updatedAt    DateTime     @updatedAt @map("updated_at") @db.Timestamptz(6)
  sessions     Session[]

  @@unique([email])
  @@map("users")
}

model Session {
  id        String    @id @default(uuid()) @db.Uuid
  jti       String    @db.VarChar(64)
  userId    String    @map("user_id") @db.Uuid
  expiresAt DateTime  @map("expires_at") @db.Timestamptz(6)
  revokedAt DateTime? @map("revoked_at") @db.Timestamptz(6)
  createdAt DateTime  @default(now()) @map("created_at") @db.Timestamptz(6)
  user      User      @relation(fields: [userId], references: [id], onDelete: Cascade)

  @@unique([jti])
  @@index([userId])
  @@map("sessions")
}
```

Apply:

```bash
npm run db:migrate && npx prisma generate
```

### A.2 Password hashing (stdlib only)

Create `demo/src/auth/password.ts`:

```ts
import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt);
const KEY_LENGTH = 64;

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16).toString('hex');
  const derived = (await scryptAsync(password, salt, KEY_LENGTH)) as Buffer;
  return `scrypt$${salt}$${derived.toString('hex')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, salt, hashHex] = stored.split('$');
  if (scheme !== 'scrypt' || !salt || !hashHex) return false;
  const expected = Buffer.from(hashHex, 'hex');
  const derived = (await scryptAsync(password, salt, expected.length)) as Buffer;
  return expected.length === derived.length && timingSafeEqual(expected, derived);
}
```

**Logic:** `scrypt` turns a password + unique 16-byte salt into a 64-byte key. Never store the password. `timingSafeEqual` prevents timing leaks. Storing `scrypt$salt$hash` lets you upgrade the algorithm later (`argon2id$...`) without forcing a global reset.

### A.3 Token issuing and verification

Create `demo/src/auth/tokens.ts`:

```ts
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
  if (payload.type !== 'access' || typeof payload.sub !== 'string') throw new Error('Not an access token');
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
```

**Logic:** `type` separates access from refresh tokens so a refresh token can never be used as an API bearer token, and vice versa. `issuer`/`audience` prevent token confusion with other JWTs in your company.

### A.4 Auth routes (register, login, refresh, logout)

Create `demo/src/auth/auth.routes.ts`:

```ts
import { randomUUID } from 'node:crypto';
import { Router } from 'express';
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

const asyncRoute = (fn: (req: any, res: any) => Promise<void>) => (req: any, res: any, next: any) => {
  fn(req, res).catch(next);
};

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
      const accessToken = issueAccessToken(user.id, 'user');
      const { token: refreshToken, jti } = issueRefreshToken(user.id, 'user');
      await db.session.create({
        data: {
          jti,
          userId: user.id,
          expiresAt: new Date(Date.now() + config.refreshTokenTtlSeconds * 1000),
        },
      });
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
    const role = user.role === 'ADMIN' ? 'admin' : 'user';
    const accessToken = issueAccessToken(user.id, role);
    const { token: refreshToken, jti } = issueRefreshToken(user.id, role);
    await db.session.create({
      data: {
        jti,
        userId: user.id,
        expiresAt: new Date(Date.now() + config.refreshTokenTtlSeconds * 1000),
      },
    });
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
    const body = z.object({ refresh_token: z.string().min(1) }).parse(req.body);
    let claims;
    try {
      claims = verifyRefreshToken(body.refresh_token);
    } catch {
      throw new AppError(401, 'Invalid refresh token');
    }
    const session = await db.session.findUnique({ where: { jti: claims.jti } });
    if (!session || session.revokedAt || session.expiresAt <= new Date() || session.userId !== claims.sub) {
      throw new AppError(401, 'Session revoked or expired');
    }
    const user = await db.user.findUniqueOrThrow({ where: { id: claims.sub } });
    const role = user.role === 'ADMIN' ? 'admin' : 'user';

    await db.session.update({ where: { id: session.id }, data: { revokedAt: new Date() } });
    const accessToken = issueAccessToken(user.id, role);
    const { token: refreshToken, jti } = issueRefreshToken(user.id, role);
    await db.session.create({
      data: {
        jti,
        userId: user.id,
        expiresAt: new Date(Date.now() + config.refreshTokenTtlSeconds * 1000),
      },
    });
    res.status(200).json({ access_token: accessToken, refresh_token: refreshToken });
  }),
);

router.post(
  '/logout',
  asyncRoute(async (req, res) => {
    const body = z.object({ refresh_token: z.string().min(1) }).parse(req.body);
    let claims;
    try {
      claims = verifyRefreshToken(body.refresh_token);
    } catch {
      throw new AppError(401, 'Invalid refresh token');
    }
    await db.session.updateMany({ where: { jti: claims.jti, revokedAt: null }, data: { revokedAt: new Date() } });
    res.status(200).json({ logged_out: true });
  }),
);

export default router;
```

**Logic:** Refresh rotates the `jti` (old session revoked, new one created), so a stolen refresh token is single-use and replay is detected. `randomUUID()` is only used for `jti`; user IDs are generated by Postgres/Prisma.

### A.5 Wire the new auth into the host

Modify `demo/src/adapters.ts`:
- export `db` (`export const db = new PrismaClient();`) so routes share one client.
- add to `config`: `accessTokenTtlSeconds: 900`, `refreshTokenTtlSeconds: 60 * 60 * 24 * 30`, `issuer: 'aeterticket'`, `audience: 'aeterticket-api'`.
- replace `identifyUser` with a call to `verifyAccessToken`:

```ts
import { verifyAccessToken } from './auth/tokens';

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
```

Modify `demo/src/index.ts`:
- delete the `/api/v1/auth/token` dev route and the `jwt`/`z`/`AppError` imports it used;
- import `authRoutes` from `./auth/auth.routes` and mount `app.use('/api/v1/auth', authRoutes);` after `express.json()`.

Update `demo/src/smoke.ts` to register/login a real user and an admin (or add a seed script that promotes one user to `ADMIN`):

```ts
const user = await call('POST', '/api/v1/auth/register', {
  body: { email: `buyer-${Date.now()}@example.com`, password: 'strong-dev-password-123' },
});
assert(user.status === 201, `register failed: ${JSON.stringify(user.json)}`);
const userToken = user.json.access_token as string;
```

For the admin token in smoke, create an admin user directly via `db.user.create({ data: { email: ..., passwordHash: await hashPassword(...), role: 'ADMIN' } })` and call `/api/v1/auth/login`.

**Verify Phase A:**

```bash
npm run typecheck && npm run smoke
curl -s -X POST localhost:4000/api/v1/auth/register \
  -H 'Content-Type: application/json' \
  -d '{"email":"a@example.com","password":"strong-dev-password-123"}'
```

---

## Phase B — Real payment provider (Stripe) and immutable fee snapshot

**Goal:** replace the `pi_<reservation_id>` stub with real Stripe PaymentIntents and Stripe-signed webhooks; store the fee basis points with the event so capture and refund always use the same historical fee.

### Why these two changes belong together

- A real PSP sends **its own** webhook JSON with **its own** signature header. The engine's `verifyWebhook(req)` seam is the place to verify that signature *and* normalize the provider payload into the engine's `paymentWebhookSchema`.
- `verifyWebhook` must verify the **original raw bytes** before normalizing, so we first make one small fix in `engine/src/http.ts` (this is a seam fix, not a business-rule change).
- `feePolicy(ctx)` receives `ctx.eventId`, so storing `fee_bps` on `events` lets the host supply a per-event fee that never changes after the sale — capture and refund then match exactly without altering the ledger core.

### B.1 Seam fix: re-read `req.body` after `verifyWebhook`

In `engine/src/http.ts:176-190`, replace the handler body so the raw buffer is read **after** `verifyWebhook` returns:

```ts
    asyncRoute(async (req, res) => {
      if (!Buffer.isBuffer(req.body)) throw new AppError(400, 'Raw JSON body required');
      const provider = await deps.verifyWebhook(req);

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
```

**Logic:** `verifyWebhook` verifies the untouched raw Buffer, then may assign `req.body = Buffer.from(JSON.stringify(normalized))`. Reading `req.body` after the call means Stripe payloads get normalized while HMAC-style providers that leave `req.body` alone keep working unchanged.

### B.2 Migration: fee snapshot on events

Create `prisma/migrations/20240202000000_event_fee_bps/migration.sql`:

```sql
ALTER TABLE "events" ADD COLUMN "fee_bps" INTEGER NOT NULL DEFAULT 1000;
ALTER TABLE "events" ADD CONSTRAINT "events_fee_bps_range" CHECK ("fee_bps" >= 0 AND "fee_bps" < 10000);
```

Update `prisma/schema.prisma` — add to `model Event`:

```prisma
  feeBps         Int              @default(1000) @map("fee_bps")
```

Apply: `npm run db:migrate && npx prisma generate`.

### B.3 Stripe adapter

Install `npm install stripe --workspace demo` and add `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` to `.env` and `.env.example`.

Create `demo/src/payments/stripe.ts`:

```ts
import Stripe from 'stripe';
import { AppError } from '@aeterticket/engine';
import type { EngineDeps } from '@aeterticket/engine';
import { db, config } from '../adapters';

const stripe = new Stripe(config.stripeSecretKey, { apiVersion: '2024-06-20' });

export const stripeCreatePaymentIntent: EngineDeps['createPaymentIntent'] = async (reservation) => {
  const amountMinor = reservation.quantity * reservation.unitPriceMinor;
  return stripe.paymentIntents.create(
    {
      amount: amountMinor,
      currency: config.currency,
      metadata: { reservationId: reservation.id, userId: reservation.userId },
      automatic_payment_methods: { enabled: true },
    },
    { idempotencyKey: `checkout-${reservation.id}` },
  ).then((intent) => ({
    paymentIntentId: intent.id,
    amountMinor,
    currency: intent.currency,
  }));
};

export async function stripeVerifyWebhook(raw: Buffer, signature: string): Promise<Stripe.Event> {
  try {
    return stripe.webhooks.constructEvent(raw, signature, config.stripeWebhookSecret);
  } catch {
    throw new AppError(400, 'Invalid Stripe webhook signature');
  }
}

export function normalizeStripeEvent(event: Stripe.Event): Record<string, unknown> | null {
  if (event.type !== 'payment_intent.succeeded' && event.type !== 'payment_intent.payment_failed') {
    return null;
  }
  const intent = event.data.object as Stripe.PaymentIntent;
  const reservationId = intent.metadata?.reservationId;
  if (!reservationId) return null;
  return {
    external_event_id: event.id,
    type: event.type === 'payment_intent.succeeded' ? 'payment.succeeded' : 'payment.failed',
    reservation_id: reservationId,
    amount_minor: intent.amount,
    payment_intent_id: intent.id,
  };
}

```

`FeeContext` (`engine/src/types.ts:22`) provides `eventId`, `tierId`, `userId`, `reservationId`, and `totalMinor` — not `feeBps` itself. To read the event's stored fee from the database, widen the `feePolicy` seam by one line to allow an async return (no invariant changes):

```ts
  async function feeBpsFor(
    tx: Prisma.TransactionClient,
    reservation: ReservationAmount,
  ): Promise<number> {
    if (!deps.feePolicy) return DEFAULT_FEE_BPS;
    const tier = await tx.ticketTier.findUnique({
      where: { id: reservation.tierId },
      select: { eventId: true },
    });
    const ctx: FeeContext = {
      eventId: tier?.eventId ?? '',
      tierId: reservation.tierId,
      userId: reservation.userId,
      reservationId: reservation.id,
      totalMinor: reservation.quantity * reservation.unitPriceMinor,
    };
    return deps.feePolicy(ctx); // Promise<number> is awaited by the enclosing async function
  }
```

In `engine/src/types.ts`:

```ts
  feePolicy?: (ctx: FeeContext) => number | Promise<number>;
```

Now the Stripe fee policy is straightforward:

```ts
export const feePolicyFromEvent: EngineDeps['feePolicy'] = async (ctx) => {
  const tier = await db.ticketTier.findUnique({
    where: { id: ctx.tierId },
    select: { event: { select: { feeBps: true } } },
  });
  return tier?.event.feeBps ?? 1000;
};
```

**Logic:** The fee is read from the event row inside the capture/refund transaction context; as long as `events.fee_bps` is immutable once published, capture and refund always use identical basis points. (If you must support retroactive fee changes, add `fee_bps` to `ledger_journals` and read it from the capture journal during refund.)

### B.4 Wire Stripe into `demo/src/adapters.ts`

```ts
import {
  stripeCreatePaymentIntent,
  stripeVerifyWebhook,
  normalizeStripeEvent,
  feePolicyFromEvent,
} from './payments/stripe';

export function verifyWebhook(req: Request): string {
  const raw = req.body;
  if (!Buffer.isBuffer(raw)) throw new AppError(400, 'Raw JSON body required');
  const provider = req.header('x-webhook-provider') ?? 'stripe';
  if (provider === 'stripe') {
    const signature = req.header('stripe-signature');
    if (!signature) throw new AppError(400, 'Missing stripe-signature header');
    const event = stripeVerifyWebhook(raw, signature);
    const normalized = normalizeStripeEvent(event);
    if (normalized) req.body = Buffer.from(JSON.stringify(normalized));
    return 'stripe';
  }
  const signature = req.header('x-webhook-signature');
  if (!signature || !verifyHmacSha256(raw, signature, config.hmacSecret)) {
    throw new AppError(400, 'Invalid webhook signature');
  }
  return provider;
}
```

Then in `demo/src/index.ts` pass `createPaymentIntent: stripeCreatePaymentIntent` and `feePolicy: feePolicyFromEvent` to `createAetherEngine`.

**Logic:** Stripe's `idempotencyKey: checkout-${reservation.id}` makes `createPaymentIntent` deterministic: when the webhook calls it again to validate `payment_intent_id`, Stripe returns the same intent instead of creating a second charge. `external_event_id = event.id` gives you Stripe-level dedup for free.

**Verify Phase B:**

```bash
npm run typecheck && npm test && npm run build
stripe listen --forward-to localhost:4000/api/v1/webhooks/payment
# Run a checkout in the demo UI / smoke script with a Stripe test card (4242...)
# Confirm ledger audit is balanced and webhook_events has the Stripe event.id.
```

---

## Phase C — Waiting room, admission tokens and rate limiting

**Goal:** reject the ~97% of burst traffic that will never get a seat *before* it touches Redis or Postgres, and protect every endpoint from abuse.

### Why this design

- In a flash sale, capacity is 500 seats but 100,000 users arrive in 10 seconds. Letting all 100k requests hit the engine wastes Redis/DB connections. A **signed admission token** lets an edge/gate admit only `R` users per second (e.g. `capacity / saleWindowSeconds + safety margin`).
- Admission tokens are stateless HMAC-signed payloads (`sub`, `eventId`, `exp`) so any API instance can verify them without shared state. Issuance rate is limited by a **Redis token bucket** (one Lua script, atomic).
- Per-user and per-IP **rate limiting** protects login, registration, and holds from brute force and bots.

### C.1 Redis scripts (token bucket + fixed-window limiter)

Create `demo/src/gate/lua.ts`:

```ts
export const TOKEN_BUCKET_LUA = `
local capacity = tonumber(ARGV[1])
local refillPerSec = tonumber(ARGV[2])
local now = tonumber(ARGV[3])
local state = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
local tokens = tonumber(state[1])
local ts = tonumber(state[2])
if tokens == nil then
  tokens = capacity
  ts = now
else
  local elapsed = math.max(0, now - ts)
  tokens = math.min(capacity, tokens + elapsed * refillPerSec)
  ts = now
end
if tokens < 1 then
  redis.call('HSET', KEYS[1], 'tokens', tokens, 'ts', ts)
  return 0
end
redis.call('HSET', KEYS[1], 'tokens', tokens - 1, 'ts', ts)
redis.call('PEXPIRE', KEYS[1], math.ceil((capacity / refillPerSec) * 1000) + 5000)
return 1
`;

export const FIXED_WINDOW_LUA = `
local limit = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[2])
local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('PEXPIRE', KEYS[1], windowMs) end
return count <= limit and 1 or 0
`;
```

**Logic:** The token bucket starts full (`capacity`) and refills continuously at `refillPerSec`; a request is admitted only if `tokens >= 1`. `PEXPIRE` prevents orphan keys. Both scripts are single atomic Redis operations — no `MULTI/WATCH` retry storms.

### C.2 Admission tokens and rate limiters

Create `demo/src/gate/admission.ts`:

```ts
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { AppError } from '@aeterticket/engine';
import { config, redis } from '../adapters';
import { FIXED_WINDOW_LUA, TOKEN_BUCKET_LUA } from './lua';

export type AdmissionClaims = { sub: string; eventId: string; exp: number };

const b64url = (input: Buffer | string): string =>
  Buffer.from(input).toString('base64url');

function sign(data: string): string {
  return createHmac('sha256', config.admissionSecret).update(data).digest('base64url');
}

export function issueAdmissionToken(sub: string, eventId: string, ttlSeconds = 600): string {
  const payload = b64url(JSON.stringify({ sub, eventId, exp: Math.floor(Date.now() / 1000) + ttlSeconds }));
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
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as AdmissionClaims;
  if (typeof claims.sub !== 'string' || claims.exp < Date.now() / 1000) {
    throw new AppError(403, 'Expired admission token');
  }
  return claims;
}

export async function consumeBucket(key: string, capacity: number, refillPerSec: number): Promise<boolean> {
  const result = await redis.eval(TOKEN_BUCKET_LUA, 1, key, capacity, refillPerSec, Date.now() / 1000);
  return Number(result) === 1;
}

export async function allowRequest(key: string, limit: number, windowMs: number): Promise<boolean> {
  const result = await redis.eval(FIXED_WINDOW_LUA, 1, key, limit, windowMs);
  return Number(result) === 1;
}

export function rateLimit(limit: number, windowMs: number, scope: string) {
  return async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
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

export function requireAdmission(req: Request, _res: Response, next: NextFunction): void {
  try {
    const token = req.header('x-admission-token');
    if (!token) throw new AppError(403, 'Waiting room admission token required');
    const claims = verifyAdmissionToken(token);
    const body = req.body as { event_id?: string; user_id?: string };
    if (body?.event_id !== claims.eventId) throw new AppError(403, 'Admission token is for another event');
    next();
  } catch (err) {
    next(err);
  }
}
```

**Logic:** `verifyAdmissionToken` checks HMAC before parsing JSON (never trust unsigned payloads). `requireAdmission` binds the token to the `event_id` in the hold request, so a token for a cheap event cannot be used to jump the queue for a hot event.

### C.3 Waiting-room routes and host mounting

Create `demo/src/gate/gate.routes.ts`:

```ts
import { Router } from 'express';
import { z } from 'zod';
import { AppError } from '@aeterticket/engine';
import { db } from '../adapters';
import { consumeBucket, issueAdmissionToken } from './admission';

const router = Router();

router.post('/:eventId/token', async (req, res, next) => {
  try {
    const { eventId } = z.object({ eventId: z.string().uuid() }).parse(req.params);
    const { user_id } = z.object({ user_id: z.string().uuid() }).parse(req.body);
    const event = await db.event.findUnique({
      where: { id: eventId },
      include: { tiers: { select: { totalCapacity: true } } },
    });
    if (!event || event.status !== 'PUBLISHED') throw new AppError(404, 'Event not open');
    const totalCapacity = event.tiers.reduce((sum, t) => sum + t.totalCapacity, 0);
    const refillPerSec = Math.max(1, Math.ceil(totalCapacity / 60));
    const admitted = await consumeBucket(`admit:${eventId}`, Math.max(10, refillPerSec * 5), refillPerSec);
    if (!admitted) throw new AppError(429, 'Waiting room is full; retry shortly');
    res.status(200).json({
      admission_token: issueAdmissionToken(user_id, eventId, 600),
      retry_after_seconds: 600,
    });
  } catch (err) {
    next(err);
  }
});

export default router;
```

In `demo/src/index.ts`, mount **before** `app.use('/api/v1', engine.router)`:

```ts
import { rateLimit, requireAdmission } from './gate/admission';
import gateRoutes from './gate/gate.routes';

app.use('/api/v1/queue', rateLimit(30, 60_000, 'queue'), gateRoutes);
app.post(
  '/api/v1/holds',
  rateLimit(20, 60_000, 'holds'),
  requireAdmission,
  (_req, _res, next) => next(), // continue to engine.router's /holds handler
);
```

**Logic:** Express stops at the first matching route unless you call `next()`. The host route checks admission/rate limits and then hands control to `engine.router`, so the engine's auth, idempotency, and allocation logic still runs unchanged. Apply `rateLimit(10, 60_000, 'auth')` to `/api/v1/auth/login` and `/register` as well.

Add `ADMISSION_SECRET` to `.env` and `config.admissionSecret`.

**Verify Phase C:**

```bash
npm run typecheck && npm run smoke
# Hold without x-admission-token -> 403
# Hold with valid admission token -> 201
# Burst > bucket capacity -> 429
```

---

## Phase D — Reconciliation, hold sweeper, logging and metrics

**Goal:** make the system self-healing when a queue job is lost or Redis drifts, and make it observable in production.

### Why this design

- BullMQ jobs can be lost (Redis restart, worker down). A **sweeper** that periodically queries `reservations WHERE status = 'HELD' AND expires_at <= now()` and calls `engine.expireHold` guarantees holds cannot leak forever — `expireHold` is idempotent, so calling it twice is safe.
- Redis may be rebuilt or drift; a **reconciler** sets `tier:<id>:available = available_capacity` for active tiers from Postgres, the authoritative source.
- Structured JSON logs + a `/metrics` endpoint make incidents debuggable without adding a logging framework.

### D.1 Reconciler + sweeper

Create `demo/src/jobs/maintenance.ts`:

```ts
import { db, redis, redisMirror } from '../adapters';
import { tierKey } from '@aeterticket/engine';
import { engine } from '../index';

export async function reconcileMirror(): Promise<{ tiers: number; corrected: number }> {
  const tiers = await db.ticketTier.findMany({ select: { id: true, availableCapacity: true } });
  let corrected = 0;
  for (const tier of tiers) {
    const existing = await redis.get(tierKey(tier.id));
    if (existing === null || Number(existing) !== tier.availableCapacity) {
      await redisMirror.set(tierKey(tier.id), tier.availableCapacity);
      corrected++;
    }
  }
  return { tiers: tiers.length, corrected };
}

export async function sweepExpiredHolds(limit = 200): Promise<number> {
  const stale = await db.reservation.findMany({
    where: { status: 'HELD', expiresAt: { lte: new Date() } },
    select: { id: true },
    take: limit,
  });
  for (const row of stale) {
    await engine.expireHold(row.id);
  }
  return stale.length;
}
```

Add `get(key: string): Promise<string | null>` to `RedisMirror` in `engine/src/types.ts` and to `redisMirror` in `demo/src/adapters.ts` (pure seam widening).

Create `demo/src/jobs/maintenance.worker.ts`:

```ts
import { config, redis } from '../adapters';
import { reconcileMirror, sweepExpiredHolds } from './maintenance';

const reconcileEveryMs = 60_000;
const sweepEveryMs = 5_000;

const reconcileTimer = setInterval(async () => {
  try {
    console.log(JSON.stringify({ level: 'info', job: 'reconcile', ...(await reconcileMirror()) }));
  } catch (err) {
    console.error(JSON.stringify({ level: 'error', job: 'reconcile', error: String(err) }));
  }
}, reconcileEveryMs);

const sweepTimer = setInterval(async () => {
  try {
    const expired = await sweepExpiredHolds();
    if (expired > 0) console.log(JSON.stringify({ level: 'info', job: 'sweep', expired }));
  } catch (err) {
    console.error(JSON.stringify({ level: 'error', job: 'sweep', error: String(err) }));
  }
}, sweepEveryMs);

const shutdown = async () => {
  clearInterval(reconcileTimer);
  clearInterval(sweepTimer);
  await redis.quit();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
console.log(`[maintenance] started (reconcile ${reconcileEveryMs}ms, sweep ${sweepEveryMs}ms)`);
```

**Logic:** `reconcileMirror` is safe during live traffic because Postgres's conditional `UPDATE` prevents oversell even if a concurrent hold decremented a key between the `GET` and `SET`; the next reconcile or hold fixes any drift. Start with a 60s interval and widen/shorten based on observed drift metrics.

### D.2 Structured logging, health and metrics

Create `demo/src/observability/metrics.ts`:

```ts
const counters = new Map<string, number>();

export function inc(name: string, labels: Record<string, string> = {}): void {
  const key = `${name}{${Object.entries(labels).map(([k, v]) => `${k}="${v}"`).join(',')}}`;
  counters.set(key, (counters.get(key) ?? 0) + 1);
}

export function renderMetrics(): string {
  const lines = ['# TYPE aether_requests_total counter'];
  for (const [key, value] of counters) lines.push(`aether_requests_total ${value} # ${key}`);
  return `${lines.join('\n')}\n`;
}
```

Create `demo/src/observability/health.ts`:

```ts
import type { Router } from 'express';
import { db, redis } from '../adapters';

export function healthRoutes(router: Router): void {
  router.get('/health/live', (_req, res) => res.status(200).json({ status: 'ok' }));
  router.get('/health/ready', async (_req, res) => {
    try {
      await Promise.all([db.$queryRaw`SELECT 1`, redis.ping()]);
      res.status(200).json({ status: 'ready' });
    } catch {
      res.status(503).json({ status: 'not_ready' });
    }
  });
}
```

In `demo/src/index.ts`, mount `healthRoutes(app)`, `app.get('/metrics', (_req, res) => res.type('text/plain').send(renderMetrics()))`, and add a request counter middleware `app.use((req, res, next) => { res.on('finish', () => inc('http_requests_total', { method: req.method, status: String(res.statusCode) })); next(); })`.

Add `npm run dev:maintenance` root script running `tsx demo/src/jobs/maintenance.worker.ts` and a Prometheus scrape config pointing at `/metrics`. Alert on: `/health/ready` != 200, `aether_requests_total{status="500"}` rate > 0, reconciler `corrected` > 0 sustained, expired-hold backlog > 0 sustained.

**Verify Phase D:**

```bash
npm run typecheck && npm run smoke
curl localhost:4000/health/ready && curl localhost:4000/metrics
# Kill a hold-expiry job manually, wait 5s, confirm maintenance sweeper expires the hold.
```

---

## Phase E — k6 contention and load testing

**Goal:** prove mathematically that no seat is oversold under concurrency and measure latency/error rates before launch.

### Why this design

- Functional smoke tests prove the happy path; only a contention test can expose race conditions in Lua/DB allocation, idempotency, and webhook dedup.
- k6's VUs fire simultaneous `POST /holds` against a single small tier; afterward we read `available_capacity` from `GET /api/v1/events/:id` and assert it equals `capacity - confirmed_holds` (never negative, never extra seats sold).

### E.1 Test event reset script

Create `demo/src/load/resetEvent.ts`:

```ts
import { db, redis, redisMirror } from '../adapters';
import { tierKey } from '@aeterticket/engine';

async function main() {
  const capacity = Number(process.argv[2] ?? 100);
  const event = await db.event.create({
    data: {
      title: `Load ${Date.now()}`,
      startsAt: new Date(Date.now() + 3600_000),
      saleOpensAt: new Date(Date.now() - 60_000),
      holdTtlSeconds: 300,
      feeBps: 1000,
      status: 'PUBLISHED',
      tiers: { create: [{ name: 'Load Tier', totalCapacity: capacity, availableCapacity: capacity, priceMinor: 1000 }] },
    },
    include: { tiers: true },
  });
  await redisMirror.set(tierKey(event.tiers[0].id), capacity);
  console.log(JSON.stringify({ event_id: event.id, tier_id: event.tiers[0].id, capacity }));
  await Promise.allSettled([db.$disconnect(), redis.quit()]);
  process.exit(0);
}
main();
```

### E.2 k6 contention script

Create `tests/load/hold_contention.js`:

```js
import http from 'k6/http';
import { check, sleep } from 'k6';
import { randomUUID } from 'https://jslib.k6.io/k6-utils/1.4.0/index.js';

const BASE = __ENV.API_URL || 'http://localhost:4000';
const EVENT_ID = __ENV.EVENT_ID;
const TIER_ID = __ENV.TIER_ID;
const CAPACITY = Number(__ENV.CAPACITY || 100);
const EMAIL = __ENV.BUYER_EMAIL || 'load-buyer@example.com';
const PASSWORD = __ENV.BUYER_PASSWORD || 'strong-dev-password-123';

export const options = {
  scenarios: {
    contention: { executor: 'constant-vus', vus: 200, duration: '30s', gracefulStop: '10s' },
  },
  thresholds: {
    http_req_failed: ['rate<0.6'],
    http_req_duration: ['p(95)<500'],
    checks: ['rate>0.95'],
  },
};

export function setup() {
  const login = http.post(`${BASE}/api/v1/auth/login`, JSON.stringify({ email: EMAIL, password: PASSWORD }), {
    headers: { 'Content-Type': 'application/json' },
  });
  if (login.status !== 200) throw new Error(`login failed: ${login.status} ${login.body}`);
  const token = JSON.parse(login.body).access_token;

  const admit = http.post(
    `${BASE}/api/v1/queue/${EVENT_ID}/token`,
    JSON.stringify({ user_id: randomUUID() }),
    { headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` } },
  );
  return { token, admissionToken: admit.status === 200 ? JSON.parse(admit.body).admission_token : null };
}

export default function (data) {
  const payload = JSON.stringify({ event_id: EVENT_ID, tier_id: TIER_ID, quantity: 1 });
  const res = http.post(`${BASE}/api/v1/holds`, payload, {
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${data.token}`,
      'Idempotency-Key': randomUUID(),
      ...(data.admissionToken ? { 'x-admission-token': data.admissionToken } : {}),
    },
  });
  check(res, {
    'hold accepted or sold out': (r) => r.status === 201 || r.status === 409 || r.status === 429,
    'no 5xx': (r) => r.status < 500,
  });
  sleep(0.2);
}

export function teardown(data) {
  const event = http.get(`${BASE}/api/v1/events/${EVENT_ID}`);
  if (event.status === 200) {
    const body = JSON.parse(event.body);
    const remaining = body.tiers.find((t) => t.id === TIER_ID).available_capacity;
    check(remaining, { 'no oversell (remaining >= 0)': (r) => r >= 0 });
    if (remaining > 0) console.warn(`WARNING: ${remaining} seats were not sold during the test window`);
    console.log(`remaining_capacity=${remaining} / initial_capacity=${CAPACITY}`);
  }
}
```

Run:

```bash
npm run build
npm run dev                 # API + worker
npm run dev:maintenance     # reconciler/sweeper
EVENT=$(npx tsx demo/src/load/resetEvent.ts 100)
# export EVENT_ID, TIER_ID, CAPACITY from the JSON above
k6 run tests/load/hold_contention.js
```

**What to look for:** `remaining_capacity === 0`, zero `5xx`, no negative capacity, and post-run `npm run smoke` + ledger audit balanced. If `remaining > 0`, raise VUs or duration; if `5xx`, check Postgres connection pool and Redis timeouts.

---

## Phase F — Docker images, CI/CD and operations

**Goal:** reproducible builds, automated checks on every push, and safe production deployment.

### F.1 Multi-stage Dockerfile

Create `Dockerfile`:

```dockerfile
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY engine/package.json engine/
COPY demo/package.json demo/
COPY prisma ./prisma
RUN npm ci
COPY engine ./engine
COPY demo ./demo
RUN npx prisma generate && npm run build

FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/package.json /app/package-lock.json /app/tsconfig.base.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/engine/package.json ./engine/
COPY --from=build /app/engine/dist ./engine/dist
COPY --from=build /app/demo/package.json ./demo/
COPY --from=build /app/demo/dist ./demo/dist
COPY --from=build /app/prisma ./prisma
EXPOSE 4000
CMD ["node", "demo/dist/index.js"]
```

Create `.dockerignore`:

```text
node_modules
**/dist
.env
.git
*.log
docs
tests/load
```

**Logic:** `npm ci` uses `package-lock.json` for exact versions; `prisma generate` runs before `npm run build` so TypeScript sees generated enums/types; runtime image contains only compiled JS and generated Prisma client.

### F.2 Production compose

Create `docker-compose.prod.yml`:

```yaml
services:
  postgres:
    image: postgres:16-alpine
    environment:
      POSTGRES_DB: ${POSTGRES_DB}
      POSTGRES_USER: ${POSTGRES_USER}
      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD}
    volumes:
      - pg_data:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U ${POSTGRES_USER} -d ${POSTGRES_DB}"]
      interval: 5s
      retries: 10
    restart: unless-stopped

  redis:
    image: redis:7-alpine
    command: ["redis-server", "--appendonly", "yes"]
    volumes:
      - redis_data:/data
    healthcheck:
      test: ["CMD", "redis-cli", "ping"]
      interval: 5s
      retries: 10
    restart: unless-stopped

  migrate:
    build: .
    command: ["npx", "prisma", "migrate", "deploy"]
    env_file: .env.production
    depends_on:
      postgres: { condition: service_healthy }
    restart: "no"

  api:
    build: .
    env_file: .env.production
    ports: ["4000:4000"]
    depends_on:
      postgres: { condition: service_healthy }
      redis: { condition: service_healthy }
      migrate: { condition: service_completed_successfully }
    restart: unless-stopped

  worker:
    build: .
    command: ["node", "demo/dist/worker.js"]
    env_file: .env.production
    depends_on:
      redis: { condition: service_healthy }
    restart: unless-stopped

  maintenance:
    build: .
    command: ["node", "demo/dist/jobs/maintenance.worker.js"]
    env_file: .env.production
    depends_on:
      postgres: { condition: service_healthy }
      redis: { condition: service_healthy }
    restart: unless-stopped

volumes:
  pg_data:
  redis_data:
```

**Production env checklist (`.env.production` — never commit):**
`NODE_ENV=production`, strong random `JWT_SECRET`, `ADMISSION_SECRET`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `DATABASE_URL` (TLS), `REDIS_URL` (TLS or private network), actual SMTP/email credentials, plus a seeded `ADMIN` user.

### F.3 GitHub Actions CI

Create `.github/workflows/ci.yml`:

```yaml
name: CI
on: [push, pull_request]

jobs:
  verify:
    runs-on: ubuntu-latest
    services:
      postgres:
        image: postgres:16-alpine
        env: { POSTGRES_DB: aeterticket, POSTGRES_USER: aeterticket, POSTGRES_PASSWORD: password }
        ports: ["5432:5432"]
        options: >-
          --health-cmd "pg_isready -U aeterticket -d aeterticket"
          --health-interval 5s --health-retries 10
      redis:
        image: redis:7-alpine
        ports: ["6379:6379"]
        options: >-
          --health-cmd "redis-cli ping" --health-interval 5s --health-retries 10
    env:
      DATABASE_URL: postgresql://aeterticket:password@localhost:5432/aeterticket?schema=public
      REDIS_URL: redis://localhost:6379
      JWT_SECRET: ci-jwt-secret
      HMAC_SECRET: ci-hmac-secret
      ADMISSION_SECRET: ci-admission-secret
      STRIPE_SECRET_KEY: sk_test_dummy
      STRIPE_WEBHOOK_SECRET: whsec_dummy
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 22, cache: npm }
      - run: npm ci
      - run: npx prisma generate
      - run: npm run typecheck
      - run: npm test
      - run: npm run build
      - run: npm run db:migrate
      - run: |
          npm run dev &
          npm run dev:worker &
          sleep 6
          npm run smoke
```

### F.4 Backups and incident commands

```bash
# Backup (daily cron, store offsite)
pg_dump --format=custom --no-owner "$DATABASE_URL" > "backup-$(date +%F).dump"

# Restore into a fresh database
pg_restore --clean --if-exists --dbname="$RESTORE_URL" "backup-$(date +%F).dump"

# Inspect a stuck hold
psql "$DATABASE_URL" -c "SELECT id, status, expires_at FROM reservations WHERE status='HELD' AND expires_at < now();"

# Force-expire one hold (uses engine logic, safe/retryable)
npx tsx -e "import {engine} from './demo/src/index'; engine.expireHold('<reservation-id>').then(()=>process.exit(0))"
```

**Verify Phase F:**

```bash
docker build -t aeterticket:local .
docker compose -f docker-compose.prod.yml up -d   # with .env.production present
curl localhost:4000/health/ready
```

---

## Phase G — Frontend integration

The existing `FRONTEND_SETUP_GUIDE.md` describes a Vite/React/Redux Toolkit UI. To point it at the engine-backed API, change only the HTTP layer:

1. **Auth:** replace `/api/v1/auth/token` with `/api/v1/auth/login` and `/register`; store `access_token` in memory (not `localStorage`), `refresh_token` in an `HttpOnly` cookie set by your host; on `401`, call `/api/v1/auth/refresh` once and replay the request.
2. **Mutation headers:** for every `POST /holds`, `/checkout`, `/refunds`, generate a fresh `Idempotency-Key: crypto.randomUUID()` **once per user action** and reuse it on retries of that same action (e.g. network timeout). Never generate a new key on retry or you will create a second reservation.
3. **Waiting room:** on `POST /holds` returning `403` / `429`, poll `POST /api/v1/queue/:eventId/token` with exponential backoff, store the `admission_token`, and send it as `x-admission-token` on the retry.
4. **Checkout + Stripe:** the engine's `startCheckout` returns `payment_intent_id`, but Stripe Elements needs `client_secret`. Add a **host-only** route that keeps the engine untouched:

```ts
// demo/src/checkout/hostCheckout.ts
import { Router } from 'express';
import Stripe from 'stripe';
import { engine } from '../index';
import { config } from '../adapters';

const stripe = new Stripe(config.stripeSecretKey, { apiVersion: '2024-06-20' });
const router = Router();

router.post('/checkout-with-client-secret', async (req, res, next) => {
  try {
    const result = await engine.startCheckout(req.user!.userId, {
      reservationId: req.body.reservation_id,
      holdToken: req.body.hold_token,
    });
    const intent = await stripe.paymentIntents.retrieve(result.payment_intent_id);
    res.status(200).json({ ...result, client_secret: intent.client_secret });
  } catch (err) {
    next(err);
  }
});
export default router;
```

Mount this route on the host with `requireAuth` + idempotency semantics matching engine routes. The frontend passes `client_secret` to `stripe.confirmPayment(...)`; Stripe sends the webhook to `/api/v1/webhooks/payment`, which the engine verifies, deduplicates, and settles into the ledger.

5. **Countdown:** use `expires_at` from the hold response to drive the UI timer; call `/api/v1/checkout` only while `expires_at > now` (otherwise expect `410`).

---

## Final — Complete file tree and production checklist

```text
atherticketEngine/
├── README.md
├── docs/
│   ├── ARCHITECTURE.md                 # flows, diagrams, invariants, failure matrix
│   └── BUILD_GUIDE.md                  # this guide: every file, code, and logic
├── engine/                             # IMMUTABLE INVARIANT CORE
│   ├── src/{index,types,pure,core,http}.ts
│   └── tests/unit/engine.test.ts
├── demo/                               # HOST COMPANY REFERENCE
│   └── src/
│       ├── adapters.ts                 # wired to auth/payments/gate/seams
│       ├── index.ts                    # Express app, routes, shutdown
│       ├── worker.ts                   # BullMQ consumer -> engine.expireHold
│       ├── smoke.ts
│       ├── auth/{password,tokens,auth.routes}.ts
│       ├── payments/stripe.ts
│       ├── gate/{lua,admission,gate.routes}.ts
│       ├── jobs/{maintenance,maintenance.worker}.ts
│       ├── observability/{metrics,health}.ts
│       ├── checkout/hostCheckout.ts
│       └── load/resetEvent.ts
├── prisma/
│   ├── schema.prisma
│   └── migrations/
│       ├── 20240101000000_init/
│       ├── 20240201000000_users/
│       └── 20240202000000_event_fee_bps/
├── tests/load/hold_contention.js
├── .github/workflows/ci.yml
├── Dockerfile
├── .dockerignore
├── docker-compose.yml                  # local dev (Postgres + Redis)
├── docker-compose.prod.yml             # full production stack
└── .env.example
```

**Production readiness checklist** (tick each as you implement the phase):

- [ ] Phase A: real users, `scrypt` passwords, rotating refresh sessions, dev token route deleted
- [ ] Phase B: Stripe PaymentIntents (deterministic idempotency key), Stripe webhook verification + normalization, `events.fee_bps` immutable snapshot
- [ ] Phase C: waiting room admission tokens + Redis token bucket + per-user/IP rate limits
- [ ] Phase D: mirror reconciler, expired-hold sweeper, `/health/live`, `/health/ready`, `/metrics`, alerts
- [ ] Phase E: k6 contention test passes with zero oversell and no 5xx
- [ ] Phase F: multi-stage Docker build, CI green, `.env.production` secrets managed, daily Postgres backups tested
- [ ] Phase G: frontend uses in-memory access tokens, stable `Idempotency-Key` per action, admission retry, Stripe Elements
- [ ] Decide refund policy: add capacity restoration in `engine/src/core.ts:refundReservation` only if your business resells refunded seats (this is an intentional business choice, not a bug)

**Golden rule while implementing:** after every phase, run `npm run typecheck && npm test && npm run smoke`. If any invariant in Part 1 breaks, stop and fix it before moving on.

