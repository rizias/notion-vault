import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { resolveHumanAssetPath } from '../assets/paths.js';
import { commitStagedBlob, downloadAndStageAsset } from '../assets/store.js';
import type { ResolvedConfig } from '../config/loader.js';
import type { NotionDriver, RemoteAssetRef } from '../drivers/types.js';
import { inspectAssetForSecrets } from '../secrets/assetScanner.js';
import { collectAssetAffectedPages, isAssetEffectivelySecretDb, isPageEffectivelyLocked } from '../secrets/policy.js';
import { reconcileBlobTier } from '../secrets/reconcile.js';
import { buildHiddenUserTerms } from '../secrets/redactionCore.js';
import { syncSearchIndexForPages } from '../secrets/searchIndex.js';
import { type ExpectedAssetState, isStaleAssetState } from '../storage/vaultCommands.js';
import type { VaultStore } from '../storage/vaultStore.js';
import type { AssetRecord } from '../storage/vaultTypes.js';
import { isAbortError } from './versionCheck.js';

const toExpected = (asset: AssetRecord): ExpectedAssetState => ({
  sourceUrl: asset.sourceUrl,
  originalName: asset.originalName,
  pageId: asset.pageId,
  updatedAt: asset.updatedAt,
  status: asset.status,
  revision: asset.revision,
});

const loadAssetPolicySnapshot = (vault: VaultStore, pageId: string) => {
  const rules = vault.listSecretRules();
  const phraseRecords = vault.listSecretPhrasesForPage(pageId);
  const secretUsers = vault.listSecretUsers();
  const hideSecretTextAssets = vault.getImportPrivacyDefaults().hideSecretTextAssets;
  const payload = {
    rules: rules.map((r) => [r.fingerprint, r.status, r.secretValue ?? '', r.updatedAt]),
    phrases: phraseRecords.map((p) => [p.id, p.pageId ?? '', p.phrase, p.createdAt]),
    secretUsers: secretUsers.map((u) => [u.id, u.name, u.email ?? '', u.updatedAt]),
    hideSecretTextAssets,
  };
  const stamp = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  return {
    rules,
    phrases: phraseRecords.map((p) => p.phrase),
    hiddenUserTerms: buildHiddenUserTerms(secretUsers),
    hideSecretTextAssets,
    stamp,
  };
};

const removeStagingFile = (stagingPath: string | null): void => {
  if (!stagingPath || !fs.existsSync(stagingPath)) return;
  try {
    fs.rmSync(stagingPath, { force: true });
  } catch {
    void 0;
  }
};

interface CommitFreshInput {
  assetId: string;
  expected: ExpectedAssetState;
  staged: Awaited<ReturnType<typeof downloadAndStageAsset>>;
  scanned: { autoReason: string | null; stamp: string; name: string };
  stagePrivate: () => void;
}

const resolveZoneAndDecision = (
  vault: VaultStore,
  current: AssetRecord,
  staged: CommitFreshInput['staged'],
  scanned: CommitFreshInput['scanned'],
) => {
  const txPolicy = loadAssetPolicySnapshot(vault, current.pageId);
  const changed = txPolicy.stamp !== scanned.stamp || current.originalName !== scanned.name;
  const autoReason = changed
    ? txPolicy.hideSecretTextAssets
      ? inspectAssetForSecrets(
          staged.stagingPath,
          staged.mime,
          current.originalName,
          txPolicy.rules,
          txPolicy.phrases,
          {
            hiddenUserTerms: txPolicy.hiddenUserTerms,
          },
        )
      : null
    : scanned.autoReason;
  const clearShow = autoReason !== null && current.secretOverride === 'show' && autoReason !== current.autoSecretReason;
  const secretOverride = clearShow ? null : (current.secretOverride ?? null);
  const pageLocked = isPageEffectivelyLocked(vault.db, current.pageId);
  const candidate = { ...current, sha256: staged.sha256, autoSecretReason: autoReason, secretOverride };
  const isSecret = isAssetEffectivelySecretDb(vault.db, candidate, pageLocked);
  return {
    autoSecretReason: autoReason,
    secretOverride,
    storageZone: isSecret ? ('private' as const) : ('public' as const),
  };
};

