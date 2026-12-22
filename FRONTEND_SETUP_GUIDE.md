# AetherTicket Frontend Setup Guide

This is the **only file you need to build the frontend**. It is written against the exact backend in `BACKEND_SETUP_GUIDE.md`. No frontend source files have been created — create the files below in the order shown.

## 1. What this frontend does

A Vite + React 18 + TypeScript + Redux Toolkit / RTK Query single-page app with three screens:

1. **Event detail** — live tier availability, select tier + quantity, place an atomic hold.
2. **Checkout** — countdown to `expires_at`, mock payment intent, webhook payload to sign in the backend guide.
3. **Admin dashboard** — polls the ledger audit endpoint and shows balance/invariant status plus live tier capacity.

It uses only these backend endpoints:

| Frontend action | Backend endpoint (from backend guide §7.38) | Auth | Idempotency-Key |
|---|---|---|---|
| Dev login | `POST /api/v1/auth/token` | none | no |
| Load event | `GET /api/v1/events/:id` | none | no |
| Place hold | `POST /api/v1/holds` | Bearer JWT | yes (UUID) |
| Checkout | `POST /api/v1/checkout` | Bearer JWT | yes (UUID) |
| Ledger audit | `GET /api/v1/admin/ledger/audit` | Bearer admin JWT | no |

Payment webhooks are **not** called from the browser: they must be HMAC-signed with the server-side `HMAC_SECRET`. The checkout page shows the exact JSON payload to sign; use backend guide §11.5 / §11.7 to send it.

## 2. Exact response shapes used by this app

Copied from the backend guide so you can debug mismatches:

```ts
GET /events/:id -> {
  id, title, status, starts_at, sale_opens_at, hold_ttl_seconds,
  tiers: [{ id, name, total_capacity, available_capacity, price_minor }]
}

POST /auth/token -> { token, token_type, expires_in_seconds, user_id, role }

POST /holds -> {
  reservation_id, hold_token, expires_at,
  unit_price_minor, quantity, status
}

POST /checkout -> {
  reservation_id, reservation_status, payment_intent_id,
  amount_minor, currency
}

GET /admin/ledger/audit -> {
  balanced, journal_count, total_debits_minor, total_credits_minor,
  issues: string[],
  journals: [{ id, reservation_id, type, description, created_at,
               entries: [{ id, account_code, direction, amount_minor }] }]
}

Errors -> { error: string, details?: [{ path: string, message: string }] }
```

All money values are **minor units** (cents); the UI divides by 100 for display.

## 3. Prerequisites

The backend must already be running (backend guide §11.1 + §11.2):

```powershell
docker compose ps
Invoke-RestMethod http://localhost:4000/health
```

You also need:

| Tool | Version | Check |
|---|---|---|
| Node.js | 18.17+ | `node -v` |
| npm | 9+ | `npm -v` |

Seed an event and copy its printed `event_id` (backend guide §11.3):

```powershell
npm run seed
```

## 4. Quickstart

From the project root (`D:\screenshsots\atherticketEngine`):

```powershell
New-Item -ItemType Directory -Force -Path frontend\src\api, frontend\src\store, frontend\src\components, frontend\src\pages, frontend\src\types, frontend\src\utils | Out-Null

# run the config initializers in §4.1, paste the file contents, then:
npm --prefix frontend install
Copy-Item frontend\.env.example frontend\.env -Force

# paste the event_id printed by `npm run seed` into frontend\.env as VITE_EVENT_ID

npm --prefix frontend run dev
```

Open http://localhost:5173. Vite proxies `/api` to `http://localhost:4000`, so the browser calls relative URLs and CORS is irrelevant.

First use flow in the UI:

1. Top bar: leave the generated user UUID, keep role `user`, click **Sign in**.
2. Event screen: paste/check `VITE_EVENT_ID` (already loaded), pick a tier and quantity, click **Hold seats**.
3. Checkout tab: watch the countdown, click **Create payment intent**.
4. Copy the displayed webhook JSON, sign it with `HMAC_SECRET` and POST it using backend guide §11.5.
5. Admin: change role to `admin`, click **Sign in**, open Admin tab; audit should show `BALANCED`.

### 4.1 Commands that initialize the config files

These commands create the real `package.json`, `tsconfig.json` and `.env` skeletons. Paste the exact contents from §6.2, §6.3 and §6.1 over the generated defaults afterwards.

```powershell
# 1. package.json scaffold — npm init creates frontend/package.json
npm init --prefix frontend -y

# Optional: fill package.json via CLI instead of pasting §6.2
npm pkg set --prefix frontend name=aeterticket-frontend private=true version=1.0.0 type=module
npm pkg set --prefix frontend "scripts.dev=vite" "scripts.build=npm run typecheck && vite build" "scripts.preview=vite preview" "scripts.typecheck=tsc --noEmit -p tsconfig.json" "scripts.test=vitest run"
npm pkg set --prefix frontend 'dependencies.@reduxjs/toolkit=^2.5.0' 'dependencies.react=^18.3.1' 'dependencies.react-dom=^18.3.1' 'dependencies.react-redux=^9.2.0'
npm pkg set --prefix frontend 'devDependencies.@types/react=^18.3.12' 'devDependencies.@types/react-dom=^18.3.1' 'devDependencies.@vitejs/plugin-react=^4.3.4' 'devDependencies.typescript=^5.6.3' 'devDependencies.vite=^5.4.11' 'devDependencies.vitest=^2.1.5'

# 2. Install deps — needed before npx tsc works
npm --prefix frontend install

# 3. tsconfig scaffold — overwrite completely with §6.3
Push-Location .\frontend; npx tsc --init; Pop-Location

# 4. Environment file
Copy-Item frontend\.env.example frontend\.env -Force
```

There is no generator for `.tsx`, `.ts` or `.css` files — create them with your editor when you paste the code blocks, or use this pattern for any path from the §5 map:

```powershell
New-Item -ItemType File -Force -Path frontend\src\main.tsx, frontend\src\App.tsx, frontend\src\styles.css | Out-Null
```

The optional `npm pkg set` block fills `package.json` via CLI; skipping it and pasting §6.2 gives the same result. `npm init -y` otherwise adds default fields (`main`, `license`, etc.) and `npx tsc --init` writes a heavily commented config — replace both with the exact JSON blocks in §6.2 and §6.3.

## 5. File map

