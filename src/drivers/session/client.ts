import { z } from 'zod';
import { BROWSER_USER_AGENT } from '../../config/paths.js';
import { parseRetryAfterMs, RateLimiter, waitBackoff } from '../rateLimiter.js';

export { BROWSER_USER_AGENT };

export const READ_ONLY_ENDPOINTS = new Set([
  'loadUserContent',
  'loadPageChunk',
  'loadCachedPageChunk',
  'syncRecordValues',
  'syncRecordValuesMain',
  'syncRecordValuesSpaceInitial',
  'getRecordValues',
  'queryCollection',
  'getSignedFileUrls',
  'getActivityLog',
  'getSnapshotsList',
  'search',
]);

export interface SessionClientOptions {
  origin: string;
  tokenV2?: string;
  cookie?: string;
  rateLimitMs: number;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
}

export interface SessionResponse<T> {
  data: T;
  setCookies: string[];
}

export function extractFileTokenCookie(setCookies: readonly string[]): string | null {
  for (const raw of setCookies) {
    const first = raw.split(';', 1)[0]?.trim() ?? '';
    if (!first.startsWith('file_token=')) continue;
    const value = first.slice('file_token='.length).trim();
    if (value !== '') return value;
  }
  return null;
}

const getSetCookies = (headers: Headers): string[] => {
  if ('getSetCookie' in headers && typeof headers.getSetCookie === 'function') {
    return headers.getSetCookie();
  }
  const single = headers.get('set-cookie');
  return single ? [single] : [];
};

export class SessionApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

const stripSurroundingQuotes = (raw: string): string => {
  const quoted = (raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"));
  return quoted ? raw.slice(1, -1).trim() : raw;
};

export function normalizeTokenV2(raw: string): string {
  const unquoted = stripSurroundingQuotes(raw.trim().replace(/^cookie:\s*/i, ''));
  const match = unquoted.match(/(?:^|;\s*)token_v2=([^;]+)/i);
  const extracted = match?.[1] ? match[1].trim() : (unquoted.split(';', 1)[0]?.trim() ?? '');
  return stripSurroundingQuotes(extracted);
}

const SessionErrorBodySchema = z.object({
  debugMessage: z.string().optional(),
  message: z.string().optional(),
});

const readErrorDetail = (parsed: unknown): string => {
  const res = SessionErrorBodySchema.safeParse(parsed);
  if (!res.success) return '';
  if (res.data.debugMessage && res.data.debugMessage.trim() !== '') return res.data.debugMessage.trim();
  if (res.data.message && res.data.message.trim() !== '') return res.data.message.trim();
  return '';
};

const sanitizeUpstreamDetail = (text: string): string =>
  text
    .replace(/\b(token_v2|file_token|cookie)\s*[:=]\s*[^\s;,'"]+/gi, '$1=[REDACTED]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:secret|ntn)_[A-Za-z0-9_-]{8,}/g, '[REDACTED]');

const formatHttpError = async (endpoint: string, response: Response): Promise<string> => {
  const trimmed = (await response.text().catch(() => '')).trim();
  if (trimmed.startsWith('<')) {
    return response.status === 403
      ? `Notion v3 ${endpoint} returned HTTP 403 (blocked by Cloudflare or session rejected)`
      : `Notion v3 ${endpoint} returned HTTP ${response.status} (HTML response)`;
  }
  if (trimmed === '') return `Notion v3 ${endpoint} returned HTTP ${response.status}`;
  try {
    const parsedError: unknown = JSON.parse(trimmed);
    const detail = sanitizeUpstreamDetail(readErrorDetail(parsedError));
    return detail !== ''
      ? `Notion v3 ${endpoint} returned HTTP ${response.status}: ${detail.slice(0, 180)}`
      : `Notion v3 ${endpoint} returned HTTP ${response.status}`;
  } catch {
    return `Notion v3 ${endpoint} returned HTTP ${response.status}: ${sanitizeUpstreamDetail(trimmed).slice(0, 120)}`;
  }
};

const parseSessionJson = (endpoint: string, rawText: string): unknown => {
  try {
    const data: unknown = JSON.parse(rawText);
    return data;
  } catch {
    throw new SessionApiError(`Notion v3 ${endpoint} returned non-JSON response (HTML/challenge)`, 502);
  }
};

const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);