const commitIfFresh = (vault: VaultStore, config: ResolvedConfig, input: CommitFreshInput) =>
  vault.commitAssetDownload({
    assetId: input.assetId,
    expected: input.expected,
    staged: {
      mime: input.staged.mime,
      ext: input.staged.ext,
      sha256: input.staged.sha256,
      sizeBytes: input.staged.sizeBytes,
      fileName: input.staged.fileName,
    },
    classify: (current) => resolveZoneAndDecision(vault, current, input.staged, input.scanned),
    commitBlob: (zone) => commitStagedBlob(input.staged, zone, config.paths),
    stagePrivate: input.stagePrivate,
  });

const finishPostCommit = (
  vault: VaultStore,
  config: ResolvedConfig,
  assetId: string,
  staged: { sha256: string; ext: string; prevSha256: string | null; prevFileName: string | null },
): void => {
  const staleForCurrent = staged.prevSha256 === staged.sha256 && staged.prevFileName ? [staged.prevFileName] : [];
  reconcileBlobTier(vault, config.paths, staged.sha256, staged.ext, staleForCurrent);
  const affected = new Set<string>(collectAssetAffectedPages(vault.db, assetId));
  if (staged.prevSha256 && staged.prevSha256 !== staged.sha256) {
    for (const sib of vault.listAssetsBySha256(staged.prevSha256)) affected.add(sib.pageId);
    reconcileBlobTier(vault, config.paths, staged.prevSha256, null, staged.prevFileName ? [staged.prevFileName] : []);
  }
  syncSearchIndexForPages(vault.db, [...affected], { uiHost: config.ui.host.value, uiPort: config.ui.port.value });
};

const stageScanAndCommit = async (
  vault: VaultStore,
  config: ResolvedConfig,
  asset: { id: string; originalName: string; expected: ExpectedAssetState; signal?: AbortSignal },
  io: { download: { url: string; headers: Record<string, string> }; setStaging: (p: string | null) => void },
): Promise<{ sha256: string; ext: string; prevSha256: string | null; prevFileName: string | null } | null> => {
  const staged = await downloadAndStageAsset(config.paths, {
    url: io.download.url,
    headers: io.download.headers,
    originalName: asset.originalName,
    maxBytes: config.limits.assetMaxBytes.value,
    timeoutMs: config.limits.downloadTimeoutMs.value,
    signal: asset.signal,
  });
  io.setStaging(staged.stagingPath);
  const latest = vault.getAsset(asset.id);
  if (!latest || isStaleAssetState(latest, asset.expected)) return null;
  const policy = loadAssetPolicySnapshot(vault, latest.pageId);
  const autoReason = policy.hideSecretTextAssets
    ? inspectAssetForSecrets(staged.stagingPath, staged.mime, latest.originalName, policy.rules, policy.phrases, {
        hiddenUserTerms: policy.hiddenUserTerms,
      })
    : null;
  const res = commitIfFresh(vault, config, {
    assetId: asset.id,
    expected: asset.expected,
    staged,
    scanned: { autoReason, stamp: policy.stamp, name: latest.originalName },
    stagePrivate: () => {
      commitStagedBlob(staged, 'private', config.paths);
      io.setStaging(null);
    },
  });
  return res.stale
    ? null
    : { sha256: staged.sha256, ext: staged.ext, prevSha256: res.prevSha256, prevFileName: res.prevFileName };
};

const downloadAndCommitSingleAsset = async (
  vault: VaultStore,
  config: ResolvedConfig,
  asset: { id: string; originalName: string; expected: ExpectedAssetState; signal?: AbortSignal },
  download: { url: string; headers: Record<string, string> },
): Promise<void> => {
  let stagingPath: string | null = null;
  let committedStaged: {
    sha256: string;
    ext: string;
    prevSha256: string | null;
    prevFileName: string | null;
  } | null = null;
  try {
    committedStaged = await stageScanAndCommit(vault, config, asset, {
      download,
      setStaging: (p) => {
        stagingPath = p;
      },
    });
  } catch (error) {
    if (!isAbortError(error, asset.signal)) {
      vault.recordAssetDownloadError({
        assetId: asset.id,
        expected: asset.expected,
        lastError: error instanceof Error ? error.message : String(error),
      });
      quarantineAssetIfPresent(vault, config, asset.id);
    }
  } finally {
    removeStagingFile(stagingPath);
  }
  if (committedStaged) finishPostCommit(vault, config, asset.id, committedStaged);
};

