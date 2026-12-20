/** One recovery window: a recheck every minute for a bounded number of passes. */
export const RECOVERY_PASS_MS = 60_000;
export const RECOVERY_PASSES = 20;
export const RECOVERY_WINDOW_MS = RECOVERY_PASS_MS * RECOVERY_PASSES;

/**
 * Failures past the fast retries wait longer than one window. The hourly repair
 * still retries them, but a permanent failure no longer keeps the database awake.
 */
export const FAST_RETRY_ATTEMPTS = 6;
export const SLOW_RETRY_MS = 3_600_000;

/** Full jitter doubling from 30 seconds to 15 minutes, then one to two hours. */
export function retryDelayMs(attempt: number, random: () => number = Math.random): number {
  const jitter = Math.max(0, Math.min(1, random()));
  if (attempt > FAST_RETRY_ATTEMPTS) return SLOW_RETRY_MS + Math.floor(jitter * SLOW_RETRY_MS);
  const cap = Math.min(900_000, 30_000 * 2 ** Math.min(5, Math.max(0, attempt - 1)));
  return Math.floor(jitter * cap);
}