```text
frontend/
├── .env.example                         §6.1
├── .env                                 (copy of .env.example)
├── package.json                         §6.2
├── tsconfig.json                        §6.3
├── vite.config.ts                       §6.4
├── index.html                           §6.5
└── src/
    ├── main.tsx                         §7.1
    ├── App.tsx                          §11.1
    ├── styles.css                       §11.5
    ├── types/api.ts                     §7.2
    ├── utils/
    │   ├── format.ts                    §7.3
    │   ├── errors.ts                    §7.4
    │   └── format.test.ts               §12.1
    ├── api/
    │   ├── baseApi.ts                   §8.1
    │   └── apiSlice.ts                  §8.2
    ├── store/
    │   ├── authSlice.ts                 §9.1
    │   ├── eventSlice.ts                §9.2
    │   ├── holdSlice.ts                 §9.3
    │   ├── dashboardSlice.ts            §9.4
    │   ├── hooks.ts                     §9.5
    │   └── index.ts                     §9.6
    ├── components/
    │   ├── AuthBar.tsx                  §10.1
    │   ├── CountdownTimer.tsx           §10.2
    │   ├── HoldForm.tsx                 §10.3
    │   ├── TicketPreview.tsx            §10.4
    │   └── AdminLiveMetrics.tsx         §10.5
    └── pages/
        ├── EventDetailPage.tsx          §11.2
        ├── CheckoutPage.tsx             §11.3
        └── AdminDashboardPage.tsx       §11.4
```

## 6. Root frontend files

### 6.1 `frontend/.env.example`

```env
VITE_API_BASE_URL=/api/v1
VITE_EVENT_ID=
```

```powershell
Copy-Item frontend\.env.example frontend\.env -Force
```

Then edit `frontend/.env`, e.g.:

```env
VITE_API_BASE_URL=/api/v1
VITE_EVENT_ID=3f1c2e4a-9b8d-4c1e-8f2a-6d5b4c3e2a10
```

If you leave `VITE_EVENT_ID` empty, you can still paste an event ID into the Event screen input.

### 6.2 `frontend/package.json`

```json
{
  "name": "aeterticket-frontend",
  "private": true,
  "version": "1.0.0",
  "type": "module",
  "scripts": {
    "dev": "vite",
    "build": "npm run typecheck && vite build",
    "preview": "vite preview",
    "typecheck": "tsc --noEmit -p tsconfig.json",
    "test": "vitest run"
  },
  "dependencies": {
    "@reduxjs/toolkit": "^2.5.0",
    "react": "^18.3.1",
    "react-dom": "^18.3.1",
    "react-redux": "^9.2.0"
  },
  "devDependencies": {
    "@types/react": "^18.3.12",
    "@types/react-dom": "^18.3.1",
    "@vitejs/plugin-react": "^4.3.4",
    "typescript": "^5.6.3",
    "vite": "^5.4.11",
    "vitest": "^2.1.5"
  }
}
```

### 6.3 `frontend/tsconfig.json`

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "useDefineForClassFields": true,
    "lib": ["ES2022", "DOM", "DOM.Iterable"],
    "module": "ESNext",
    "skipLibCheck": true,
    "moduleResolution": "Bundler",
    "resolveJsonModule": true,
    "isolatedModules": true,
    "moduleDetection": "force",
    "noEmit": true,
    "jsx": "react-jsx",
    "strict": true,
    "noFallthroughCasesInSwitch": true,
    "types": ["vite/client", "vitest/globals"]
  },
  "include": ["src", "vite.config.ts"]
}
```

### 6.4 `frontend/vite.config.ts`

```ts
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:4000',
        changeOrigin: true,
      },
    },
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
  },
});
```

### 6.5 `frontend/index.html`

```html
<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>AetherTicket</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/src/main.tsx"></script>
  </body>
</html>
```

### 7.1 `frontend/src/main.tsx`

```tsx
import React from 'react';
import ReactDOM from 'react-dom/client';
import { Provider } from 'react-redux';
import { store } from './store';
import App from './App';
import './styles.css';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <Provider store={store}>
      <App />
    </Provider>
  </React.StrictMode>,
);
```

### 7.2 `frontend/src/types/api.ts`

```ts
export interface Tier {
  id: string;
  name: string;
  total_capacity: number;
  available_capacity: number;
  price_minor: number;
}

export interface EventDetails {
  id: string;
  title: string;
  status: string;
  starts_at: string;
  sale_opens_at: string;
  hold_ttl_seconds: number;
  tiers: Tier[];
}

export interface HoldResponse {
  reservation_id: string;
  hold_token: string;
  expires_at: string;
  unit_price_minor: number;
  quantity: number;
  status: string;
}

export interface CheckoutResponse {
  reservation_id: string;
  reservation_status: string;
  payment_intent_id: string;
  amount_minor: number;
  currency: string;
}

export interface AuditEntry {
  id: string;
  account_code: string;
  direction: 'DEBIT' | 'CREDIT';
  amount_minor: number;
}

export interface AuditJournal {
  id: string;
  reservation_id: string;
  type: string;
  description: string;
  created_at: string;
  entries: AuditEntry[];
}

export interface AuditResponse {
  balanced: boolean;
  journal_count: number;
  total_debits_minor: number;
  total_credits_minor: number;
  issues: string[];
  journals: AuditJournal[];
}

export interface TokenResponse {
  token: string;
  token_type: string;
  expires_in_seconds: number;
  user_id: string;
  role: 'user' | 'admin';
}

export interface TokenRequest {
  user_id: string;
  role: 'user' | 'admin';
}

export interface HoldRequest {
  event_id: string;
  tier_id: string;
  quantity: number;
}

export interface CheckoutRequest {
  reservation_id: string;
  hold_token: string;
}

export interface ApiErrorBody {
  error: string;
  details?: Array<{ path: string; message: string }>;
}
```

### 7.3 `frontend/src/utils/format.ts`

```ts
export function formatMoney(minorUnits: number, currency = 'USD'): string {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency,
  }).format(minorUnits / 100);
}

export function remainingSeconds(expiresAt: string, nowMs: number = Date.now()): number {
  const target = new Date(expiresAt).getTime();
  if (!Number.isFinite(target)) return 0;
  return Math.max(0, Math.ceil((target - nowMs) / 1000));
}

export function formatCountdown(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const minutes = Math.floor(safe / 60).toString().padStart(2, '0');
  const seconds = (safe % 60).toString().padStart(2, '0');
  return `${minutes}:${seconds}`;
}

export function newUuid(): string {
  return crypto.randomUUID();
}
```

### 7.4 `frontend/src/utils/errors.ts`

```ts
import type { FetchBaseQueryError } from '@reduxjs/toolkit/query';
import type { ApiErrorBody } from '../types/api';

export function errorMessage(error: unknown): string | null {
  if (typeof error !== 'object' || error === null || !('status' in error)) return null;

  const queryError = error as FetchBaseQueryError;
  const data = queryError.data;
  if (data && typeof data === 'object' && 'error' in data) {
    const body = data as ApiErrorBody;
    const details = body.details?.map((item) => `${item.path}: ${item.message}`).join(', ');
    return details ? `${body.error} (${details})` : body.error;
  }
  return `Request failed with status ${String(queryError.status)}`;
}
```

## 8. API layer

### 8.1 `frontend/src/api/baseApi.ts`

This is the only place that adds `Authorization`. Mutating endpoints pass `Idempotency-Key` explicitly (see §8.2) so a retry can reuse the same key.

```ts
import { fetchBaseQuery } from '@reduxjs/toolkit/query/react';
import type { RootState } from '../store';

