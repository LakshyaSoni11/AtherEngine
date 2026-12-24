# AetherTicket Engine — Flow & Architecture

This document explains **why** the engine is shaped the way it is, **what** every component owns, and **how** each request flows through the system end to end. For setup and the integration snippet, see [README.md](../README.md).

---

## 1. Design goal: one deep module, explicit seams

The original product spec was a single Express/Prisma/Redis application. Making it reusable for any company means separating two kinds of code:

| Kind | Lives in | Changes per company? |
|---|---|---|
| **Invariant core** — concurrency control, state machine, idempotency, webhook dedup, double-entry ledger, hold expiry | `engine/` | **Never** |
| **Host adapters** — identity, payment provider, fee schedule, infrastructure connections, job scheduler | `demo/src/adapters.ts` (your replacement) | **Yes** |

`createAetherEngine(deps)` in `engine/src/index.ts:5` is the **seam**: one function takes seven injected dependencies and returns core methods plus mountable Express routers. Everything complex sits behind that small interface; the engine creates no connections itself, reads no `.env`, and knows nothing about JWTs, Stripe, or BullMQ.

This follows the *accept dependencies, don't create them* and *deep module* principles: callers and tests cross the same seam, and the engine's invariants cannot be bypassed by a host.

---

## 2. Component map

```mermaid
flowchart LR
  subgraph Host["Host company application"]
    APP["Express app<br/>(auth login, CORS, /health)"]
    ADP["adapters.ts<br/>identifyUser · verifyWebhook<br/>createPaymentIntent · feePolicy<br/>enqueueHoldExpiry"]
    WRK["Worker process<br/>(BullMQ / cron / SQS)"]
    DB[("PostgreSQL")]
    RD[("Redis")]
    Q[("Job queue")]
  end

  subgraph Engine["@aeterticket/engine"]
    HR["webhookRouter<br/>(raw body)"]
    R["router<br/>(events, holds,<br/>checkout, refunds, admin)"]
    MW["middleware<br/>requireAuth · idempotency<br/>errorHandler"]
    CORE["core.ts<br/>createHold · startCheckout<br/>processPaymentWebhook<br/>refundReservation · expireHold<br/>auditLedger"]
    PURE["pure.ts<br/>state machine · ledger math<br/>HMAC · Zod · Lua"]
  end

  APP -->|"1. mount before express.json()"| HR
  APP -->|"2. mount after express.json()"| R
  R --> MW --> CORE
  HR --> CORE
  WRK -->|"expireHold(id)"| CORE
  ADP -.->|"injected into createAetherEngine"| CORE
  ADP -.->|"identifyUser"| MW
  ADP -.->|"verifyWebhook"| HR
  CORE --> PURE
  CORE --> DB
  CORE --> RD
  ADP --> Q
```

### Module responsibilities

| File | Owns | Does **not** own |
|---|---|---|
| `engine/src/types.ts` | `EngineDeps` seam, domain input/output types | Any runtime behavior |
| `engine/src/pure.ts` | State transition table, capture/refund line arithmetic, SHA-256/HMAC helpers, Zod schemas, Lua script | DB, Redis, HTTP |
| `engine/src/core.ts` | All transactional business logic | HTTP status codes, auth, payment SDKs |
| `engine/src/http.ts` | Express routing, request validation, idempotency persistence, error translation | Business rules |
| `engine/src/index.ts` | Composes core + HTTP into `createAetherEngine` | — |
| `demo/src/adapters.ts` | Company-specific infrastructure & identity adapters | Core rules |
| `demo/src/index.ts` | Host Express app, auth/gate/engine mounting, health/metrics, shutdown | Core rules |
| `demo/src/worker.ts` | Delayed-job consumer invoking `engine.expireHold` | Expiry decision logic |

---

## 3. The interface (`EngineDeps`) and its invariants

