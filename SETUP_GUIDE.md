# AetherTicket: Distributed Ticket & Flash-Sale Reservation & Ledger Engine

## 📖 Product & Technical Specification Overview

This document outlines the **step‑by‑step setup** required to run the AetherTicket system locally, including folder structure, dependencies, environment configuration, database migrations, Redis/Lua scripts, BullMQ workers, API endpoints, and testing procedures.

**Product:** Distributed Ticket & Flash‑Sale Reservation & Ledger Engine (AetherTicket)  
**Tagline:** High‑Throughput Inventory Allocation with Mathematically Provable Settlement  

**Core Problem:** High‑concurrency flash sales and live ticketing events induce burst traffic spikes that overwhelm traditional transactional databases. Race conditions cause overselling, double charges, orphan holds, and reconciliation drift.

**Value Proposition:** Combines distributed fast‑path memory controls with relational transactional finality to guarantee absolute inventory consistency under extreme load.

**Target Personas:**
- Event Organizer / Admin
- End Buyer / Customer
- Operations / Finance Auditor
- Load Test / QA Engineer

---
## 📁 1. Folder & Repository Structure

Create the following directory layout at the project root (`atherticketEngine/`):

```
atherticketEngine/
│
├── .env.example                # Example environment variables (do not commit real secrets)
├── docker-compose.yml          # Multi‑container orchestration (Postgres, Redis, API, Worker, Frontend)
├── package.json                # Root package.json (workspace scripts, common deps)
│
├── infra/
│   ├── docker/
│   │   ├── postgres/
│   │   │   └── Dockerfile.postgres   # Optional custom Postgres image
│   │   └── redis/
│   │       └── Dockerfile.redis      # Optional custom Redis image
│   └── init-sql/
│       ├── 01_create_events_table.sql
│       ├── 02_create_ticket_tiers_table.sql
│       ├── 03_create_reservations_table.sql
│       ├── 04_create_ledger_journals_table.sql
│       ├── 05_create_ledger_entries_table.sql
│       └── 06_create_idempotency_keys_table.sql
│
├── api/                        # Node.js Express API service
│   ├── src/
│   │   ├── index.ts               # Entry point (starts Express + registers routes)
│   │   ├── app.ts                 # Express app configuration (middleware, CORS, etc.)
│   │   ├── routes/
│   │   │   ├── event.routes.ts
│   │   │   ├── hold.routes.ts
│   │   │   ├── checkout.routes.ts
│   │   │   ├── webhook.routes.ts
│   │   │   └── refund.routes.ts
│   │   ├── controllers/
│   │   │   ├── event.controller.ts
│   │   │   ├── hold.controller.ts
│   │   │   ├── checkout.controller.ts
│   │   │   ├── webhook.controller.ts
│   │   │   └── refund.controller.ts
│   │   ├── middleware/
│   │   │   ├── auth.middleware.ts
│   │   │   ├── idempotency.middleware.ts
│   │   │   └── error.middleware.ts
│   │   ├── services/
│   │   │   ├── event.service.ts
│   │   │   ├── hold.service.ts      # Redis Lua atomic hold + decrement
│   │   │   ├── payment.service.ts
│   │   │   └── ledger.service.ts    # Double‑entry ledger service
│   │   ├── utils/
│   │   │   ├── zodSchemas.ts
│   │   │   ├── generateHash.ts
│   │   │   └── constants.ts
│   │   └── types/
│   │       ├── event.types.ts
│   │       ├── hold.types.ts
│   │       └── index.ts
│   └── package.json
│
├── worker/                     # BullMQ consumer node (hold expiry & ledger reconciliation)
│   ├── src/
│   │   ├── index.ts               # Entry point (creates BullMQ worker)
│   │   ├── jobs/
│   │   │   └── holdExpiry.job.ts
│   │   ├── listeners/
│   │   │   └── holdExpiry.listener.ts
│   │   └── utils/
│   │       └── db.ts
│   └── package.json
│
├── frontend/                   # Vite React + Redux Toolkit + RTK Query
│   ├── src/
│   │   ├── pages/
│   │   │   ├── EventDetailPage.tsx
│   │   │   ├── CheckoutPage.tsx
│   │   │   └── AdminDashboardPage.tsx
│   │   ├── store/
│   │   │   ├── eventSlice.ts
│   │   │   ├── holdSlice.ts
│   │   │   └── dashboardSlice.ts
│   │   ├── api/
│   │   │   ├── apiSlice.ts          # RTK Query auto‑generated hooks
│   │   │   └── baseApi.ts
│   │   ├── components/
│ │   │   ├── CountdownTimer.tsx
│ │   │   ├── HoldForm.tsx
│ │   │   ├── TicketPreview.tsx
│ │   │   └── AdminLiveMetrics.tsx
│   │   └── App.tsx
│   ├── index.html
│   └── package.json
│
├── prisma/
│   ├── schema.prisma              # Full Prisma ORM schema (events, ticket_tiers, reservations, ledger_journals, ledger_entries, idempotency_keys, webhook_events)
│   └── migration/
│       └── 20240101_initial_migration/
│           └── migration.sql
│
├── scripts/
│   ├── setup-dev.sh               # Bootstrap script (installs deps, runs migrations, starts docker)
│   └── seed-dev-data.ts           # Optional: seed sample events/tiers for development
│
└── tests/
    ├── unit/
    │   ├── reservationStateMachine.test.ts
    │   ├── ledgerArithmetic.test.ts
    │   └── hmacSha256.test.ts
    └── integration/
        ├── idempotency.test.ts
        └── bullmqHoldExpiry.test.ts
```
---
## 🛠️ 2. Prerequisites & Installation

