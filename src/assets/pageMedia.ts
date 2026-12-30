import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { ensurePrivateDir, writeFileAtomic } from '../config/lock.js';
import { BROWSER_USER_AGENT, type ProfilePaths } from '../config/paths.js';

export type PageMediaKind = 'covers' | 'icons';

export const PAGE_MEDIA_MIME_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/avif': '.avif',
  'image/svg+xml': '.svg',
};

export const PAGE_MEDIA_EXT_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
};

export const resolvePageMediaUrl = (raw: string, origin: string): string | null => {
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  if (trimmed.startsWith('attachment:') || /^https?:\/\//i.test(trimmed)) return trimmed;
  if (trimmed.startsWith('/')) {
    try {
      return new URL(trimmed, origin).href;
    } catch {
      return null;
    }
  }
  return null;
};

export const pageMediaCacheKey = (raw: string, origin: string, fallback: string): string => {
  const resolved = resolvePageMediaUrl(raw, origin);
  return resolved ? createHash('sha256').update(resolved).digest('hex').slice(0, 24) : fallback;
};

export const pageMediaCacheDir = (paths: Pick<ProfilePaths, 'privateAssetsDir'>, kind: PageMediaKind): string =>
  path.join(paths.privateAssetsDir, kind);

export const findCachedPageMedia = (
  paths: Pick<ProfilePaths, 'privateAssetsDir'>,
  kind: PageMediaKind,
  cacheKey: string,
): string | null => {
  const dir = pageMediaCacheDir(paths, kind);
  if (!fs.existsSync(dir)) return null;
  for (const ext of Object.keys(PAGE_MEDIA_EXT_MIME)) {
    const candidate = path.join(dir, `${cacheKey}${ext}`);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
};

const readBoundedBody = async (response: Response, maxBytes: number): Promise<Buffer | null> => {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => void 0);
        return null;
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks, total);
  } finally {
    reader.releaseLock();
  }
};

export interface DownloadPageMediaInput {
  url: string;
  headers: Record<string, string>;
  paths: Pick<ProfilePaths, 'privateAssetsDir'>;
  kind: PageMediaKind;
  cacheKey: string;
  maxBytes: number;
  timeoutMs: number;
  applyTimeout?: boolean;
  signal?: AbortSignal;
  fetchImpl: typeof fetch;
}

const validateMediaResponse = async (
  response: Response,
  maxBytes: number,
): Promise<{ ok: true } | { ok: false; status: number; message: string }> => {
  if (!response.ok) {
    await response.body?.cancel().catch(() => void 0);
    return { ok: false, status: response.status, message: `Media HTTP ${response.status}` };
  }
  const mime = (response.headers.get('content-type') ?? '').split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (mime === 'text/html' || mime === 'application/xhtml+xml') {
    await response.body?.cancel().catch(() => void 0);
    return { ok: false, status: 502, message: 'Media returned HTML' };
  }
  const declared = Number(response.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => void 0);
    return { ok: false, status: 413, message: 'Media exceeds max allowed size' };
  }
  return { ok: true };
};

const sniffMediaMime = async (bytes: Buffer): Promise<string | null> => {
  if (bytes.byteLength === 0) return null;
  try {
    const meta = await sharp(bytes, { limitInputPixels: 40_000_000 }).metadata();
    return meta.mediaType && meta.mediaType in PAGE_MEDIA_MIME_EXT ? meta.mediaType : null;
  } catch {
    return null;
  }
};

export const downloadAndCachePageMedia = async (
  input: DownloadPageMediaInput,
): Promise<{ path?: string; status: number; message?: string }> => {
  const signal =
    input.applyTimeout === false
      ? input.signal
      : input.signal
        ? AbortSignal.any([input.signal, AbortSignal.timeout(input.timeoutMs)])
        : AbortSignal.timeout(input.timeoutMs);
  const response = await input.fetchImpl(input.url, {
    headers: { 'User-Agent': BROWSER_USER_AGENT, ...input.headers },
    redirect: 'follow',
    signal,
  });
  const checked = await validateMediaResponse(response, input.maxBytes);
  if (!checked.ok) return { status: checked.status, message: checked.message };
  const buf = await readBoundedBody(response, input.maxBytes);
  if (!buf) return { status: 413, message: 'Media exceeds max allowed size' };
  const realMime = await sniffMediaMime(buf);
  if (!realMime) return { status: 502, message: 'Media payload is not a valid image' };
  const dir = pageMediaCacheDir(input.paths, input.kind);
  const outPath = path.join(dir, `${input.cacheKey}${PAGE_MEDIA_MIME_EXT[realMime] ?? '.jpg'}`);
  ensurePrivateDir(input.paths.privateAssetsDir);
  ensurePrivateDir(dir);
  writeFileAtomic(outPath, buf, 0o600);
  return { path: outPath, status: 200 };
};
