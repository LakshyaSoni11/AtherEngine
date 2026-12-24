# AetherTicket Engine

**Distributed ticket & flash-sale reservation engine with a provably balanced double-entry ledger.**

AetherTicket is an **embeddable engine**, not a turnkey application. The concurrency-safe inventory allocation, reservation state machine, idempotency, payment webhook deduplication, and ledger math live in `@aeterticket/engine`. Your company supplies its own auth, payment provider, fee schedule, database connection, and job queue through a small set of adapters — no core logic is rewritten.

---

## Guarantees

| Property | Mechanism |
|---|---|
| No overselling | Redis Lua atomic decrement (fast path) + PostgreSQL `UPDATE ... WHERE available_capacity >= quantity` (authoritative) |
| No double charges | `webhook_events.external_event_id` unique index + transactional dedup |
| No duplicate mutations | `(user_id, key)` idempotency with request-body hash and cached response |
| Valid lifecycle only | `HELD → PAYMENT_PENDING → CONFIRMED → REFUNDED` (+ `EXPIRED` / `CANCELLED`) enforced by a state machine |
| Balanced books | Every capture/refund posts `∑ debits = ∑ credits` in one DB transaction; audit endpoint verifies all journals |
| Holds cannot live forever | Delayed expiry jobs restore capacity only after `expires_at` |

---

## Repository layout

```text
atherticketEngine/
├── engine/                     # @aeterticket/engine — reusable core (no auth/payment/queue specifics)
│   ├── src/
│   │   ├── index.ts            # createAetherEngine(deps) public entry point
│   │   ├── types.ts            # EngineDeps seam + domain input/output types
│   │   ├── pure.ts             # state machine, ledger math, HMAC, Zod schemas, Lua script
│   │   ├── core.ts             # holds, checkout, webhooks, refunds, ledger audit, expiry
│   │   └── http.ts             # Express routers, auth/idempotency/error middleware
│   └── tests/unit/engine.test.ts
├── demo/                       # Reference host application (swap this for your own app)
│   └── src/
│       ├── adapters.ts         # THE file a company replaces: auth, Stripe/HMAC, fee, BullMQ
│       ├── index.ts            # Host Express app wiring, auth/gate/engine, health, metrics
│       ├── worker.ts           # BullMQ consumer calling engine.expireHold
│       ├── smoke.ts            # End-to-end assertion script
│       ├── auth/               # scrypt passwords, access/refresh JWT, rotating sessions
│       ├── payments/stripe.ts  # PaymentIntents + signed webhook normalization
│       ├── gate/               # Waiting-room admission tokens + Redis rate limiting
│       ├── jobs/               # Mirror reconciler + expired-hold sweeper
│       └── observability/      # /health/live, /health/ready, /metrics
├── prisma/
│   ├── schema.prisma           # Tables consumed by the engine
│   └── migrations/             # SQL migrations with CHECK constraints
├── tests/load/hold_contention.js  # k6 200-VU oversell/contention test
├── Dockerfile, docker-compose.prod.yml, .github/workflows/ci.yml
├── docker-compose.yml          # PostgreSQL 16 + Redis 7 (development)
└── docs/                       # PROJECT_BLUEPRINT, BUILD_GUIDE, IMPLEMENTATION_GUIDE, ARCHITECTURE
```

---

## Quickstart

Requires Node 18.17+, npm 9+, Docker + Compose.

```bash
cp .env.example .env          # edit JWT_SECRET / HMAC_SECRET for anything non-local
docker compose up -d
npm install
npx prisma generate
npm run db:migrate

npm run dev                   # terminal A: demo API on http://localhost:4000
npm run dev:worker            # terminal B: hold-expiry worker
npm run smoke                 # terminal C: full end-to-end check
```

`npm run smoke` prints `"ok": true` and `"balance_minor": 0` when the full hold → checkout → capture → audit → refund → audit path succeeds.

---

## Integrate into your company

Install `@aeterticket/engine` (workspace package here), apply `prisma/migrations` to your database, then supply the 7 dependencies:

```ts
import express from 'express';
import { createAetherEngine } from '@aeterticket/engine';
import { db, redisMirror, enqueueHoldExpiry, identifyUser, verifyWebhook,
         createPaymentIntent, feePolicy } from './adapters';

const engine = createAetherEngine({
  db, redis: redisMirror, enqueueHoldExpiry,
  identifyUser, verifyWebhook, createPaymentIntent, feePolicy,
  currency: 'usd', maxHoldQuantity: 10,
});

const app = express();
app.use('/api/v1/webhooks', engine.webhookRouter); // MUST be before express.json()
app.use(express.json());
app.use('/api/v1', engine.router);
app.use(engine.notFoundHandler);
app.use(engine.errorHandler);
```

