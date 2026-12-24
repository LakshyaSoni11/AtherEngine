# AetherTicket — Complete Project Blueprint (Aim, Use Case, and Ordered Build Steps)

This is the **single ordered roadmap** for creating AetherTicket from an empty folder to a production-ready, embeddable high-concurrency ticket booking engine.

- Full code listings for each build step: [BUILD_GUIDE.md](BUILD_GUIDE.md)
- Where-and-how map of the implemented invariants: [IMPLEMENTATION_GUIDE.md](IMPLEMENTATION_GUIDE.md)
- Flows, diagrams and failure analysis: [ARCHITECTURE.md](ARCHITECTURE.md)
- Quickstart and API reference: [README.md](../README.md)

---

## 1. Aim

Build **one reusable ticket-booking core** that any company can integrate into its existing backend without rewriting the booking logic.

The company supplies only its own infrastructure and identity/payment adapters:

```ts
createAetherEngine({ db, redis, enqueueHoldExpiry, identifyUser, verifyWebhook, createPaymentIntent, feePolicy })
```

The engine owns the invariants that are expensive to get right: **no oversell under burst traffic, idempotent mutations, legal reservation state transitions, immutable double-entry money ledger, verified payment finality, and automatic expiry of unpaid holds.**

---

## 2. Use case

A company sells limited-inventory tickets for a flash sale (concert, sports event, drop) where:

- 500 seats are available but 100,000 users arrive in the first 10 seconds.
- Users hold tickets for ~5 minutes while paying; unpaid holds must return seats to inventory.
- Payment webhooks can arrive twice, out of order, or with a tampered signature.
- Clients retry HTTP requests on flaky networks.
- Finance needs an auditable, balanced ledger of captures, fees and refunds.
- The company already has its own users, JWT/OAuth, Postgres, Redis, and payment provider — it should not have to adopt our user table or our auth system.

**Two packages:**
| Package | Role |
|---|---|
| `@aeterticket/engine` | Company-agnostic core: pure invariants + core flows + Express routers. Creates no connections, reads no env vars. |
| `@aeterticket/demo` | Reference host: Prisma/Postgres, ioredis, BullMQ, JWT/sessions, Stripe, waiting room, observability, smoke/load tooling. |

---

## 3. Core design decisions (why it is built this way)

1. **One deep module with injected seams** — `createAetherEngine(deps)` is the only public entry point. All company-specific concerns are callbacks in `EngineDeps`.
2. **Two-layer atomic allocation** — Redis Lua script for millisecond burst absorption + Postgres conditional `UPDATE ... WHERE available_capacity >= quantity` as the authority + `CHECK` constraints as backstop. Redis is an accelerator, never the source of truth.
3. **Idempotency at four levels** — HTTP request keys (unique `(user_id, key)` + canonical body hash + response replay), webhook event IDs (unique `external_event_id`), deterministic payment intents, deterministic BullMQ `jobId`s.
4. **State machine + compare-and-swap** — `RESERVATION_TRANSITIONS` forbids illegal jumps; every mutation is `updateMany` guarded on the expected status and increments `version`.
5. **Integer minor units + double-entry ledger** — no floating-point money; capture and refund journals are written in the same DB transaction as reservation state changes; `/admin/ledger/audit` proves debits == credits.
6. **Raw-body webhook verification** — `engine.webhookRouter` is mounted before `express.json()`; signature verification sees untouched bytes, then normalizes provider payloads into one schema.
7. **Self-healing expiry** — BullMQ delayed job expires holds; an independent sweeper + mirror reconciler repairs lost jobs or Redis drift.
8. **Waiting room before the engine** — host-level admission tokens + Redis token bucket reject burst traffic before it reaches Redis/DB.

---

## 4. Ordered steps to create the full project

Each step corresponds to a commit in this repository's history, so you can follow along commit by commit.

### Step 0 — Workspace, config and Docker infrastructure (`535739c`)
- Create root `package.json` with npm workspaces `["engine", "demo"]`, scripts `build:engine`, `dev`, `dev:worker`, `dev:maintenance`, `build`, `typecheck`, `test`, `smoke`, `db:migrate`.
- Add `tsconfig.base.json`, `.gitignore` (ignore `node_modules/`, `dist/`, `.env`, `.env.*` except `.env.example`), `.env.example`, `docker-compose.yml` (Postgres 16 + Redis 7).
- Create `prisma/schema.prisma` and initial migration `prisma/migrations/20240101000000_init/migration.sql` with `events`, `ticket_tiers`, `reservations`, `idempotency_keys`, `ledger_journals`, `ledger_entries`, `webhook_events`, enums, foreign keys, indexes and `CHECK` constraints.
- Verify: `docker compose up -d`, `npm run db:migrate`.

