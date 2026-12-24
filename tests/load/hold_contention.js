import http from 'k6/http';
import { check, sleep } from 'k6';

const BASE = __ENV.API_URL || 'http://localhost:4000';
const EVENT_ID = __ENV.EVENT_ID;
const TIER_ID = __ENV.TIER_ID;
const CAPACITY = Number(__ENV.CAPACITY || 100);
const EMAIL = __ENV.BUYER_EMAIL || 'load-buyer@example.com';
const PASSWORD = __ENV.BUYER_PASSWORD || 'strong-dev-password-123';

function uuidV4() {
  const hex = '0123456789abcdef';
  const part = (len) => {
    let out = '';
    for (let i = 0; i < len; i++) out += hex[Math.floor(Math.random() * 16)];
    return out;
  };
  return `${part(8)}-${part(4)}-4${part(3)}-${hex[8 + Math.floor(Math.random() * 4)]}${part(3)}-${part(12)}`;
}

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
  const login = http.post(
    `${BASE}/api/v1/auth/login`,
    JSON.stringify({ email: EMAIL, password: PASSWORD }),
    { headers: { 'Content-Type': 'application/json' } },
  );
  if (login.status !== 200) throw new Error(`login failed: ${login.status} ${login.body}`);
  const body = JSON.parse(login.body);
  const token = body.access_token;
  const userId = body.user.id;

  const admit = http.post(
    `${BASE}/api/v1/queue/${EVENT_ID}/token`,
    JSON.stringify({ user_id: userId }),
    { headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` } },
  );
  if (admit.status !== 200) throw new Error(`admission failed: ${admit.status} ${admit.body}`);

  return { token, admissionToken: JSON.parse(admit.body).admission_token };
}

export default function (data) {
  const res = http.post(
    `${BASE}/api/v1/holds`,
    JSON.stringify({ event_id: EVENT_ID, tier_id: TIER_ID, quantity: 1 }),
    {
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${data.token}`,
        'Idempotency-Key': uuidV4(),
        'x-admission-token': data.admissionToken,
      },
    },
  );
  check(res, {
    'hold accepted, sold out or rate limited': (r) => [201, 409, 429].includes(r.status),
    'no 5xx': (r) => r.status < 500,
  });
  sleep(0.2);
}

export function teardown() {
  const event = http.get(`${BASE}/api/v1/events/${EVENT_ID}`);
  if (event.status !== 200) return;
  const tiers = JSON.parse(event.body).tiers;
  const remaining = tiers.find((t) => t.id === TIER_ID).available_capacity;
  check(remaining, { 'no oversell (remaining >= 0)': (r) => r >= 0 });
  if (remaining > 0) console.warn(`WARNING: ${remaining} of ${CAPACITY} seats remained unsold`);
  console.log(`remaining_capacity=${remaining} / initial_capacity=${CAPACITY}`);
}
