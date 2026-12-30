import { setTimeout as delay } from 'node:timers/promises';

export class RateLimiter {
  private nextAvailableAt = 0;

  constructor(private readonly minDelayMs: number) {}

  async wait(signal?: AbortSignal): Promise<void> {
    if (this.minDelayMs <= 0) return;
    signal?.throwIfAborted();
    const now = Date.now();
    const scheduled = Math.max(now, this.nextAvailableAt);
    this.nextAvailableAt = scheduled + this.minDelayMs;
    const waitMs = scheduled - now;
    if (waitMs > 0) {
      await delay(waitMs, undefined, { signal });
    }
  }
}

export function parseRetryAfterMs(headerValue: string | null, fallbackMs: number): number {
  if (!headerValue) return fallbackMs;
  const seconds = Number(headerValue.trim());
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(Math.ceil(seconds * 1000), 60_000);
  }
  const dateMs = Date.parse(headerValue);
  if (Number.isFinite(dateMs)) {
    return Math.min(Math.max(0, dateMs - Date.now()), 60_000);
  }
  return fallbackMs;
}

export async function waitBackoff(ms: number, signal?: AbortSignal): Promise<void> {
  await delay(ms, undefined, { signal });
}
