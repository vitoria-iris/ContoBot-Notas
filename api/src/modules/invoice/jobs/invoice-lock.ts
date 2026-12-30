import type { LockPort } from '@/infra/redis/lock.port';

const LOCK_TTL_MS = 300_000;
const RENEW_EVERY_MS = 60_000;

/**
 * One fiscal operation per invoice (emission, reconciliation or cancellation) at a time. The lock is
 * renewed while the operation runs, so a slow portal does not let a second one start. It is a
 * convenience, not the guarantee: every send and number change is also checked by the database.
 */
export async function withInvoiceLock(
  locks: LockPort,
  invoiceId: string,
  run: () => Promise<void>,
): Promise<void> {
  const lock = await locks.acquire(`nfse:invoice:${invoiceId}`, {
    ttlMs: LOCK_TTL_MS,
  });
  if (!lock) throw new Error('Invoice is already being processed');
  const timer = setInterval(() => {
    // A failed renewal is tried again on the next tick; the TTL still covers several of them.
    void locks.extend(lock, LOCK_TTL_MS).catch(() => undefined);
  }, RENEW_EVERY_MS);
  timer.unref();
  try {
    await run();
  } finally {
    clearInterval(timer);
    await locks.release(lock);
  }
}
