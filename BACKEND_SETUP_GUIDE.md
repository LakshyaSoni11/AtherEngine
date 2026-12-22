# AetherTicket Backend Setup Guide

This is the **only file you need to build the backend**. It contains every backend file, its full code, and the exact commands to run. Nothing has been created for you — create the files below in the order shown.

## 1. What you will build

Node.js + TypeScript backend for a flash-sale ticket engine:

- **Express API** on port `4000` (events, holds, checkout, payment webhooks, refunds, ledger audit)
- **PostgreSQL 16** via Prisma (inventory + reservations + double-entry ledger)
- **Redis 7** with a Lua script for atomic fast-path seat allocation
- **BullMQ worker** that expires stale holds and returns seats
- **Vitest unit tests** + a full **smoke test** script

Safety rules implemented:

1. Redis decrements a tier counter atomically; DB then decrements `available_capacity` with `UPDATE ... WHERE available_capacity >= quantity`. If the DB rejects, Redis is compensated with `INCRBY`. If Redis is unavailable, the DB is the only allocator.
2. Every write to reservations goes through a state machine: `HELD → PAYMENT_PENDING → CONFIRMED → REFUNDED` (or `EXPIRED` / `CANCELLED`).
3. Payment webhooks are HMAC-SHA256 verified and deduplicated by `external_event_id`.
4. Every capture/refund posts balanced double-entry journal lines (`∑ debits = ∑ credits`).
5. Mutating endpoints require `Authorization: Bearer <JWT>` and `Idempotency-Key: <uuid>`; identical retries return the cached response.

## 2. Prerequisites (install first)

| Tool | Version | Check command |
|---|---|---|
| Node.js | 18.17+ | `node -v` |
| npm | 9+ | `npm -v` |
| Docker Desktop + Compose | 24+ / v2 | `docker --version` and `docker compose version` |
| Git (optional) | any | `git --version` |

Open **PowerShell at the project root** (`D:\screenshsots\atherticketEngine`) and confirm:

```powershell
Get-Location
node -v
npm -v
docker compose version
```

## 3. Quickstart (the whole thing in order)

Run the bootstrap commands in §4.1 first, paste the file contents from §5–§10, then run these steps:

```powershell
# 1. Start Postgres and Redis (only these two run in Docker; API and worker run on Node)
docker compose up -d

# 2. Check containers are healthy
docker compose ps

# 3. Install all workspaces (root + api + worker)
npm install

# 4. Copy env template then EDIT values if needed (JWT_SECRET / HMAC_SECRET)
Copy-Item .env.example .env -Force

# 5. Generate Prisma client, create tables and constraints
npx prisma generate
npx prisma migrate deploy

# 6. Create a demo event with 20 seats
npm run seed

# 7. Terminal A: API
npm run dev:api

# 8. Terminal B: worker (new PowerShell window, same folder)
npm run dev:worker

# 9. Terminal C: checks
npm test
npm run token -- 11111111-1111-4111-8111-111111111111 admin
npm run smoke
```

If `docker compose ps` shows `healthy` for both services and `npm run smoke` prints `"ok": true`, the backend is complete.

## 4. File map (create these files)

```text
atherticketEngine/
├── .env.example                          (already exists — replace with §5.1 content)
├── .env                                  (copy of .env.example — do not commit)
├── package.json                          §5.2
├── tsconfig.base.json                    §5.3
├── docker-compose.yml                    §5.4
├── prisma/
│   ├── schema.prisma                     §6.1
│   └── migrations/
│       ├── migration_lock.toml           §6.2
│       └── 20240101000000_init/
│           └── migration.sql             §6.3
├── api/
│   ├── package.json                      §7.1
│   ├── tsconfig.json                     §7.2
│   └── src/
│       ├── index.ts                      §7.3
│       ├── app.ts                        §7.4
│       ├── config.ts                     §7.5
│       ├── lib/
│       │   ├── prisma.ts                 §7.6
│       │   ├── redis.ts                  §7.7
│       │   ├── lua.ts                    §7.8
│       │   └── queue.ts                  §7.9
│       ├── utils/
│       │   ├── constants.ts              §7.10
│       │   ├── errors.ts                 §7.11
│       │   ├── generateHash.ts           §7.12
│       │   ├── zodSchemas.ts             §7.13
│       │   ├── stateMachine.ts           §7.14
│       │   └── ledgerMath.ts             §7.15
│       ├── middleware/
│       │   ├── auth.middleware.ts        §7.16
│       │   ├── idempotency.middleware.ts §7.17
│       │   └── error.middleware.ts       §7.18
│       ├── services/
│       │   ├── event.service.ts          §7.19
│       │   ├── hold.service.ts           §7.20
│       │   ├── payment.service.ts        §7.21
│       │   └── ledger.service.ts         §7.22
│       ├── controllers/
│       │   ├── auth.controller.ts        §7.23
│       │   ├── event.controller.ts       §7.24
│       │   ├── hold.controller.ts        §7.25
│       │   ├── checkout.controller.ts    §7.26
│       │   ├── webhook.controller.ts     §7.27
│       │   ├── refund.controller.ts      §7.28
│       │   └── admin.controller.ts       §7.29
│       ├── routes/
│       │   ├── auth.routes.ts            §7.30
│       │   ├── event.routes.ts           §7.31
│       │   ├── hold.routes.ts            §7.32
│       │   ├── checkout.routes.ts        §7.33
│       │   ├── webhook.routes.ts         §7.34
│       │   ├── refund.routes.ts          §7.35
│       │   └── admin.routes.ts           §7.36
│       └── types/
│           └── express.d.ts              §7.37
├── worker/
│   ├── package.json                      §8.1
│   ├── tsconfig.json                     §8.2
│   └── src/
│       ├── index.ts                      §8.3
│       ├── config.ts                     §8.4
│       ├── jobs/holdExpiry.job.ts        §8.5
│       ├── listeners/holdExpiry.listener.ts §8.6
│       └── utils/
│           ├── db.ts                     §8.7
│           └── redis.ts                  §8.8
├── scripts/
│   ├── seed.ts                           §9.1
│   ├── mintToken.ts                      §9.2
│   └── smoke.ts                          §9.3
└── api/tests/unit/
    ├── reservationStateMachine.test.ts   §10.1
    ├── ledgerArithmetic.test.ts          §10.2
    └── hmacSha256.test.ts                §10.3
```

Windows creation shortcut (PowerShell, from the project root) — run once before pasting code:

```powershell
$dirs = @(
  'prisma\migrations\20240101000000_init',
  'api\src\lib', 'api\src\utils', 'api\src\middleware', 'api\src\services',
  'api\src\controllers', 'api\src\routes', 'api\src\types', 'api\tests\unit',
  'worker\src\jobs', 'worker\src\listeners', 'worker\src\utils', 'scripts'
)
foreach ($d in $dirs) { New-Item -ItemType Directory -Force -Path $d | Out-Null }
```

### 4.1 Commands that initialize the config files

These commands create the *real* config skeletons (`package.json`, `tsconfig*.json`, `.env`, Prisma migration files). After running them, paste the exact contents from §5.2, §5.3, §7.1, §7.2, §8.1 and §8.2 over the generated defaults.

```powershell
# 1. package.json scaffolds — npm init creates these files
npm init -y
npm init --prefix api -y
npm init --prefix worker -y

# Optional: fill those package.json files via CLI instead of pasting §5.2 / §7.1 / §8.1
npm pkg set name=aeterticket-engine private=true version=1.0.0 'workspaces[0]=api' 'workspaces[1]=worker'
npm pkg set "scripts.prisma:generate=prisma generate" "scripts.db:migrate=prisma migrate deploy" "scripts.dev:api=npm run dev --workspace api" "scripts.dev:worker=npm run dev --workspace worker" "scripts.build=npm run build --workspaces --if-present" "scripts.typecheck=npm run typecheck --workspaces --if-present" "scripts.test=npm run test --workspace api" "scripts.seed=tsx scripts/seed.ts" "scripts.token=tsx scripts/mintToken.ts" "scripts.smoke=tsx scripts/smoke.ts"
npm pkg set 'dependencies.@prisma/client=^5.22.0' 'dependencies.dotenv=^16.4.5' 'dependencies.jsonwebtoken=^9.0.2'
npm pkg set 'devDependencies.@types/jsonwebtoken=^9.0.7' 'devDependencies.@types/node=^22.9.0' 'devDependencies.prisma=^5.22.0' 'devDependencies.tsx=^4.19.2' 'devDependencies.typescript=^5.6.3'
npm pkg set --prefix api 'name=@aeterticket/api' private=true version=1.0.0 'main=dist/index.js'
npm pkg set --prefix api "scripts.dev=tsx watch src/index.ts" "scripts.build=tsc -p tsconfig.json" "scripts.start=node dist/index.js" "scripts.typecheck=tsc -p tsconfig.json --noEmit" "scripts.test=vitest run"
npm pkg set --prefix api 'dependencies.@prisma/client=^5.22.0' 'dependencies.bullmq=^5.28.0' 'dependencies.cors=^2.8.5' 'dependencies.dotenv=^16.4.5' 'dependencies.express=^4.21.2' 'dependencies.ioredis=^5.4.1' 'dependencies.jsonwebtoken=^9.0.2' 'dependencies.zod=^3.23.8'
npm pkg set --prefix api 'devDependencies.@types/cors=^2.8.17' 'devDependencies.@types/express=^4.17.21' 'devDependencies.@types/jsonwebtoken=^9.0.7' 'devDependencies.@types/node=^22.9.0' 'devDependencies.tsx=^4.19.2' 'devDependencies.typescript=^5.6.3' 'devDependencies.vitest=^2.1.5'
npm pkg set --prefix worker 'name=@aeterticket/worker' private=true version=1.0.0 'main=dist/index.js'
npm pkg set --prefix worker "scripts.dev=tsx watch src/index.ts" "scripts.build=tsc -p tsconfig.json" "scripts.start=node dist/index.js" "scripts.typecheck=tsc -p tsconfig.json --noEmit"
npm pkg set --prefix worker 'dependencies.@prisma/client=^5.22.0' 'dependencies.bullmq=^5.28.0' 'dependencies.dotenv=^16.4.5' 'dependencies.ioredis=^5.4.1'
npm pkg set --prefix worker 'devDependencies.@types/node=^22.9.0' 'devDependencies.tsx=^4.19.2' 'devDependencies.typescript=^5.6.3'

# 2. Install dependencies — needed before npx tsc / npx prisma work
npm install

# 3. tsconfig scaffolds — overwrite with §5.3 / §7.2 / §8.2 afterwards
npx tsc --init
Rename-Item -LiteralPath tsconfig.json -NewName tsconfig.base.json -Force
Push-Location .\api; npx tsc --init; Pop-Location
Push-Location .\worker; npx tsc --init; Pop-Location

# 4. Environment + Prisma migration files
Copy-Item .env.example .env -Force
New-Item -ItemType Directory -Force -Path prisma\migrations\20240101000000_init | Out-Null
New-Item -ItemType File -Force -Path `
  prisma\schema.prisma, `
  prisma\migrations\migration_lock.toml, `
  prisma\migrations\20240101000000_init\migration.sql | Out-Null
```

There is no CLI generator for the `.ts` source files — create them with your editor when you paste the code blocks, or use this pattern for any path from the §4 map:

```powershell
New-Item -ItemType File -Force -Path api\src\index.ts, api\src\app.ts, api\src\config.ts | Out-Null
```

The optional `npm pkg set` block fills every dependency/script via CLI; skipping it and pasting §5.2 / §7.1 / §8.1 gives the same result. `npm init -y` otherwise leaves default fields (`license`, etc.) and `npx tsc --init` writes a large commented config — replace those completely with the JSON blocks in this guide.

## 5. Root configuration files

### 5.1 `.env.example` (and `.env`)

Replace the contents of the existing `.env.example`, then copy it to `.env`:

```env
# ==== General ====
NODE_ENV=development
PORT=4000
JWT_SECRET=dev-secret-change-me
HMAC_SECRET=dev-hmac-secret-change-me

# ==== PostgreSQL ====
DATABASE_URL="postgresql://aeterticket:password@localhost:5432/aeterticket?schema=public"

# ==== Redis ====
REDIS_URL="redis://localhost:6379"