> **Mounting order matters:** `engine.webhookRouter` parses the **raw** request body so payment signatures can be verified against the exact bytes received. Mount it before `express.json()`.

Your workers call `engine.expireHold(reservationId)` when an expiry job fires; the engine handles state checks, rescheduling when a job fires early, capacity restoration, and mirror sync.

### Adapter contract (`EngineDeps` in `engine/src/types.ts:34`)

| Dependency | Responsibility | Demo implementation (`demo/src/adapters.ts`) |
|---|---|---|
| `db` | `PrismaClient` for the engine's tables | `new PrismaClient()` |
| `redis` | `eval` (Lua), `set`, `incrby` availability mirror | `ioredis` wrapped as `RedisMirror` |
| `enqueueHoldExpiry` | Schedule `expireHold` after TTL; optional suffix for reschedules | BullMQ delayed job |
| `identifyUser` | Return `{ userId: UUID, role: 'user' \| 'admin' }` or throw `AppError(401)` | JWT `sub` + `role` |
| `verifyWebhook` | Verify signature over raw body; return provider name or throw `AppError(400)` | HMAC-SHA256 hex |
| `createPaymentIntent` | Return `{ paymentIntentId, amountMinor, currency }` | `pi_<reservation_id>` stub |
| `feePolicy` | Return fee basis points for a capture/refund | constant `1000` (10%) |
| `currency`, `maxHoldQuantity` | Optional defaults | `'usd'`, `10` |

To integrate Stripe/Razorpay: replace `createPaymentIntent` with an SDK call and `verifyWebhook` with the provider's signature verifier. Nothing inside `engine/` changes.

---

## HTTP API

| Method | Path | Headers | Success |
|---|---|---|---|
| GET | `/health` | — | `200 {"status":"ok"}` |
| POST | `/api/v1/auth/token` | — | `201` dev JWT (host-only, disabled in production) |
| GET | `/api/v1/events/:id` | — | `200` event + tiers |
| POST | `/api/v1/holds` | `Authorization`, `Idempotency-Key` | `201` reservation + hold token + expiry |
| POST | `/api/v1/checkout` | `Authorization`, `Idempotency-Key` | `200` payment intent |
| POST | `/api/v1/webhooks/payment` | `X-Webhook-Signature` | `200` processed / duplicate |
| POST | `/api/v1/refunds` | `Authorization`, `Idempotency-Key` | `200` reversing journal |
| GET | `/api/v1/admin/ledger/audit` | `Authorization` (admin) | `200` balanced / `500` mismatch |

Error codes: `400` bad request/signature, `401` unauthenticated, `403` wrong role/owner, `404` not found, `409` sold out / invalid state / idempotency conflict, `410` expired hold, `422` Zod validation, `500` internal or unbalanced ledger.

---

## Commands

```bash
npm run typecheck     # build engine + typecheck both workspaces
npm test              # engine unit checks
npm run build         # compile engine + demo
npm run smoke         # end-to-end HTTP/DB/Redis check
npm run db:migrate    # apply Prisma migrations
```

Ordered master plan (aim, use case, every step from empty folder to production): **[docs/PROJECT_BLUEPRINT.md](docs/PROJECT_BLUEPRINT.md)**.
Full flow and architecture: **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)**.
Step-by-step build guide with every file, full code and logic to make this production-complete: **[docs/BUILD_GUIDE.md](docs/BUILD_GUIDE.md)**.
Where-and-how map of the implemented invariants (atomicity, idempotency, ledger, webhooks, expiry): **[docs/IMPLEMENTATION_GUIDE.md](docs/IMPLEMENTATION_GUIDE.md)**.

---

## Known simplifications

- `demo` uses a dev token endpoint and a payment-intent stub; plug real auth and a real PSP before production.
- Fee basis points are computed at capture/refund time from `feePolicy`, not snapshotted per journal; extend the journal if fee schedules change retroactively.
- Redis is an availability mirror rebuilt from Postgres; add periodic reconciliation for long-lived multi-instance deployments.
- Refunds reverse money but do not return seats to inventory; add capacity restoration in `refundReservation` if your business resells refunded seats.
