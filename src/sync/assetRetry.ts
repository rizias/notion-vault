import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { resolveHumanAssetPath, resolvePublicAssetPath } from '../assets/paths.js';
import type { ResolvedConfig } from '../config/loader.js';
import type { RateLimiter } from '../drivers/rateLimiter.js';
import type { NotionDriver, RemoteAssetRef } from '../drivers/types.js';
import type { VaultStore } from '../storage/vaultStore.js';
import type { AssetRecord } from '../storage/vaultTypes.js';
import { syncPendingAssets } from './assetSync.js';
import { createDriverForServer, resolveServerNameForPage } from './driverFactory.js';
import type { SyncProgressTracker } from './progress.js';

const inFlightAssets = new Map<string, Promise<void>>();

const resolveAssetRefForRetry = async (
  driver: NotionDriver,
  vault: VaultStore,
  asset: AssetRecord,
  signal?: AbortSignal,
): Promise<RemoteAssetRef> => {
  if (asset.blockId) {
    return {
      id: asset.id,
      blockId: asset.blockId,
      sourceUrl: asset.sourceUrl,
      originalName: asset.originalName,
      kind: 'file',
    };
  }
  try {
    const snap = await driver.fetchPage(asset.pageId, signal);
    const exact = snap.assets.find((item) => item.id === asset.id);
    if (exact) {
      vault.setAssetBlockId(asset.id, exact.blockId);
      return exact;
    }
    const urlMatches = snap.assets.filter((item) => item.sourceUrl === asset.sourceUrl);
    if (urlMatches.length === 1 && urlMatches[0]) {
      vault.setAssetBlockId(asset.id, urlMatches[0].blockId);
      return { ...urlMatches[0], id: asset.id };
    }
  } catch {
    void 0;
  }
  return {
    id: asset.id,
    blockId: asset.pageId,
    sourceUrl: asset.sourceUrl,
    originalName: asset.originalName,
    kind: 'file',
  };
};

export async function ensureAssetDownloaded(
  vault: VaultStore,
  config: ResolvedConfig,
  assetId: string,
  driverOverride?: NotionDriver,
  publicOnly = false,
): Promise<AssetRecord | undefined> {
  const existing = vault.getAsset(assetId);
  if (!existing) return undefined;
  const resolvePath = publicOnly ? resolvePublicAssetPath : resolveHumanAssetPath;
  if (existing.status === 'saved' && resolvePath(existing, config.paths) !== null) return existing;
  const inflightKey = `${vault.filePath}\0${assetId}`;
  const inflight = inFlightAssets.get(inflightKey);
  if (inflight) {
    await inflight;
    return vault.getAsset(assetId);
  }
  const job = (async () => {
    const serverName = resolveServerNameForPage(vault, existing.pageId);
    const driver = driverOverride ?? createDriverForServer(config, serverName);
    const ref = await resolveAssetRefForRetry(driver, vault, existing);
    await syncPendingAssets(driver, vault, config, { pendingRefs: [ref], serverName, publicOnly });
  })();
  inFlightAssets.set(inflightKey, job);
  try {
    await job;
  } finally {
    if (inFlightAssets.get(inflightKey) === job) inFlightAssets.delete(inflightKey);
  }
  return vault.getAsset(assetId);
}

const groupAssetsByServer = (vault: VaultStore, targets: readonly AssetRecord[]): Map<string, AssetRecord[]> => {
  const grouped = new Map<string, AssetRecord[]>();
  for (const asset of targets) {
    const key = resolveServerNameForPage(vault, asset.pageId) ?? '';
    const list = grouped.get(key) ?? [];
    list.push(asset);
    grouped.set(key, list);
  }
  return grouped;
};

export interface RetryPendingAssetsOptions {
  signal?: AbortSignal;
  progress?: SyncProgressTracker;
  fetchImpl?: typeof fetch;
  limiter?: RateLimiter;
}

const collectRetryRefs = async (
  driver: NotionDriver,
  vault: VaultStore,
  group: readonly AssetRecord[],
  signal?: AbortSignal,
): Promise<RemoteAssetRef[]> => {
  const refs: RemoteAssetRef[] = [];
  for (const asset of group) {
    if (signal?.aborted) break;
    refs.push(await resolveAssetRefForRetry(driver, vault, asset, signal));
  }
  return refs;
};

interface RetryCounters {
  attempted: number;
  saved: number;
  errors: number;
}

const runAssetRetryGroup = async (
  vault: VaultStore,
  config: ResolvedConfig,
  serverKey: string,
  group: readonly AssetRecord[],
  driverOverride: NotionDriver | undefined,
  opts: RetryPendingAssetsOptions,
  counters: RetryCounters,
): Promise<void> => {
  const driver = driverOverride ?? createDriverForServer(config, serverKey || undefined);
  const refs = await collectRetryRefs(driver, vault, group, opts.signal);
  if (opts.signal?.aborted) return;
  await syncPendingAssets(driver, vault, config, {
    pendingRefs: refs,
    signal: opts.signal,
    serverName: serverKey || undefined,
    fetchImpl: opts.fetchImpl,
    limiter: opts.limiter,
    onError: (detail, meta) => {
      if (meta?.assetId) opts.progress?.recordIssue({ source: 'asset', ...meta, message: detail });
      else opts.progress?.addRecentError(detail);
    },
    onProgress: (ref, outcome) => {
      counters.attempted += 1;
      opts.progress?.setCurrent(ref.blockId, ref.originalName);
      if (outcome === 'saved') {
        counters.saved += 1;
        opts.progress?.markOutcome('synced');
      } else if (outcome === 'error') {
        counters.errors += 1;
        opts.progress?.markOutcome('error');
      } else {
        opts.progress?.markOutcome('skipped');
      }
    },
  });
};

export async function retryPendingAssets(
  vault: VaultStore,
  config: ResolvedConfig,
  driverOverride?: NotionDriver,
  opts: RetryPendingAssetsOptions = {},
): Promise<{ attempted: number; saved: number; errors: number }> {
  const missingSaved = vault.listAllAssets('saved').filter((a) => {
    const fp = resolveHumanAssetPath(a, config.paths);
    return !fp || !fs.existsSync(fp);
  });
  const targets = [...vault.listAllAssets('pending'), ...vault.listAllAssets('error'), ...missingSaved];
  if (targets.length === 0) return { attempted: 0, saved: 0, errors: 0 };
  const counters: RetryCounters = { attempted: 0, saved: 0, errors: 0 };
  opts.progress?.start(randomUUID(), 'assets', targets.length);
  try {
    for (const [serverKey, group] of groupAssetsByServer(vault, targets)) {
      if (opts.signal?.aborted) break;
      await runAssetRetryGroup(vault, config, serverKey, group, driverOverride, opts, counters);
    }
  } finally {
    opts.progress?.finish();
  }
  return counters;
}