# ==== BullMQ ====
BULLMQ_REDIS_URL="redis://localhost:6379"

# ==== Security ====
IDEMPOTENCY_KEY_SALT=dev-salt-change-me
```

```powershell
Copy-Item .env.example .env -Force
```

Prisma and both Node processes load **this root `.env` explicitly** (see §7.5 and §8.4), so it works even when npm runs a workspace with a different current directory.

### 5.2 `package.json`

```json
{
  "name": "aeterticket-engine",
  "private": true,
  "version": "1.0.0",
  "workspaces": [
    "api",
    "worker"
  ],
  "scripts": {
    "prisma:generate": "prisma generate",
    "db:migrate": "prisma migrate deploy",
    "dev:api": "npm run dev --workspace api",
    "dev:worker": "npm run dev --workspace worker",
    "build": "npm run build --workspaces --if-present",
    "typecheck": "npm run typecheck --workspaces --if-present",
    "test": "npm run test --workspace api",
    "seed": "tsx scripts/seed.ts",
    "token": "tsx scripts/mintToken.ts",
    "smoke": "tsx scripts/smoke.ts"
  },
  "dependencies": {
    "@prisma/client": "^5.22.0",
    "dotenv": "^16.4.5",
    "jsonwebtoken": "^9.0.2"
  },
  "devDependencies": {
    "@types/jsonwebtoken": "^9.0.7",
    "@types/node": "^22.9.0",
    "prisma": "^5.22.0",
    "tsx": "^4.19.2",
    "typescript": "^5.6.3"
  }
}
```

### 5.3 `tsconfig.base.json`

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "CommonJS",
    "moduleResolution": "Node",
    "lib": ["ES2022"],
    "strict": true,
    "esModuleInterop": true,
    "forceConsistentCasingInFileNames": true,
    "skipLibCheck": true,
    "resolveJsonModule": true,
    "sourceMap": true,
    "noEmitOnError": true
  }
}
```

### 5.4 `docker-compose.yml`

```yaml
services:
  postgres:
    image: postgres:16-alpine
    container_name: aeterticket-postgres
    environment:
      POSTGRES_DB: aeterticket
      POSTGRES_USER: aeterticket
      POSTGRES_PASSWORD: password
    ports:
      - "5432:5432"
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U aeterticket -d aeterticket"]
      interval: 5s
      timeout: 5s
      retries: 10
    volumes:
      - pg_data:/var/lib/postgresql/data

  redis:
    image: redis:7-alpine
    container_name: aeterticket-redis
    ports:
      - "6379:6379"
    healthcheck:
      test: ["CMD", "redis-cli", "ping"]
      interval: 5s
      timeout: 5s
      retries: 10

volumes:
  pg_data:
```

Redis intentionally has **no volume**: recreating the container clears the availability mirror, which the API rebuilds from the DB on the next hold. PostgreSQL data survives restarts.

## 6. Database files

### 6.1 `prisma/schema.prisma`

```prisma
generator client {
  provider = "prisma-client-js"
}

datasource db {
  provider = "postgresql"
  url      = env("DATABASE_URL")
}

enum EventStatus {
  DRAFT
  PUBLISHED
  COMPLETED
  ARCHIVED
}

enum ReservationStatus {
  HELD
  PAYMENT_PENDING
  CONFIRMED
  EXPIRED
  REFUNDED
  CANCELLED
}

enum JournalType {
  CAPTURE
  REFUND
  FEE
}

enum LedgerAccount {
  BUYER_CLEARING
  ORGANIZER_PAYABLE
  PLATFORM_REVENUE
  REFUNDS_EXPENSE
}

enum LedgerDirection {
  DEBIT
  CREDIT
}

model Event {
  id             String           @id @default(uuid()) @db.Uuid
  title          String           @db.VarChar(255)
  startsAt       DateTime         @map("starts_at") @db.Timestamptz(6)
  saleOpensAt    DateTime         @map("sale_opens_at") @db.Timestamptz(6)
  holdTtlSeconds Int              @default(300) @map("hold_ttl_seconds")
  status         EventStatus      @default(DRAFT)
  createdAt      DateTime         @default(now()) @map("created_at") @db.Timestamptz(6)
  updatedAt      DateTime         @updatedAt @map("updated_at") @db.Timestamptz(6)
  tiers          TicketTier[]
  reservations   Reservation[]

  @@map("events")
}

model TicketTier {
  id                String       @id @default(uuid()) @db.Uuid
  eventId           String       @map("event_id") @db.Uuid
  name              String       @db.VarChar(100)
  totalCapacity     Int          @map("total_capacity")
  availableCapacity Int          @map("available_capacity")
  priceMinor        Int          @map("price_minor")
  version           Int          @default(1)
  event             Event        @relation(fields: [eventId], references: [id], onDelete: Cascade)
  reservations      Reservation[]

  @@index([eventId])
  @@map("ticket_tiers")
}

model Reservation {
  id             String            @id @default(uuid()) @db.Uuid
  userId         String            @map("user_id") @db.Uuid
  tierId         String            @map("tier_id") @db.Uuid
  quantity       Int
  unitPriceMinor Int               @map("unit_price_minor")
  status         ReservationStatus @default(HELD)
  expiresAt      DateTime          @map("expires_at") @db.Timestamptz(6)
  confirmedAt    DateTime?         @map("confirmed_at") @db.Timestamptz(6)
  version        Int               @default(1)
  createdAt      DateTime          @default(now()) @map("created_at") @db.Timestamptz(6)
  updatedAt      DateTime          @updatedAt @map("updated_at") @db.Timestamptz(6)
  tier           TicketTier        @relation(fields: [tierId], references: [id], onDelete: Restrict)
  journals       LedgerJournal[]

  @@index([userId])
  @@index([status, expiresAt])
  @@map("reservations")
}

model IdempotencyKey {
  id             String    @id @default(uuid()) @db.Uuid
  key            String    @db.VarChar(255)
  userId         String    @map("user_id") @db.Uuid
  endpoint       String    @db.VarChar(255)
  requestHash    String    @map("request_hash") @db.Char(64)
  responseStatus Int?      @map("response_status")
  responseBody   Json?     @map("response_body")
  lockedAt       DateTime  @default(now()) @map("locked_at") @db.Timestamptz(6)
  createdAt      DateTime  @default(now()) @map("created_at") @db.Timestamptz(6)

  @@unique([userId, key])
  @@map("idempotency_keys")
}

model LedgerJournal {
  id            String        @id @default(uuid()) @db.Uuid
  reservationId String        @map("reservation_id") @db.Uuid
  type          JournalType
  description   String        @db.Text
  createdAt     DateTime      @default(now()) @map("created_at") @db.Timestamptz(6)
  reservation   Reservation   @relation(fields: [reservationId], references: [id], onDelete: Restrict)
  entries       LedgerEntry[]

  @@index([reservationId])
  @@map("ledger_journals")
}

model LedgerEntry {
  id          String          @id @default(uuid()) @db.Uuid
  journalId   String          @map("journal_id") @db.Uuid
  accountCode LedgerAccount   @map("account_code")
  direction   LedgerDirection
  amountMinor Int             @map("amount_minor")
  createdAt   DateTime        @default(now()) @map("created_at") @db.Timestamptz(6)
  journal     LedgerJournal   @relation(fields: [journalId], references: [id], onDelete: Restrict)

  @@index([journalId])
  @@map("ledger_entries")
}

model WebhookEvent {
  id               String   @id @default(uuid()) @db.Uuid
  externalEventId  String   @unique @map("external_event_id") @db.VarChar(255)
  provider         String   @db.VarChar(50)
  payload          Json
  processedAt      DateTime @default(now()) @map("processed_at") @db.Timestamptz(6)

  @@map("webhook_events")
}
```

### 6.2 `prisma/migrations/migration_lock.toml`

```toml
# Please do not edit this file manually
provider = "postgresql"
```

### 6.3 `prisma/migrations/20240101000000_init/migration.sql`

This migration matches the schema above **and adds the CHECK constraints** that Prisma schema syntax cannot express.

```sql
CREATE TYPE "EventStatus" AS ENUM ('DRAFT', 'PUBLISHED', 'COMPLETED', 'ARCHIVED');
CREATE TYPE "ReservationStatus" AS ENUM ('HELD', 'PAYMENT_PENDING', 'CONFIRMED', 'EXPIRED', 'REFUNDED', 'CANCELLED');
CREATE TYPE "JournalType" AS ENUM ('CAPTURE', 'REFUND', 'FEE');
CREATE TYPE "LedgerAccount" AS ENUM ('BUYER_CLEARING', 'ORGANIZER_PAYABLE', 'PLATFORM_REVENUE', 'REFUNDS_EXPENSE');
CREATE TYPE "LedgerDirection" AS ENUM ('DEBIT', 'CREDIT');

CREATE TABLE "events" (
    "id" UUID NOT NULL,
    "title" VARCHAR(255) NOT NULL,
    "starts_at" TIMESTAMPTZ(6) NOT NULL,
    "sale_opens_at" TIMESTAMPTZ(6) NOT NULL,
    "hold_ttl_seconds" INTEGER NOT NULL DEFAULT 300,
    "status" "EventStatus" NOT NULL DEFAULT 'DRAFT',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    CONSTRAINT "events_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ticket_tiers" (
    "id" UUID NOT NULL,
    "event_id" UUID NOT NULL,
    "name" VARCHAR(100) NOT NULL,
    "total_capacity" INTEGER NOT NULL,
    "available_capacity" INTEGER NOT NULL,
    "price_minor" INTEGER NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    CONSTRAINT "ticket_tiers_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ticket_tiers_available_non_negative" CHECK ("available_capacity" >= 0),
    CONSTRAINT "ticket_tiers_available_le_total" CHECK ("available_capacity" <= "total_capacity"),
    CONSTRAINT "ticket_tiers_price_non_negative" CHECK ("price_minor" >= 0)
);

CREATE TABLE "reservations" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "tier_id" UUID NOT NULL,
    "quantity" INTEGER NOT NULL,
    "unit_price_minor" INTEGER NOT NULL,
    "status" "ReservationStatus" NOT NULL DEFAULT 'HELD',
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "confirmed_at" TIMESTAMPTZ(6),
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    CONSTRAINT "reservations_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "reservations_quantity_positive" CHECK ("quantity" > 0),
    CONSTRAINT "reservations_unit_price_non_negative" CHECK ("unit_price_minor" >= 0)
);

CREATE TABLE "idempotency_keys" (
    "id" UUID NOT NULL,
    "key" VARCHAR(255) NOT NULL,
    "user_id" UUID NOT NULL,
    "endpoint" VARCHAR(255) NOT NULL,
    "request_hash" CHAR(64) NOT NULL,
    "response_status" INTEGER,
    "response_body" JSONB,
    "locked_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "idempotency_keys_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ledger_journals" (
    "id" UUID NOT NULL,
    "reservation_id" UUID NOT NULL,
    "type" "JournalType" NOT NULL,
    "description" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ledger_journals_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ledger_entries" (
    "id" UUID NOT NULL,
    "journal_id" UUID NOT NULL,
    "account_code" "LedgerAccount" NOT NULL,
    "direction" "LedgerDirection" NOT NULL,
    "amount_minor" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ledger_entries_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ledger_entries_amount_positive" CHECK ("amount_minor" > 0)
);

CREATE TABLE "webhook_events" (
    "id" UUID NOT NULL,
    "external_event_id" VARCHAR(255) NOT NULL,
    "provider" VARCHAR(50) NOT NULL,
    "payload" JSONB NOT NULL,
    "processed_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "webhook_events_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "ticket_tiers_event_id_idx" ON "ticket_tiers"("event_id");
CREATE INDEX "reservations_user_id_idx" ON "reservations"("user_id");
CREATE INDEX "reservations_status_expires_at_idx" ON "reservations"("status", "expires_at");
CREATE INDEX "ledger_journals_reservation_id_idx" ON "ledger_journals"("reservation_id");
CREATE INDEX "ledger_entries_journal_id_idx" ON "ledger_entries"("journal_id");
CREATE UNIQUE INDEX "idempotency_keys_user_id_key_key" ON "idempotency_keys"("user_id", "key");
CREATE UNIQUE INDEX "webhook_events_external_event_id_key" ON "webhook_events"("external_event_id");

ALTER TABLE "ticket_tiers" ADD CONSTRAINT "ticket_tiers_event_id_fkey"
  FOREIGN KEY ("event_id") REFERENCES "events"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "reservations" ADD CONSTRAINT "reservations_tier_id_fkey"
  FOREIGN KEY ("tier_id") REFERENCES "ticket_tiers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ledger_journals" ADD CONSTRAINT "ledger_journals_reservation_id_fkey"
  FOREIGN KEY ("reservation_id") REFERENCES "reservations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_journal_id_fkey"
  FOREIGN KEY ("journal_id") REFERENCES "ledger_journals"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
```

