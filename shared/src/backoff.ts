/** Reconnect delay: exponential from 500 ms, capped at 30 s, with ±25% jitter. */
export function backoffDelay(attempt: number, random: () => number = Math.random): number {
  return Math.min(30_000, 500 * 2 ** attempt) * (0.75 + random() * 0.5);
}