```ts
type EngineDeps = {
  db: PrismaClient;
  redis: RedisMirror;
  enqueueHoldExpiry: (reservationId: string, ttlSeconds: number, suffix?: string) => Promise<void>;
  identifyUser: (req: Request) => AuthUser | Promise<AuthUser>;
  verifyWebhook: (req: Request) => string | Promise<string>;
  createPaymentIntent: (reservation: CheckoutReservation) => PaymentIntentInfo | Promise<PaymentIntentInfo>;
  feePolicy?: (ctx: FeeContext) => number;
  currency?: string;
  maxHoldQuantity?: number;
};
```

Invariants every adapter must honor:

1. **`db`** — must point to a database migrated with `prisma/migrations`. `PrismaClient` uses the generated client from `prisma/schema.prisma`.
2. **`redis`** — `eval` must execute the engine's Lua atomically against a single Redis instance; `set(key, value, 'NX')` must not overwrite an existing key. Redis is an *accelerator*, never the source of truth. Failure is tolerated (the DB allocator takes over), so configure short timeouts and `enableOfflineQueue: false` as in `demo/src/adapters.ts:61`.
3. **`enqueueHoldExpiry`** — must deliver `{ reservationId }` to a worker that calls `engine.expireHold(reservationId)` roughly `ttlSeconds` later. When `suffix` is provided it identifies a rescheduled job and must use a distinct job ID to avoid colliding with the original. Early delivery is safe (the engine reschedules); late delivery is safe (the engine checks `expires_at`).
4. **`identifyUser`** — must return a real UUID in `userId` and role `'user' | 'admin'`, or throw `AppError(401, ...)`. The engine never parses tokens itself.
5. **`verifyWebhook`** — receives the Express request with `req.body` as a raw `Buffer` and must throw `AppError(400, ...)` on invalid signatures, returning a provider string recorded on `webhook_events`.
6. **`createPaymentIntent`** — must be deterministic for a given reservation (the webhook calls it again to validate `payment_intent_id`). Return `amountMinor` equal to `quantity * unitPriceMinor` for the demo flow.
7. **`feePolicy`** — returns basis points `[0, 9999]`; default `1000` (10%), floored to integer minor units.

**HTTP mounting order constraint:** `engine.webhookRouter` installs `express.raw({ type: 'application/json' })` and **must** be mounted before `express.json()`, otherwise the raw payload needed for signature verification is gone.

---

## 4. Data model

Schema: `prisma/schema.prisma`; SQL with CHECK constraints: `prisma/migrations/20240101000000_init/migration.sql`.

```mermaid
erDiagram
  EVENT ||--o{ TICKET_TIER : has
  TICKET_TIER ||--o{ RESERVATION : reserves
  RESERVATION ||--o{ LEDGER_JOURNAL : posts
  LEDGER_JOURNAL ||--o{ LEDGER_ENTRY : contains

  EVENT {
    uuid id PK
    varchar title
    timestamptz starts_at
    timestamptz sale_opens_at
    int hold_ttl_seconds
    EventStatus status
  }
  TICKET_TIER {
    uuid id PK
    uuid event_id FK
    int total_capacity
    int available_capacity "CHECK >= 0 AND <= total_capacity"
    int price_minor "CHECK >= 0"
    int version
  }
  RESERVATION {
    uuid id PK
    uuid user_id
    uuid tier_id FK
    int quantity "CHECK > 0"
    int unit_price_minor "CHECK >= 0"
    ReservationStatus status
    timestamptz expires_at
    timestamptz confirmed_at
    int version
  }
  LEDGER_JOURNAL {
    uuid id PK
    uuid reservation_id FK
    JournalType type
    text description
  }
  LEDGER_ENTRY {
    uuid id PK
    uuid journal_id FK
    LedgerAccount account_code
    LedgerDirection direction
    int amount_minor "CHECK > 0"
  }
  IDEMPOTENCY_KEY {
    uuid id PK
    varchar key
    uuid user_id
    varchar endpoint
    char request_hash
    int response_status
    jsonb response_body
  }
  WEBHOOK_EVENT {
    uuid id PK
    varchar external_event_id UK
    varchar provider
    jsonb payload
  }
```