Run (from root):

```powershell
npx prisma validate
npx prisma generate
npx prisma migrate deploy
```

`prisma validate` must print `The schema at prisma/schema.prisma is valid 🚀`. If you change `schema.prisma` later, use `npx prisma migrate dev --name <name>` from the root instead of editing SQL by hand.

## 7. API service (`api/`)

### 7.1 `api/package.json`

```json
{
  "name": "@aeterticket/api",
  "private": true,
  "version": "1.0.0",
  "main": "dist/index.js",
  "scripts": {
    "dev": "tsx watch src/index.ts",
    "build": "tsc -p tsconfig.json",
    "start": "node dist/index.js",
    "typecheck": "tsc -p tsconfig.json --noEmit",
    "test": "vitest run"
  },
  "dependencies": {
    "@prisma/client": "^5.22.0",
    "bullmq": "^5.28.0",
    "cors": "^2.8.5",
    "dotenv": "^16.4.5",
    "express": "^4.21.2",
    "ioredis": "^5.4.1",
    "jsonwebtoken": "^9.0.2",
    "zod": "^3.23.8"
  },
  "devDependencies": {
    "@types/cors": "^2.8.17",
    "@types/express": "^4.17.21",
    "@types/jsonwebtoken": "^9.0.7",
    "@types/node": "^22.9.0",
    "tsx": "^4.19.2",
    "typescript": "^5.6.3",
    "vitest": "^2.1.5"
  }
}
```

### 7.2 `api/tsconfig.json`

```json
{
  "extends": "../tsconfig.base.json",
  "compilerOptions": {
    "outDir": "dist",
    "rootDir": "src"
  },
  "include": ["src/**/*.ts", "src/**/*.d.ts"]
}
```

### 7.3 `api/src/index.ts`

```ts
import { config } from './config';
import { createApp } from './app';
import { prisma } from './lib/prisma';
import { redis } from './lib/redis';
import { holdExpiryQueue } from './lib/queue';

async function main(): Promise<void> {
  const app = createApp();
  const server = app.listen(config.port, () => {
    console.log(`[api] listening on http://localhost:${config.port}`);
    console.log('[api] health: GET /health');
  });

  const shutdown = async (signal: string): Promise<void> => {
    console.log(`[api] ${signal} received, shutting down`);
    server.close(async () => {
      await Promise.allSettled([prisma.$disconnect(), redis.quit(), holdExpiryQueue.close()]);
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[api] failed to start', err);
  process.exit(1);
});
```

### 7.4 `api/src/app.ts`

```ts
import express from 'express';
import cors from 'cors';
import { errorHandler, notFoundHandler } from './middleware/error.middleware';
import authRoutes from './routes/auth.routes';
import eventRoutes from './routes/event.routes';
import holdRoutes from './routes/hold.routes';
import checkoutRoutes from './routes/checkout.routes';
import webhookRoutes from './routes/webhook.routes';
import refundRoutes from './routes/refund.routes';
import adminRoutes from './routes/admin.routes';

export function createApp(): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(cors());

  app.get('/health', (_req, res) => {
    res.status(200).json({ status: 'ok', service: 'aeterticket-api' });
  });

  // Webhooks need the RAW body for HMAC verification, so mount before express.json().
  app.use('/api/v1/webhooks', express.raw({ type: 'application/json', limit: '1mb' }), webhookRoutes);

  app.use(express.json({ limit: '1mb' }));
  app.use('/api/v1/auth', authRoutes);
  app.use('/api/v1/events', eventRoutes);
  app.use('/api/v1/holds', holdRoutes);
  app.use('/api/v1/checkout', checkoutRoutes);
  app.use('/api/v1/refunds', refundRoutes);
  app.use('/api/v1/admin', adminRoutes);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
```

### 7.5 `api/src/config.ts`

Note the explicit `.env` path: `api/src/../..` is the project root, and `api/dist/../..` is also the project root.

```ts
import path from 'node:path';
import dotenv from 'dotenv';

dotenv.config({ path: path.resolve(__dirname, '..', '..', '.env') });

const requiredEnvVars = ['DATABASE_URL', 'REDIS_URL', 'JWT_SECRET', 'HMAC_SECRET'] as const;
for (const name of requiredEnvVars) {
  if (!process.env[name]) {
    throw new Error(`Missing required environment variable: ${name} (copy .env.example to .env)`);
  }
}

export const config = {
  nodeEnv: process.env.NODE_ENV ?? 'development',
  port: Number(process.env.PORT ?? 4000),
  databaseUrl: process.env.DATABASE_URL as string,
  redisUrl: process.env.REDIS_URL as string,
  bullmqRedisUrl: process.env.BULLMQ_REDIS_URL ?? (process.env.REDIS_URL as string),
  jwtSecret: process.env.JWT_SECRET as string,
  hmacSecret: process.env.HMAC_SECRET as string,
  idempotencySalt: process.env.IDEMPOTENCY_KEY_SALT ?? '',
  platformFeeBps: 1000,
  holdQueueName: 'hold-expiry',
} as const;
```

### 7.6 `api/src/lib/prisma.ts`

```ts
import { PrismaClient } from '@prisma/client';

export const prisma = new PrismaClient();
```

### 7.7 `api/src/lib/redis.ts`

`enableOfflineQueue: false` makes commands fail fast when Redis is down so the DB fallback can take over.

```ts
import Redis from 'ioredis';
import { config } from '../config';
import { HOLD_TICKETS_LUA } from './lua';

export const redis = new Redis(config.redisUrl, {
  maxRetriesPerRequest: 1,
  enableOfflineQueue: false,
  connectTimeout: 2000,
  commandTimeout: 2000,
  retryStrategy: (times) => Math.min(times * 200, 1000),
});

redis.on('error', (err) => console.error('[api][redis]', err.message));

redis.defineCommand('holdTickets', {
  numberOfKeys: 1,
  lua: HOLD_TICKETS_LUA,
});

export const tierKey = (tierId: string): string => `tier:${tierId}:available`;

type RedisWithHold = {
  holdTickets: (key: string, quantity: number) => Promise<number>;
};

export function tryHoldInRedis(tierId: string, quantity: number): Promise<number> {
  return (redis as unknown as RedisWithHold).holdTickets(tierKey(tierId), quantity);
}
```

### 7.8 `api/src/lib/lua.ts`

Return codes: `-1` = key missing (initialize from DB), `-2` = sold out, `>= 0` = remaining capacity after decrement.

```ts
export const HOLD_TICKETS_LUA = `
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
`;
```

### 7.9 `api/src/lib/queue.ts`

```ts
import { Queue } from 'bullmq';
import IORedis from 'ioredis';
import { config } from '../config';

const connection = new IORedis(config.bullmqRedisUrl, { maxRetriesPerRequest: null });
connection.on('error', (err) => console.error('[api][bullmq]', err.message));

export const holdExpiryQueue = new Queue<{ reservationId: string }>(config.holdQueueName, {
  connection,
});

export async function enqueueHoldExpiry(reservationId: string, ttlSeconds: number): Promise<void> {
  await holdExpiryQueue.add(
    'expire-hold',
    { reservationId },
    {
      delay: ttlSeconds * 1000 + 100,
      jobId: `hold-expire-${reservationId}`,
      removeOnComplete: 1000,
      removeOnFail: 1000,
    },
  );
}
```

### 7.10 `api/src/utils/constants.ts`

```ts
export const API_PREFIX = '/api/v1';
export const MAX_HOLD_QUANTITY = 10;
export const DEFAULT_HOLD_TTL_SECONDS = 300;
export const PLATFORM_FEE_BASIS_POINTS = 1000;
export const CURRENCY = 'usd';
```

### 7.11 `api/src/utils/errors.ts`

```ts
export class AppError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = 'AppError';
  }
}
```

### 7.12 `api/src/utils/generateHash.ts`

```ts
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const object = value as Record<string, unknown>;
  return `{${Object.keys(object)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(object[key])}`)
    .join(',')}}`;
}

export function hashRequest(body: unknown): string {
  return createHash('sha256').update(stableStringify(body ?? {})).digest('hex');
}

export function signHmacSha256(payload: string | Buffer, secret: string): string {
  return createHmac('sha256', secret).update(payload).digest('hex');
}

export function verifyHmacSha256(
  payload: string | Buffer,
  signatureHex: string,
  secret: string,
): boolean {
  if (!/^[0-9a-f]{64}$/i.test(signatureHex)) return false;
  const expected = Buffer.from(signHmacSha256(payload, secret), 'hex');
  const provided = Buffer.from(signatureHex, 'hex');
  return expected.length === provided.length && timingSafeEqual(expected, provided);
}
```

`IDEMPOTENCY_KEY_SALT` is present in `.env` for future deployments, but the hash above is already keyed by `user_id`; do not rotate it while in-flight requests exist.

### 7.13 `api/src/utils/zodSchemas.ts`

```ts
import { z } from 'zod';
import { MAX_HOLD_QUANTITY } from './constants';

export const uuidSchema = z.string().uuid();

export const idParamSchema = z.object({ id: uuidSchema });

export const tokenRequestSchema = z.object({
  user_id: uuidSchema,
  role: z.enum(['user', 'admin']).default('user'),
});

export const holdBodySchema = z.object({
  event_id: uuidSchema,
  tier_id: uuidSchema,
  quantity: z.number().int().min(1).max(MAX_HOLD_QUANTITY),
});

export const checkoutBodySchema = z.object({
  reservation_id: uuidSchema,
  hold_token: uuidSchema,
});

export const refundBodySchema = z.object({
  reservation_id: uuidSchema,
});

export const paymentWebhookSchema = z.object({
  external_event_id: z.string().min(1).max(255),
  type: z.enum(['payment.succeeded', 'payment.failed']),
  reservation_id: uuidSchema,
  amount_minor: z.number().int().positive(),
  payment_intent_id: z.string().min(1).optional(),
});
```

### 7.14 `api/src/utils/stateMachine.ts`

```ts
import { AppError } from './errors';

export type ReservationStatusValue =
  | 'HELD'
  | 'PAYMENT_PENDING'
  | 'CONFIRMED'
  | 'EXPIRED'
  | 'REFUNDED'
  | 'CANCELLED';

export const RESERVATION_TRANSITIONS: Record<
  ReservationStatusValue,
  readonly ReservationStatusValue[]
> = {
  HELD: ['PAYMENT_PENDING', 'EXPIRED', 'CANCELLED'],
  PAYMENT_PENDING: ['CONFIRMED', 'CANCELLED'],
  CONFIRMED: ['REFUNDED'],
  EXPIRED: [],
  REFUNDED: [],
  CANCELLED: [],
};

export function canTransition(from: ReservationStatusValue, to: ReservationStatusValue): boolean {
  return RESERVATION_TRANSITIONS[from].includes(to);
}

export function assertTransition(from: ReservationStatusValue, to: ReservationStatusValue): void {
  if (!canTransition(from, to)) {
    throw new AppError(409, `Invalid reservation transition: ${from} -> ${to}`);
  }
}
```

### 7.15 `api/src/utils/ledgerMath.ts`

Pure functions. Amounts are integer **minor units** (cents/paise); fee is 10% floored.

