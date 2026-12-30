import i18next from 'i18next';
import { z } from 'zod';

const ApiErrorBodySchema = z.object({ error: z.string() });
let activeApiProfile: string | null = null;

export const setActiveApiProfile = (profile: string | null): void => {
  activeApiProfile = profile;
};

export const getActiveApiProfile = (): string | null => activeApiProfile;

const isProfileExemptUrl = (url: string): boolean =>
  url === '/api/state' || url.startsWith('/api/state?') || url === '/api/profiles' || url.startsWith('/api/profiles/');

const attachProfileHeader = (url: string, init?: RequestInit): RequestInit | undefined => {
  if (!activeApiProfile || isProfileExemptUrl(url) || !url.startsWith('/api/')) return init;
  const headers = new Headers(init?.headers);
  if (!headers.has('X-Vault-Profile')) headers.set('X-Vault-Profile', activeApiProfile);
  return { ...init, headers };
};

export class ApiError extends Error {
  readonly status: number;
  readonly isOffline: boolean;

  constructor(message: string, status: number, isOffline = false) {
    super(message);
    this.status = status;
    this.isOffline = isOffline;
  }
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

const buildRequestSignal = (caller?: AbortSignal | null): AbortSignal => {
  const timeout = AbortSignal.timeout(DEFAULT_REQUEST_TIMEOUT_MS);
  if (!caller) return timeout;
  return typeof AbortSignal.any === 'function' ? AbortSignal.any([caller, timeout]) : caller;
};

async function fetchJsonRaw(url: string, init?: RequestInit): Promise<unknown> {
  let res: Response;
  try {
    const withProfile = attachProfileHeader(url, init);
    res = await fetch(url, { ...withProfile, signal: buildRequestSignal(withProfile?.signal) });
  } catch (error) {
    const msg = error instanceof Error ? error.message : i18next.t('networkError');
    throw new ApiError(msg, 0, true);
  }
  const text = await res.text();
  let parsed: unknown = null;
  if (text) {
    try {
      const decoded: unknown = JSON.parse(text);
      parsed = decoded;
    } catch {
      parsed = null;
    }
  }
  if (!res.ok) {
    const errParsed = ApiErrorBodySchema.safeParse(parsed);
    const errMsg = errParsed.success ? errParsed.data.error : `HTTP ${res.status}`;
    throw new ApiError(errMsg, res.status, false);
  }
  return parsed;
}

export async function apiJson<S extends z.ZodType>(url: string, schema: S, init?: RequestInit): Promise<z.infer<S>> {
  return schema.parse(await fetchJsonRaw(url, init));
}

export async function apiAction(url: string, init?: RequestInit): Promise<void> {
  await fetchJsonRaw(url, init);
}
