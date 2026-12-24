import { createHmac, randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { config, createPaymentIntent, holdExpiryQueue, redis } from './adapters';
import { hashPassword } from './auth/password';

const db = new PrismaClient();
const baseUrl = process.env.API_URL ?? `http://localhost:${config.port}`;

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
  const event = await db.event.create({
    data: {
      title: `Smoke ${Date.now()}`,
      startsAt: new Date(Date.now() + 60 * 60 * 1000),
      saleOpensAt: new Date(Date.now() - 60 * 1000),
      holdTtlSeconds: 300,
      status: 'PUBLISHED',
      tiers: {
        create: [{ name: 'Smoke Tier', totalCapacity: 5, availableCapacity: 5, priceMinor: 1000 }],
      },
    },
    include: { tiers: true },
  });
  const tier = event.tiers[0];

  const buyer = await call('POST', '/api/v1/auth/register', {
    body: { email: `buyer-${randomUUID()}@example.com`, password: 'strong-dev-password-123' },
  });
  assert(buyer.status === 201, `register buyer failed: ${JSON.stringify(buyer.json)}`);
  const userId = buyer.json.user.id as string;
  const userToken = buyer.json.access_token as string;

  const adminEmail = `admin-${randomUUID()}@example.com`;
  await db.user.create({
    data: { email: adminEmail, passwordHash: await hashPassword('strong-dev-password-123'), role: 'ADMIN' },
  });
  const adminLogin = await call('POST', '/api/v1/auth/login', {
    body: { email: adminEmail, password: 'strong-dev-password-123' },
  });
  assert(adminLogin.status === 200, `admin login failed: ${JSON.stringify(adminLogin.json)}`);
  const adminToken = adminLogin.json.access_token as string;

  const rejected = await call('POST', '/api/v1/holds', {
    token: userToken,
    key: randomUUID(),
    body: { event_id: event.id, tier_id: tier.id, quantity: 1 },
  });
  assert(rejected.status === 403, `hold without admission expected 403, got ${rejected.status}`);

  const queue = await call('POST', `/api/v1/queue/${event.id}/token`, {
    token: userToken,
    body: { user_id: userId },
  });
  assert(queue.status === 200, `admission expected 200, got ${queue.status}: ${JSON.stringify(queue.json)}`);
  const admissionHeaders = { 'X-Admission-Token': queue.json.admission_token as string };

  const holdKey = randomUUID();
  const holdBody = { event_id: event.id, tier_id: tier.id, quantity: 1 };
  const hold1 = await call('POST', '/api/v1/holds', {
    token: userToken,
    key: holdKey,
    body: holdBody,
    headers: admissionHeaders,
  });
  assert(hold1.status === 201, `hold expected 201, got ${hold1.status}: ${JSON.stringify(hold1.json)}`);

  const hold2 = await call('POST', '/api/v1/holds', {
    token: userToken,
    key: holdKey,
    body: holdBody,
    headers: admissionHeaders,
  });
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

  const intent = await createPaymentIntent({
    id: hold1.json.reservation_id,
    userId,
    tierId: tier.id,
    quantity: 1,
    unitPriceMinor: tier.priceMinor,
  });
  const webhookBody = JSON.stringify({
    external_event_id: `evt_${randomUUID()}`,
    type: 'payment.succeeded',
    reservation_id: hold1.json.reservation_id,
    amount_minor: tier.priceMinor,
    payment_intent_id: intent.paymentIntentId,
  });
  const signature = createHmac('sha256', config.hmacSecret).update(webhookBody).digest('hex');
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
          auditAfterRefund.json.total_debits_minor - auditAfterRefund.json.total_credits_minor,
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
  .finally(async () => {
    await Promise.allSettled([db.$disconnect(), redis.quit(), holdExpiryQueue.close()]);
    process.exit(process.exitCode ?? 0);
  });