export const baseQueryWithAuth = fetchBaseQuery({
  baseUrl: import.meta.env.VITE_API_BASE_URL ?? '/api/v1',
  prepareHeaders: (headers, { getState }) => {
    const token = (getState() as RootState).auth.token;
    if (token) headers.set('Authorization', `Bearer ${token}`);
    return headers;
  },
});
```

### 8.2 `frontend/src/api/apiSlice.ts`

```ts
import { createApi } from '@reduxjs/toolkit/query/react';
import { baseQueryWithAuth } from './baseApi';
import type {
  AuditResponse,
  CheckoutRequest,
  CheckoutResponse,
  EventDetails,
  HoldRequest,
  HoldResponse,
  TokenRequest,
  TokenResponse,
} from '../types/api';

type Idempotent<T> = {
  body: T;
  idempotencyKey: string;
};

export const apiSlice = createApi({
  reducerPath: 'api',
  baseQuery: baseQueryWithAuth,
  tagTypes: ['Event', 'Audit'],
  endpoints: (builder) => ({
    devLogin: builder.mutation<TokenResponse, TokenRequest>({
      query: (body) => ({ url: '/auth/token', method: 'POST', body }),
    }),

    getEvent: builder.query<EventDetails, string>({
      query: (id) => `/events/${encodeURIComponent(id)}`,
      providesTags: (_result, _error, id) => [{ type: 'Event', id }],
    }),

    createHold: builder.mutation<HoldResponse, Idempotent<HoldRequest>>({
      query: ({ body, idempotencyKey }) => ({
        url: '/holds',
        method: 'POST',
        body,
        headers: { 'Idempotency-Key': idempotencyKey },
      }),
      invalidatesTags: (_result, _error, arg) => [{ type: 'Event', id: arg.body.event_id }],
    }),

    checkout: builder.mutation<CheckoutResponse, Idempotent<CheckoutRequest>>({
      query: ({ body, idempotencyKey }) => ({
        url: '/checkout',
        method: 'POST',
        body,
        headers: { 'Idempotency-Key': idempotencyKey },
      }),
    }),

    getLedgerAudit: builder.query<AuditResponse, void>({
      query: () => '/admin/ledger/audit',
      providesTags: ['Audit'],
    }),
  }),
});

export const {
  useDevLoginMutation,
  useGetEventQuery,
  useCreateHoldMutation,
  useCheckoutMutation,
  useGetLedgerAuditQuery,
} = apiSlice;
```

Why `invalidatesTags` on `createHold`: the tier's `available_capacity` changed on the server, so the Event screen refetches automatically.

## 9. Redux store

### 9.1 `frontend/src/store/authSlice.ts`

```ts
import { createSlice, type PayloadAction } from '@reduxjs/toolkit';
import type { TokenResponse } from '../types/api';

const KEYS = {
  token: 'aether.token',
  userId: 'aether.userId',
  role: 'aether.role',
} as const;

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // storage disabled — app still works for this tab session
  }
}

const savedUserId = read(KEYS.userId);
const initialUserId = savedUserId ?? (() => {
  const id = crypto.randomUUID();
  write(KEYS.userId, id);
  return id;
})();

export type AuthState = {
  token: string | null;
  userId: string;
  role: 'user' | 'admin' | null;
};

const initialState: AuthState = {
  token: read(KEYS.token),
  userId: initialUserId,
  role: (read(KEYS.role) as 'user' | 'admin' | null) ?? null,
};

const authSlice = createSlice({
  name: 'auth',
  initialState,
  reducers: {
    credentialsSet(state, action: PayloadAction<TokenResponse>) {
      state.token = action.payload.token;
      state.userId = action.payload.user_id;
      state.role = action.payload.role;
      write(KEYS.token, action.payload.token);
      write(KEYS.userId, action.payload.user_id);
      write(KEYS.role, action.payload.role);
    },
    userIdChanged(state, action: PayloadAction<string>) {
      state.userId = action.payload;
      write(KEYS.userId, action.payload);
    },
    signedOut(state) {
      state.token = null;
      state.role = null;
      try {
        localStorage.removeItem(KEYS.token);
        localStorage.removeItem(KEYS.role);
      } catch {
        // ignore
      }
    },
  },
});

export const { credentialsSet, userIdChanged, signedOut } = authSlice.actions;
export default authSlice.reducer;
```

The token is a local-dev JWT from the backend's dev endpoint. It expires after 1 hour; just click **Sign in** again.

### 9.2 `frontend/src/store/eventSlice.ts`

```ts
import { createSlice, type PayloadAction } from '@reduxjs/toolkit';

export type EventState = {
  eventId: string;
  selectedTierId: string | null;
  quantity: number;
};

const initialState: EventState = {
  eventId: import.meta.env.VITE_EVENT_ID ?? '',
  selectedTierId: null,
  quantity: 1,
};

const eventSlice = createSlice({
  name: 'event',
  initialState,
  reducers: {
    eventIdChanged(state, action: PayloadAction<string>) {
      state.eventId = action.payload;
      state.selectedTierId = null;
    },
    tierSelected(state, action: PayloadAction<string>) {
      state.selectedTierId = action.payload;
    },
    quantityChanged(state, action: PayloadAction<number>) {
      state.quantity = Math.max(1, Math.min(10, Math.floor(action.payload)));
    },
  },
});

export const { eventIdChanged, tierSelected, quantityChanged } = eventSlice.actions;
export default eventSlice.reducer;
```

The `1..10` clamp mirrors `holdBodySchema` in backend guide §7.13 (`MAX_HOLD_QUANTITY = 10`).

### 9.3 `frontend/src/store/holdSlice.ts`

```ts
import { createSlice, type PayloadAction } from '@reduxjs/toolkit';
import type { HoldResponse } from '../types/api';

export type HoldState = {
  reservationId: string | null;
  holdToken: string | null;
  expiresAt: string | null;
  unitPriceMinor: number | null;
  quantity: number;
  status: string | null;
};

const initialState: HoldState = {
  reservationId: null,
  holdToken: null,
  expiresAt: null,
  unitPriceMinor: null,
  quantity: 0,
  status: null,
};

const holdSlice = createSlice({
  name: 'hold',
  initialState,
  reducers: {
    holdCaptured(state, action: PayloadAction<HoldResponse>) {
      state.reservationId = action.payload.reservation_id;
      state.holdToken = action.payload.hold_token;
      state.expiresAt = action.payload.expires_at;
      state.unitPriceMinor = action.payload.unit_price_minor;
      state.quantity = action.payload.quantity;
      state.status = action.payload.status;
    },
    holdExpired(state) {
      state.status = 'EXPIRED';
    },
    holdCleared() {
      return initialState;
    },
  },
});

export const { holdCaptured, holdExpired, holdCleared } = holdSlice.actions;
export default holdSlice.reducer;
```

### 9.4 `frontend/src/store/dashboardSlice.ts`

```ts
import { createSlice } from '@reduxjs/toolkit';

export type DashboardState = {
  autoRefresh: boolean;
  showEntries: boolean;
};