```ts
import { PLATFORM_FEE_BASIS_POINTS } from './constants';

export type LedgerAccountValue =
  | 'BUYER_CLEARING'
  | 'ORGANIZER_PAYABLE'
  | 'PLATFORM_REVENUE'
  | 'REFUNDS_EXPENSE';

export type LedgerDirectionValue = 'DEBIT' | 'CREDIT';

export type LedgerLine = {
  accountCode: LedgerAccountValue;
  direction: LedgerDirectionValue;
  amountMinor: number;
};

export function splitCaptureAmount(
  totalMinor: number,
  feeBps: number = PLATFORM_FEE_BASIS_POINTS,
): { feeMinor: number; organizerMinor: number } {
  if (!Number.isInteger(totalMinor) || totalMinor <= 0) {
    throw new Error('totalMinor must be a positive integer');
  }
  const feeMinor = Math.floor((totalMinor * feeBps) / 10_000);
  if (feeMinor >= totalMinor) throw new Error('feeBps must leave a positive organizer amount');
  return { feeMinor, organizerMinor: totalMinor - feeMinor };
}

export function captureLines(
  totalMinor: number,
  feeBps: number = PLATFORM_FEE_BASIS_POINTS,
): LedgerLine[] {
  const { feeMinor, organizerMinor } = splitCaptureAmount(totalMinor, feeBps);
  const lines: LedgerLine[] = [
    { accountCode: 'BUYER_CLEARING', direction: 'DEBIT', amountMinor: totalMinor },
    { accountCode: 'ORGANIZER_PAYABLE', direction: 'CREDIT', amountMinor: organizerMinor },
  ];
  if (feeMinor > 0) {
    lines.push({ accountCode: 'PLATFORM_REVENUE', direction: 'CREDIT', amountMinor: feeMinor });
  }
  return lines;
}

export function refundLines(
  totalMinor: number,
  feeBps: number = PLATFORM_FEE_BASIS_POINTS,
): LedgerLine[] {
  const { feeMinor, organizerMinor } = splitCaptureAmount(totalMinor, feeBps);
  const lines: LedgerLine[] = [
    { accountCode: 'BUYER_CLEARING', direction: 'CREDIT', amountMinor: totalMinor },
    { accountCode: 'ORGANIZER_PAYABLE', direction: 'DEBIT', amountMinor: organizerMinor },
  ];
  if (feeMinor > 0) {
    lines.push({ accountCode: 'PLATFORM_REVENUE', direction: 'DEBIT', amountMinor: feeMinor });
  }
  return lines;
}

export function isBalanced(lines: LedgerLine[]): boolean {
  let debits = 0;
  let credits = 0;
  for (const line of lines) {
    if (line.amountMinor <= 0) return false;
    if (line.direction === 'DEBIT') debits += line.amountMinor;
    else credits += line.amountMinor;
  }
  return debits === credits;
}
```

### 7.16 `api/src/middleware/auth.middleware.ts`

```ts
import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { config } from '../config';
import type { AuthUser } from '../types/express';
import { AppError } from '../utils/errors';
import { uuidSchema } from '../utils/zodSchemas';

export function requireAuth(req: Request, _res: Response, next: NextFunction): void {
  const header = req.header('authorization');
  if (!header?.startsWith('Bearer ')) {
    next(new AppError(401, 'Missing Authorization: Bearer <token> header'));
    return;
  }

  try {
    const payload = jwt.verify(header.slice(7), config.jwtSecret) as jwt.JwtPayload;
    if (typeof payload.sub !== 'string' || !uuidSchema.safeParse(payload.sub).success) {
      throw new Error('Bad token subject');
    }
    const user: AuthUser = {
      userId: payload.sub,
      role: payload.role === 'admin' ? 'admin' : 'user',
    };
    req.user = user;
    next();
  } catch {
    next(new AppError(401, 'Invalid or expired token'));
  }
}

export function requireAdmin(req: Request, _res: Response, next: NextFunction): void {
  if (!req.user) {
    next(new AppError(401, 'Authentication required'));
    return;
  }
  if (req.user.role !== 'admin') {
    next(new AppError(403, 'Admin role required'));
    return;
  }
  next();
}
```

### 7.17 `api/src/middleware/idempotency.middleware.ts`

Must run **after** `requireAuth` so `req.user` exists. A `(user_id, key)` pair may be used only once; replaying with the same body returns the stored response; replaying with a different body returns `409`.

```ts
import type { NextFunction, Request, Response } from 'express';
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { AppError } from '../utils/errors';
import { hashRequest } from '../utils/generateHash';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function idempotency(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    if (!req.user) throw new AppError(401, 'Authentication required before idempotency check');

    const key = req.header('idempotency-key');
    if (!key) throw new AppError(400, 'Idempotency-Key header is required');
    if (!UUID_V4.test(key)) throw new AppError(400, 'Idempotency-Key must be a UUID v4');

    const endpoint = `${req.method} ${req.baseUrl}${req.path === '/' ? '' : req.path}`;
    const requestHash = hashRequest(req.body);

    let record: { id: string };
    try {
      record = await prisma.idempotencyKey.create({
        data: { key, userId: req.user.userId, endpoint, requestHash },
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const existing = await prisma.idempotencyKey.findUnique({
          where: { userId_key: { userId: req.user.userId, key } },
        });
        if (!existing) throw new AppError(409, 'Idempotency conflict, retry');
        if (existing.endpoint !== endpoint || existing.requestHash !== requestHash) {
          throw new AppError(409, 'Idempotency-Key was already used with a different request');
        }
        if (existing.responseStatus !== null) {
          res.status(existing.responseStatus).json(existing.responseBody);
          return;
        }
        throw new AppError(409, 'A request with this Idempotency-Key is still in progress');
      }
      throw err;
    }

    const originalJson = res.json.bind(res);
    let finalized = false;
    res.json = ((body?: unknown) => {
      if (finalized) return res;
      finalized = true;
      const status = res.statusCode;
      const jsonBody =
        body === null || body === undefined
          ? Prisma.JsonNull
          : (body as Prisma.InputJsonValue);

      const persist =
        status >= 500
          ? prisma.idempotencyKey.delete({ where: { id: record.id } })
          : prisma.idempotencyKey.update({
              where: { id: record.id },
              data: { responseStatus: status, responseBody: jsonBody },
            });

      persist
        .catch((err) => console.error('[idempotency] failed to persist response', err))
        .finally(() => {
          originalJson(body);
        });
      return res;
    }) as typeof res.json;

    next();
  } catch (err) {
    next(err);
  }
}
```

### 7.18 `api/src/middleware/error.middleware.ts`

```ts
import type { NextFunction, Request, Response } from 'express';
import { Prisma } from '@prisma/client';
import { ZodError } from 'zod';
import { AppError } from '../utils/errors';

export function notFoundHandler(_req: Request, res: Response): void {
  res.status(404).json({ error: 'Route not found' });
}

export function errorHandler(
  err: unknown,
  _req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (res.headersSent) {
    next(err);
    return;
  }

  if (err instanceof AppError) {
    res.status(err.statusCode).json({ error: err.message });
    return;
  }

  if (err instanceof ZodError) {
    res.status(422).json({
      error: 'Validation failed',
      details: err.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    });
    return;
  }

  if (err instanceof SyntaxError && 'body' in err) {
    res.status(400).json({ error: 'Invalid JSON body' });
    return;
  }

  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    if (err.code === 'P2002') {
      res.status(409).json({ error: 'Unique constraint violation' });
      return;
    }
    if (err.code === 'P2025') {
      res.status(404).json({ error: 'Resource not found' });
      return;
    }
    if (err.code === 'P2023') {
      res.status(400).json({ error: 'Invalid UUID format' });
      return;
    }
  }

  console.error('[api][error]', err);
  res.status(500).json({ error: 'Internal server error' });
}
```

### 7.19 `api/src/services/event.service.ts`

```ts
import { prisma } from '../lib/prisma';
import { AppError } from '../utils/errors';

export async function getEventById(id: string) {
  const event = await prisma.event.findUnique({
    where: { id },
    include: { tiers: { orderBy: { priceMinor: 'asc' } } },
  });
  if (!event) throw new AppError(404, 'Event not found');

  return {
    id: event.id,
    title: event.title,
    status: event.status,
    starts_at: event.startsAt,
    sale_opens_at: event.saleOpensAt,
    hold_ttl_seconds: event.holdTtlSeconds,
    tiers: event.tiers.map((tier) => ({
      id: tier.id,
      name: tier.name,
      total_capacity: tier.totalCapacity,
      available_capacity: tier.availableCapacity,
      price_minor: tier.priceMinor,
    })),
  };
}
```

### 7.20 `api/src/services/hold.service.ts`

```ts
import { prisma } from '../lib/prisma';
import { enqueueHoldExpiry } from '../lib/queue';
import { redis, tierKey, tryHoldInRedis } from '../lib/redis';
import { AppError } from '../utils/errors';

type HoldInput = { eventId: string; tierId: string; quantity: number };

async function loadSellableTier(input: HoldInput) {
  const tier = await prisma.ticketTier.findFirst({
    where: { id: input.tierId, eventId: input.eventId },
    include: { event: true },
  });
  if (!tier) throw new AppError(404, 'Ticket tier not found for this event');
  if (tier.event.status !== 'PUBLISHED') throw new AppError(409, 'Event is not published');
  if (tier.event.saleOpensAt.getTime() > Date.now()) throw new AppError(409, 'Sale has not opened yet');
  if (tier.event.startsAt.getTime() <= Date.now()) throw new AppError(409, 'Event has already started');
  return tier;
}

async function persistHold(params: {
  tierId: string;
  userId: string;
  quantity: number;
  unitPriceMinor: number;
  holdTtlSeconds: number;
}) {
  const expiresAt = new Date(Date.now() + params.holdTtlSeconds * 1000);

  return prisma.$transaction(async (tx) => {
    const debited = await tx.ticketTier.updateMany({
      where: { id: params.tierId, availableCapacity: { gte: params.quantity } },
      data: { availableCapacity: { decrement: params.quantity }, version: { increment: 1 } },
    });
    if (debited.count === 0) throw new AppError(409, 'Not enough tickets available');

    const reservation = await tx.reservation.create({
      data: {
        userId: params.userId,
        tierId: params.tierId,
        quantity: params.quantity,
        unitPriceMinor: params.unitPriceMinor,
        status: 'HELD',
        expiresAt,
      },
    });

    const tierAfter = await tx.ticketTier.findUniqueOrThrow({
      where: { id: params.tierId },
      select: { availableCapacity: true },
    });
    return { reservation, remainingCapacity: tierAfter.availableCapacity };
  });
}

export async function createHold(userId: string, input: HoldInput) {
  const tier = await loadSellableTier(input);
  let redisDecremented = false;

  try {
    let remaining = await tryHoldInRedis(tier.id, input.quantity);

    if (remaining === -1) {
      const fresh = await prisma.ticketTier.findUnique({
        where: { id: tier.id },
        select: { availableCapacity: true },
      });
      if (fresh) await redis.set(tierKey(tier.id), fresh.availableCapacity, 'NX');
      remaining = await tryHoldInRedis(tier.id, input.quantity);
    }

    if (remaining === -2) throw new AppError(409, 'Not enough tickets available');
    if (remaining >= 0) redisDecremented = true;
  } catch (err) {
    if (err instanceof AppError) throw err;
    console.warn('[holds] Redis fast path unavailable; using DB allocator:', err);
  }

  let persisted: Awaited<ReturnType<typeof persistHold>>;
  try {
    persisted = await persistHold({
      tierId: tier.id,
      userId,
      quantity: input.quantity,
      unitPriceMinor: tier.priceMinor,
      holdTtlSeconds: tier.event.holdTtlSeconds,
    });
  } catch (err) {
    if (redisDecremented) {
      try {
        await redis.incrby(tierKey(tier.id), input.quantity);
      } catch (compensationErr) {
        console.error('[holds] Redis compensation failed; DB remains source of truth', compensationErr);
      }
    }
    throw err;
  }

  if (!redisDecremented) {
    try {
      await redis.set(tierKey(tier.id), persisted.remainingCapacity);
    } catch (err) {
      console.error('[holds] failed to sync redis mirror', err);
    }
  }

  try {
    await enqueueHoldExpiry(persisted.reservation.id, tier.event.holdTtlSeconds);
  } catch (err) {
    console.error('[holds] failed to enqueue expiry job (hold still valid in DB)', err);
  }

  return {
    reservation_id: persisted.reservation.id,
    hold_token: persisted.reservation.id,
    expires_at: persisted.reservation.expiresAt,
    unit_price_minor: persisted.reservation.unitPriceMinor,
    quantity: persisted.reservation.quantity,
    status: persisted.reservation.status,
  };
}
```

