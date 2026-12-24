import { db, redis } from '../adapters';
import { reconcileMirror, sweepExpiredHolds } from './maintenance';

const reconcileEveryMs = 60_000;
const sweepEveryMs = 5_000;

const reconcileTimer = setInterval(async () => {
  try {
    console.log(JSON.stringify({ level: 'info', job: 'reconcile', ...(await reconcileMirror()) }));
  } catch (err) {
    console.error(JSON.stringify({ level: 'error', job: 'reconcile', error: String(err) }));
  }
}, reconcileEveryMs);

const sweepTimer = setInterval(async () => {
  try {
    const expired = await sweepExpiredHolds();
    if (expired > 0) console.log(JSON.stringify({ level: 'info', job: 'sweep', expired }));
  } catch (err) {
    console.error(JSON.stringify({ level: 'error', job: 'sweep', error: String(err) }));
  }
}, sweepEveryMs);

const shutdown = async (signal: string): Promise<void> => {
  console.log(`[maintenance] ${signal} received, shutting down`);
  clearInterval(reconcileTimer);
  clearInterval(sweepTimer);
  await Promise.allSettled([redis.quit(), db.$disconnect()]);
  process.exit(0);
};

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
console.log(`[maintenance] started (reconcile ${reconcileEveryMs}ms, sweep ${sweepEveryMs}ms)`);