### 2.1. System Requirements

| Component      | Minimum Version          |
|----------------|--------------------------|
| Node.js        | ^18.17.0 (LTS)           |
| npm / pnpm     | ^9.0 or ^10.0            |
| Docker         | ^24.0+                   |
| Docker Compose | ^2.20+                   |
| PostgreSQL     | 16 (run via Docker)      |
| Redis          | 7 (run via Docker)       |
| k6 (load test) | ^0.47+ (optional)        |

### 2.2. Install Dependencies

From the project root:

```bash
# 1️⃣ Clone the repo (if you haven't already)
git clone <your-repo-url>
cd atherticketEngine

# 2️⃣ Install root dependencies (includes Prisma, Express, RTK Query, etc.)
npm install   # or: pnpm install

# 3️⃣ Install API service deps
cd api && npm install
# (or run from root if using workspace)

# 4️⃣ Install Worker deps
cd ../worker && npm install

# 5️⃣ Install Frontend deps
cd ../frontend && npm install
```

### 2.3. Environment Configuration

Copy the example env file and adjust values for your local environment:

```bash
cp .env.example .env
```

**.env.example (place at root):**

```env
# ==== General ====
NODE_ENV=development
PORT=4000
JWT_SECRET=replace-with-a-strong-random-string

# ==== PostgreSQL ====
DATABASE_URL="postgresql://aeterticket:password@localhost:5432/aeterticket?schema=public"

# ==== Redis ====
REDIS_URL="redis://localhost:6379"

# ==== BullMQ ====
BULLMQ_REDIS_URL="redis://localhost:6379"

# ==== Security ==#
IDEMPOTENCY_KEY_SALT=replace-with-salt
HMAC_SECRET=replace-with-strong-secret
```

### 2.4. Docker & Docker Compose (Recommended for Local Dev)

Run everything with Docker Compose (Postgres, Redis, API, Worker, Frontend):

```bash
# From the project root
docker-compose up -d --build
```

**`docker-compose.yml` summary:**

```yaml
version: "3.9"
services:
  postgres:
    image: postgres:16-alpine
    environment:
      POSTGRES_DB: aeterticket
      POSTGRES_USER: aeterticket
      POSTGRES_PASSWORD: password
    ports:
      - "5432:5432"
    healthcheck:
      test: ["CMD", "pg_isready", "-U", "aeterticket", "-d", "aeterticket"]
      interval: 5s
      timeout: 5s
      retries: 5
    volumes:
      - pg_data:/var/lib/postgresql/data

  redis:
    image: redis:7-alpine
    ports:
      - "6379:6379"
    healthcheck:
      test: ["CMD", "redis-cli", "ping"]
      interval: 5s
      timeout: 5s
      retries: 5

  api:
    build: ./api
    depends_on:
      postgres:
        condition: service_healthy
      redis:
        condition: service_healthy
    environment:
      - DATABASE_URL=${DATABASE_URL}
      - REDIS_URL=${REDIS_URL}
    ports:
      - "4000:4000"
    restart: unless-stopped

  worker:
    build: ./worker
    depends_on:
      postgres:
        condition: service_healthy
      redis:
        condition: service_healthy
    environment:
      - DATABASE_URL=${DATABASE_URL}
      - REDIS_URL=${REDIS_URL}
    command: bullmq-worker
    restart: unless-stopped

  frontend:
    build: ./frontend
    depends_on:
      - api
    ports:
      - "3000:80"
    volumes:
      - ./frontend/src:/app/src:ro
```