### 7.21 `api/src/services/payment.service.ts`

```ts
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { redis, tierKey } from '../lib/redis';
import { AppError } from '../utils/errors';
import { assertTransition } from '../utils/stateMachine';
import { postCapture } from './ledger.service';

export type PaymentWebhookPayload = {
  external_event_id: string;
  type: 'payment.succeeded' | 'payment.failed';
  reservation_id: string;
  amount_minor: number;
  payment_intent_id?: string;
};

type WebhookResult = {
  received: true;
  duplicate: boolean;
  ignored?: boolean;
  reservation_status?: string;
  journal_id?: string;
  tier_id?: string;
  available_capacity?: number;
};

export const paymentIntentIdFor = (reservationId: string): string => `pi_${reservationId}`;

export async function startCheckout(userId: string, input: { reservationId: string; holdToken: string }) {
  if (input.reservationId !== input.holdToken) {
    throw new AppError(400, 'hold_token does not match reservation_id');
  }

  const reservation = await prisma.reservation.findUnique({
    where: { id: input.reservationId },
  });
  if (!reservation) throw new AppError(404, 'Reservation not found');
  if (reservation.userId !== userId) throw new AppError(403, 'Reservation belongs to another user');

  let status = reservation.status;

  if (status === 'HELD') {
    if (reservation.expiresAt.getTime() <= Date.now()) throw new AppError(410, 'Hold has expired');
    assertTransition(status, 'PAYMENT_PENDING');
    const updated = await prisma.reservation.updateMany({
      where: { id: reservation.id, userId, status: 'HELD', expiresAt: { gt: new Date() } },
      data: { status: 'PAYMENT_PENDING', version: { increment: 1 } },
    });
    if (updated.count === 0) throw new AppError(409, 'Reservation state changed, retry');
    status = 'PAYMENT_PENDING';
  } else if (status !== 'PAYMENT_PENDING') {
    if (status === 'EXPIRED') throw new AppError(410, 'Hold has expired');
    assertTransition(status, 'PAYMENT_PENDING');
  }

  return {
    reservation_id: reservation.id,
    reservation_status: status,
    payment_intent_id: paymentIntentIdFor(reservation.id),
    amount_minor: reservation.quantity * reservation.unitPriceMinor,
    currency: 'usd',
  };
}

export async function processPaymentWebhook(
  payload: PaymentWebhookPayload,
  provider: string,
): Promise<WebhookResult> {
  let result: WebhookResult;

  try {
    result = await prisma.$transaction(
      async (tx): Promise<WebhookResult> => {
        const seen = await tx.webhookEvent.findUnique({
          where: { externalEventId: payload.external_event_id },
        });
        if (seen) return { received: true, duplicate: true };

        await tx.webhookEvent.create({
          data: {
            externalEventId: payload.external_event_id,
            provider,
            payload: payload as unknown as Prisma.InputJsonValue,
          },
        });

        const reservation = await tx.reservation.findUnique({
          where: { id: payload.reservation_id },
        });
        if (!reservation) throw new AppError(404, 'Reservation not found');

        if (payload.type === 'payment.failed') {
          const cancelled = await tx.reservation.updateMany({
            where: { id: reservation.id, status: 'PAYMENT_PENDING' },
            data: { status: 'CANCELLED', version: { increment: 1 } },
          });
          if (cancelled.count === 0) return { received: true, duplicate: false, ignored: true };

          const tier = await tx.ticketTier.update({
            where: { id: reservation.tierId },
            data: {
              availableCapacity: { increment: reservation.quantity },
              version: { increment: 1 },
            },
          });
          return {
            received: true,
            duplicate: false,
            reservation_status: 'CANCELLED',
            tier_id: tier.id,
            available_capacity: tier.availableCapacity,
          };
        }

        if (reservation.status === 'CONFIRMED' || reservation.status === 'REFUNDED') {
          return { received: true, duplicate: false, ignored: true };
        }
        if (reservation.status !== 'PAYMENT_PENDING') {
          throw new AppError(
            409,
            `Reservation ${reservation.id} is ${reservation.status}; expected PAYMENT_PENDING`,
          );
        }

        const expectedAmount = reservation.quantity * reservation.unitPriceMinor;
        if (payload.amount_minor !== expectedAmount) {
          throw new AppError(
            400,
            `Amount mismatch: got ${payload.amount_minor}, expected ${expectedAmount}`,
          );
        }
        if (
          payload.payment_intent_id &&
          payload.payment_intent_id !== paymentIntentIdFor(reservation.id)
        ) {
          throw new AppError(400, 'Payment intent does not match reservation');
        }

        const confirmed = await tx.reservation.updateMany({
          where: { id: reservation.id, status: 'PAYMENT_PENDING' },
          data: { status: 'CONFIRMED', confirmedAt: new Date(), version: { increment: 1 } },
        });
        if (confirmed.count === 0) {
          throw new AppError(409, 'Reservation state changed during webhook processing');
        }

        const journal = await postCapture(tx, reservation);
        return {
          received: true,
          duplicate: false,
          reservation_status: 'CONFIRMED',
          journal_id: journal.id,
        };
      },
    );
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      return { received: true, duplicate: true };
    }
    throw err;
  }

  if (result.tier_id !== undefined && result.available_capacity !== undefined) {
    try {
      await redis.set(tierKey(result.tier_id), result.available_capacity);
    } catch (err) {
      console.error('[webhook] failed to sync redis mirror', err);
    }
  }
  return result;
}
```

### 7.22 `api/src/services/ledger.service.ts`

```ts
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { AppError } from '../utils/errors';
import { captureLines, refundLines } from '../utils/ledgerMath';

type ReservationAmount = { id: string; quantity: number; unitPriceMinor: number };

export async function postCapture(tx: Prisma.TransactionClient, reservation: ReservationAmount) {
  const totalMinor = reservation.quantity * reservation.unitPriceMinor;
  return tx.ledgerJournal.create({
    data: {
      reservationId: reservation.id,
      type: 'CAPTURE',
      description: `Capture for reservation ${reservation.id}`,
      entries: {
        create: captureLines(totalMinor).map((line) => ({
          accountCode: line.accountCode,
          direction: line.direction,
          amountMinor: line.amountMinor,
        })),
      },
    },
    include: { entries: true },
  });
}

export async function postRefund(tx: Prisma.TransactionClient, reservation: ReservationAmount) {
  const totalMinor = reservation.quantity * reservation.unitPriceMinor;
  return tx.ledgerJournal.create({
    data: {
      reservationId: reservation.id,
      type: 'REFUND',
      description: `Full refund for reservation ${reservation.id}`,
      entries: {
        create: refundLines(totalMinor).map((line) => ({
          accountCode: line.accountCode,
          direction: line.direction,
          amountMinor: line.amountMinor,
        })),
      },
    },
    include: { entries: true },
  });
}

export async function refundReservation(actor: { userId: string; role: string }, id: string) {
  return prisma.$transaction(async (tx) => {
    const reservation = await tx.reservation.findUnique({ where: { id } });
    if (!reservation) throw new AppError(404, 'Reservation not found');
    if (actor.role !== 'admin' && reservation.userId !== actor.userId) {
      throw new AppError(403, 'Not allowed to refund this reservation');
    }
    if (reservation.status !== 'CONFIRMED') {
      throw new AppError(
        409,
        `Only CONFIRMED reservations can be refunded (current: ${reservation.status})`,
      );
    }

    const updated = await tx.reservation.updateMany({
      where: { id: reservation.id, status: 'CONFIRMED' },
      data: { status: 'REFUNDED', version: { increment: 1 } },
    });
    if (updated.count === 0) throw new AppError(409, 'Reservation state changed, retry');

    const journal = await postRefund(tx, reservation);
    return {
      reservation_id: reservation.id,
      status: 'REFUNDED',
      journal_id: journal.id,
      refunded_amount_minor: reservation.quantity * reservation.unitPriceMinor,
    };
  });
}

export async function auditLedger() {
  const journals = await prisma.ledgerJournal.findMany({
    include: { entries: true },
    orderBy: { createdAt: 'asc' },
  });

  const issues: string[] = [];
  let totalDebitsMinor = 0;
  let totalCreditsMinor = 0;

  for (const journal of journals) {
    let debits = 0;
    let credits = 0;
    for (const entry of journal.entries) {
      if (entry.amountMinor <= 0) {
        issues.push(`Journal ${journal.id} has a non-positive entry ${entry.id}`);
      }
      if (entry.direction === 'DEBIT') debits += entry.amountMinor;
      else credits += entry.amountMinor;
    }
    if (journal.entries.length < 2) issues.push(`Journal ${journal.id} has fewer than 2 entries`);
    if (debits !== credits) {
      issues.push(`Journal ${journal.id} unbalanced: debits=${debits}, credits=${credits}`);
    }
    totalDebitsMinor += debits;
    totalCreditsMinor += credits;
  }

  const balanced = issues.length === 0 && totalDebitsMinor === totalCreditsMinor;
  return {
    balanced,
    journal_count: journals.length,
    total_debits_minor: totalDebitsMinor,
    total_credits_minor: totalCreditsMinor,
    issues,
    journals: journals.map((journal) => ({
      id: journal.id,
      reservation_id: journal.reservationId,
      type: journal.type,
      description: journal.description,
      created_at: journal.createdAt,
      entries: journal.entries.map((entry) => ({
        id: entry.id,
        account_code: entry.accountCode,
        direction: entry.direction,
        amount_minor: entry.amountMinor,
      })),
    })),
  };
}
```

### 7.23 `api/src/controllers/auth.controller.ts`

```ts
import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { config } from '../config';
import { AppError } from '../utils/errors';
import { tokenRequestSchema } from '../utils/zodSchemas';

export function issueToken(req: Request, res: Response, next: NextFunction): void {
  try {
    if (config.nodeEnv === 'production') {
      throw new AppError(404, 'Dev token endpoint is disabled in production');
    }
    const { user_id, role } = tokenRequestSchema.parse(req.body);
    const token = jwt.sign({ role }, config.jwtSecret, { subject: user_id, expiresIn: '1h' });
    res.status(201).json({
      token,
      token_type: 'Bearer',
      expires_in_seconds: 3600,
      user_id,
      role,
    });
  } catch (err) {
    next(err);
  }
}
```

This endpoint exists only for local development. In production, replace it with your real login provider; the rest of the API only cares that the JWT has `sub = <uuid>` and `role = 'admin' | 'user'`.

### 7.24 `api/src/controllers/event.controller.ts`

```ts
import type { NextFunction, Request, Response } from 'express';
import { getEventById } from '../services/event.service';
import { idParamSchema } from '../utils/zodSchemas';

export async function getEventHandler(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { id } = idParamSchema.parse(req.params);
    res.status(200).json(await getEventById(id));
  } catch (err) {
    next(err);
  }
}
```

### 7.25 `api/src/controllers/hold.controller.ts`

```ts
import type { NextFunction, Request, Response } from 'express';
import { createHold } from '../services/hold.service';
import { holdBodySchema } from '../utils/zodSchemas';

export async function createHoldHandler(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const body = holdBodySchema.parse(req.body);
    const result = await createHold(req.user!.userId, {
      eventId: body.event_id,
      tierId: body.tier_id,
      quantity: body.quantity,
    });
    res.status(201).json(result);
  } catch (err) {
    next(err);
  }
}
```

### 7.26 `api/src/controllers/checkout.controller.ts`

```ts
import type { NextFunction, Request, Response } from 'express';
import { startCheckout } from '../services/payment.service';
import { checkoutBodySchema } from '../utils/zodSchemas';

export async function checkoutHandler(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const body = checkoutBodySchema.parse(req.body);
    const result = await startCheckout(req.user!.userId, {
      reservationId: body.reservation_id,
      holdToken: body.hold_token,
    });
    res.status(200).json(result);
  } catch (err) {
    next(err);
  }
}
```

### 7.27 `api/src/controllers/webhook.controller.ts`

