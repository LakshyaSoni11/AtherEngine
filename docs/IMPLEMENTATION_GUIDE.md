# Implementation Guide — Where and How Everything Is Implemented

This is a **code-to-concept map** of what is already built in this repository. For a step-by-step guide to *building the remaining production features yourself*, see [BUILD_GUIDE.md](BUILD_GUIDE.md); for flow diagrams and failure analysis, see [ARCHITECTURE.md](ARCHITECTURE.md).

Every section below answers three questions: **where** the code lives (`file:line`), **how** it works (the actual mechanism), and **why** it is written that way (the invariant it protects).

---

## Table of contents

1. [Map at a glance](#1-map-at-a-glance)
2. [Architecture and dependency injection](#2-architecture-and-dependency-injection)
3. [Atomicity and oversell prevention](#3-atomicity-and-oversell-prevention)
4. [Idempotency (four layers)](#4-idempotency-four-layers)
5. [Reservation state machine and optimistic concurrency](#5-reservation-state-machine-and-optimistic-concurrency)
6. [Money, fees and double-entry ledger](#6-money-fees-and-double-entry-ledger)
7. [Webhook verification and payment finality](#7-webhook-verification-and-payment-finality)
8. [Hold expiry and capacity release](#8-hold-expiry-and-capacity-release)
9. [Validation and error handling](#9-validation-and-error-handling)
10. [Security boundaries](#10-security-boundaries)
11. [Tests and verification](#11-tests-and-verification)
12. [Deliberate gaps (what is NOT implemented yet)](#12-deliberate-gaps-what-is-not-implemented-yet)

---

## 1. Map at a glance

| Key property | Primary location | Mechanism |
|---|---|---|
| Injectable engine / no hidden I/O | `engine/src/index.ts:5`, `engine/src/types.ts:34` | `createAetherEngine(deps)` receives all 6 external capabilities |
| Atomic seat allocation | `engine/src/pure.ts:18`, `engine/src/core.ts:160`, `engine/src/core.ts:125` | Redis Lua `DECRBY` fast path + Postgres conditional `updateMany` + `CHECK` constraints |
| Oversell impossible even if Redis fails | `engine/src/core.ts:135`, `prisma/migrations/.../migration.sql:28` | `where: { availableCapacity: { gte: quantity } }` + `CHECK (available_capacity >= 0)` |
| Redis↔DB compensation | `engine/src/core.ts:192`, `engine/src/core.ts:203` | `incrby` rollback on DB failure, `set` mirror sync on fallback |
| Request idempotency | `engine/src/http.ts:109`, `engine/src/pure.ts:137` | Unique `(user_id, key)` + canonical `sha256` body hash + response replay |
| Webhook deduplication | `engine/src/core.ts:282`, `engine/src/core.ts:371` | `webhook_events.external_event_id` unique + `P2002` catch |
| Deterministic payment intent | `demo/src/adapters.ts:53` | `pi_${reservation.id}` |
| Delayed-job deduplication | `demo/src/adapters.ts:84` | BullMQ `jobId: hold-expire-${reservationId}` |
| Legal state transitions | `engine/src/pure.ts:45`, `engine/src/pure.ts:61` | `RESERVATION_TRANSITIONS` + `assertTransition` |
| Optimistic concurrency | `engine/src/core.ts:245`, `engine/src/core.ts:353`, `engine/src/core.ts:401`, `engine/src/core.ts:483` | `updateMany` with expected `status` guard + `version` increment |
| Immutable money math | `engine/src/pure.ts:81`, `engine/src/pure.ts:96`, `engine/src/pure.ts:111` | Integer minor units, `floor(total * bps / 10000)` |
| Double-entry balance | `engine/src/pure.ts:126`, `engine/src/core.ts:417` | `isBalanced` + `/admin/ledger/audit` |
| Webhook authenticity | `engine/src/http.ts:172`, `engine/src/pure.ts:151`, `demo/src/adapters.ts:44` | Raw body before `express.json()`, HMAC-SHA256 + `timingSafeEqual` |
| Webhook amount/intent verification | `engine/src/core.ts:333`, `engine/src/core.ts:340` | Exact `quantity * unitPriceMinor` + `createPaymentIntent` comparison |
| Hold TTL expiry | `demo/src/worker.ts:8`, `engine/src/core.ts:468` | BullMQ delayed job → `expireHold` → reschedule/expire + mirror sync |
| Input validation | `engine/src/pure.ts:166`, `engine/src/http.ts:194` | Zod schemas, 422 on `ZodError` |
| Auth injection & role checks | `demo/src/adapters.ts:28`, `engine/src/http.ts:92`, `engine/src/http.ts:97` | `identifyUser` seam + `req.user` + `requireAdmin` |

---

## 2. Architecture and dependency injection

### Where
- `engine/src/index.ts:5` — `createAetherEngine`
- `engine/src/types.ts:34` — `EngineDeps`
- `engine/src/core.ts:27` — `createCore`
- `engine/src/http.ts:89` — `createHttp`
- `demo/src/index.ts:18` — host instantiation
- `demo/src/adapters.ts` — host implementations of every seam

### How
`createAetherEngine` takes one argument, `EngineDeps`, and returns `{ getEvent, createHold, startCheckout, processPaymentWebhook, refundReservation, auditLedger, expireHold, router, webhookRouter, errorHandler, notFoundHandler }`:

```ts
// engine/src/index.ts
export function createAetherEngine(deps: EngineDeps) {
  const core = createCore(deps);
  const http = createHttp(core, deps);
  return { ...core, ...http };
}
```

The six required seams in `engine/src/types.ts:34`:

| Seam | Host implementation | Purpose |
|---|---|---|
| `db: PrismaClient` | `demo/src/index.ts` (imported `db`) | Durable source of truth; created **by the host**, never by the engine |
| `redis: RedisMirror` | `demo/src/adapters.ts:70` | Minimal 3-method interface (`eval`, `set`, `incrby`) for the atomic fast path |
| `enqueueHoldExpiry` | `demo/src/adapters.ts:84` | BullMQ delayed job for TTL expiry |
| `identifyUser` | `demo/src/adapters.ts:28` | Host's JWT → `{ userId, role }` |
| `verifyWebhook` | `demo/src/adapters.ts:44` | Host's signature verification → provider string |
| `createPaymentIntent` | `demo/src/adapters.ts:53` | Host's PSP call → deterministic intent info |

Optional: `feePolicy` (`demo/src/adapters.ts:59`, default `DEFAULT_FEE_BPS = 1000` in `engine/src/pure.ts:14`), `currency`, `maxHoldQuantity`.

`RedisMirror` (`engine/src/types.ts:6`) is deliberately tiny. The ioredis `eval` overload does not structurally match `(script, numKeys, key, quantity) => Promise<number>`, so the host wraps it at `demo/src/adapters.ts:70`:

```ts
export const redisMirror: RedisMirror = {
  eval: (script, numKeys, key, quantity) =>
    redis.eval(script, numKeys, key, quantity) as Promise<number>,
  set: (key, value, mode) => (mode ? redis.set(key, value, mode) : redis.set(key, value)),
  incrby: (key, increment) => redis.incrby(key, increment),
};
```

Redis client settings at `demo/src/adapters.ts:61` matter for correctness under failure: `maxRetriesPerRequest: 1`, `enableOfflineQueue: false`, `connectTimeout: 2000`, `commandTimeout: 2000`. This guarantees a Redis outage fails **fast** so control falls through to Postgres rather than hanging requests.

### Why
A company integrating this engine supplies its own DB connection, Redis, auth system, PSP and fee policy. The engine itself creates no connections, reads no `process.env`, and imports no company-specific SDK. Everything company-specific is a function on `EngineDeps`. The host is free to swap JWT for sessions, Stripe for Razorpay, or BullMQ for SQS without touching `engine/`.

---

## 3. Atomicity and oversell prevention

This is the core invariant: **for any tier, no more than `total_capacity` tickets may be held or sold simultaneously, even under 100,000 concurrent requests.**

It is enforced in **two independent layers**, plus a **database CHECK constraint** as the final backstop.

### Layer 1 — Redis Lua atomic fast path

**Where:** `engine/src/pure.ts:18` (`HOLD_TICKETS_LUA`), called at `engine/src/core.ts:165`, key built by `tierKey` at `engine/src/pure.ts:35`.

```lua
local available = tonumber(redis.call('GET', KEYS[1]))
if available == nil then
  return -1
end
local quantity = tonumber(ARGV[1])
if available < quantity then
  return -2
end
local remaining = redis.call('DECRBY', KEYS[1], quantity)
if remaining < 0 then
  redis.call('INCRBY', KEYS[1], quantity)
  return -2
end
return remaining
```

**Why Lua:** Redis executes a Lua script **atomically** — no other command interleaves between `GET`, the `available < quantity` check, and `DECRBY`. That eliminates the classic read-modify-write race. Return codes: `-1` = key missing (mirror not seeded), `-2` = sold out, `>= 0` = new remaining capacity.

**Seeding on -1** (`engine/src/core.ts:167`): if the mirror key does not exist, read `availableCapacity` from Postgres and seed it with `SET ... NX` (only if still absent), then retry the Lua script once.

**Short-circuit** (`engine/src/core.ts:176`): if Lua returns `-2`, throw `409 Not enough tickets available` immediately — no Postgres transaction is opened. This is what lets the system absorb flash-sale bursts at Redis speed (~sub-millisecond) instead of exhausting DB connections.

### Layer 2 — Postgres conditional update in a transaction

**Where:** `engine/src/core.ts:125` (`persistHold`), called at `engine/src/core.ts:185`.

```ts
return db.$transaction(async (tx) => {
  const debited = await tx.ticketTier.updateMany({
    where: { id: params.tierId, availableCapacity: { gte: params.quantity } },
    data: { availableCapacity: { decrement: params.quantity }, version: { increment: 1 } },
  });
  if (debited.count === 0) throw new AppError(409, 'Not enough tickets available');

  const reservation = await tx.reservation.create({ /* status: 'HELD', expiresAt */ });
  const tierAfter = await tx.ticketTier.findUniqueOrThrow({ /* availableCapacity */ });
  return { reservation, remainingCapacity: tierAfter.availableCapacity };
});
```

**Why `updateMany` with a `where` predicate instead of `update`:** the `availableCapacity >= quantity` condition is evaluated by Postgres under the row lock. Concurrent transactions cannot both pass it — one blocks, re-reads the committed row, and gets `count === 0`. That is the authoritative oversell guard, independent of Redis. The `version` increment supports optimistic concurrency diagnostics. Both the capacity decrement and the reservation insert commit or roll back together.

### Layer 3 — Database CHECK constraints (final backstop)

**Where:** `prisma/migrations/20240101000000_init/migration.sql:28`:

```sql
CONSTRAINT "ticket_tiers_available_non_negative" CHECK ("available_capacity" >= 0),
CONSTRAINT "ticket_tiers_available_le_total" CHECK ("available_capacity" <= "total_capacity"),
```

Even a bug in application code cannot drive capacity negative or above total.

### Compensation and mirror sync

**Where:** `engine/src/core.ts:162`, `engine/src/core.ts:192`, `engine/src/core.ts:203`.

- `redisDecremented` records whether the Lua path actually decremented Redis.
- If `persistHold` throws (DB error, sold out in DB), `redis.incrby(...)` restores the Redis count (`core.ts:195`). If compensation itself fails, it logs and lets the DB remain source of truth — the maintenance reconciler (`demo/src/jobs/maintenance.ts`) repairs the mirror.
- If the Redis path was skipped (`redisDecremented === false`, e.g. Redis down or `-1` seeding failed), after a successful DB commit the mirror is set to `persisted.remainingCapacity` (`core.ts:205`).
- `expireHold` (`core.ts:514`) and `payment.failed` (`core.ts:379`) also sync the mirror after restoring capacity in Postgres.

**Important nuance:** Redis is an *accelerator*, not the authority. Every successful Redis decrement is always followed by a DB transaction; every capacity change in the DB is echoed back to Redis. If Redis and DB ever disagree, the DB wins.

**Verified by:** `npm run smoke` (creates a hold, checks `balance_minor: 0`) and `npm test` (`engine/tests/unit/engine.test.ts:67` asserts the Lua script shape). A real 200-VU oversell test is implemented in `tests/load/hold_contention.js`.

---

## 4. Idempotency (four layers)

Retries, network timeouts and webhook replays must never create duplicate reservations, double charges, or double ledger entries. This is handled at four distinct levels.

### 4.1 Request-level idempotency middleware

**Where:** `engine/src/http.ts:109` (`idempotency`), applied to `POST /holds` (`http.ts:206`), `POST /checkout` (`http.ts:220`), `POST /refunds` (`http.ts:234`).

```ts
const key = req.header('idempotency-key');
if (!key) throw new AppError(400, 'Idempotency-Key header is required');
if (!UUID_V4.test(key)) throw new AppError(400, 'Idempotency-Key must be a UUID v4');

const endpoint = `${req.method} ${req.baseUrl}${req.path === '/' ? '' : req.path}`;
const requestHash = hashRequest(req.body);
```

**Canonical body hashing** — `engine/src/pure.ts:137` (`stableStringify`) and `engine/src/pure.ts:147` (`hashRequest`): keys are sorted recursively before SHA-256 so `{a:1,b:2}` and `{b:2,a:1}` hash identically. The hash is stored in `idempotency_keys.request_hash CHAR(64)`.

**Unique constraint** — `prisma/schema.prisma:104` and `migration.sql:97`: `@@unique([userId, key])`. The key is scoped per user, so one user cannot collide with another.

**How replay/in-flight works** (`engine/src/http.ts:120`):
1. `INSERT` a row with `{ key, userId, endpoint, requestHash }`, `responseStatus: null`.
2. If insert succeeds, wrap `res.json` (`http.ts:142`) so that when the handler finishes, the status + body are persisted into the same row. **5xx responses delete the row** (`http.ts:154`) so the client can safely retry.
3. If insert throws `P2002` (unique conflict), load the existing row:
   - Different `endpoint` or `requestHash` → `409 Idempotency-Key was already used with a different request`.
   - Has `responseStatus` → **replay the saved status and JSON body** (`http.ts:134`) without re-running the handler.
   - `responseStatus === null` → `409 A request with this Idempotency-Key is still in progress`.

**Why it is safe under concurrency:** the database unique index is the lock. Two simultaneous requests with the same key cannot both insert; the loser reads the winner's row. There is no in-process Map that would break across multiple API instances.

### 4.2 Webhook deduplication

**Where:** `engine/src/core.ts:282`, `engine/src/core.ts:287`, `engine/src/core.ts:371`.

Inside the same `$transaction` as the state change:
```ts
const seen = await tx.webhookEvent.findUnique({
  where: { externalEventId: payload.external_event_id },
});
if (seen) return { received: true, duplicate: true };
await tx.webhookEvent.create({ /* externalEventId unique */ });
```
`webhook_events.external_event_id` has a `UNIQUE` index (`migration.sql:98`). If two identical webhooks arrive concurrently, the second transaction hits `PrismaClientKnownRequestError` code `P2002`, caught at `core.ts:371`, and returns `{ received: true, duplicate: true }`. Because the dedup insert and the ledger write share one transaction, a failed settlement rolls back the dedup marker too.

### 4.3 Deterministic payment intent

**Where:** `demo/src/payments/stripe.ts` (`stripeCreatePaymentIntent`) and `demo/src/adapters.ts` (`createPaymentIntent` dispatch).

- **Stripe mode** (default in `NODE_ENV=production`): calls `stripe.paymentIntents.create` with `idempotencyKey: checkout-${reservation.id}` — a retry of checkout after a network timeout reuses the same PaymentIntent instead of double-charging. `startCheckout` (`core.ts:256`) and webhook intent verification (`core.ts:341`) agree on the persisted `payment_intent_id`.
- **Mock mode** (dev/smoke/CI/load only; forbidden in production): derives `pi_${reservation.id}` deterministically so the same retry safety can be tested without Stripe credentials.

### 4.4 Delayed-job deduplication

**Where:** `demo/src/adapters.ts:89`:
```ts
jobId: `hold-expire-${reservationId}${suffix ? `-${suffix}` : ''}`
```
BullMQ refuses duplicate `jobId`s, so duplicate expiry enqueues (e.g. duplicate checkout or worker restart) cannot schedule two expiry jobs for the same hold/expiry timestamp. `expireHold` itself is additionally idempotent: `core.ts:473` returns `{ kind: 'noop' }` if the reservation is no longer `HELD`.

---

## 5. Reservation state machine and optimistic concurrency

### Where
`engine/src/pure.ts:45` (`RESERVATION_TRANSITIONS`), `engine/src/pure.ts:57` (`canTransition`), `engine/src/pure.ts:61` (`assertTransition`).

```ts
export const RESERVATION_TRANSITIONS = {
  HELD: ['PAYMENT_PENDING', 'EXPIRED', 'CANCELLED'],
  PAYMENT_PENDING: ['CONFIRMED', 'CANCELLED'],
  CONFIRMED: ['REFUNDED'],
  EXPIRED: [],
  REFUNDED: [],
  CANCELLED: [],
};
```

**Why:** illegal jumps (`HELD → CONFIRMED` skipping payment, `EXPIRED → CONFIRMED`, reviving terminal states) are rejected with `409 Invalid reservation transition`. The table lives in `pure.ts` (no I/O) so it is trivially unit-testable (`engine/tests/unit/engine.test.ts:14`).

### Compare-and-swap guards at every mutation

Every state change uses `updateMany` with the expected current `status` in the `where` clause and checks `count !== 0`, plus `version: { increment: 1 }`:

| Operation | Location | Guard |
|---|---|---|
| `startCheckout` | `engine/src/core.ts:245` | `status: 'HELD', expiresAt: { gt: new Date() }` → `PAYMENT_PENDING` |
| `payment.succeeded` | `engine/src/core.ts:353` | `status: 'PAYMENT_PENDING'` → `CONFIRMED` |
| `payment.failed` | `engine/src/core.ts:301` | `status: 'PAYMENT_PENDING'` → `CANCELLED` |
| `refundReservation` | `engine/src/core.ts:401` | `status: 'CONFIRMED'` → `REFUNDED` |
| `expireHold` | `engine/src/core.ts:483` | `status: 'HELD', expiresAt: { lte: now }` → `EXPIRED` |

**Why:** this prevents lost updates and double settlement. For example, if a hold expires at the same instant a webhook arrives, only one `updateMany` can match `PAYMENT_PENDING`; the loser gets `count === 0` and throws `409` or is ignored (`core.ts:305`, `core.ts:357`), never confirming an expired hold.

The `expiresAt` guard in `startCheckout` (`core.ts:243`, `core.ts:246`) also returns `410 Hold has expired` rather than letting a user start checkout on a dead hold.

---

## 6. Money, fees and double-entry ledger

### Where
`engine/src/pure.ts:81`–`135`, `engine/src/core.ts:30`–`87`, `engine/src/core.ts:417`–`466`, `prisma/schema.prisma:108`–`132`.

### Integer minor units
All amounts are integer minor units (`price_minor`, `unit_price_minor`, `amount_minor`). No floating point money arithmetic anywhere. `splitCaptureAmount` (`pure.ts:81`) validates `Number.isInteger(totalMinor) && totalMinor > 0` and `feeBps` in `[0, 9999]`, then computes:

```ts
const feeMinor = Math.floor((totalMinor * feeBps) / 10_000);
return { feeMinor, organizerMinor: totalMinor - feeMinor };
```
`feeMinor < totalMinor` is enforced so the organizer always receives a positive amount. Default `feeBps = 1000` (10%) comes from `DEFAULT_FEE_BPS` at `pure.ts:14`; the host can override via `feePolicy` (`demo/src/adapters.ts:59`, `engine/src/core.ts:34`).

### Double-entry journals
**Where:** `captureLines` (`pure.ts:96`), `refundLines` (`pure.ts:111`), `isBalanced` (`pure.ts:126`).

A CAPTURE of 1500 minor with 10% fee produces:
| Account | Direction | Amount |
|---|---|---|
| `BUYER_CLEARING` | DEBIT | 1500 |
| `ORGANIZER_PAYABLE` | CREDIT | 1350 |
| `PLATFORM_REVENUE` | CREDIT | 150 |

Debits (1500) === credits (1500). A REFUND reverses every line's direction with the same amounts. `isBalanced` also rejects non-positive entries, and `migration.sql:80` enforces `CHECK (amount_minor > 0)` in the DB.

`postCapture` (`core.ts:49`) and `postRefund` (`core.ts:69`) create a `LedgerJournal` with nested `entries` **inside the same `$transaction`** as the reservation status change (`core.ts:361`, `core.ts:407`). Money and state can never diverge.

**Fee snapshot:** `feeBpsFor` (`core.ts:30`) calls `deps.feePolicy(ctx)` at settlement time; in the demo this is an async read of `events.fee_bps` (`demo/src/adapters.ts`). The basis points are snapshotted on the event row at creation (`migration 20240202000000_event_fee_bps`, `CHECK` 0–9999), so a later fee change cannot retroactively alter historical captures or refunds.

### Audit endpoint
**Where:** `engine/src/core.ts:417` (`auditLedger`), `engine/src/http.ts:243` (`GET /admin/ledger/audit`, admin-only).

Recomputes debits and credits across every journal, checks ≥2 entries per journal, positive amounts, per-journal balance and global balance, and responds `500` with `issues` if unbalanced. `npm run smoke` calls this and reports `balance_minor: 0`.

---

## 7. Webhook verification and payment finality

### Where
`engine/src/http.ts:172`–`191`, `engine/src/pure.ts:151`–`164`, `engine/src/pure.ts:179`, `demo/src/adapters.ts:44`, `engine/src/core.ts:273`–`385`.

### Raw-body ordering (critical detail)
`demo/src/index.ts` mounts `engine.webhookRouter` **before** `express.json()`. `webhookRouter` uses `express.raw({ type: 'application/json', limit: '1mb' })` at `http.ts:173`, so `req.body` is the exact `Buffer` of bytes received. Signature verification runs on those exact bytes — parsing and re-serializing JSON would change whitespace/key order and invalidate the signature. After `await deps.verifyWebhook(req)`, the handler re-reads `req.body` so a provider verifier may consume or normalize the buffer before JSON parsing.

```ts
// engine/src/http.ts:177
const provider = await deps.verifyWebhook(req);
const raw = req.body;
if (!Buffer.isBuffer(raw)) throw new AppError(400, 'Raw JSON body required');
let parsed: unknown;
try { parsed = JSON.parse(raw.toString('utf8')); } catch { /* 400 */ }
const payload = paymentWebhookSchema.parse(parsed);
if (provider === null) return res.status(200).json({ received: true, ignored: true });
```

### Signature verification and normalization
**Where:** `engine/src/pure.ts:151` (`signHmacSha256`), `engine/src/pure.ts:155` (`verifyHmacSha256`), `demo/src/payments/stripe.ts` (`stripeVerifyWebhook`, `normalizeStripeEvent`), `demo/src/adapters.ts` (`verifyWebhook` dispatch).

- **Mock mode** (dev/smoke/CI/load): `verifyHmacSha256` validates `/^[0-9a-f]{64}$/i` before decoding, then uses Node's `crypto.timingSafeEqual` to prevent timing side-channel leaks; reads `x-webhook-signature` + `x-webhook-provider` and returns the provider string.
- **Stripe mode** (default in production): `stripe.webhooks.constructEvent(raw, sig, STRIPE_WEBHOOK_SECRET)` verifies Stripe's `Stripe-Signature` header; `normalizeStripeEvent` maps `payment_intent.succeeded` / `payment_intent.payment_failed` into `paymentWebhookSchema` using the reservation ID from `metadata`, or returns `null` for unrelated events, which `http.ts` acknowledges with `200 { received: true, ignored: true }`.

### Payload validation
`paymentWebhookSchema` (`pure.ts:179`) requires `external_event_id`, `type: 'payment.succeeded' | 'payment.failed'`, `reservation_id` (UUID), `amount_minor` (positive int), optional `payment_intent_id`.

### Settlement inside one transaction
**Where:** `engine/src/core.ts:280`–`369`.

For `payment.succeeded`:
1. Dedup check + insert `webhookEvent` (`core.ts:282`, `core.ts:287`).
2. Load reservation; reject if missing (`core.ts:298`).
3. Ignore if already `CONFIRMED`/`REFUNDED`; throw `409` if not `PAYMENT_PENDING` (`core.ts:323`–`331`).
4. **Exact amount check:** `payload.amount_minor === reservation.quantity * reservation.unitPriceMinor` (`core.ts:333`) — rejects underpayment/overpayment.
5. **Payment intent check:** recomputes `deps.createPaymentIntent` and compares `payment_intent_id` (`core.ts:340`) — prevents a webhook for another reservation from settling this one.
6. CAS transition to `CONFIRMED` (`core.ts:353`).
7. `postCapture` writes the balanced ledger journal (`core.ts:361`).

For `payment.failed` (`core.ts:300`): CAS `PAYMENT_PENDING → CANCELLED`, then `increment` tier `availableCapacity` by `reservation.quantity`, and echo the new value to Redis (`core.ts:377`).

---

## 8. Hold expiry and capacity release

### Where
`demo/src/adapters.ts:80`–`99`, `demo/src/worker.ts`, `engine/src/core.ts:132` (sets `expires_at`), `engine/src/core.ts:468`–`519`.

### Enqueue
`createHold` computes `expiresAt = now + holdTtlSeconds * 1000` (`core.ts:132`), persists it on the reservation, and calls `deps.enqueueHoldExpiry(reservation.id, tier.event.holdTtlSeconds)` at `core.ts:212`. The host adapter adds a BullMQ delayed job with `delay: ttlSeconds * 1000 + 100` (100ms safety margin) and deterministic `jobId` (`adapters.ts:93`).

`demo/src/worker.ts:8` starts a BullMQ `Worker` with `concurrency: 5` that calls `engine.expireHold(job.data.reservationId)`.

### Three outcomes in `expireHold` (`core.ts:468`)

1. **Not `HELD` or missing** → `{ kind: 'noop' }`; do nothing (idempotent).
2. **Too early** (`expiresAt > now`, e.g. worker woke early due to clock skew) → `{ kind: 'reschedule' }`, re-enqueues with `delayMs = expiresAt - now + 100` and suffix `String(expiresAtMs)` (`core.ts:503`).
3. **Expired** → `updateMany` guard `status: 'HELD', expiresAt: { lte: now }` sets `EXPIRED`, then `ticketTier.availableCapacity` is incremented by `reservation.quantity` inside the same transaction (`core.ts:483`–`495`), then Redis mirror is synced (`core.ts:514`).

**Why the guard covers early/late/duplicate jobs:** the DB row's `expires_at` and `status` are the authority, not the queue's timer. A lost job is a reliability gap (addressed by the sweeper in `docs/BUILD_GUIDE.md` Phase D), never an oversell or capacity leak.

`demo/src/smoke.ts` verifies this end-to-end by creating a short-TTL hold, waiting for expiry, and checking `EXPIRED` status and restored `available_capacity`.

---

## 9. Validation and error handling

### Where
`engine/src/pure.ts:166`–`185`, `engine/src/http.ts:26`, `engine/src/http.ts:38`, `engine/src/http.ts:194`.

### Validation schemas (Zod)
| Schema | Location | Rules |
|---|---|---|
| `uuidSchema`, `idParamSchema` | `pure.ts:166` | UUID path/ID validation |
| `holdBodySchema(maxQuantity)` | `pure.ts:168` | `event_id`, `tier_id` UUID; `quantity` int in `[1, maxHoldQuantity]` (default 10, `pure.ts:16`) |
| `checkoutBodySchema` | `pure.ts:174` | `reservation_id`, `hold_token` UUID |
| `refundBodySchema` | `pure.ts:178` | `reservation_id` UUID |
| `paymentWebhookSchema` | `pure.ts:179` | Webhook payload shape |

`asyncRoute` (`http.ts:26`) wraps every async handler so rejected promises go to Express's error pipeline via `.catch(next)` — and crucially passes `next` through so middleware chaining works.

### Centralized `errorHandler` (`http.ts:38`)
Maps:
- `AppError` → its `statusCode` (`pure.ts:4`)
- `ZodError` → `422` with field-level `details`
- JSON `SyntaxError` → `400 Invalid JSON body`
- Prisma `P2002` → `409`, `P2025` → `404`, `P2023` → `400`
- Anything else → logs `[engine][error]` and returns `500 Internal server error`

If headers were already sent, it delegates to `next(err)` instead of writing a second response.

---

## 10. Security boundaries

| Concern | Location | Implementation |
|---|---|---|
| Auth is a host seam | `engine/src/types.ts:39`, `demo/src/adapters.ts` | `identifyUser` verifies `Authorization: Bearer <access jwt>` (issuer/audience/expiry), checks `sub` is UUID, derives `role` |
| Accounts & sessions | `demo/src/auth/*` | `scrypt` + `timingSafeEqual` passwords; short-lived access JWT; single-use rotating refresh JWT backed by `sessions` (revoked on logout/rotation) |
| Route auth | `engine/src/http.ts:92` | `requireAuth` populates `req.user` before idempotency and handlers |
| Admin authorization | `engine/src/http.ts:97`, `engine/src/http.ts:243` | `requireAdmin` → 403 unless `role === 'admin'` on `/admin/ledger/audit` |
| Ownership checks | `engine/src/core.ts:239`, `engine/src/core.ts:391` | Checkout requires `reservation.userId === userId`; refund requires admin or owner |
| Hold token binding | `engine/src/core.ts:231` | `reservationId !== holdToken` → 400 |
| Admission binding | `demo/src/gate/admission.ts` | HMAC admission token bound to `(sub = userId, eventId, exp)`; `requireAdmission` rejects mismatched user/event, expired or tampered tokens; `POST /api/v1/queue/:eventId/token` requires Bearer auth |
| Rate limiting | `demo/src/gate/admission.ts`, `demo/src/index.ts` | Redis token bucket + fixed-window limits on auth, queue and holds (`RATE_LIMIT_*_PER_MIN`; `0` disables for load tests) |
| Webhook authenticity | `demo/src/adapters.ts`, `demo/src/payments/stripe.ts`, `engine/src/pure.ts:155` | Stripe `constructEvent` in production; HMAC-SHA256 over raw bytes with `timingSafeEqual` in mock mode |
| Secrets | `demo/src/adapters.ts` | Fails fast at startup if `DATABASE_URL`, `REDIS_URL`, `JWT_SECRET`, `HMAC_SECRET`, `ADMISSION_SECRET` are missing; requires Stripe keys in stripe mode; forbids mock in production; `.env`/`.env.*` gitignored |

The dev token route was removed. Real accounts and sessions live in `demo/src/auth`.

---

## 11. Tests and verification

| Check | Command | Location / what it proves |
|---|---|---|
| Unit tests | `npm test` | 6 engine tests (`engine/tests/unit/engine.test.ts`) + 3 demo tests (`demo/tests/payments.test.ts`, `demo/tests/admission.test.ts`) |
| Typecheck + build | `npm run typecheck && npm run build` | `tsc --noEmit` across both workspaces; compiled `engine` + `demo` |
| End-to-end smoke | `npm run smoke` | `demo/src/smoke.ts`: real buyer register + admin login, admission gate, holds, idempotent replay, checkout, signed webhook, `balance_minor: 0`, short-TTL hold expiry and capacity restoration |
| Contention / oversell | `k6 run tests/load/hold_contention.js` | 200 VUs issuing holds with unique idempotency keys; asserts no 5xx and `remaining_capacity >= 0`; seed via `npx tsx demo/src/load/resetEvent.ts <capacity>` |
| Production image + stack | `docker build -t aeterticket:local .`, `docker compose -f docker-compose.prod.yml config` | `Dockerfile` (node:22-slim + openssl), `docker-compose.prod.yml`, CI workflow `.github/workflows/ci.yml` |

**Test ceiling:** `engine.test.ts` asserts the Lua source shape rather than executing Lua live; real atomicity under contention is covered by `tests/load/hold_contention.js`.

---

## 12. Final state and remaining operational choices

All engine invariants and the Phase A–F host implementation are complete (`docs/PROJECT_BLUEPRINT.md` lists every step and commit). Remaining items are operational / external to this repo:

| Item | State |
|---|---|
| Real Stripe keys + webhook endpoint | Configure `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` in `.env.production`; subscribe to `payment_intent.succeeded` / `payment_intent.payment_failed` |
| Frontend integration | Guide only (`docs/BUILD_GUIDE.md` Phase G — no UI app in this repo) |
| Refund capacity restoration | Refund posts ledger reversal but does **not** increment `available_capacity` — business decision (reselling refunded seats) |
| Backups, alerts, monitoring | `/health/ready` and `/metrics` are implemented; schedule `pg_dump` backups and wire alerting in your deployment environment |

**Rule of thumb:** `engine/src` owns the invariants; `demo/src` is a complete reference host. Adapt a new company by supplying a new host implementing `EngineDeps`.
