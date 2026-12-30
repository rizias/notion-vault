import { setTimeout as delay } from 'node:timers/promises';

const MAX_RETRY_AFTER_MS = 300_000;

const waitForTurn = (prev: Promise<void>, signal?: AbortSignal): Promise<void> => {
  if (!signal) return prev;
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    prev.then(
      () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      },
      () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      },
    );
  });
};

export class RateLimiter {
  private nextAvailableAt = 0;
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly minDelayMs: number,
    private readonly sleepImpl: (ms: number, signal?: AbortSignal) => Promise<void> = waitBackoff,
  ) {}

  extendCooldown(waitMs: number): void {
    if (waitMs <= 0 || !Number.isFinite(waitMs)) return;
    const until = Date.now() + Math.min(Math.ceil(waitMs), MAX_RETRY_AFTER_MS);
    if (until > this.nextAvailableAt) this.nextAvailableAt = until;
  }

  async wait(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (this.minDelayMs <= 0 && this.nextAvailableAt <= Date.now()) return;
    const prev = this.queue;
    let release = () => {};
    this.queue = new Promise<void>((resolve) => {
      release = resolve;
    });
    let turnReady = false;
    try {
      await waitForTurn(prev, signal);
      turnReady = true;
      while (true) {
        signal?.throwIfAborted();
        const now = Date.now();
        const waitMs = this.nextAvailableAt - now;
        if (waitMs > 0) {
          await this.sleepImpl(waitMs, signal);
          continue;
        }
        this.nextAvailableAt = now + Math.max(0, this.minDelayMs);
        return;
      }
    } finally {
      if (turnReady) release();
      else void prev.finally(release);
    }
  }
}

export function parseRetryAfterMs(headerValue: string | null, fallbackMs: number): number {
  if (!headerValue) return Math.min(Math.max(0, fallbackMs), MAX_RETRY_AFTER_MS);
  const seconds = Number(headerValue.trim());
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(Math.ceil(seconds * 1000), MAX_RETRY_AFTER_MS);
  }
  const dateMs = Date.parse(headerValue);
  if (Number.isFinite(dateMs)) {
    return Math.min(Math.max(0, dateMs - Date.now()), MAX_RETRY_AFTER_MS);
  }
  return Math.min(Math.max(0, fallbackMs), MAX_RETRY_AFTER_MS);
}

export async function waitBackoff(ms: number, signal?: AbortSignal): Promise<void> {
  await delay(ms, undefined, { signal });
}