### Step 1 — Reusable engine core (`fb77160`)
- `engine/src/types.ts`: `EngineDeps`, `RedisMirror`, `FeeContext`, `AuthUser`, payload/result types.
- `engine/src/pure.ts`: `HOLD_TICKETS_LUA`, `tierKey`, `RESERVATION_TRANSITIONS`, `assertTransition`, `splitCaptureAmount`, `captureLines`, `refundLines`, `isBalanced`, `stableStringify`, `hashRequest`, HMAC helpers, Zod schemas, `AppError`, defaults.
- `engine/src/core.ts`: `createCore(deps)` — `getEvent`, `createHold`, `startCheckout`, `processPaymentWebhook`, `refundReservation`, `auditLedger`, `expireHold`.
- `engine/src/http.ts`: `createHttp(core, deps)` — `requireAuth`, `requireAdmin`, `idempotency`, `webhookRouter`, `router`, `errorHandler`, `notFoundHandler`.
- `engine/src/index.ts`: `createAetherEngine(deps)` returns `{ ...core, ...http }`.
- `engine/tests/unit/engine.test.ts`: state machine, ledger arithmetic, HMAC, Lua shape.
- Verify: `npm run typecheck && npm test`.

### Step 2 — Reference host with adapters, worker and smoke (`e6e8d4c`, `2a23e78`)
- `demo/src/adapters.ts`: config validation, `db`, `identifyUser`, `verifyWebhook`, `createPaymentIntent`, `feePolicy`, `redisMirror`, BullMQ `enqueueHoldExpiry`.
- `demo/src/index.ts`: Express app wiring `createAetherEngine`, `webhookRouter` **before** `express.json()`, graceful shutdown.
- `demo/src/worker.ts`: BullMQ `Worker` calling `engine.expireHold`.
- `demo/src/smoke.ts`: end-to-end hold → idempotent replay → checkout → signed webhook → ledger audit → refund → audit; plus short-TTL hold expiry.
- Fix middleware chaining in `asyncRoute` (pass and call `next()`); fix smoke clean shutdown.
- Verify: `npm run typecheck && npm test && npm run build && npm run smoke`.

### Step 3 — Documentation (`25eba62`)
- `README.md`: quickstart, integration snippet, adapter contract, API table.
- `docs/ARCHITECTURE.md`: diagrams, flows, failure matrix, adaptation guide.

### Step 4 — Real users, sessions and fee snapshot (`f65d2c9`)
- Migration `20240201000000_users/migration.sql` + schema `UserRole`, `User`, `Session`.
- Migration `20240202000000_event_fee_bps/migration.sql` + `events.fee_bps` (immutable per-event fee snapshot, `CHECK` in `[0, 9999]`).
- `demo/src/auth/password.ts`: `crypto.scrypt` + `timingSafeEqual`, `scrypt$salt$hash` format.
- `demo/src/auth/tokens.ts`: short-lived access JWT + refresh JWT with `type`, `issuer`, `audience`, `jti`.
- `demo/src/auth/auth.routes.ts`: `/register`, `/login`, `/refresh` (single-use rotating `jti`), `/logout` (session revocation).
- `demo/src/adapters.ts`: `identifyUser` verifies access tokens; `feePolicy` reads `events.fee_bps` asynchronously.
- Engine seam widening: `feePolicy?: (ctx) => number | Promise<number>` in `engine/src/types.ts`; webhook handler re-reads `req.body` **after** `verifyWebhook` so providers can normalize payloads.
- `demo/src/index.ts`: delete dev token route; mount `/api/v1/auth`.
- `demo/src/smoke.ts`: register buyer, create admin, login, use real tokens.
- Verify: `npm run db:migrate && npx prisma generate && npm run typecheck && npm test && npm run smoke`.

### Step 5 — Stripe payment provider (`2b2f17e`)
- Install `stripe` in `demo` workspace.
- `demo/src/payments/stripe.ts`: `stripeCreatePaymentIntent` with `idempotencyKey: checkout-${reservation.id}`, `stripeVerifyWebhook` via `constructEvent`, `normalizeStripeEvent` mapping Stripe events into the engine's `paymentWebhookSchema`.
- `engine/src/types.ts` / `http.ts`: `verifyWebhook` may return `null` to acknowledge-and-ignore irrelevant provider events (200 `{ received: true, ignored: true }`).
- `demo/src/adapters.ts`: `PAYMENT_PROVIDER=mock|stripe` (defaults to `stripe` in production; `mock` forbidden in production); Stripe requires `STRIPE_SECRET_KEY` + `STRIPE_WEBHOOK_SECRET`; `createPaymentIntent` and `verifyWebhook` dispatch on provider.
- `demo/tests/payments.test.ts`: normalization unit tests.
- Verify: `npm test && npm run smoke` (mock provider in dev); configure real Stripe keys + `stripe listen` for real payments.