```ts
import type { NextFunction, Request, Response } from 'express';
import { config } from '../config';
import { processPaymentWebhook } from '../services/payment.service';
import { AppError } from '../utils/errors';
import { verifyHmacSha256 } from '../utils/generateHash';
import { paymentWebhookSchema } from '../utils/zodSchemas';

export async function paymentWebhookHandler(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const raw = req.body;
    const signature = req.header('x-webhook-signature');
    if (!Buffer.isBuffer(raw)) throw new AppError(400, 'Raw JSON body required');
    if (!signature || !verifyHmacSha256(raw, signature, config.hmacSecret)) {
      throw new AppError(400, 'Invalid webhook signature');
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString('utf8'));
    } catch {
      throw new AppError(400, 'Invalid webhook JSON');
    }

    const payload = paymentWebhookSchema.parse(parsed);
    const provider = req.header('x-webhook-provider') ?? 'mock';
    res.status(200).json(await processPaymentWebhook(payload, provider));
  } catch (err) {
    next(err);
  }
}
```

### 7.28 `api/src/controllers/refund.controller.ts`

```ts
import type { NextFunction, Request, Response } from 'express';
import { refundReservation } from '../services/ledger.service';
import { refundBodySchema } from '../utils/zodSchemas';

export async function refundHandler(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const body = refundBodySchema.parse(req.body);
    const result = await refundReservation(
      { userId: req.user!.userId, role: req.user!.role },
      body.reservation_id,
    );
    res.status(200).json(result);
  } catch (err) {
    next(err);
  }
}
```

### 7.29 `api/src/controllers/admin.controller.ts`

```ts
import type { NextFunction, Request, Response } from 'express';
import { auditLedger } from '../services/ledger.service';

export async function ledgerAuditHandler(
  _req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const audit = await auditLedger();
    res.status(audit.balanced ? 200 : 500).json(audit);
  } catch (err) {
    next(err);
  }
}
```

### 7.30 `api/src/routes/auth.routes.ts`

```ts
import { Router } from 'express';
import { issueToken } from '../controllers/auth.controller';

const router = Router();
router.post('/token', issueToken);

export default router;
```

### 7.31 `api/src/routes/event.routes.ts`

```ts
import { Router } from 'express';
import { getEventHandler } from '../controllers/event.controller';

const router = Router();
router.get('/:id', getEventHandler);

export default router;
```

### 7.32 `api/src/routes/hold.routes.ts`

```ts
import { Router } from 'express';
import { createHoldHandler } from '../controllers/hold.controller';
import { requireAuth } from '../middleware/auth.middleware';
import { idempotency } from '../middleware/idempotency.middleware';

const router = Router();
router.post('/', requireAuth, idempotency, createHoldHandler);

export default router;
```

### 7.33 `api/src/routes/checkout.routes.ts`

```ts
import { Router } from 'express';
import { checkoutHandler } from '../controllers/checkout.controller';
import { requireAuth } from '../middleware/auth.middleware';
import { idempotency } from '../middleware/idempotency.middleware';

const router = Router();
router.post('/', requireAuth, idempotency, checkoutHandler);

export default router;
```

### 7.34 `api/src/routes/webhook.routes.ts`

```ts
import { Router } from 'express';
import { paymentWebhookHandler } from '../controllers/webhook.controller';

const router = Router();
router.post('/payment', paymentWebhookHandler);

export default router;
```

### 7.35 `api/src/routes/refund.routes.ts`

```ts
import { Router } from 'express';
import { refundHandler } from '../controllers/refund.controller';
import { requireAuth } from '../middleware/auth.middleware';
import { idempotency } from '../middleware/idempotency.middleware';

const router = Router();
router.post('/', requireAuth, idempotency, refundHandler);

export default router;
```

### 7.36 `api/src/routes/admin.routes.ts`

```ts
import { Router } from 'express';
import { ledgerAuditHandler } from '../controllers/admin.controller';
import { requireAdmin, requireAuth } from '../middleware/auth.middleware';

const router = Router();
router.get('/ledger/audit', requireAuth, requireAdmin, ledgerAuditHandler);

export default router;
```

### 7.37 `api/src/types/express.d.ts`

```ts
export type AuthUser = {
  userId: string;
  role: 'user' | 'admin';
};

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

export {};
```

### 7.38 API endpoints (what you can call)

| Method | Path | Headers | Success |
|---|---|---|---|
| GET | `/health` | none | `200 {"status":"ok"}` |
| POST | `/api/v1/auth/token` | none (dev only) | `201 {"token":...}` |
| GET | `/api/v1/events/:id` | none | `200` event + tiers |
| POST | `/api/v1/holds` | `Authorization`, `Idempotency-Key` | `201` hold token + expiry |
| POST | `/api/v1/checkout` | `Authorization`, `Idempotency-Key` | `200` payment intent |
| POST | `/api/v1/webhooks/payment` | `X-Webhook-Signature` hex HMAC | `200` processed / duplicate |
| POST | `/api/v1/refunds` | `Authorization`, `Idempotency-Key` | `200` reversing journal |
| GET | `/api/v1/admin/ledger/audit` | `Authorization` (admin) | `200` balanced / `500` mismatch |

Expected failure codes: `400` bad request/signature, `401` missing/invalid token, `403` wrong role/owner, `404` unknown resource, `409` sold out/invalid state/idempotency conflict, `410` expired hold, `422` Zod validation, `500` internal/ledger invariant failure.

Optional typecheck after creating the API files (requires `npm install` and `npx prisma generate` first):

```powershell
npm run typecheck --workspace api
```

## 8. Worker service (`worker/`)

The worker consumes the delayed BullMQ jobs created by `POST /api/v1/holds`. It changes `HELD → EXPIRED` only after `expires_at`, restores the seat in Postgres, and overwrites the Redis mirror with the DB's authoritative value.

### 8.1 `worker/package.json`

```json
{
  "name": "@aeterticket/worker",
  "private": true,
  "version": "1.0.0",
  "main": "dist/index.js",
  "scripts": {
    "dev": "tsx watch src/index.ts",
    "build": "tsc -p tsconfig.json",
    "start": "node dist/index.js",
    "typecheck": "tsc -p tsconfig.json --noEmit"
  },
  "dependencies": {
    "@prisma/client": "^5.22.0",
    "bullmq": "^5.28.0",
    "dotenv": "^16.4.5",
    "ioredis": "^5.4.1"
  },
  "devDependencies": {
    "@types/node": "^22.9.0",
    "tsx": "^4.19.2",
    "typescript": "^5.6.3"
  }
}
```

### 8.2 `worker/tsconfig.json`

```json
{
  "extends": "../tsconfig.base.json",
  "compilerOptions": {
    "outDir": "dist",
    "rootDir": "src"
  },
  "include": ["src/**/*.ts"]
}
```

### 8.3 `worker/src/index.ts`

```ts
import 'dotenv/config';
import { config } from './config';
import { closeExpiryQueue } from './jobs/holdExpiry.job';
import { startHoldExpiryListener } from './listeners/holdExpiry.listener';
import { prisma } from './utils/db';
import { redis } from './utils/redis';

const worker = startHoldExpiryListener();
console.log(`[worker] hold-expiry listener started using ${config.bullmqRedisUrl}`);

const shutdown = async (signal: string): Promise<void> => {
  console.log(`[worker] ${signal} received, shutting down`);
  await worker.close();
  await closeExpiryQueue();
  await Promise.allSettled([prisma.$disconnect(), redis.quit()]);
  process.exit(0);
};

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
```

### 8.4 `worker/src/config.ts`

```ts
import path from 'node:path';
import dotenv from 'dotenv';

dotenv.config({ path: path.resolve(__dirname, '..', '..', '.env') });

const redisUrl = process.env.REDIS_URL;
const bullmqRedisUrl = process.env.BULLMQ_REDIS_URL ?? redisUrl;
if (!redisUrl || !bullmqRedisUrl) {
  throw new Error('Missing REDIS_URL / BULLMQ_REDIS_URL (copy .env.example to .env)');
}
if (!process.env.DATABASE_URL) {
  throw new Error('Missing DATABASE_URL (copy .env.example to .env)');
}

export const config = {
  redisUrl,
  bullmqRedisUrl,
  holdQueueName: 'hold-expiry',
} as const;
```

### 8.5 `worker/src/jobs/holdExpiry.job.ts`

```ts
import { Job, Queue } from 'bullmq';
import IORedis from 'ioredis';
import { config } from '../config';
import { prisma } from '../utils/db';
import { redis, tierKey } from '../utils/redis';

export const HOLD_EXPIRY_QUEUE = config.holdQueueName;

export type HoldExpiryJobData = { reservationId: string };

const queueConnection = new IORedis(config.bullmqRedisUrl, {
  maxRetriesPerRequest: null,
});
queueConnection.on('error', (err) => console.error('[worker][bullmq]', err.message));

const expiryQueue = new Queue<HoldExpiryJobData>(HOLD_EXPIRY_QUEUE, {
  connection: queueConnection,
});

export async function closeExpiryQueue(): Promise<void> {
  await expiryQueue.close();
  await queueConnection.quit();
}

type ExpiryOutcome =
  | { kind: 'noop' }
  | { kind: 'reschedule'; delayMs: number; expiresAtMs: number }
  | { kind: 'expired'; tierId: string; availableCapacity: number };

export async function processHoldExpiry(job: Job<HoldExpiryJobData>): Promise<void> {
  const { reservationId } = job.data;
  const now = new Date();

  const outcome = await prisma.$transaction(
    async (tx): Promise<ExpiryOutcome> => {
      const reservation = await tx.reservation.findUnique({ where: { id: reservationId } });
      if (!reservation || reservation.status !== 'HELD') return { kind: 'noop' };

      if (reservation.expiresAt.getTime() > now.getTime()) {
        return {
          kind: 'reschedule',
          delayMs: reservation.expiresAt.getTime() - now.getTime() + 100,
          expiresAtMs: reservation.expiresAt.getTime(),
        };
      }

      const expired = await tx.reservation.updateMany({
        where: { id: reservationId, status: 'HELD', expiresAt: { lte: now } },
        data: { status: 'EXPIRED', version: { increment: 1 } },
      });
      if (expired.count === 0) return { kind: 'noop' };

      const tier = await tx.ticketTier.update({
        where: { id: reservation.tierId },
        data: {
          availableCapacity: { increment: reservation.quantity },
          version: { increment: 1 },
        },
      });
      return {
        kind: 'expired',
        tierId: reservation.tierId,
        availableCapacity: tier.availableCapacity,
      };
    },
  );

  if (outcome.kind === 'reschedule') {
    await expiryQueue.add(
      'expire-hold',
      { reservationId },
      {
        delay: outcome.delayMs,
        jobId: `hold-expire-${reservationId}-${outcome.expiresAtMs}`,
        removeOnComplete: 100,
        removeOnFail: 100,
      },
    );
    return;
  }

  if (outcome.kind === 'expired') {
    try {
      await redis.set(tierKey(outcome.tierId), outcome.availableCapacity);
    } catch (err) {
      console.error('[worker] failed to sync redis mirror', err);
    }
    console.log(
      `[worker] reservation ${reservationId} expired; tier ${outcome.tierId} now has ${outcome.availableCapacity} seats`,
    );
  }
}
```

### 8.6 `worker/src/listeners/holdExpiry.listener.ts`

```ts
import { Worker } from 'bullmq';
import IORedis from 'ioredis';
import { config } from '../config';
import {
  HOLD_EXPIRY_QUEUE,
  processHoldExpiry,
  type HoldExpiryJobData,
} from '../jobs/holdExpiry.job';

export function startHoldExpiryListener(): Worker<HoldExpiryJobData> {
  const connection = new IORedis(config.bullmqRedisUrl, {
    maxRetriesPerRequest: null,
  });

  const worker = new Worker<HoldExpiryJobData>(HOLD_EXPIRY_QUEUE, processHoldExpiry, {
    connection,
    concurrency: 5,
  });

  worker.on('completed', (job) => {
    console.log(`[worker] job ${job.id} completed`);
  });
  worker.on('failed', (job, err) => {
    console.error(`[worker] job ${job?.id} failed: ${err.message}`);
  });
  worker.on('error', (err) => {
    console.error('[worker] listener error:', err.message);
  });

  return worker;
}
```

### 8.7 `worker/src/utils/db.ts`

```ts
import { PrismaClient } from '@prisma/client';

export const prisma = new PrismaClient();
```