const initialState: DashboardState = {
  autoRefresh: true,
  showEntries: true,
};

const dashboardSlice = createSlice({
  name: 'dashboard',
  initialState,
  reducers: {
    autoRefreshToggled(state) {
      state.autoRefresh = !state.autoRefresh;
    },
    entriesToggled(state) {
      state.showEntries = !state.showEntries;
    },
  },
});

export const { autoRefreshToggled, entriesToggled } = dashboardSlice.actions;
export default dashboardSlice.reducer;
```

### 9.5 `frontend/src/store/hooks.ts`

```ts
import { useDispatch, useSelector, type TypedUseSelectorHook } from 'react-redux';
import type { AppDispatch, RootState } from './index';

export const useAppDispatch = () => useDispatch<AppDispatch>();
export const useAppSelector: TypedUseSelectorHook<RootState> = useSelector;
```

### 9.6 `frontend/src/store/index.ts`

```ts
import { configureStore } from '@reduxjs/toolkit';
import { setupListeners } from '@reduxjs/toolkit/query';
import { apiSlice } from '../api/apiSlice';
import auth from './authSlice';
import event from './eventSlice';
import hold from './holdSlice';
import dashboard from './dashboardSlice';

export const store = configureStore({
  reducer: {
    auth,
    event,
    hold,
    dashboard,
    [apiSlice.reducerPath]: apiSlice.reducer,
  },
  middleware: (getDefaultMiddleware) => getDefaultMiddleware().concat(apiSlice.middleware),
});

setupListeners(store.dispatch);

export type RootState = ReturnType<typeof store.getState>;
export type AppDispatch = typeof store.dispatch;
```

## 10. Components

### 10.1 `frontend/src/components/AuthBar.tsx`

```tsx
import { useState } from 'react';
import { useDevLoginMutation } from '../api/apiSlice';
import { credentialsSet, signedOut, userIdChanged } from '../store/authSlice';
import { useAppDispatch, useAppSelector } from '../store/hooks';
import { errorMessage } from '../utils/errors';

export function AuthBar() {
  const auth = useAppSelector((state) => state.auth);
  const dispatch = useAppDispatch();
  const [login, { isLoading, error }] = useDevLoginMutation();
  const [role, setRole] = useState<'user' | 'admin'>(auth.role ?? 'user');

  async function signIn() {
    try {
      const result = await login({ user_id: auth.userId, role }).unwrap();
      dispatch(credentialsSet(result));
    } catch {
      // rendered below
    }
  }

  const message = errorMessage(error);

  return (
    <header className="authbar">
      <div className="brand">
        <span className="brand-mark">AT</span>
        <div>
          <strong>AetherTicket</strong>
          <small>dev console</small>
        </div>
      </div>

      <div className="auth-controls">
        <label>
          User UUID
          <input
            aria-label="User UUID"
            value={auth.userId}
            onChange={(event) => dispatch(userIdChanged(event.target.value))}
          />
        </label>
        <label>
          Role
          <select value={role} onChange={(event) => setRole(event.target.value as 'user' | 'admin')}>
            <option value="user">user</option>
            <option value="admin">admin</option>
          </select>
        </label>
        <button type="button" onClick={() => void signIn()} disabled={isLoading}>
          {isLoading ? 'Signing in…' : 'Sign in'}
        </button>
        {auth.token && (
          <button type="button" className="ghost" onClick={() => dispatch(signedOut())}>
            Sign out
          </button>
        )}
      </div>

      <div className={`auth-status ${auth.token ? 'online' : ''}`}>
        {auth.token ? `JWT ready (${auth.role ?? 'user'})` : 'No JWT — holds will return 401'}
      </div>
      {message && <p className="error-banner">{message}</p>}
      {auth.token && role !== auth.role && (
        <p className="hint">Role changed — click Sign in again to refresh the JWT.</p>
      )}
    </header>
  );
}
```

### 10.2 `frontend/src/components/CountdownTimer.tsx`

```tsx
import { useEffect, useState } from 'react';
import { formatCountdown, remainingSeconds } from '../utils/format';

type CountdownTimerProps = {
  expiresAt: string | null;
  onExpire?: () => void;
};

export function CountdownTimer({ expiresAt, onExpire }: CountdownTimerProps) {
  const [seconds, setSeconds] = useState(() => (expiresAt ? remainingSeconds(expiresAt) : 0));

  useEffect(() => {
    if (!expiresAt) {
      setSeconds(0);
      return;
    }
    const tick = () => setSeconds(remainingSeconds(expiresAt));
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [expiresAt]);

  useEffect(() => {
    if (expiresAt && seconds === 0) onExpire?.();
  }, [expiresAt, seconds, onExpire]);

  if (!expiresAt) return null;

  return (
    <div className={`countdown ${seconds === 0 ? 'expired' : ''}`} aria-live="polite">
      <span>Hold expires in</span>
      <strong>{formatCountdown(seconds)}</strong>
    </div>
  );
}
```

### 10.3 `frontend/src/components/HoldForm.tsx`

```tsx
import { useEffect, useRef, type FormEvent } from 'react';
import { useCreateHoldMutation } from '../api/apiSlice';
import { tierSelected, quantityChanged } from '../store/eventSlice';
import { holdCaptured } from '../store/holdSlice';
import { useAppDispatch, useAppSelector } from '../store/hooks';
import type { HoldResponse, Tier } from '../types/api';
import { errorMessage } from '../utils/errors';
import { formatMoney, newUuid } from '../utils/format';

type HoldFormProps = {
  eventId: string;
  tiers: Tier[];
  onHeld?: (hold: HoldResponse) => void;
};

export function HoldForm({ eventId, tiers, onHeld }: HoldFormProps) {
  const dispatch = useAppDispatch();
  const selectedTierId = useAppSelector((state) => state.event.selectedTierId);
  const quantity = useAppSelector((state) => state.event.quantity);
  const hasToken = useAppSelector((state) => Boolean(state.auth.token));
  const [createHold, { isLoading, error }] = useCreateHoldMutation();

  const keyRef = useRef<{ signature: string; key: string } | null>(null);
  const tier = tiers.find((item) => item.id === selectedTierId) ?? tiers[0];

  useEffect(() => {
    if (!selectedTierId && tiers.length > 0) dispatch(tierSelected(tiers[0].id));
  }, [dispatch, selectedTierId, tiers]);

  function idempotencyKeyFor(): string {
    const signature = `${eventId}|${tier?.id ?? ''}|${quantity}`;
    if (!keyRef.current || keyRef.current.signature !== signature) {
      keyRef.current = { signature, key: newUuid() };
    }
    return keyRef.current.key;
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!tier || !eventId) return;
    try {
      const result = await createHold({
        body: { event_id: eventId, tier_id: tier.id, quantity },
        idempotencyKey: idempotencyKeyFor(),
      }).unwrap();
      dispatch(holdCaptured(result));
      keyRef.current = null;
      onHeld?.(result);
    } catch {
      // keep the same key so a retry replays instead of double-booking
    }
  }

  const message = errorMessage(error);
  const soldOut = Boolean(tier && tier.available_capacity < quantity);

  return (
    <form className="card hold-form" onSubmit={(event) => void submit(event)}>
      <div className="card-head">
        <h2>Reserve seats</h2>
        <span className="pill">atomic hold</span>
      </div>

      <label>
        Ticket tier
        <select
          value={tier?.id ?? ''}
          onChange={(event) => dispatch(tierSelected(event.target.value))}
        >
          {tiers.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name} — {formatMoney(item.price_minor)} ({item.available_capacity} left)
            </option>
          ))}
        </select>
      </label>

      <label>
        Quantity (1–10)
        <input
          type="number"
          min={1}
          max={10}
          value={quantity}
          onChange={(event) => dispatch(quantityChanged(Number(event.target.value)))}
        />
      </label>

      <button
        type="submit"
        disabled={!hasToken || !tier || !eventId || soldOut || isLoading}
      >
        {isLoading ? 'Holding…' : soldOut ? 'Not enough seats' : 'Hold seats'}
      </button>

      {!hasToken && <p className="hint">Sign in above first; holds require a JWT.</p>}
      {message && <p className="error-banner">{message}</p>}
    </form>
  );
}
```

### 10.4 `frontend/src/components/TicketPreview.tsx`

```tsx
import type { Tier } from '../types/api';
import { formatMoney } from '../utils/format';

