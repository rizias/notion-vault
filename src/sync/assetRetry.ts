import fs from 'node:fs';
import { resolveHumanAssetPath } from '../assets/paths.js';
import type { ResolvedConfig } from '../config/loader.js';
import type { NotionDriver, RemoteAssetRef } from '../drivers/types.js';
import type { VaultStore } from '../storage/vaultStore.js';
import type { AssetRecord } from '../storage/vaultTypes.js';
import { syncPendingAssets } from './assetSync.js';
import { createDriverForServer, resolveServerNameForPage } from './driverFactory.js';

const inFlightAssets = new Map<string, Promise<void>>();

const resolveAssetRefForRetry = async (
  driver: NotionDriver,
  vault: VaultStore,
  asset: AssetRecord,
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
    const snap = await driver.fetchPage(asset.pageId);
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
): Promise<AssetRecord | undefined> {
  const existing = vault.getAsset(assetId);
  if (!existing) return undefined;
  if (existing.status === 'saved' && resolveHumanAssetPath(existing, config.paths) !== null) return existing;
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
    await syncPendingAssets(driver, vault, config, { pendingRefs: [ref] });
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

export async function retryPendingAssets(
  vault: VaultStore,
  config: ResolvedConfig,
  driverOverride?: NotionDriver,
): Promise<{ attempted: number; saved: number; errors: number }> {
  const missingSaved = vault.listAllAssets('saved').filter((a) => {
    const fp = resolveHumanAssetPath(a, config.paths);
    return !fp || !fs.existsSync(fp);
  });
  const targets = [...vault.listAllAssets('pending'), ...vault.listAllAssets('error'), ...missingSaved];
  if (targets.length === 0) return { attempted: 0, saved: 0, errors: 0 };
  for (const [serverKey, group] of groupAssetsByServer(vault, targets)) {
    const driver = driverOverride ?? createDriverForServer(config, serverKey || undefined);
    const refs: RemoteAssetRef[] = [];
    for (const asset of group) refs.push(await resolveAssetRefForRetry(driver, vault, asset));
    await syncPendingAssets(driver, vault, config, { pendingRefs: refs });
  }
  const saved = targets.filter((asset) => vault.getAsset(asset.id)?.status === 'saved').length;
  return { attempted: targets.length, saved, errors: targets.length - saved };
}