const resolveCookieHeader = (options: SessionClientOptions): string => {
  if (options.cookie?.trim()) return options.cookie.trim();
  const normalizedToken = options.tokenV2 ? normalizeTokenV2(options.tokenV2) : '';
  return normalizedToken !== '' ? `token_v2=${normalizedToken}` : '';
};

export class SessionClient {
  readonly origin: string;
  private readonly cookieHeader: string;
  private readonly limiter: RateLimiter;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: SessionClientOptions) {
    this.origin = options.origin.replace(/\/+$/, '');
    this.cookieHeader = resolveCookieHeader(options);
    this.limiter = new RateLimiter(options.rateLimitMs);
    this.timeoutMs = options.timeoutMs;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private buildHeaders(workspaceId?: string): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      Accept: '*/*',
      Origin: this.origin,
      Referer: `${this.origin}/`,
      'User-Agent': BROWSER_USER_AGENT,
      'notion-audit-log-platform': 'web',
      ...(this.cookieHeader !== '' ? { Cookie: this.cookieHeader } : {}),
      ...(workspaceId ? { 'x-notion-space-id': workspaceId } : {}),
    };
  }

  private async fetchWithTimeout(url: string, init: RequestInit, signal?: AbortSignal): Promise<Response> {
    await this.limiter.wait(signal);
    const timeout = AbortSignal.timeout(this.timeoutMs);
    return this.fetchImpl(url, { ...init, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  }

  async post(
    endpoint: string,
    body: unknown,
    workspaceId?: string,
    signal?: AbortSignal,
  ): Promise<SessionResponse<unknown>> {
    if (!READ_ONLY_ENDPOINTS.has(endpoint)) throw new Error(`Blocked non-read-only Notion v3 endpoint: ${endpoint}`);
    const init: RequestInit = {
      method: 'POST',
      headers: this.buildHeaders(workspaceId),
      body: JSON.stringify(body),
      redirect: 'error',
    };
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const response = await this.fetchWithTimeout(`${this.origin}/api/v3/${endpoint}`, init, signal);
      if (RETRYABLE_STATUSES.has(response.status) && attempt < 3) {
        const delay = parseRetryAfterMs(response.headers.get('retry-after'), 500 * 2 ** attempt);
        await response.body?.cancel().catch(() => void 0);
        await waitBackoff(delay, signal);
        continue;
      }
      if (!response.ok) throw new SessionApiError(await formatHttpError(endpoint, response), response.status);
      return {
        data: parseSessionJson(endpoint, await response.text()),
        setCookies: getSetCookies(response.headers),
      };
    }
    throw new SessionApiError(`Notion v3 ${endpoint} exhausted retry attempts`, 429);
  }

  async postSchema<T>(
    endpoint: string,
    body: unknown,
    schema: z.ZodType<T>,
    options?: { workspaceId?: string; signal?: AbortSignal },
  ): Promise<SessionResponse<T>> {
    const res = await this.post(endpoint, body, options?.workspaceId, options?.signal);
    const parsed = schema.safeParse(res.data);
    if (!parsed.success) {
      throw new SessionApiError(`Notion v3 ${endpoint} returned unexpected JSON shape`, 502);
    }
    return { data: parsed.data, setCookies: res.setCookies };
  }

  async fetchFileToken(signal?: AbortSignal): Promise<string | null> {
    const response = await this.fetchWithTimeout(
      `${this.origin}/f/refresh`,
      {
        method: 'GET',
        headers: {
          Accept: '*/*',
          Origin: this.origin,
          Referer: `${this.origin}/`,
          'User-Agent': BROWSER_USER_AGENT,
          ...(this.cookieHeader !== '' ? { Cookie: this.cookieHeader } : {}),
        },
        redirect: 'manual',
      },
      signal,
    );
    const token = extractFileTokenCookie(getSetCookies(response.headers));
    await response.body?.cancel().catch(() => void 0);
    return token;
  }
}