### 2.5. Prisma ORM Setup

```bash
# Generate Prisma client
npx prisma generate

# Run migrations (Creates tables defined in schema.prisma)
npx prisma migrate dev --initial
# This will create the initial migration and apply it to the DB.
# For production: npx prisma migrate deploy
```
---
## 🗄️ 3. Database Schema (Prisma)

Below is the **full Prisma schema** (`prisma/schema.prisma`). After creating this file, run `npx prisma generate` and `npx prisma migrate dev --initial`.

```prisma
// prisma/schema.prisma
generator client {
  provider = "prisma-client-js"
}

datasource db {
  provider = "postgresql"
  url      = env("DATABASE_URL")
}

// ---------- Events ----------
model events {
  id          String   @default(uuid()) @id @db.Uuid
  title       String   @db.VarChar(255)
  starts_at   DateTime @db.Timestamptz
  sale_opens_at DateTime @db.Timestamptz
  hold_ttl_seconds Int   @default(300)
  status      String   @db.Enum("DRAFT", "PUBLISHED", "COMPLETED", "ARCHIVED")
  created_at  DateTime @default(now())
  updated_at  DateTime @updatedAt

  ticket_tiers ticket_tiers @hasMany
  reservations reservations @hasMany
}

// ---------- Ticket Tiers ----------
model ticket_tiers {
  id          String    @default(uuid()) @id @db.Uuid
  event_id    String    @db.Uuid @db.FK(events.id, onDelete: Cascade)
  name        String    @db.VarChar(100)
  total_capacity Int       @db.Int
  available_capacity Int     @db.Int
  price_minor   Int       @db.Int // e.g., cents / paise
  version      Int       @default(1) // optimistic locking

  // Constraints
  CHECK (available_capacity >= 0)
  CHECK (available_capacity <= total_capacity)
  CHECK (price_minor >= 0)

  events        events @relation(fields: [event_id], references: [id])
  reservations  reservations @hasMany
}

// ---------- Reservations ----------
model reservations {
  id          String   @default(uuid()) @id @db.Uuid
  user_id     String   @db.Uuid // Indexed implicitly by @index
  tier_id     String   @db.FK(ticket_tiers.id)
  quantity    Int      @db.Int
  unit_price_minor Int   @db.Int // minor units (cents)
  status      String   @db.Enum("HELD", "PAYMENT_PENDING", "CONFIRMED", "EXPIRED", "REFUNDED", "CANCELLED")
  expires_at  DateTime @db.Timestamptz
  confirmed_at DateTime @db.Null
  version     Int      @default(1)

  CHECK (quantity > 0)

  // Index for fast expiry sweeper
  @@ index([status, expires_at])
}

// ---------- Idempotency Keys ----------
model idempotency_keys {
  id          String   @default(uuid()) @id @db.Uuid
  key         String   @db.VarChar(255)
  user_id     String   @db.Uuid
  endpoint    String   @db.VarChar(255)
  request_hash Char(64) // SHA-256 hex
  response_status Int?
  response_body Jsonb?
  locked_at   DateTime @default(now())
  created_at  DateTime @default(now())

  UNIQUE (user_id, key)
}

// ---------- Ledger Journals ----------
model ledger_journals {
  id          String   @default(uuid()) @id @db.Uuid
  reservation_id String @db.FK(reservations.id)
  type        String   @db.Enum("CAPTURE", "REFUND", "FEE")
  description String
  created_at  DateTime @default(now())

  ledger_entries ledger_entries @hasMany
}

// ---------- Ledger Entries ----------
model ledger_entries {
  id          String   @default(uuid()) @id @db.Uuid
  journal_id  String   @db.FK(ledger_journals.id, onDelete: Restrict)
  account_code String   @db.Enum("BUYER_CLEARING", "ORGANIZER_PAYABLE", "PLATFORM_REVENUE", "REFUNDS_EXPENSE")
  direction   String   @db.Enum("DEBIT", "CREDIT")
  amount_minor Int      @db.Int // minor units, > 0
  created_at  DateTime @default(now())

  CHECK (amount_minor > 0)
}

// ---------- Webhook Events ----------
model webhook_events {
  id               String   @default(uuid()) @id @db.Uuid
  external_event_id String @unique @db.VarChar(255)
  provider         String   // e.g., "stripe", "razorpay"
  payload          Jsonb
  processed_at     DateTime @default(now())
}
```

