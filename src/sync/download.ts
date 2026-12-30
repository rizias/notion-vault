import type { ResolvedConfig } from '../config/loader.js';
import { parseRetryAfterMs, RateLimiter, waitBackoff } from '../drivers/rateLimiter.js';

const RETRYABLE_DOWNLOAD_STATUSES = new Set([429, 502, 503, 504]);
const sharedLimiters = new Map<string, RateLimiter>();

const CREDENTIAL_KV_RE =
  /["']?\b(token_v2|file_token|access_token|api_key|password)\b["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s;,}]+)|["']?\b(cookie)\b["']?\s*=\s*(?:"[^"]*"|'[^']*'|[^\s;,}]+)/gi;

const redactMatchedUrl = (raw: string): string => {
  const trimmed = raw.replace(/[.,;:!?]+$/, '');
  const trailing = raw.slice(trimmed.length);
  return `[URL]${trailing}`;
};

export const sanitizeDiagnosticError = (raw: string): string =>
  raw
    .replace(/\r?\n/g, ' ')
    .replace(/(?:https?|wss?):\/\/[^\s"'<>]+/gi, redactMatchedUrl)
    .replace(/\b(?:set-cookie|cookie|authorization)\s*:\s*[^|\r\n]+/gi, (m) => `${m.split(':', 1)[0]}: [REDACTED]`)
    .replace(
      CREDENTIAL_KV_RE,
      (_m, k1: string | undefined, k2: string | undefined) => `${k1 ?? k2 ?? 'secret'}=[REDACTED]`,
    )
    .replace(/\bBearer\s+(?:"[^"]*"|'[^']*'|[^\s;,]+)/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:secret|ntn)_[A-Za-z0-9_-]{8,}/g, '[REDACTED]')
    .replace(/\b(ENOTFOUND|EAI_AGAIN|from|host)\s+(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?\b/gi, '$1 [HOST]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);

export const getSharedDownloadLimiter = (config: ResolvedConfig, serverName?: string): RateLimiter => {
  const chosen = serverName ?? config.defaultServer;
  const server = config.servers.find((s) => s.name === chosen) ?? config.servers[0];
  const serverKey = server?.name ?? chosen ?? '';
  const rateLimitMs = server?.rateLimitMs.value ?? 350;
  const key = `${config.paths.profileDir}\0${serverKey}\0${rateLimitMs}`;
  const existing = sharedLimiters.get(key);
  if (existing) return existing;
  const created = new RateLimiter(rateLimitMs);
  sharedLimiters.set(key, created);
  return created;
};

export interface ControlledFetchOptions {
  limiter: RateLimiter;
  timeoutMs: number;
  maxAttempts?: number;
  baseBackoffMs?: number;
  fetchImpl?: typeof fetch;
  waitImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onRetry?: (info: { status: number; attempt: number; delayMs: number }) => void;
}

const buildAttemptSignal = (caller: AbortSignal | undefined, timeoutMs: number): AbortSignal => {
  const timeout = AbortSignal.timeout(timeoutMs);
  return caller ? AbortSignal.any([caller, timeout]) : timeout;
};

const extractCallerSignal = (init: RequestInit | undefined): AbortSignal | undefined =>
  init?.signal instanceof AbortSignal ? init.signal : undefined;

const toRequestUrlString = (input: RequestInfo | URL): string => {
  if (typeof input === 'string') return input;
  return input instanceof URL ? input.href : input.url;
};

const computeRetryDelayMs = (response: Response, attempt: number, baseMs: number): number => {
  const jitter = Math.floor(Math.random() * Math.max(1, Math.floor(baseMs / 4)));
  const fallback = baseMs * 2 ** attempt + jitter;
  return parseRetryAfterMs(response.headers.get('retry-after'), fallback);
};

export function createControlledFetch(options: ControlledFetchOptions): typeof fetch {
  const fetchImpl = options.fetchImpl ?? fetch;
  const waitImpl = options.waitImpl ?? waitBackoff;
  const maxAttempts = Math.max(1, options.maxAttempts ?? 4);
  const baseBackoffMs = Math.max(0, options.baseBackoffMs ?? 500);
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const callerSignal = extractCallerSignal(init);
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      await options.limiter.wait(callerSignal);
      const response = await fetchImpl(input, {
        ...init,
        signal: buildAttemptSignal(callerSignal, options.timeoutMs),
      });
      if (!RETRYABLE_DOWNLOAD_STATUSES.has(response.status)) return response;
      const delayMs = computeRetryDelayMs(response, attempt, baseBackoffMs);
      if (response.status === 429) options.limiter.extendCooldown(delayMs);
      if (attempt >= maxAttempts - 1) return response;
      await response.body?.cancel().catch(() => void 0);
      options.onRetry?.({ status: response.status, attempt: attempt + 1, delayMs });
      await waitImpl(delayMs, callerSignal);
    }
    throw new Error(`Download exhausted retry attempts for ${sanitizeDiagnosticError(toRequestUrlString(input))}`);
  };
}