export interface SyncPendingAssetsInput {
  pendingRefs: readonly RemoteAssetRef[];
  signal?: AbortSignal;
}

const isSavedAssetOnDisk = (vault: VaultStore, config: ResolvedConfig, asset: AssetRecord): boolean => {
  const existingFile = resolveHumanAssetPath(asset, config.paths);
  if (asset.status !== 'saved' || !existingFile || !fs.existsSync(existingFile)) return false;
  if (asset.sha256) reconcileBlobTier(vault, config.paths, asset.sha256, asset.ext);
  return true;
};

const snapshotPendingExpected = (vault: VaultStore, refs: readonly RemoteAssetRef[]) => {
  const map = new Map<string, ExpectedAssetState>();
  for (const ref of refs) {
    const existing = vault.getAsset(ref.id);
    if (!existing) continue;
    if (existing.sourceUrl !== ref.sourceUrl || existing.originalName !== ref.originalName) continue;
    if (existing.blockId && existing.blockId !== ref.blockId) continue;
    map.set(ref.id, toExpected(existing));
  }
  return map;
};

const canSyncPendingRef = (
  vault: VaultStore,
  config: ResolvedConfig,
  asset: AssetRecord | undefined,
  expected: ExpectedAssetState | undefined,
): asset is AssetRecord =>
  Boolean(asset && expected && !isStaleAssetState(asset, expected) && !isSavedAssetOnDisk(vault, config, asset));

export async function syncPendingAssets(
  driver: NotionDriver,
  vault: VaultStore,
  config: ResolvedConfig,
  input: SyncPendingAssetsInput,
): Promise<void> {
  if (input.pendingRefs.length === 0 || input.signal?.aborted) return;
  const expectedById = snapshotPendingExpected(vault, input.pendingRefs);
  const signed = await driver.resolveAssetDownloads(input.pendingRefs, input.signal);
  for (const ref of input.pendingRefs) {
    if (input.signal?.aborted) break;
    const expected = expectedById.get(ref.id);
    const asset = vault.getAsset(ref.id);
    if (!expected || !canSyncPendingRef(vault, config, asset, expected)) continue;
    const download = signed.get(ref.id);
    if (!download) {
      vault.recordAssetDownloadError({ assetId: asset.id, expected, lastError: 'No signed URL returned' });
      quarantineAssetIfPresent(vault, config, asset.id);
      continue;
    }
    await downloadAndCommitSingleAsset(
      vault,
      config,
      { id: asset.id, originalName: asset.originalName, expected, signal: input.signal },
      download,
    );
  }
}

export interface SyncPageAssetsInput {
  pageId: string;
  assets: readonly RemoteAssetRef[];
  details: string[];
  signal?: AbortSignal;
}

const quarantineAssetIfPresent = (vault: VaultStore, config: ResolvedConfig, assetId: string): void => {
  const cur = vault.getAsset(assetId);
  if (cur?.sha256) reconcileBlobTier(vault, config.paths, cur.sha256, cur.ext);
};

const markAssetsErrored = (
  vault: VaultStore,
  config: ResolvedConfig,
  expectedById: ReadonlyMap<string, ExpectedAssetState>,
  message: string,
): void => {
  for (const [id, expected] of expectedById) {
    if (expected.status === 'saved') continue;
    vault.recordAssetDownloadError({ assetId: id, expected, lastError: message });
    quarantineAssetIfPresent(vault, config, id);
  }
};

export async function syncPageAssetsSafely(
  driver: NotionDriver,
  vault: VaultStore,
  config: ResolvedConfig,
  input: SyncPageAssetsInput,
): Promise<void> {
  if (input.assets.length === 0) return;
  const expectedById = snapshotPendingExpected(vault, input.assets);
  try {
    await syncPendingAssets(driver, vault, config, { pendingRefs: input.assets, signal: input.signal });
  } catch (error) {
    if (isAbortError(error, input.signal)) return;
    const message = error instanceof Error ? error.message : String(error);
    input.details.push(`${input.pageId} assets: ${message}`);
    markAssetsErrored(vault, config, expectedById, message);
  }
}