### Step 6 — Waiting room and rate limiting (`e1e108d`)
- `demo/src/gate/lua.ts`: atomic Redis token-bucket and fixed-window limiter scripts.
- `demo/src/gate/admission.ts`: HMAC-signed admission tokens bound to `(sub, eventId, exp)`, `consumeBucket`, `allowRequest`, `rateLimit`, `requireAuthGate`, `requireAdmission` (enforces token user == authenticated user and token event == requested `event_id`).
- `demo/src/gate/gate.routes.ts`: `POST /api/v1/queue/:eventId/token` checks sale window, consumes a bucket slot sized by tier capacity, returns a 10-minute admission token.
- `demo/src/index.ts`: mount auth/queue/holds rate limits and `requireAdmission` on `POST /api/v1/holds` before `engine.router`; rates configurable via `RATE_LIMIT_*_PER_MIN` (`0` disables for load tests).
- `demo/src/smoke.ts`: assert 403 without token, fetch token, send `x-admission-token`.
- `demo/tests/admission.test.ts`: token round-trip, tamper and expiry checks.
- Verify: `npm test && npm run smoke`.

### Step 7 — Reconciliation, sweeper, health and metrics (`2caa831`)
- Add `get()` to `RedisMirror` and `redisMirror`.
- `demo/src/jobs/maintenance.ts`: `reconcileMirror()` (sets Redis mirror from Postgres authoritative capacity), `sweepExpiredHolds()` (calls `engine.expireHold` for stale `HELD` rows).
- `demo/src/jobs/maintenance.worker.ts`: 60s reconcile + 5s sweep loops with graceful shutdown.
- `demo/src/observability/health.ts`: `/health/live`, `/health/ready` (Postgres `SELECT 1` + Redis `PING`).
- `demo/src/observability/metrics.ts`: `/metrics` Prometheus counter output; request-count middleware on the app.
- `package.json`: `dev:maintenance` script.
- Verify: `npm run smoke`, `curl localhost:4000/health/ready`, `curl localhost:4000/metrics`.

### Step 8 — Contention and load testing (`147c232`)
- `demo/src/load/resetEvent.ts`: creates a fresh published event + tier with chosen capacity and seeds Redis.
- `tests/load/hold_contention.js`: k6 200-VU contention script using real login + admission token + unique `Idempotency-Key` per request; asserts no 5xx and `remaining_capacity >= 0`.
- Verify:
  ```bash
  npm run dev & npm run dev:worker & npm run dev:maintenance &
  EVENT=$(npx tsx demo/src/load/resetEvent.ts 100)
  # set EVENT_ID, TIER_ID, CAPACITY from JSON; RATE_LIMIT_HOLDS_PER_MIN=0 on API
  k6 run tests/load/hold_contention.js
  ```

### Step 9 — Production packaging and CI (`9f753f0`)
- `Dockerfile` (multi-stage `node:22-slim` + `openssl`/`ca-certificates` for Prisma engine, `npm ci`, `prisma generate`, `npm run build`, runtime CMD `node demo/dist/index.js`).
- `.dockerignore`, `docker-compose.prod.yml` (postgres, redis, migrate one-shot, api, worker, maintenance; healthchecks and `env_file: .env.production`).
- `.github/workflows/ci.yml` (Postgres + Redis service containers, `npm ci`, `prisma generate`, `typecheck`, `test`, `build`, `db:migrate`, start services + `smoke`).
- `.env.example`: all secrets, provider switch, rate limit knobs.
- Verify: `docker build -t aeterticket:local .`, run container with env pointing at Postgres/Redis, `curl /health/ready`, `docker compose -f docker-compose.prod.yml config`.

### Step 10 — Documentation set (`de7c6d2`, `d1f66dd`, this file)
- `docs/BUILD_GUIDE.md`: learn-by-building guide with full code for Steps 4–9.
- `docs/IMPLEMENTATION_GUIDE.md`: exact `file:line` map of every implemented invariant.
- `docs/PROJECT_BLUEPRINT.md`: this ordered master plan.
- Update `README.md` with links to all docs.

### Step 11 — Final product docs sync (current)
- Bring `IMPLEMENTATION_GUIDE.md`, `ARCHITECTURE.md` and `BUILD_GUIDE.md` in line with the implemented code (no stale "not yet implemented" notes).