type TicketPreviewProps = {
  tier?: Tier;
  quantity: number;
};

export function TicketPreview({ tier, quantity }: TicketPreviewProps) {
  if (!tier) {
    return <div className="card muted">Select a tier to preview your tickets.</div>;
  }

  return (
    <div className="card ticket-preview">
      <div className="card-head">
        <h2>Ticket preview</h2>
        <span className="pill">{quantity} ticket{quantity === 1 ? '' : 's'}</span>
      </div>
      <dl className="facts">
        <div><dt>Tier</dt><dd>{tier.name}</dd></div>
        <div><dt>Unit price</dt><dd>{formatMoney(tier.price_minor)}</dd></div>
        <div><dt>Available</dt><dd>{tier.available_capacity} / {tier.total_capacity}</dd></div>
        <div className="total"><dt>Total</dt><dd>{formatMoney(tier.price_minor * quantity)}</dd></div>
      </dl>
    </div>
  );
}
```

### 10.5 `frontend/src/components/AdminLiveMetrics.tsx`

```tsx
import type { AuditResponse } from '../types/api';
import { errorMessage } from '../utils/errors';
import { formatMoney } from '../utils/format';

type AdminLiveMetricsProps = {
  audit?: AuditResponse;
  isLoading: boolean;
  error?: unknown;
  showEntries: boolean;
};

