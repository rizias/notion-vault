import {
  downloadAndCachePageMedia,
  findCachedPageMedia,
  pageMediaCacheKey,
  type PageMediaKind,
  resolvePageMediaUrl,
} from '../assets/pageMedia.js';
import type { ResolvedConfig } from '../config/loader.js';
import { needsNotionSigning } from '../drivers/session/assetUrls.js';
import type { NotionDriver } from '../drivers/types.js';
import { createControlledFetch, getSharedDownloadLimiter, sanitizeDiagnosticError } from './download.js';

export interface SyncPageMediaInput {
  pageId: string;
  origin: string;
  cover: string | null;
  icon: string | null;
  serverName?: string;
  signal?: AbortSignal;
  details?: string[];
  fetchImpl?: typeof fetch;
}

const resolveSignedMediaTarget = async (
  driver: NotionDriver,
  input: SyncPageMediaInput,
  sourceUrl: string,
  cacheKey: string,
): Promise<{ url: string; headers: Record<string, string> } | null> => {
  if (!needsNotionSigning(sourceUrl, input.origin)) return { url: sourceUrl, headers: {} };
  const ref = { id: cacheKey, blockId: input.pageId, sourceUrl, originalName: cacheKey, kind: 'image' as const };
  return (await driver.resolveAssetDownloads([ref], input.signal)).get(ref.id) ?? null;
};

const syncSingleMedia = async (
  driver: NotionDriver,
  config: ResolvedConfig,
  kind: PageMediaKind,
  rawSource: string | null,
  input: SyncPageMediaInput,
): Promise<void> => {
  if (!rawSource || input.signal?.aborted) return;
  const sourceUrl = resolvePageMediaUrl(rawSource, input.origin);
  if (!sourceUrl) return;
  const cacheKey = pageMediaCacheKey(rawSource, input.origin, input.pageId);
  if (findCachedPageMedia(config.paths, kind, cacheKey)) return;
  const controlledFetch = createControlledFetch({
    limiter: getSharedDownloadLimiter(config, input.serverName),
    timeoutMs: config.limits.requestTimeoutMs.value,
    fetchImpl: input.fetchImpl,
  });
  try {
    const target = await resolveSignedMediaTarget(driver, input, sourceUrl, cacheKey);
    if (!target) return;
    const res = await downloadAndCachePageMedia({
      url: target.url,
      headers: target.headers,
      paths: config.paths,
      kind,
      cacheKey,
      maxBytes: Math.min(config.limits.assetMaxBytes.value, 52_428_800),
      timeoutMs: config.limits.requestTimeoutMs.value,
      applyTimeout: false,
      signal: input.signal,
      fetchImpl: controlledFetch,
    });
    if (!res.path && res.message) {
      input.details?.push(`${input.pageId} ${kind}: ${sanitizeDiagnosticError(res.message)}`);
    }
  } catch (error) {
    if (input.signal?.aborted) return;
    const message = sanitizeDiagnosticError(error instanceof Error ? error.message : String(error));
    input.details?.push(`${input.pageId} ${kind}: ${message}`);
  }
};

export async function syncPageCoverAndIcon(
  driver: NotionDriver,
  config: ResolvedConfig,
  input: SyncPageMediaInput,
): Promise<void> {
  if (!input.cover && !input.icon) return;
  await syncSingleMedia(driver, config, 'covers', input.cover, input);
  await syncSingleMedia(driver, config, 'icons', input.icon, input);
}
