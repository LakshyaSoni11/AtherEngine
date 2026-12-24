import { db, redis, redisMirror } from '../adapters';
import { tierKey } from '@aeterticket/engine';

async function waitForRedis(): Promise<void> {
  if (redis.status === 'ready') return;
  await new Promise<void>((resolve, reject) => {
    redis.once('ready', resolve);
    redis.once('error', reject);
  });
}

async function main(): Promise<void> {
  await waitForRedis();
  const capacity = Number(process.argv[2] ?? 100);
  if (!Number.isInteger(capacity) || capacity <= 0) throw new Error('capacity must be a positive integer');
  const event = await db.event.create({
    data: {
      title: `Load ${Date.now()}`,
      startsAt: new Date(Date.now() + 3600_000),
      saleOpensAt: new Date(Date.now() - 60_000),
      holdTtlSeconds: 300,
      feeBps: 1000,
      status: 'PUBLISHED',
      tiers: {
        create: [
          { name: 'Load Tier', totalCapacity: capacity, availableCapacity: capacity, priceMinor: 1000 },
        ],
      },
    },
    include: { tiers: true },
  });
  await redisMirror.set(tierKey(event.tiers[0].id), capacity);
  console.log(JSON.stringify({ event_id: event.id, tier_id: event.tiers[0].id, capacity }));
  await Promise.allSettled([db.$disconnect(), redis.quit()]);
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