export function AdminLiveMetrics({ audit, isLoading, error, showEntries }: AdminLiveMetricsProps) {
  const message = errorMessage(error);

  return (
    <section className="card metrics">
      <div className="card-head">
        <h2>Ledger audit</h2>
        {audit && (
          <span className={`pill ${audit.balanced ? 'good' : 'bad'}`}>
            {audit.balanced ? 'BALANCED' : 'MISMATCH'}
          </span>
        )}
      </div>

      {isLoading && !audit && <p className="muted">Loading audit…</p>}
      {message && <p className="error-banner">{message}</p>}

      {audit && (
        <>
          <div className="metric-grid">
            <div><span>Journals</span><strong>{audit.journal_count}</strong></div>
            <div><span>Total debits</span><strong>{formatMoney(audit.total_debits_minor)}</strong></div>
            <div><span>Total credits</span><strong>{formatMoney(audit.total_credits_minor)}</strong></div>
            <div>
              <span>Delta</span>
              <strong>{formatMoney(audit.total_debits_minor - audit.total_credits_minor)}</strong>
            </div>
          </div>

          {audit.issues.length > 0 && (
            <ul className="issues">
              {audit.issues.map((issue) => <li key={issue}>{issue}</li>)}
            </ul>
          )}

          {showEntries && (
            <div className="journal-list">
              {audit.journals.length === 0 && <p className="muted">No journals yet.</p>}
              {audit.journals.map((journal) => (
                <article key={journal.id} className="journal">
                  <header>
                    <strong>{journal.type}</strong>
                    <code>{journal.id}</code>
                  </header>
                  <p className="muted">{journal.description}</p>
                  <table>
                    <thead>
                      <tr><th>Account</th><th>Direction</th><th>Amount</th></tr>
                    </thead>
                    <tbody>
                      {journal.entries.map((entry) => (
                        <tr key={entry.id}>
                          <td>{entry.account_code}</td>
                          <td>{entry.direction}</td>
                          <td>{formatMoney(entry.amount_minor)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </article>
              ))}
            </div>
          )}
        </>
      )}
    </section>
  );
}
```

## 11. Pages, App and styles

### 11.1 `frontend/src/App.tsx`

```tsx
import { useState } from 'react';
import { AuthBar } from './components/AuthBar';
import { AdminDashboardPage } from './pages/AdminDashboardPage';
import { CheckoutPage } from './pages/CheckoutPage';
import { EventDetailPage } from './pages/EventDetailPage';

type View = 'event' | 'checkout' | 'admin';

const TABS: Array<{ id: View; label: string }> = [
  { id: 'event', label: 'Event & holds' },
  { id: 'checkout', label: 'Checkout' },
  { id: 'admin', label: 'Admin ledger' },
];

export default function App() {
  const [view, setView] = useState<View>('event');

  return (
    <div className="app-shell">
      <AuthBar />
      <nav className="tabs" aria-label="Main navigation">
        {TABS.map((tab) => (
          <button
            key={tab.id}
            type="button"
            className={view === tab.id ? 'active' : ''}
            onClick={() => setView(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </nav>

      <main>
        {view === 'event' && <EventDetailPage />}
        {view === 'checkout' && <CheckoutPage />}
        {view === 'admin' && <AdminDashboardPage />}
      </main>

      <footer>
        API base: <code>{import.meta.env.VITE_API_BASE_URL ?? '/api/v1'}</code>
        <span> · dev-only auth · money shown in USD from minor units</span>
      </footer>
    </div>
  );
}
```

### 11.2 `frontend/src/pages/EventDetailPage.tsx`

```tsx
import { useGetEventQuery } from '../api/apiSlice';
import { HoldForm } from '../components/HoldForm';
import { TicketPreview } from '../components/TicketPreview';
import { eventIdChanged } from '../store/eventSlice';
import { useAppDispatch, useAppSelector } from '../store/hooks';
import { errorMessage } from '../utils/errors';

export function EventDetailPage() {
  const dispatch = useAppDispatch();
  const eventId = useAppSelector((state) => state.event.eventId);
  const selectedTierId = useAppSelector((state) => state.event.selectedTierId);
  const quantity = useAppSelector((state) => state.event.quantity);

  const { data: event, isLoading, error, refetch } = useGetEventQuery(eventId, {
    skip: !eventId,
    pollingInterval: 2000,
    refetchOnFocus: true,
  });

  const message = errorMessage(error);
  const selectedTier = event?.tiers.find((tier) => tier.id === selectedTierId) ?? event?.tiers[0];

  return (
    <div className="page-grid">
      <section className="card">
        <div className="card-head">
          <h1>{event?.title ?? 'Event detail'}</h1>
          {event && <span className={`pill ${event.status === 'PUBLISHED' ? 'good' : ''}`}>{event.status}</span>}
        </div>

        <label>
          Event ID (from <code>npm run seed</code>)
          <input
            value={eventId}
            placeholder="paste event UUID"
            onChange={(change) => dispatch(eventIdChanged(change.target.value))}
          />
        </label>

        {!eventId && <p className="hint">Paste an event UUID or set VITE_EVENT_ID in frontend/.env.</p>}
        {isLoading && <p className="muted">Loading event…</p>}
        {message && <p className="error-banner">{message}</p>}

        {event && (
          <dl className="facts">
            <div><dt>Starts</dt><dd>{new Date(event.starts_at).toLocaleString()}</dd></div>
            <div><dt>Sale opens</dt><dd>{new Date(event.sale_opens_at).toLocaleString()}</dd></div>
            <div><dt>Hold TTL</dt><dd>{event.hold_ttl_seconds}s</dd></div>
          </dl>
        )}

        {event && (
          <HoldForm
            eventId={event.id}
            tiers={event.tiers}
            onHeld={() => void refetch()}
          />
        )}
      </section>

      <aside>
        <TicketPreview tier={selectedTier} quantity={quantity} />

        {event && (
          <div className="card">
            <div className="card-head">
              <h2>Live inventory</h2>
              <button type="button" className="ghost" onClick={() => void refetch()}>Refresh</button>
            </div>
            <table>
              <thead>
                <tr><th>Tier</th><th>Available</th><th>Price</th></tr>
              </thead>
              <tbody>
                {event.tiers.map((tier) => (
                  <tr key={tier.id} className={tier.id === selectedTier?.id ? 'selected' : ''}>
                    <td>{tier.name}</td>
                    <td>{tier.available_capacity} / {tier.total_capacity}</td>
                    <td>{(tier.price_minor / 100).toFixed(2)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </aside>
    </div>
  );
}
```

### 11.3 `frontend/src/pages/CheckoutPage.tsx`

```tsx
import { useMemo, useRef } from 'react';
import { useCheckoutMutation } from '../api/apiSlice';
import { CountdownTimer } from '../components/CountdownTimer';
import { holdExpired } from '../store/holdSlice';
import { useAppDispatch, useAppSelector } from '../store/hooks';
import { errorMessage } from '../utils/errors';
import { formatMoney, newUuid } from '../utils/format';

export function CheckoutPage() {
  const dispatch = useAppDispatch();
  const hold = useAppSelector((state) => state.hold);
  const [checkout, { isLoading, data, error }] = useCheckoutMutation();
  const keyRef = useRef<string | null>(null);

  async function createIntent() {
    if (!hold.reservationId || !hold.holdToken) return;
    if (!keyRef.current) keyRef.current = newUuid();
    try {
      await checkout({
        body: { reservation_id: hold.reservationId, hold_token: hold.holdToken },
        idempotencyKey: keyRef.current,
      }).unwrap();
      keyRef.current = null;
    } catch {
      // retry reuses the same key
    }
  }

  const webhookPayload = useMemo(() => {
    if (!data || !hold.reservationId) return '';
    return JSON.stringify(
      {
        external_event_id: `evt_${newUuid()}`,
        type: 'payment.succeeded',
        reservation_id: hold.reservationId,
        amount_minor: data.amount_minor,
        payment_intent_id: data.payment_intent_id,
      },
      null,
      2,
    );
  }, [data, hold.reservationId]);

  const message = errorMessage(error);

  return (
    <div className="page-grid">
      <section className="card">
        <div className="card-head">
          <h1>Checkout</h1>
          {hold.status && <span className={`pill ${hold.status === 'EXPIRED' ? 'bad' : ''}`}>{hold.status}</span>}
        </div>

        {!hold.reservationId && (
          <p className="hint">No active hold. Place one on the Event tab first.</p>
        )}

        {hold.reservationId && (
          <>
            <CountdownTimer
              expiresAt={hold.expiresAt}
              onExpire={() => dispatch(holdExpired())}
            />
            <dl className="facts">
              <div><dt>Reservation</dt><dd><code>{hold.reservationId}</code></dd></div>
              <div><dt>Tickets</dt><dd>{hold.quantity}</dd></div>
              <div>
                <dt>Amount</dt>
                <dd>{formatMoney((hold.unitPriceMinor ?? 0) * hold.quantity)}</dd>
              </div>
            </dl>

            <button
              type="button"
              onClick={() => void createIntent()}
              disabled={isLoading || hold.status === 'EXPIRED'}
            >
              {isLoading ? 'Creating intent…' : 'Create payment intent'}
            </button>

            {hold.status === 'EXPIRED' && (
              <p className="error-banner">Hold expired — go back and place a new one.</p>
            )}
            {message && <p className="error-banner">{message}</p>}
          </>
        )}
      </section>

      <aside>
        {data && (
          <div className="card">
            <div className="card-head">
              <h2>Payment intent</h2>
              <span className="pill good">{data.reservation_status}</span>
            </div>
            <dl className="facts">
              <div><dt>ID</dt><dd><code>{data.payment_intent_id}</code></dd></div>
              <div><dt>Amount</dt><dd>{formatMoney(data.amount_minor, data.currency.toUpperCase())}</dd></div>
              <div><dt>Currency</dt><dd>{data.currency.toUpperCase()}</dd></div>
            </dl>
          </div>
        )}

        {webhookPayload && (
          <div className="card">
            <div className="card-head">
              <h2>Webhook payload</h2>
              <span className="pill">sign on server</span>
            </div>
            <p className="hint">
              Sign this JSON with <code>HMAC_SECRET</code> and POST it to
              <code> /api/v1/webhooks/payment</code> with header
              <code> X-Webhook-Signature</code>. See backend guide §11.5.
            </p>
            <pre className="code-block">{webhookPayload}</pre>
          </div>
        )}
      </aside>
    </div>
  );
}
```

### 11.4 `frontend/src/pages/AdminDashboardPage.tsx`

```tsx
import { useGetLedgerAuditQuery, useGetEventQuery } from '../api/apiSlice';
import { AdminLiveMetrics } from '../components/AdminLiveMetrics';
import { autoRefreshToggled, entriesToggled } from '../store/dashboardSlice';
import { useAppDispatch, useAppSelector } from '../store/hooks';
import { formatMoney } from '../utils/format';

export function AdminDashboardPage() {
  const dispatch = useAppDispatch();
  const isAdmin = useAppSelector((state) => state.auth.role === 'admin');
  const eventId = useAppSelector((state) => state.event.eventId);
  const { autoRefresh, showEntries } = useAppSelector((state) => state.dashboard);

  const interval = autoRefresh && isAdmin ? 3000 : 0;

  const {
    data: audit,
    isLoading,
    error,
    refetch,
  } = useGetLedgerAuditQuery(undefined, { skip: !isAdmin, pollingInterval: interval });

  const { data: event } = useGetEventQuery(eventId, {
    skip: !isAdmin || !eventId,
    pollingInterval: interval,
  });

  return (
    <div className="page-grid">
      <div>
        {!isAdmin && (
          <div className="card">
            <h2>Admin JWT required</h2>
            <p className="hint">Set role to admin in the top bar and click Sign in.</p>
          </div>
        )}

        {isAdmin && (
          <>
            <div className="toolbar">
              <button type="button" onClick={() => dispatch(autoRefreshToggled())}>
                Auto refresh: {autoRefresh ? 'on' : 'off'}
              </button>
              <button type="button" className="ghost" onClick={() => dispatch(entriesToggled())}>
                Entries: {showEntries ? 'shown' : 'hidden'}
              </button>
              <button type="button" className="ghost" onClick={() => void refetch()}>
                Refresh now
              </button>
            </div>
            <AdminLiveMetrics
              audit={audit}
              isLoading={isLoading}
              error={error}
              showEntries={showEntries}
            />
          </>
        )}
      </div>

      <aside>
        <div className="card">
          <div className="card-head"><h2>Live capacity</h2></div>
          {!event && <p className="muted">No event loaded.</p>}
          {event && (
            <>
              <p className="muted">{event.title}</p>
              <table>
                <thead>
                  <tr><th>Tier</th><th>Available</th><th>Value left</th></tr>
                </thead>
                <tbody>
                  {event.tiers.map((tier) => (
                    <tr key={tier.id}>
                      <td>{tier.name}</td>
                      <td>{tier.available_capacity} / {tier.total_capacity}</td>
                      <td>{formatMoney(tier.available_capacity * tier.price_minor)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
        </div>
      </aside>
    </div>
  );
}
```

### 11.5 `frontend/src/styles.css`

```css
:root {
  color-scheme: dark;
  --bg: #0b1020;
  --panel: #141b31;
  --panel-2: #1b2440;
  --line: #2b3659;
  --text: #e8ecf8;
  --muted: #98a3c4;
  --accent: #7c8cff;
  --accent-2: #35d0a5;
  --danger: #ff6b7a;
  --radius: 14px;
  font-family: Inter, ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
}

* { box-sizing: border-box; }

body {
  margin: 0;
  min-height: 100vh;
  background:
    radial-gradient(circle at 15% -10%, rgba(124, 140, 255, 0.25), transparent 45%),
    radial-gradient(circle at 90% 0%, rgba(53, 208, 165, 0.12), transparent 40%),
    var(--bg);
  color: var(--text);
}

button, input, select {
  font: inherit;
  color: inherit;
}

button {
  cursor: pointer;
  border: 1px solid transparent;
  border-radius: 10px;
  padding: 0.65rem 1rem;
  background: var(--accent);
  color: #0b1020;
  font-weight: 700;
}

button:disabled { opacity: 0.5; cursor: not-allowed; }
button.ghost { background: transparent; border-color: var(--line); color: var(--text); }

input, select {
  width: 100%;
  margin-top: 0.35rem;
  padding: 0.6rem 0.75rem;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--panel-2);
}

label {
  display: block;
  margin-bottom: 0.9rem;
  font-size: 0.85rem;
  color: var(--muted);
}

code { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 0.9em; }

.app-shell { max-width: 1180px; margin: 0 auto; padding: 1.25rem; }

.authbar {
  display: grid;
  grid-template-columns: auto 1fr auto;
  gap: 0.75rem 1.25rem;
  align-items: center;
  padding: 1rem 1.25rem;
  border: 1px solid var(--line);
  border-radius: var(--radius);
  background: rgba(20, 27, 49, 0.9);
  backdrop-filter: blur(8px);
}

.brand { display: flex; align-items: center; gap: 0.7rem; }
.brand-mark {
  display: grid;
  place-items: center;
  width: 38px;
  height: 38px;
  border-radius: 10px;
  background: linear-gradient(135deg, var(--accent), var(--accent-2));
  color: #0b1020;
  font-weight: 900;
}
.brand small { display: block; color: var(--muted); }

.auth-controls { display: flex; flex-wrap: wrap; gap: 0.75rem; align-items: end; }
.auth-controls label { margin: 0; flex: 1 1 220px; }
.auth-controls select { max-width: 120px; }
.auth-controls button { align-self: end; }

.auth-status {
  font-size: 0.85rem;
  color: var(--muted);
  white-space: nowrap;
}
.auth-status.online { color: var(--accent-2); }
.error-banner { grid-column: 1 / -1; margin: 0; color: var(--danger); font-size: 0.9rem; }
.hint { color: var(--muted); font-size: 0.85rem; }
.muted { color: var(--muted); }

.tabs { display: flex; gap: 0.5rem; margin: 1.25rem 0 1rem; }
.tabs button { background: var(--panel); border-color: var(--line); color: var(--muted); }
.tabs button.active { background: var(--accent); border-color: var(--accent); color: #0b1020; }

main { min-height: 60vh; }
.page-grid { display: grid; grid-template-columns: minmax(0, 1.35fr) minmax(280px, 1fr); gap: 1rem; }
aside { display: grid; gap: 1rem; align-content: start; }

.card {
  padding: 1.25rem;
  border: 1px solid var(--line);
  border-radius: var(--radius);
  background: var(--panel);
  box-shadow: 0 18px 40px rgba(0, 0, 0, 0.18);
}

.card-head { display: flex; align-items: center; justify-content: space-between; gap: 1rem; }
.card h1 { margin: 0 0 0.85rem; font-size: 1.45rem; }
.card h2 { margin: 0 0 0.85rem; font-size: 1.1rem; }

.pill {
  padding: 0.25rem 0.6rem;
  border-radius: 999px;
  background: var(--panel-2);
  color: var(--muted);
  font-size: 0.72rem;
  text-transform: uppercase;
  letter-spacing: 0.08em;
}
.pill.good { background: rgba(53, 208, 165, 0.18); color: var(--accent-2); }
.pill.bad { background: rgba(255, 107, 122, 0.18); color: var(--danger); }

.facts { margin: 0 0 1rem; display: grid; gap: 0.55rem; }
.facts div { display: flex; justify-content: space-between; gap: 1rem; }
.facts dt { color: var(--muted); }
.facts dd { margin: 0; text-align: right; word-break: break-all; }
.facts .total { border-top: 1px solid var(--line); padding-top: 0.6rem; font-weight: 800; }
.facts .total dd { color: var(--accent-2); }

.hold-form { margin-top: 1rem; }
.hold-form button { width: 100%; }

.countdown {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  padding: 0.9rem 1rem;
  margin-bottom: 1rem;
  border: 1px solid rgba(124, 140, 255, 0.4);
  border-radius: 10px;
  background: rgba(124, 140, 255, 0.1);
}
.countdown strong { font-size: 1.6rem; font-variant-numeric: tabular-nums; }
.countdown.expired { border-color: var(--danger); color: var(--danger); }

table { width: 100%; border-collapse: collapse; font-size: 0.9rem; }
th, td { padding: 0.55rem 0.4rem; text-align: left; border-bottom: 1px solid var(--line); }
th { color: var(--muted); font-weight: 600; }
tr.selected { background: rgba(124, 140, 255, 0.12); }

.code-block {
  max-height: 260px;
  overflow: auto;
  padding: 0.9rem;
  border-radius: 10px;
  background: #080d1b;
  color: #b9c4ee;
  font-size: 0.8rem;
  line-height: 1.5;
}

.toolbar { display: flex; flex-wrap: wrap; gap: 0.5rem; margin-bottom: 1rem; }
.metric-grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 0.75rem; margin-bottom: 1rem; }
.metric-grid div {
  padding: 0.9rem;
  border-radius: 10px;
  background: var(--panel-2);
}
.metric-grid span { display: block; color: var(--muted); font-size: 0.8rem; }
.metric-grid strong { font-size: 1.2rem; }

.issues { color: var(--danger); font-size: 0.85rem; }
.journal-list { display: grid; gap: 0.9rem; margin-top: 1rem; }
.journal { padding: 0.9rem; border: 1px solid var(--line); border-radius: 10px; }
.journal header { display: flex; justify-content: space-between; gap: 0.75rem; }
.journal header code { color: var(--muted); font-size: 0.75rem; }
.journal p { margin: 0.35rem 0 0.6rem; font-size: 0.85rem; }

footer { margin-top: 1.5rem; padding-top: 1rem; border-top: 1px solid var(--line); color: var(--muted); font-size: 0.8rem; }

@media (max-width: 820px) {
  .authbar { grid-template-columns: 1fr; }
  .page-grid { grid-template-columns: 1fr; }
}
```

## 12. Test

### 12.1 `frontend/src/utils/format.test.ts`

```ts
import { describe, expect, it } from 'vitest';
import { formatCountdown, formatMoney, remainingSeconds } from './format';

describe('format helpers', () => {
  it('formats minor units as currency', () => {
    expect(formatMoney(1500)).toBe('$15.00');
  });

  it('computes remaining seconds with a floor of zero', () => {
    const now = 1_000_000;
    expect(remainingSeconds(new Date(now + 65_000).toISOString(), now)).toBe(65);
    expect(remainingSeconds(new Date(now - 1).toISOString(), now)).toBe(0);
  });

  it('renders MM:SS', () => {
    expect(formatCountdown(65)).toBe('01:05');
    expect(formatCountdown(0)).toBe('00:00');
  });
});
```

Run:

```powershell
npm --prefix frontend test
npm --prefix frontend run typecheck
```

## 13. Run and verify

### 13.1 Complete setup (backend already running per backend guide §11)

From the project root:

```powershell
npm --prefix frontend install
Copy-Item frontend\.env.example frontend\.env -Force

# edit frontend/.env and paste the event_id printed by `npm run seed`
notepad frontend\.env

npm --prefix frontend test
npm --prefix frontend run typecheck
npm --prefix frontend run dev
```

Expected: 3 tests pass, no TypeScript errors, Vite prints `Local: http://localhost:5173/`.

### 13.2 Daily run

```powershell
# Terminal A — backend API
npm run dev:api

# Terminal B — backend worker
npm run dev:worker

# Terminal C — frontend
npm --prefix frontend run dev
```

### 13.3 Manual verification checklist

1. http://localhost:5173 loads; top bar says `No JWT — holds will return 401`.
2. Click **Sign in** with `user` role → top bar says `JWT ready (user)`.
3. Event tab loads the seeded event; `Live inventory` shows `20 / 20` (or whatever you seeded).
4. Pick General Admission, quantity 2, click **Hold seats** → ticket preview shows `$30.00`, checkout tab shows `HELD` and a running countdown.
5. Click **Create payment intent** → payment intent card shows `pi_<uuid>` and `$30.00`, webhook JSON appears.
6. Use backend guide §11.5 step 5 to sign/post that JSON; then switch role to `admin`, **Sign in**, open Admin tab → audit shows `BALANCED`, 1 journal, debits `30.00`, credits `30.00`.
7. Call the refund endpoint from backend guide §11.5 step 7 → audit auto-refreshes to `BALANCED`, 2 journals, delta `$0.00`.
8. Wait past a 3-second hold TTL from backend guide §11.6 → worker log shows expiry, Event tab inventory returns to available.

### 13.4 Build for production (optional)

```powershell
npm --prefix frontend run build
npm --prefix frontend run preview
```

The build output is `frontend/dist`. Point `VITE_API_BASE_URL` at the deployed backend origin if it is not proxied by the same host.

## 14. Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `401` on Hold seats | No JWT or expired JWT | Click **Sign in** again (token lasts 1 hour) |
| `Idempotency-Key header is required` | Header not sent | Use `HoldForm` / `CheckoutPage` from this guide; they send it |
| `409 Idempotency-Key was already used with a different request` | Tier/quantity changed after a failed request | Reload the page to generate a fresh key, or clear `keyRef` |
| `409 Not enough tickets available` | Tier sold out or mirror stale | Refresh event; seed a fresh tier (`npm run seed`) |
| `410 Hold has expired` | Checkout after `expires_at` | Place a new hold |
| Admin tab shows `Admin JWT required` | Token role is `user` | Select `admin`, click **Sign in** again |
| Audit returns `500` | Ledger invariant mismatch | Read `issues` in the card; do not edit DB rows manually |
| Event ID input empty | `VITE_EVENT_ID` not set | Paste the ID printed by `npm run seed` or edit `frontend/.env` and restart Vite |
| Vite proxy fails (`ECONNREFUSED`) | Backend API not running | Start `npm run dev:api` first; check `http://localhost:4000/health` |
| `crypto.randomUUID is not a function` | Browser not on localhost/HTTPS | Use `http://localhost:5173` or serve over HTTPS |
| `404 Not found` from `/auth/token` | Backend started with `NODE_ENV=production` | Set `NODE_ENV=development` in root `.env`, restart API |

## 15. Notes

- The dev login endpoint is backend-only and disabled in production; swap `AuthBar` for your real identity provider later.
- The browser never sees `HMAC_SECRET`: webhook signing stays server-side, exactly as in `BACKEND_SETUP_GUIDE.md`.
- Polling is limited to the event (2s) and admin audit (3s); no WebSocket layer is needed for this scale.
- Refund is intentionally not a frontend button: there is no backend list-reservations endpoint, so refunds are driven by the API commands in the backend guide.
- No UI source files were created by this guide; implement only when you follow it.

---

**Done criteria:** `npm --prefix frontend test` passes, `npm --prefix frontend run typecheck` passes, and the manual checklist above completes with the admin audit `BALANCED` and delta `$0.00`.