### 8.8 `worker/src/utils/redis.ts`

```ts
import IORedis from 'ioredis';
import { config } from '../config';

export const redis = new IORedis(config.redisUrl, {
  maxRetriesPerRequest: 2,
  enableOfflineQueue: false,
  connectTimeout: 2000,
});

redis.on('error', (err) => console.error('[worker][redis]', err.message));

export const tierKey = (tierId: string): string => `tier:${tierId}:available`;
```

Typecheck the worker:

```powershell
npm run typecheck --workspace worker
```

## 9. Helper scripts

### 9.1 `scripts/seed.ts`

Creates one PUBLISHED event with 20 General Admission seats (`1500` minor units) and 5 VIP seats (`5000`), then prints the IDs you need for curl tests.

```ts
import path from 'node:path';
import dotenv from 'dotenv';
import { PrismaClient } from '@prisma/client';

dotenv.config({ path: path.resolve(__dirname, '..', '.env') });
const prisma = new PrismaClient();

async function main(): Promise<void> {
  const event = await prisma.event.create({
    data: {
      title: 'AetherTicket Demo Night',
      startsAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      saleOpensAt: new Date(Date.now() - 60 * 1000),
      holdTtlSeconds: 300,
      status: 'PUBLISHED',
      tiers: {
        create: [
          { name: 'General Admission', totalCapacity: 20, availableCapacity: 20, priceMinor: 1500 },
          { name: 'VIP', totalCapacity: 5, availableCapacity: 5, priceMinor: 5000 },
        ],
      },
    },
    include: { tiers: true },
  });

  console.log(
    JSON.stringify(
      {
        event_id: event.id,
        tiers: event.tiers.map((tier) => ({
          id: tier.id,
          name: tier.name,
          price_minor: tier.priceMinor,
          available_capacity: tier.availableCapacity,
        })),
      },
      null,
      2,
    ),
  );
}

main()
  .catch((err) => {
    console.error('[seed] failed:', err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
```

### 9.2 `scripts/mintToken.ts`

```ts
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import dotenv from 'dotenv';
import jwt from 'jsonwebtoken';

dotenv.config({ path: path.resolve(__dirname, '..', '.env') });

const [, , userIdArg, roleArg = 'user'] = process.argv;
const userId = userIdArg ?? randomUUID();
const role = roleArg === 'admin' ? 'admin' : 'user';
const secret = process.env.JWT_SECRET;

if (!secret) throw new Error('JWT_SECRET is not set in .env');
if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(userId)) {
  throw new Error('First argument must be a UUID');
}

const token = jwt.sign({ role }, secret, { subject: userId, expiresIn: '1h' });
console.log(JSON.stringify({ user_id: userId, role, token }, null, 2));
```

### 9.3 `scripts/smoke.ts`

This is the single end-to-end check. It creates its own event over Postgres, signs its own JWTs, signs a webhook with `HMAC_SECRET`, and asserts: hold → idempotent replay → checkout → confirmed webhook → balanced audit → refund → balanced audit.

```ts
import path from 'node:path';
import { createHmac, randomUUID } from 'node:crypto';
import dotenv from 'dotenv';
import jwt from 'jsonwebtoken';
import { PrismaClient } from '@prisma/client';

dotenv.config({ path: path.resolve(__dirname, '..', '.env') });

const prisma = new PrismaClient();
const baseUrl = process.env.API_URL ?? 'http://localhost:4000';
const jwtSecret = process.env.JWT_SECRET;
const hmacSecret = process.env.HMAC_SECRET;

if (!jwtSecret || !hmacSecret) {
  throw new Error('JWT_SECRET and HMAC_SECRET must be set in .env');
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`ASSERTION FAILED: ${message}`);
}

type CallOptions = {
  token?: string;
  key?: string;
  body?: unknown;
  raw?: string;
  headers?: Record<string, string>;
};

async function call(method: string, pathname: string, options: CallOptions = {}) {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  if (options.key) headers['Idempotency-Key'] = options.key;

  let body: string | undefined;
  if (options.raw !== undefined) {
    body = options.raw;
    headers['Content-Type'] = 'application/json';
  } else if (options.body !== undefined) {
    body = JSON.stringify(options.body);
    headers['Content-Type'] = 'application/json';
  }

  const response = await fetch(`${baseUrl}${pathname}`, { method, headers, body });
  const text = await response.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: response.status, json: json as Record<string, any> };
}

async function main(): Promise<void> {
  const event = await prisma.event.create({
    data: {
      title: `Smoke ${Date.now()}`,
      startsAt: new Date(Date.now() + 60 * 60 * 1000),
      saleOpensAt: new Date(Date.now() - 60 * 1000),
      holdTtlSeconds: 300,
      status: 'PUBLISHED',
      tiers: {
        create: [
          { name: 'Smoke Tier', totalCapacity: 5, availableCapacity: 5, priceMinor: 1000 },
        ],
      },
    },
    include: { tiers: true },
  });
  const tier = event.tiers[0];

  const userId = randomUUID();
  const userToken = jwt.sign({ role: 'user' }, jwtSecret, { subject: userId, expiresIn: '1h' });
  const adminToken = jwt.sign({ role: 'admin' }, jwtSecret, {
    subject: randomUUID(),
    expiresIn: '1h',
  });

  const holdKey = randomUUID();
  const holdBody = { event_id: event.id, tier_id: tier.id, quantity: 1 };
  const hold1 = await call('POST', '/api/v1/holds', { token: userToken, key: holdKey, body: holdBody });
  assert(hold1.status === 201, `hold expected 201, got ${hold1.status}: ${JSON.stringify(hold1.json)}`);

  const hold2 = await call('POST', '/api/v1/holds', { token: userToken, key: holdKey, body: holdBody });
  assert(
    hold2.status === 201 && hold2.json.reservation_id === hold1.json.reservation_id,
    `idempotent replay must return the same reservation: ${JSON.stringify(hold2.json)}`,
  );

  const checkout = await call('POST', '/api/v1/checkout', {
    token: userToken,
    key: randomUUID(),
    body: { reservation_id: hold1.json.reservation_id, hold_token: hold1.json.hold_token },
  });
  assert(
    checkout.status === 200,
    `checkout expected 200, got ${checkout.status}: ${JSON.stringify(checkout.json)}`,
  );

  const webhookBody = JSON.stringify({
    external_event_id: `evt_${randomUUID()}`,
    type: 'payment.succeeded',
    reservation_id: hold1.json.reservation_id,
    amount_minor: tier.priceMinor,
    payment_intent_id: checkout.json.payment_intent_id,
  });
  const signature = createHmac('sha256', hmacSecret).update(webhookBody).digest('hex');
  const webhook = await call('POST', '/api/v1/webhooks/payment', {
    raw: webhookBody,
    headers: { 'X-Webhook-Signature': signature },
  });
  assert(
    webhook.status === 200 && webhook.json.reservation_status === 'CONFIRMED',
    `webhook confirm failed: ${webhook.status} ${JSON.stringify(webhook.json)}`,
  );

  const auditAfterCapture = await call('GET', '/api/v1/admin/ledger/audit', { token: adminToken });
  assert(
    auditAfterCapture.status === 200 && auditAfterCapture.json.balanced === true,
    `audit after capture failed: ${JSON.stringify(auditAfterCapture.json)}`,
  );

  const refund = await call('POST', '/api/v1/refunds', {
    token: userToken,
    key: randomUUID(),
    body: { reservation_id: hold1.json.reservation_id },
  });
  assert(
    refund.status === 200 && refund.json.status === 'REFUNDED',
    `refund failed: ${refund.status} ${JSON.stringify(refund.json)}`,
  );

  const auditAfterRefund = await call('GET', '/api/v1/admin/ledger/audit', { token: adminToken });
  assert(
    auditAfterRefund.status === 200 && auditAfterRefund.json.balanced === true,
    `audit after refund failed: ${JSON.stringify(auditAfterRefund.json)}`,
  );

  console.log(
    JSON.stringify(
      {
        ok: true,
        event_id: event.id,
        tier_id: tier.id,
        reservation_id: hold1.json.reservation_id,
        journal_count: auditAfterRefund.json.journal_count,
        balance_minor:
          auditAfterRefund.json.total_debits_minor -
          auditAfterRefund.json.total_credits_minor,
      },
      null,
      2,
    ),
  );
}

main()
  .catch((err) => {
    console.error('[smoke] failed:', err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
```

## 10. Unit tests

Vitest is configured by `api/package.json`; no config file is needed. Create these under `api/tests/unit/`.

### 10.1 `api/tests/unit/reservationStateMachine.test.ts`

```ts
import { describe, expect, it } from 'vitest';
import { assertTransition, canTransition } from '../../src/utils/stateMachine';

describe('reservation state machine', () => {
  it('allows the happy path', () => {
    expect(canTransition('HELD', 'PAYMENT_PENDING')).toBe(true);
    expect(canTransition('PAYMENT_PENDING', 'CONFIRMED')).toBe(true);
    expect(canTransition('CONFIRMED', 'REFUNDED')).toBe(true);
    expect(canTransition('HELD', 'EXPIRED')).toBe(true);
    expect(canTransition('PAYMENT_PENDING', 'CANCELLED')).toBe(true);
  });

  it('rejects skipped and backwards transitions', () => {
    expect(canTransition('HELD', 'CONFIRMED')).toBe(false);
    expect(canTransition('EXPIRED', 'CONFIRMED')).toBe(false);
    expect(canTransition('CONFIRMED', 'HELD')).toBe(false);
    expect(() => assertTransition('HELD', 'CONFIRMED')).toThrow(/Invalid reservation transition/);
  });

  it('keeps terminal states terminal', () => {
    for (const status of ['EXPIRED', 'REFUNDED', 'CANCELLED'] as const) {
      expect(canTransition(status, 'HELD')).toBe(false);
      expect(canTransition(status, 'PAYMENT_PENDING')).toBe(false);
      expect(canTransition(status, 'CONFIRMED')).toBe(false);
    }
  });
});
```

### 10.2 `api/tests/unit/ledgerArithmetic.test.ts`

```ts
import { describe, expect, it } from 'vitest';
import {
  captureLines,
  isBalanced,
  refundLines,
  splitCaptureAmount,
} from '../../src/utils/ledgerMath';

describe('ledger arithmetic', () => {
  it('splits a 10% fee and stays balanced', () => {
    expect(splitCaptureAmount(1500)).toEqual({ feeMinor: 150, organizerMinor: 1350 });
    const lines = captureLines(1500);
    expect(isBalanced(lines)).toBe(true);
    expect(lines.reduce((sum, line) => sum + line.amountMinor, 0)).toBe(3000);
  });

  it('handles a 1-cent sale where the fee rounds to zero', () => {
    const lines = captureLines(1);
    expect(lines.every((line) => line.amountMinor > 0)).toBe(true);
    expect(isBalanced(lines)).toBe(true);
  });

  it('writes refund lines that exactly reverse capture lines', () => {
    const capture = captureLines(999);
    const refund = refundLines(999);
    expect(isBalanced(refund)).toBe(true);
    for (const line of capture) {
      const reversed = refund.find((candidate) => candidate.accountCode === line.accountCode);
      expect(reversed?.amountMinor).toBe(line.amountMinor);
      expect(reversed?.direction).not.toBe(line.direction);
    }
  });

  it('rejects unbalanced and non-positive entries', () => {
    expect(isBalanced([])).toBe(true);
    expect(
      isBalanced([
        { accountCode: 'BUYER_CLEARING', direction: 'DEBIT', amountMinor: 100 },
        { accountCode: 'ORGANIZER_PAYABLE', direction: 'CREDIT', amountMinor: 99 },
      ]),
    ).toBe(false);
    expect(
      isBalanced([
        { accountCode: 'BUYER_CLEARING', direction: 'DEBIT', amountMinor: 0 },
        { accountCode: 'ORGANIZER_PAYABLE', direction: 'CREDIT', amountMinor: 0 },
      ]),
    ).toBe(false);
  });
});
```

### 10.3 `api/tests/unit/hmacSha256.test.ts`