**Important Constraints Recap:**

- `CHECK (available_capacity >= 0)` and `CHECK (available_capacity <= total_capacity)` enforce zero‑oversell at the DB level.
- `UNIQUE (user_id, key)` on `idempotency_keys` prevents duplicate keys per user.
- Row‑level pessimistic locking (`SELECT ... FOR UPDATE`) will be used in the API for fallback when Redis is unavailable.
```
---
## ⚡ 5. API Endpoint Reference

| Method | Endpoint | Required Headers | Description | Possible Status Codes |
|--------|----------|------------------|-------------|-----------------------|
| GET | `/api/v1/events/:id` | None | Fetch event details, tier availability, status. | `200 OK`, `404 Not Found` |
| POST | `/api/v1/holds` | `Authorization`, `Idempotency-Key` | Atomically reserve tickets; returns `hold_token` & `expires_at`. | `201 Created`, `409 Conflict`, `422 Unprocessable`, `429 Rate Limited` |
| POST | `/api/v1/checkout` | `Authorization`, `Idempotency-Key` | Transition hold → `PAYMENT_PENDING`; returns payment intent client secret. | `200 OK`, `400 Bad Request`, `409 Conflict`, `410 Gone` (Expired) |
| POST | `/api/v1/webhooks/payment` | `Stripe-Signature` (or `X-Razorpay-Signature`) | Ingest payment notifications; verify HMAC signature; deduplicate. | `200 OK`, `400 Invalid Signature`, `500 Server Error` |
| POST | `/api/v1/refunds` | `Authorization`, `Idempotency-Key` | Admin/user initiated refund; writes reversing ledger entries. | `200 OK`, `400 Invalid State`, `404 Not Found`, `409 Conflict` |
| GET | `/api/v1/admin/ledger/audit` | `Authorization` (Admin) | Verify ledger balance; inspect financial journal entries. | `200 OK (Balanced)`, `401 Unauthorized`, `500 Invariant Mismatch` |

**Idempotency-Key Format:** `<UUIDv4>` (e.g., `a3f2c1e5-8a2d-4f3b-bc1e-9f2d7a6c5e4b`). The key + SHA‑256 of request body must be unique per `(user_id, key)` pair.

**Example Hold Request:**

```bash
curl -X POST http://localhost:4000/api/v1/holds \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: $(uuidgen)" \
  -d '{"event_id":"evt-1234","tier_id":"tier-5678","quantity":2}'
```

**Response (201):**

```json
{
  "hold_token": "42",               // numeric token referencing reservation ID
  "expires_at": "2025-04-15T18:35:00Z",
  "unit_price_minor": 1500,        // e.g., $15.00 in cents
  "status": "HELD"
}
```
---
## 🧪 6. Testing Strategy

### 6.1. Unit Tests (Vitest)

| Test File | Focus |
|-----------|-------|
| `tests/unit/reservationStateMachine.test.ts` | Validates state transitions (AVAILABLE → HELD → PAYMENT_PENDING → CONFIRMED, etc.), rejects invalid transitions. |
| `tests/unit/ledgerArithmetic.test.ts` | Asserts `∑ debits - ∑ credits = 0` for every journal entry batch. |
| `tests/unit/hmacSha256.test.ts` | Constant‑time HMAC‑SHA256 verification utilities. |

Run:

```bash
cd api
npx vitest run tests/unit/
```

### 6.2. Integration Tests (Supertest + Prisma Test Environment)

| Test File | Focus |
|-----------|-------|
| `tests/integration/idempotency.test.ts` | - Send identical payload with same `Idempotency-Key` → returns cached `201`.<br>- Send modified payload with used key → returns `409 Conflict`. |
| `tests/integration/bullmqHoldExpiry.test.ts` | - Creates a hold, waits for BullMQ delayed job execution, verifies `available_capacity` restored and reservation status set to `EXPIRED`. |

Run:

```bash
cd api
npx vitest run tests/integration/
```

### 6.3. Concurrency Chaos Testing (k6)

A k6 script simulates 200 virtual users competing for a single tier with 20 tickets within a 5‑second window.

**`tests/load/oversell_test.js` (k6):**

```js
import http from 'k6/http';
import { check, sleep } from 'k6';
import { uuidv4 } from 'k6/utils';