**Enums**
- `EventStatus`: `DRAFT | PUBLISHED | COMPLETED | ARCHIVED` — only `PUBLISHED` events inside their sale window are sellable.
- `ReservationStatus`: `HELD | PAYMENT_PENDING | CONFIRMED | EXPIRED | REFUNDED | CANCELLED`.
- `JournalType`: `CAPTURE | REFUND | FEE`.
- `LedgerAccount`: `BUYER_CLEARING | ORGANIZER_PAYABLE | PLATFORM_REVENUE | REFUNDS_EXPENSE`.
- `LedgerDirection`: `DEBIT | CREDIT`.

**Why these constraints exist**
- `ticket_tiers.available_capacity >= 0` and `<= total_capacity` are enforced in Postgres, so even a buggy caller cannot oversell or invent inventory.
- Every state-changing `UPDATE` uses `updateMany` with a `WHERE` clause on the expected status (and, for checkout, `expires_at > now`), then checks `count === 1`. Concurrent transitions collapse into one winner instead of relying on read-then-write.
- `idempotency_keys` has `UNIQUE (user_id, key)`; `webhook_events` has `UNIQUE (external_event_id)`. Both turn race conditions into a detectable duplicate instead of a double execution.

---

## 5. End-to-end flows

### 5.1 Hold allocation — `POST /api/v1/holds`

The central concurrency problem: hundreds of buyers request the last seats simultaneously. Strategy: **fast-path Redis atomic decrement, authoritative Postgres conditional decrement, Redis compensation on failure.**

```mermaid
sequenceDiagram
  participant C as Client
  participant H as engine.router + middleware
  participant K as core.createHold
  participant R as Redis (Lua)
  participant D as Postgres
  participant Q as Job queue / worker

  C->>H: POST /holds + Bearer JWT + Idempotency-Key
  H->>H: identifyUser(req) -> req.user
  H->>D: INSERT idempotency_keys (user_id, key)
  H->>K: createHold(userId, {eventId, tierId, quantity})
  K->>D: load tier + event (validate PUBLISHED, sale window)
  K->>R: EVAL HOLD_TICKETS_LUA (DECRBY atomic)
  alt key missing (-1)
    K->>D: SELECT available_capacity
    K->>R: SET tier:<id>:available <db value> NX
    K->>R: EVAL again
  end
  alt Redis says sold out (-2)
    K-->>H: 409 Not enough tickets available
  end
  K->>D: BEGIN tx
  D->>D: UPDATE ticket_tiers SET available_capacity -= qty<br/>WHERE id = ? AND available_capacity >= qty
  alt 0 rows
    D-->>K: 409 (roll back)
    K->>R: INCRBY qty (compensate fast path)
  else 1 row
    D->>D: INSERT reservation (status=HELD, expires_at=now+ttl)
    D->>D: SELECT remaining capacity
    D-->>K: commit {reservation, remainingCapacity}
  end
  opt Redis did not decrement
    K->>R: SET mirror = remainingCapacity
  end
  K->>Q: enqueueHoldExpiry(reservationId, ttlSeconds)
  K-->>H: 201 {reservation_id, hold_token, expires_at, ...}
  H->>D: UPDATE idempotency_keys (status, response_body)
  H-->>C: 201 JSON
```

**Lua script (`engine/src/pure.ts:18`)** — atomic on one Redis key:
- `-1` → key absent; initialize mirror from `available_capacity` with `SET ... NX` and retry.
- `-2` → insufficient availability; reject fast without touching Postgres.
- `>= 0` → remaining capacity after `DECRBY`; if it went negative, the script restores with `INCRBY` and returns `-2`.

**Compensation rules**
- If Redis decremented but the DB transaction failed (sold out, validation, DB error), `INCRBY` restores the mirror.
- If Redis was unavailable, the warning is logged, the DB conditional `UPDATE` is the sole allocator, and the mirror is set to the authoritative `remainingCapacity` afterward.
- If `enqueueHoldExpiry` fails, the hold remains valid in the DB (the mirror/DB state is already committed); the error is logged.

### 5.2 Idempotency middleware (`engine/src/http.ts:109`)

Runs after `requireAuth` on `POST /holds`, `/checkout`, `/refunds`:

1. Requires `Idempotency-Key` to be a UUID v4; computes `hashRequest(req.body)` using `stableStringify` + SHA-256 (key order independent).
2. `INSERT idempotency_keys (user_id, key, endpoint, request_hash)`.
3. On `P2002` unique violation, reads the existing row:
   - Different `endpoint` or `requestHash` → `409`.
   - Cached `responseStatus` present → replays the exact stored JSON (no core execution).
   - No response yet → `409` "still in progress".
4. Wraps `res.json`: on `status < 500`, persists `{ responseStatus, responseBody }` **before** flushing the HTTP response; on `status >= 500`, deletes the key so the client can retry safely.

### 5.3 Checkout — `POST /api/v1/checkout`

1. Validates `reservation_id === hold_token`, reservation exists, and `reservation.userId === req.user.userId`.
2. If `HELD`: check `expires_at > now`, assert transition `HELD → PAYMENT_PENDING`, run conditional `updateMany` (`status = HELD`, `expires_at > now`). `count === 0` → `409`.
3. If already `PAYMENT_PENDING`: idempotent (returns the intent again). If `EXPIRED`: `410`. Any other status fails `assertTransition`.
4. Calls `deps.createPaymentIntent(reservation)` and returns `{ reservation_id, reservation_status, payment_intent_id, amount_minor, currency }`.

### 5.4 Payment webhook — `POST /api/v1/webhooks/payment`

```mermaid
sequenceDiagram
  participant P as Payment provider
  participant W as webhookRouter (raw body)
  participant K as core.processPaymentWebhook
  participant D as Postgres
  participant R as Redis

  P->>W: POST + X-Webhook-Signature
  W->>W: verifyWebhook(req) (host adapter, raw Buffer)
  W->>W: paymentWebhookSchema.parse(JSON)
  W->>K: processPaymentWebhook(payload, provider)
  K->>D: BEGIN tx
  D->>D: SELECT webhook_events BY external_event_id
  alt seen
    K-->>W: {received:true, duplicate:true}
  else new
    D->>D: INSERT webhook_events (external_event_id unique)
    D->>D: SELECT reservation
    alt payment.failed
      D->>D: UPDATE reservation HELD/PAYMENT_PENDING -> CANCELLED
      D->>D: UPDATE ticket_tiers available_capacity += qty
      K->>R: SET mirror = authoritative capacity
    else payment.succeeded
      D->>D: assert status == PAYMENT_PENDING
      D->>D: validate amount_minor and createPaymentIntent().paymentIntentId
      D->>D: UPDATE reservation -> CONFIRMED, confirmed_at = now
      D->>D: INSERT ledger_journal CAPTURE + balanced entries (feePolicy)
    end
    D-->>K: commit
  end
  K-->>W: 200 result
```

**Key details**
- `webhook_events` is written in the **same transaction** as the state change and journal. A `P2002` on `external_event_id` is converted to `{ received: true, duplicate: true }`.
- `payment.failed` cancels only from `PAYMENT_PENDING` and returns seats to `ticket_tiers.available_capacity`, syncing the Redis mirror afterward.
- `payment.succeeded` requires `PAYMENT_PENDING`, exact `amount_minor = quantity * unitPriceMinor`, and matching `payment_intent_id` (when provided). Already `CONFIRMED`/`REFUNDED` is reported as `ignored: true`.

### 5.5 Refund — `POST /api/v1/refunds`

1. Loads reservation; allows `admin` or the owner only (`403` otherwise).
2. Requires status `CONFIRMED`; conditional `updateMany` to `REFUNDED`.
3. Calls `postRefund` with `feePolicy` to insert a `REFUND` journal whose entries **exactly reverse** the capture lines.
4. Returns `{ reservation_id, status, journal_id, refunded_amount_minor }`.

### 5.6 Hold expiry — `expireHold(reservationId)` in `engine/src/core.ts:468`

Called by the host's worker (demo: `demo/src/worker.ts`) when a delayed job fires:

1. In a transaction, loads the reservation. If missing or not `HELD` → no-op (checkout/refund already won).
2. If `expires_at > now` (worker fired early) → returns a reschedule outcome; engine calls `deps.enqueueHoldExpiry(reservationId, delayMs / 1000, String(expiresAtMs))` with a distinct suffix and exits.
3. Otherwise conditional `updateMany` (`status = HELD`, `expires_at <= now`) to `EXPIRED`, then increments `ticket_tiers.available_capacity` by `reservation.quantity`.
4. Syncs the Redis mirror with the DB's authoritative capacity.

### 5.7 Ledger audit — `GET /api/v1/admin/ledger/audit`

Admin-only. Loads all journals with entries and asserts per-journal: at least 2 entries, all `amount_minor > 0`, `∑ debits === ∑ credits`, and global `total_debits_minor === total_credits_minor`. Returns `200` when balanced, `500` with an `issues` array otherwise.

---

## 6. Reservation state machine

```mermaid
stateDiagram-v2
  [*] --> HELD: createHold (decrement inventory)
  HELD --> PAYMENT_PENDING: startCheckout (before expires_at)
  HELD --> EXPIRED: expireHold (after expires_at)
  HELD --> CANCELLED: unexpected failure path
  PAYMENT_PENDING --> CONFIRMED: payment.succeeded webhook
  PAYMENT_PENDING --> CANCELLED: payment.failed webhook (restore seats)
  CONFIRMED --> REFUNDED: refundReservation (reversing journal)
  EXPIRED --> [*]
  CANCELLED --> [*]
  REFUNDED --> [*]
```

Transition table (`engine/src/pure.ts:45`):

| From | Allowed to |
|---|---|
| `HELD` | `PAYMENT_PENDING`, `EXPIRED`, `CANCELLED` |
| `PAYMENT_PENDING` | `CONFIRMED`, `CANCELLED` |
| `CONFIRMED` | `REFUNDED` |
| `EXPIRED`, `REFUNDED`, `CANCELLED` | *(terminal)* |

Every illegal transition raises `AppError(409)` via `assertTransition`.

---

## 7. Double-entry ledger math

All amounts are integer minor units (cents, paise). `feeBps` is passed by the host's `feePolicy` (default `1000` in `pure.ts`); the demo snapshots it in `events.fee_bps` at event creation and reads it from Postgres at settlement. Fee is computed as `floor(totalMinor * feeBps / 10_000)`, leaving a positive organizer amount.

**Capture** for `totalMinor = 1500`, `feeBps = 1000`:

| Account | Direction | Amount |
|---|---|---|
| `BUYER_CLEARING` | DEBIT | 1500 |
| `ORGANIZER_PAYABLE` | CREDIT | 1350 |
| `PLATFORM_REVENUE` | CREDIT | 150 |

`∑ debits (1500) = ∑ credits (1500)`. **Refund** emits the exact same lines with directions inverted. When `feeMinor === 0` (e.g. 1-cent sale), the fee line is omitted so no zero-amount entry violates `ledger_entries_amount_positive`.

---

## 8. Failure modes and guarantees

| Failure | Behavior | Why it is safe |
|---|---|---|
| Redis down or timeout | DB conditional `UPDATE` allocates seats; mirror resynced from DB after commit | Postgres is authoritative; Lua is only a fast path |
| Redis decremented, DB rejects | `INCRBY` compensates the mirror | Mirror converges back to DB value |
| Two concurrent holds on last seat | Redis Lua is atomic; DB `WHERE available_capacity >= qty` serializes | Only one succeeds, the other gets `409` |
| Duplicate `Idempotency-Key` with same body | Cached response replayed | No second reservation created |
| Duplicate `Idempotency-Key` with different body | `409` | Prevents accidental key reuse |
| Same key used across endpoints/users | `409` or separate record | `(user_id, key)` uniqueness + endpoint/hash check |
| Webhook replayed | `webhook_events.external_event_id` unique hit → `{ duplicate: true }` | No second confirmation or journal |
| Webhook with wrong signature | `400` before parsing/DB | Raw-body HMAC verification in host adapter |
| Webhook amount or intent mismatch | `400`, transaction rolls back including `webhook_events` row | Retryable by provider; no partial state |
| Expiry job fires early | Engine reschedules using `expires_at` | Holds never expire prematurely |
| Expiry job fires late or twice | First does `HELD → EXPIRED` conditionally; second is a no-op | Seats returned exactly once |
| Checkout racing expiry | Conditional `updateMany` with `expires_at > now` decides one winner | Never confirms an expired hold |
| 5xx during idempotent request | Idempotency row deleted | Client can retry with same key |