---

## 5. Final repository structure

```text
atherticketEngine/
├── README.md
├── docs/
│   ├── PROJECT_BLUEPRINT.md          # this document: ordered master plan
│   ├── BUILD_GUIDE.md                # step-by-step code listings to build it yourself
│   ├── IMPLEMENTATION_GUIDE.md       # where/how every invariant is implemented
│   └── ARCHITECTURE.md               # flows, diagrams, failure matrix
├── engine/
│   ├── src/{index,types,pure,core,http}.ts
│   └── tests/unit/engine.test.ts
├── demo/
│   ├── src/
│   │   ├── adapters.ts               # host implementation of all EngineDeps seams
│   │   ├── index.ts                  # Express app + host middleware + wiring
│   │   ├── worker.ts                 # BullMQ hold-expiry consumer
│   │   ├── smoke.ts                  # end-to-end verification
│   │   ├── auth/{password,tokens,auth.routes}.ts
│   │   ├── payments/stripe.ts
│   │   ├── gate/{lua,admission,gate.routes}.ts
│   │   ├── jobs/{maintenance,maintenance.worker}.ts
│   │   ├── observability/{health,metrics}.ts
│   │   └── load/resetEvent.ts
│   └── tests/{payments,admission}.test.ts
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
├── docker-compose.yml
├── docker-compose.prod.yml
└── .env.example
```

---

## 6. API surface

| Method & path | Auth | Idempotency | Purpose |
|---|---|---|---|
| `POST /api/v1/auth/register`, `/login`, `/refresh`, `/logout` | — | — | User accounts and rotating sessions |
| `POST /api/v1/queue/:eventId/token` | Bearer | — | Waiting-room admission token (rate-limited + token bucket) |
| `GET /api/v1/events/:id` | — | — | Published event and tier capacity |
| `POST /api/v1/holds` | Bearer + admission token | Yes | Atomic seat hold with TTL |
| `POST /api/v1/checkout` | Bearer | Yes | HELD → PAYMENT_PENDING + create PaymentIntent |
| `POST /api/v1/webhooks/payment` | Provider signature (Stripe or HMAC) | Dedup by `external_event_id` | Confirm/cancel payment, post ledger journal, restore seats on failure |
| `POST /api/v1/refunds` | Bearer (owner or admin) | Yes | CONFIRMED → REFUNDED + reversal journal |
| `GET /api/v1/admin/ledger/audit` | Admin Bearer | — | Verify all journals balanced |
| `GET /health/live`, `/health/ready`, `/metrics` | — | — | Liveness, readiness, Prometheus counters |

---

## 7. Deployment runbook

1. Provision Postgres 16 + Redis 7 (managed or `docker-compose.prod.yml`), TLS/private network.
2. Create `.env.production` from `.env.example` with strong random `JWT_SECRET`, `HMAC_SECRET`, `ADMISSION_SECRET`, real `STRIPE_SECRET_KEY` + `STRIPE_WEBHOOK_SECRET`, `NODE_ENV=production`, `PAYMENT_PROVIDER=stripe`. Never commit it.
3. `NODE_ENV=production npm run db:migrate` (runs `prisma migrate deploy`).
4. Point Stripe webhook endpoint at `https://<host>/api/v1/webhooks/payment` subscribing to `payment_intent.succeeded` and `payment_intent.payment_failed`; set webhook secret in `.env.production`.
5. `docker compose -f docker-compose.prod.yml up -d --build` — starts `api`, `worker`, `maintenance` with healthchecks.
6. Verify `curl https://<host>/health/ready` returns `{"status":"ready"}` and `/metrics` serves counters.
7. Seed an `ADMIN` user (register then promote `role = 'ADMIN'` in `users`), create a `PUBLISHED` event with `fee_bps`, and seed `ticket_tiers.available_capacity` / Redis mirror.
8. Run `k6` contention test against staging before launch; monitor `/metrics`, reconciler `corrected`, and expired-hold backlog.
9. Schedule daily `pg_dump` backups and test restore; configure alerts on `/health/ready`, 5xx rate, audit imbalance.

---

## 8. Verification checklist (run after every step)

```bash
npm run typecheck   # TypeScript across engine + demo
npm test            # 6 engine unit tests + 3 demo unit tests
npm run build       # compiled engine + demo
npm run smoke       # full end-to-end flow + idempotency + ledger balance + admission
curl localhost:4000/health/ready
curl localhost:4000/metrics
```

**Golden rule:** all invariants live in `engine/src`; never put company-specific auth, payments, env vars or connections there. Adapt a new company by writing a new host implementing `EngineDeps`.