```ts
import { describe, expect, it } from 'vitest';
import { signHmacSha256, verifyHmacSha256 } from '../../src/utils/generateHash';

describe('hmac sha256', () => {
  const secret = 'test-secret';
  const payload = '{"type":"payment.succeeded"}';

  it('signs and verifies a payload', () => {
    const signature = signHmacSha256(payload, secret);
    expect(signature).toMatch(/^[0-9a-f]{64}$/);
    expect(verifyHmacSha256(payload, signature, secret)).toBe(true);
  });

  it('rejects tampering, wrong secrets and malformed signatures', () => {
    const signature = signHmacSha256(payload, secret);
    expect(verifyHmacSha256(`${payload} `, signature, secret)).toBe(false);
    expect(verifyHmacSha256(payload, signature, 'wrong-secret')).toBe(false);
    expect(verifyHmacSha256(payload, 'not-hex', secret)).toBe(false);
  });
});
```

Run:

```powershell
npm test
npm run typecheck
```

## 11. Run and verify (exact commands)

### 11.1 First-time setup, from a fresh checkout

```powershell
# from project root
docker compose up -d
docker compose ps

npm install

Copy-Item .env.example .env -Force

npx prisma validate
npx prisma generate
npx prisma migrate deploy

npm run typecheck
npm test
```

Expected: both containers `healthy`, schema valid, no TypeScript errors, 3 test files passing (9 tests).

### 11.2 Start the services (two terminals)

Terminal A:

```powershell
npm run dev:api
```

Terminal B:

```powershell
npm run dev:worker
```

You should see `[api] listening on http://localhost:4000` and `[worker] hold-expiry listener started...`.

### 11.3 Seed data

Terminal C:

```powershell
npm run seed
```

Copy the printed `event_id` and `tiers[0].id` into the curl/PowerShell examples below.

### 11.4 Full smoke test (recommended)

```powershell
npm run smoke
```

Passing output contains:

```json
{
  "ok": true,
  "event_id": "...",
  "tier_id": "...",
  "reservation_id": "...",
  "journal_count": 2,
  "balance_minor": 0
}
```

`journal_count: 2` = one `CAPTURE` journal + one `REFUND` journal. `balance_minor: 0` means total debits equal total credits.

### 11.5 Manual API walkthrough with PowerShell

Replace `<EVENT_ID>` and `<TIER_ID>` with the IDs printed by `npm run seed`.

```powershell
# 0. Health
Invoke-RestMethod http://localhost:4000/health

# 1. Read event and availability
$event = Invoke-RestMethod "http://localhost:4000/api/v1/events/<EVENT_ID>"
$event | ConvertTo-Json -Depth 5

# 2. Get dev tokens (user + admin)
$user = Invoke-RestMethod -Method Post `
  -Uri "http://localhost:4000/api/v1/auth/token" `
  -ContentType "application/json" `
  -Body '{"user_id":"11111111-1111-4111-8111-111111111111","role":"user"}'
$admin = Invoke-RestMethod -Method Post `
  -Uri "http://localhost:4000/api/v1/auth/token" `
  -ContentType "application/json" `
  -Body '{"user_id":"22222222-2222-4222-8222-222222222222","role":"admin"}'

# 3. Place a hold (Idempotency-Key must be a UUID)
$holdHeaders = @{
  Authorization      = "Bearer $($user.token)"
  'Idempotency-Key' = (New-Guid).ToString()
}
$holdBody = @{
  event_id = $event.id
  tier_id  = $event.tiers[0].id
  quantity = 2
} | ConvertTo-Json
$hold = Invoke-RestMethod -Method Post -Uri "http://localhost:4000/api/v1/holds" `
  -Headers $holdHeaders -ContentType "application/json" -Body $holdBody
$hold | ConvertTo-Json

# 4. Checkout (new idempotency key!)
$checkout = Invoke-RestMethod -Method Post -Uri "http://localhost:4000/api/v1/checkout" `
  -Headers @{ Authorization = "Bearer $($user.token)"; 'Idempotency-Key' = (New-Guid).ToString() } `
  -ContentType "application/json" `
  -Body (@{ reservation_id = $hold.reservation_id; hold_token = $hold.hold_token } | ConvertTo-Json)
$checkout | ConvertTo-Json

# 5. Sign and send a payment.succeeded webhook
$secretLine = Get-Content .env | Where-Object { $_ -like 'HMAC_SECRET=*' }
$hmacSecret = ($secretLine -replace '^HMAC_SECRET=', '').Trim('"')
$webhookBody = @{
  external_event_id  = (New-Guid).ToString()
  type               = 'payment.succeeded'
  reservation_id     = $hold.reservation_id
  amount_minor       = [int]($hold.unit_price_minor * $hold.quantity)
  payment_intent_id  = $checkout.payment_intent_id
} | ConvertTo-Json -Compress
$hmac = [System.Security.Cryptography.HMACSHA256]::new()
$hmac.Key = [Text.Encoding]::UTF8.GetBytes($hmacSecret)
$signature = [BitConverter]::ToString($hmac.ComputeHash([Text.Encoding]::UTF8.GetBytes($webhookBody))).Replace('-', '').ToLower()
$webhook = Invoke-RestMethod -Method Post -Uri "http://localhost:4000/api/v1/webhooks/payment" `
  -ContentType "application/json" -Headers @{ 'X-Webhook-Signature' = $signature } -Body $webhookBody
$webhook | ConvertTo-Json

# 6. Audit the ledger (admin token)
Invoke-RestMethod -Uri "http://localhost:4000/api/v1/admin/ledger/audit" `
  -Headers @{ Authorization = "Bearer $($admin.token)" } | ConvertTo-Json -Depth 6

# 7. Refund (new idempotency key)
Invoke-RestMethod -Method Post -Uri "http://localhost:4000/api/v1/refunds" `
  -Headers @{ Authorization = "Bearer $($user.token)"; 'Idempotency-Key' = (New-Guid).ToString() } `
  -ContentType "application/json" `
  -Body (@{ reservation_id = $hold.reservation_id } | ConvertTo-Json) | ConvertTo-Json
```

### 11.6 Verify hold expiry and inventory return (worker)

Create a short-TTL event directly in Postgres, hold a seat, watch the worker log, then re-read the tier:

```powershell
# Create a 3-second hold-TTL event and tier directly in Postgres
docker compose exec postgres psql -U aeterticket -d aeterticket -c "INSERT INTO events (id, title, starts_at, sale_opens_at, hold_ttl_seconds, status, created_at, updated_at) VALUES ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'TTL test', NOW() + INTERVAL '1 hour', NOW() - INTERVAL '1 second', 3, 'PUBLISHED', NOW(), NOW());"
docker compose exec postgres psql -U aeterticket -d aeterticket -c "INSERT INTO ticket_tiers (id, event_id, name, total_capacity, available_capacity, price_minor, version) VALUES ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Short', 1, 1, 100, 1);"
```

Use `aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa` as `EVENT_ID` and `bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb` as `TIER_ID` in §11.5 step 3, wait 5 seconds, check the worker terminal for `reservation ... expired`, and confirm the API reports `available_capacity: 1` again.

You can also inspect the DB directly:

```powershell
docker compose exec postgres psql -U aeterticket -d aeterticket -c `
  "SELECT id, status, quantity, expires_at FROM reservations ORDER BY created_at DESC LIMIT 5;"
docker compose exec postgres psql -U aeterticket -d aeterticket -c `
  "SELECT id, available_capacity, total_capacity FROM ticket_tiers ORDER BY total_capacity DESC LIMIT 5;"
docker compose exec postgres psql -U aeterticket -d aeterticket -c `
  "SELECT type, direction, sum(amount_minor) FROM ledger_entries GROUP BY 1,2 ORDER BY 1,2;"
```

### 11.7 Optional: concurrency load test with k6

Install k6 (https://k6.io/docs/get-started/installation/), create `tests/load/oversell_test.js`:

```js
import http from 'k6/http';
import { check } from 'k6';

export const options = {
  vus: 200,
  duration: '30s',
};

const EVENT_ID = __ENV.EVENT_ID;
const TIER_ID = __ENV.TIER_ID;

function uuidV4() {
  const hex = (n) =>
    Array.from({ length: n }, () => Math.floor(Math.random() * 16).toString(16)).join('');
  return `${hex(8)}-${hex(4)}-4${hex(3)}-${(8 + Math.floor(Math.random() * 4)).toString(16)}${hex(3)}-${hex(12)}`;
}

export default function () {
  const token = __ENV.TOKEN;
  const payload = JSON.stringify({
    event_id: EVENT_ID,
    tier_id: TIER_ID,
    quantity: 1,
  });
  const params = {
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      'Idempotency-Key': uuidV4(),
    },
  };
  const response = http.post('http://localhost:4000/api/v1/holds', payload, params);
  check(response, {
    'status is 201 or 409/410': (r) => [201, 409, 410].includes(r.status),
  });
}
```

Run with a 20-seat tier and a real user token:

```powershell
$user = Invoke-RestMethod -Method Post `
  -Uri "http://localhost:4000/api/v1/auth/token" -ContentType "application/json" `
  -Body '{"user_id":"11111111-1111-4111-8111-111111111111","role":"user"}'

k6 run -e EVENT_ID=<EVENT_ID> -e TIER_ID=<TIER_ID> -e TOKEN=$($user.token) tests/load/oversell_test.js
```

Afterwards, `available_capacity` for that tier must be `0`, and successful (`201`) responses must not exceed 20. Do not run k6 against the same tier you used for manual smoke tests.

### 11.8 Stop and reset

```powershell
# Stop Node processes with Ctrl+C in terminals A and B
docker compose down        # keeps Postgres volume
docker compose down -v     # deletes Postgres volume too (full reset)
```

## 12. Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `Missing required environment variable: DATABASE_URL` | `.env` missing or wrong place | `Copy-Item .env.example .env -Force` at root; both services load root `.env` explicitly |
| `P1001: Can't reach database server` | Postgres not ready | `docker compose up -d`, wait for `healthy`, re-run `npx prisma migrate deploy` |
| `ECONNREFUSED 127.0.0.1:6379` | Redis down | `docker compose up -d redis`; holds automatically fall back to the DB allocator |
| `Invalid or expired token` | Wrong/missing Bearer token, or >1h old | request a fresh `/api/v1/auth/token` or `npm run token -- <uuid>` |
| `Idempotency-Key header is required` | Mutating endpoint without header | add `Idempotency-Key: <uuid>` (new UUID for each logical request) |
| `409 Idempotency-Key was already used with a different request` | Same key reused with changed body | generate a new UUID |
| `410 Hold has expired` | Checkout after `expires_at` | create a new hold |
| `409 Not enough tickets available` | Tier sold out (Redis or DB guard) | seed a fresh tier or check `available_capacity` |
| `422 Validation failed` | Zod rejected body | check UUIDs and `quantity` 1–10 |
| `500 ledger invariant` from audit | Journal debits ≠ credits | inspect `issues` in the audit response; do not delete ledger rows |
| Prisma types stale after editing schema | Client not regenerated | `npx prisma generate`, restart API and worker |
| Port 4000/5432/6379 already in use | Other local services | `netstat -ano | findstr :4000` and stop the conflicting process, or change ports in `.env` / compose |

## 13. Deliberate simplifications (and when to upgrade)

- No real payment provider: `payment_intent_id` is `pi_<reservation_id>` and webhooks are signed with `HMAC_SECRET`. Add Stripe/Razorpay SDK calls when you have keys; keep HMAC verification and `webhook_events` dedup.
- No users table: the dev token endpoint signs any UUID. Replace with real login before production; nothing else changes because auth is a JWT contract.
- Redis availability is a mirror of `available_capacity`. Postgres's conditional `UPDATE` prevents oversell even if the mirror drifts; recreating the Redis container rebuilds the mirror from the DB. Add a periodic reconcile job if you run multiple API instances long-term.
- Refunds reverse money but intentionally do **not** return seats to inventory. Add a capacity restore in `refundReservation` if your business sells refunded seats again.
- Fee basis points are a global constant (`1000` = 10%). Store the fee on the capture journal if fee schedules must vary per event.
- dev `POST /api/v1/auth/token` returns `404` when `NODE_ENV=production`.

---

**Done criteria:** `npm test` passes, `npm run typecheck` passes, `npm run smoke` prints `"ok": true` with `balance_minor: 0`, and the worker log shows expired holds restoring capacity.