---

## 9. Adapting the engine to another company

1. **Database** — apply `prisma/migrations` (or merge the tables/enums into your existing Prisma schema) and pass your `PrismaClient` as `db`.
2. **Identity** — implement `identifyUser(req)` against your JWT/OAuth/session system. Return `role: 'admin'` for users allowed to call `/admin/ledger/audit` and refund others. See `demo/src/auth` for a complete password + rotating-session implementation.
3. **Payments** — implement `createPaymentIntent` with Stripe/Razorpay/etc. and `verifyWebhook` with that provider's signature verification. Keep webhook dedup on `external_event_id`. `createPaymentIntent` must be deterministic per reservation (Stripe `idempotencyKey: checkout-${reservation.id}`) so the webhook can validate `payment_intent_id`; return `null` from `verifyWebhook` for unrelated provider events.
4. **Fees** — implement `feePolicy(ctx)` (e.g. per-event or per-tier basis points); snapshot `fee_bps` on the event so historical captures/refunds keep the original fee.
5. **Queue** — implement `enqueueHoldExpiry` on BullMQ, SQS, cron, or a DB polling loop; point the consumer at `engine.expireHold(reservationId)`.
6. **Redis** — expose `eval`, `set`, `incrby` (or wrap your client as `RedisMirror` like `demo/src/adapters.ts:70`). If you drop Redis entirely, provide an adapter whose `eval` always returns `-1`: the DB allocator still guarantees correctness.

**Never edit** `engine/src/core.ts` or `engine/src/pure.ts` to accommodate a company; if a genuinely new capability is needed, add it behind the `EngineDeps` seam so all companies benefit.

---

## 10. Operational notes & known ceilings

- **Redis mirror drift:** Postgres is always authoritative; `demo/src/jobs/maintenance.ts` reconciles `tier:<id>:available` from `available_capacity` every 60s and sweeps expired `HELD` rows every 5s.
- **Fee history:** `events.fee_bps` snapshots the fee at creation; `feePolicy` reads it so refunds and captures use the same basis points. The journal stores the resulting `fee_minor` amount.
- **Refunded seats:** `refundReservation` reverses money but does not increment `available_capacity`. Add that if your business resells refunded inventory.
- **Payment modes:** mock HMAC (`pi_<id>`) is for dev/smoke/CI/load only; `NODE_ENV=production` requires `PAYMENT_PROVIDER=stripe` with Stripe keys. The dev token route was removed.
- **Observability:** core logs Redis fast-path fallback, compensation failures, mirror sync failures, and expiry enqueue failures with an `[engine]` prefix; demo exposes `/health/live`, `/health/ready`, `/metrics` and logs worker activity.

---

## 11. Verification

| Check | Command | What it proves |
|---|---|---|
| Typecheck | `npm run typecheck` | Engine builds with declarations; demo satisfies `EngineDeps` |
| Unit checks | `npm test` | 6 engine tests (state transitions, ledger balance under custom `feeBps`, HMAC tamper rejection, Lua contract) + 3 demo tests (Stripe normalization, admission token) |
| End-to-end smoke | `npm run smoke` | Real register/login + admission gate → hold → idempotent replay → checkout → signed webhook confirm → balanced audit → refund → balanced audit → short-TTL expiry |
| Contention | `k6 run tests/load/hold_contention.js` | 200 VUs racing for last seats; no 5xx and `remaining_capacity >= 0` |
| Production image | `docker build -t aeterticket:local .` | Multi-stage `node:22-slim` + openssl image serving `/health/ready` |

Verified on this repo: typecheck, build, 9 unit tests, smoke (`ok: true`, `balance_minor: 0`), short-TTL hold expiry restoring capacity, Docker `/health/ready`, and `docker compose -f docker-compose.prod.yml config`.
