import { tierKey } from '@aeterticket/engine';
import { db, redisMirror } from '../adapters';
import { engine } from '../index';

export async function reconcileMirror(): Promise<{ tiers: number; corrected: number }> {
  const tiers = await db.ticketTier.findMany({ select: { id: true, availableCapacity: true } });
  let corrected = 0;
  for (const tier of tiers) {
    const existing = await redisMirror.get(tierKey(tier.id));
    if (existing === null || Number(existing) !== tier.availableCapacity) {
      await redisMirror.set(tierKey(tier.id), tier.availableCapacity);
      corrected++;
    }
  }
  return { tiers: tiers.length, corrected };
}

export async function sweepExpiredHolds(limit = 200): Promise<number> {
  const stale = await db.reservation.findMany({
    where: { status: 'HELD', expiresAt: { lte: new Date() } },
    select: { id: true },
    take: limit,
  });
  for (const row of stale) {
    await engine.expireHold(row.id);
  }
  return stale.length;
}