export const options {
  vus: 200,
  duration: '30s',
}

const EVENT_ID = __ENV.EVENT_ID || 'evt-test-123';
const TIER_ID = __ENV.TIER_ID || 'tier-test-1';

export default function () {
  const idempotencyKey = uuidv4();
  const payload = JSON.stringify({
    event_id: EVENT_ID,
    tier_id: TIER_ID,
    quantity: 1,
  });

  const params = {
    headers: {
      'Content-Type': 'application/json',
      'Idempotency-Key': idempotencyKey,
    },
  };

  const res = http.post('http://localhost:4000/api/v1/holds', payload, params);

  check(res, {
    'status 201 or 409/410': (r) => r.status === 201 || r.status === 409 || r.status === 410,
  });

  sleep(0.01);
}
```

**Run:**

```bash
k6 run -e EVENT_ID=evt-1234 -e TIER_ID=tier-5678 tests/load/oversell_test.js
```

**Assertions (post‑run):**

- Exactly 20 requests receive `201 Created`.
- Exactly 180 requests receive `409 Conflict` or `410 Gone`.
- `SELECT available_capacity FROM ticket_tiers WHERE id = :id` returns exactly `0`.
- `ledger_balance_delta_cents` gauge remains `0` throughout.
```
---
*This guide provides a complete, step‑by‑step pathway to scaffold, run, and validate the AetherTicket system from a fresh repository. Follow each section sequentially; skip or reorder only if you already have parts of the stack running. For any ambiguous step, refer to the corresponding sub‑section or the embedded code comments.*
---
## 11. Backend Code Overview (when to write each file)

| Phase | Files to Create | Purpose |
|-------|----------------|---------|
| **Phase 1** | `prisma/schema.prisma` – already in the guide. Run `npx prisma generate` & `npx prisma migrate dev --initial`. | Sets up PostgreSQL tables, CHECK constraints, and the double‑entry ledger model. |
| **Phase 2** | `api/src/middleware/idempotency.middleware.ts` – validates `Idempotency‑Key` header and SHA‑256 hash.<br>`api/src/services/hold.service.ts` – Redis Lua atomic hold or PostgreSQL pessimistic‑lock fallback.<br>`api/src/index.ts` – registers the Lua script and starts the Express server. | Provides distributed concurrency safety and idempotent API replay protection. |
| **Phase 3** | `api/src/routes/checkout.routes.ts` – transitions `HELD → PAYMENT_PENDING` and creates a ledger journal.<br>`api/src/routes/webhook.routes.ts` – Stripe/Razorpay webhook ingestion, HMAC verification, deduplication.<br>`api/src/routes/refund.routes.ts` – initiates a full refund and writes reversing ledger entries. | Implements the checkout flow, external‑payment callback, and financial reversal. |
| **Phase 4** | (Frontend codes see Section 12) – no new backend files. | Completes the full‑stack cycle; the backend is already feature‑complete. |

--- 

## 12. Frontend Code Overview (when to write each file)

| Phase | Files to Create | Purpose |
|-------|----------------|---------|
| **Phase 4** | `frontend/src/store/eventSlice.ts` – Redux slice holding the current event and tier capacities.<br>`frontend/src/store/holdSlice.ts` – holds `holdToken`, `expiresAt`, countdown timer, and expiry flag.<br>`frontend/src/components/CountdownTimer.tsx` – displays `MM:SS` countdown, locks form on expiry.<br>`frontend/src/pages/CheckoutPage.tsx` – UI for completing payment, uses the hold token and countdown.<br>`frontend/src/pages/AdminDashboardPage.tsx` – RTK Query auto‑polling dashboard showing live capacity and ledger audit.<br>`frontend/src/api/apiSlice.ts` – RTK Query auto‑generated hooks (`useHoldMutation`, `useCheckoutMutation`, `useLedgerAuditQuery`).<br>`frontend/src/baseApi.ts` – optional configureStore setup with api middleware. | Provides the user‑facing React state machine, optim UI updates, and admin monitoring. |

*Full source code for every file listed above is provided in the answer below. Create each file **after the indicated phase** in the roadmap (Section 8.3).*

---