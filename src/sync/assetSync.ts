import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { resolveHumanAssetPath, resolvePublicAssetPath } from '../assets/paths.js';
import { commitStagedBlob, downloadAndStageAsset } from '../assets/store.js';
import type { ResolvedConfig } from '../config/loader.js';
import type { RateLimiter } from '../drivers/rateLimiter.js';
import type { NotionDriver, RemoteAssetRef, SignedAssetDownload } from '../drivers/types.js';
import { inspectAssetForSecrets } from '../secrets/assetScanner.js';
import { collectAssetAffectedPages, isAssetEffectivelySecretDb, isPageEffectivelyLocked } from '../secrets/policy.js';
import { reconcileBlobTier } from '../secrets/reconcile.js';
import { buildHiddenUserTerms } from '../secrets/redactionCore.js';
import { syncSearchIndexForPages } from '../secrets/searchIndex.js';
import { type ExpectedAssetState, isStaleAssetState } from '../storage/vaultCommands.js';
import type { VaultStore } from '../storage/vaultStore.js';
import type { AssetRecord } from '../storage/vaultTypes.js';
import { createControlledFetch, getSharedDownloadLimiter, sanitizeDiagnosticError } from './download.js';
import { isAbortError } from './versionCheck.js';

const ASSET_SIGN_CHUNK_SIZE = 50;

type AssetErrorHandler = (detail: string, meta?: { assetId?: string; storedOutcome?: boolean }) => void;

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
  io: {
    download: SignedAssetDownload;
    fetchImpl: typeof fetch;
    setStaging: (p: string | null) => void;
  },
): Promise<{ sha256: string; ext: string; prevSha256: string | null; prevFileName: string | null } | null> => {
  const staged = await downloadAndStageAsset(config.paths, {
    url: io.download.url,
    headers: io.download.headers,
    originalName: asset.originalName,
    maxBytes: config.limits.assetMaxBytes.value,
    timeoutMs: config.limits.downloadTimeoutMs.value,
    applyTimeout: false,
    signal: asset.signal,
    fetchImpl: io.fetchImpl,
  });
  io.setStaging(staged.stagingPath);
  if (asset.signal?.aborted) return null;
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

const isExpiredSignedError = (error: unknown): boolean => error instanceof Error && /HTTP 403\b/.test(error.message);

const downloadWithSingleResign = async (
  driver: NotionDriver,
  vault: VaultStore,
  config: ResolvedConfig,
  asset: { id: string; ref: RemoteAssetRef; expected: ExpectedAssetState; signal?: AbortSignal },
  io: {
    download: SignedAssetDownload;
    fetchImpl: typeof fetch;
    setStaging: (p: string | null) => void;
  },
) => {
  try {
    return await stageScanAndCommit(
      vault,
      config,
      { id: asset.id, originalName: asset.ref.originalName, expected: asset.expected, signal: asset.signal },
      io,
    );
  } catch (error) {
    if (isAbortError(error, asset.signal) || !isExpiredSignedError(error)) throw error;
    const resigned = (await driver.resolveAssetDownloads([asset.ref], asset.signal)).get(asset.ref.id);
    if (!resigned) throw error;
    return stageScanAndCommit(
      vault,
      config,
      { id: asset.id, originalName: asset.ref.originalName, expected: asset.expected, signal: asset.signal },
      { ...io, download: resigned },
    );
  }
};

const downloadAndCommitSingleAsset = async (
  driver: NotionDriver,
  vault: VaultStore,
  config: ResolvedConfig,
  asset: { id: string; ref: RemoteAssetRef; expected: ExpectedAssetState; signal?: AbortSignal },
  io: {
    download: SignedAssetDownload;
    fetchImpl: typeof fetch;
    onError?: AssetErrorHandler;
  },
): Promise<'saved' | 'error' | 'skipped'> => {
  let stagingPath: string | null = null;
  let committedStaged: {
    sha256: string;
    ext: string;
    prevSha256: string | null;
    prevFileName: string | null;
  } | null = null;
  try {
    committedStaged = await downloadWithSingleResign(driver, vault, config, asset, {
      download: io.download,
      fetchImpl: io.fetchImpl,
      setStaging: (p) => {
        stagingPath = p;
      },
    });
  } catch (error) {
    if (isAbortError(error, asset.signal)) return 'skipped';
    const message = sanitizeDiagnosticError(error instanceof Error ? error.message : String(error));
    const storedOutcome = vault.recordAssetDownloadError({
      assetId: asset.id,
      expected: asset.expected,
      lastError: message,
    });
    quarantineAssetIfPresent(vault, config, asset.id);
    io.onError?.(`asset ${asset.id}: ${message}`, { assetId: asset.id, storedOutcome });
    return 'error';
  } finally {
    removeStagingFile(stagingPath);
  }
  if (!committedStaged) return 'skipped';
  finishPostCommit(vault, config, asset.id, committedStaged);
  return 'saved';
};

export interface SyncPendingAssetsInput {
  pendingRefs: readonly RemoteAssetRef[];
  publicOnly?: boolean;
  signal?: AbortSignal;
  serverName?: string;
  fetchImpl?: typeof fetch;
  limiter?: RateLimiter;
  onError?: AssetErrorHandler;
  onProgress?: (asset: RemoteAssetRef, outcome: 'saved' | 'error' | 'skipped') => void;
}

const isSavedAssetOnDisk = (
  vault: VaultStore,
  config: ResolvedConfig,
  asset: AssetRecord,
  publicOnly?: boolean,
): boolean => {
  if (asset.status !== 'saved') return false;
  if (publicOnly) return resolvePublicAssetPath(asset, config.paths) !== null;
  const existingFile = resolveHumanAssetPath(asset, config.paths);
  if (!existingFile || !fs.existsSync(existingFile)) return false;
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
  publicOnly?: boolean,
): asset is AssetRecord =>
  Boolean(
    asset && expected && !isStaleAssetState(asset, expected) && !isSavedAssetOnDisk(vault, config, asset, publicOnly),
  );

const markChunkSignFailure = (
  vault: VaultStore,
  config: ResolvedConfig,
  chunk: readonly RemoteAssetRef[],
  ctx: { expectedById: ReadonlyMap<string, ExpectedAssetState>; input: SyncPendingAssetsInput },
  error: unknown,
): void => {
  if (isAbortError(error, ctx.input.signal)) return;
  const message = sanitizeDiagnosticError(error instanceof Error ? error.message : String(error));
  const chunkExpected = new Map<string, ExpectedAssetState>();
  for (const ref of chunk) {
    const exp = ctx.expectedById.get(ref.id);
    if (exp) chunkExpected.set(ref.id, exp);
  }
  const stored = markAssetsErrored(vault, config, chunkExpected, message, ctx.input.onError);
  if (!stored) ctx.input.onError?.(`assets sign: ${message}`);
  for (const ref of chunk) ctx.input.onProgress?.(ref, 'error');
};

const syncSignedAssetRef = async (
  driver: NotionDriver,
  vault: VaultStore,
  config: ResolvedConfig,
  ref: RemoteAssetRef,
  signed: ReadonlyMap<string, SignedAssetDownload>,
  ctx: {
    expectedById: ReadonlyMap<string, ExpectedAssetState>;
    fetchImpl: typeof fetch;
    input: SyncPendingAssetsInput;
  },
): Promise<void> => {
  const expected = ctx.expectedById.get(ref.id);
  const asset = vault.getAsset(ref.id);
  if (!expected || !canSyncPendingRef(vault, config, asset, expected, ctx.input.publicOnly)) {
    ctx.input.onProgress?.(ref, 'skipped');
    return;
  }
  const download = signed.get(ref.id);
  if (!download) {
    const msg = 'No signed URL returned';
    const storedOutcome = vault.recordAssetDownloadError({ assetId: asset.id, expected, lastError: msg });
    quarantineAssetIfPresent(vault, config, asset.id);
    ctx.input.onError?.(`asset ${asset.id}: ${msg}`, { assetId: asset.id, storedOutcome });
    ctx.input.onProgress?.(ref, 'error');
    return;
  }
  const outcome = await downloadAndCommitSingleAsset(
    driver,
    vault,
    config,
    { id: asset.id, ref, expected, signal: ctx.input.signal },
    { download, fetchImpl: ctx.fetchImpl, onError: ctx.input.onError },
  );
  ctx.input.onProgress?.(ref, outcome);
};

const processAssetChunk = async (
  driver: NotionDriver,
  vault: VaultStore,
  config: ResolvedConfig,
  chunk: readonly RemoteAssetRef[],
  ctx: {
    expectedById: ReadonlyMap<string, ExpectedAssetState>;
    fetchImpl: typeof fetch;
    input: SyncPendingAssetsInput;
  },
): Promise<void> => {
  let signed: Map<string, SignedAssetDownload>;
  try {
    signed = await driver.resolveAssetDownloads(chunk, ctx.input.signal);
  } catch (error) {
    markChunkSignFailure(vault, config, chunk, ctx, error);
    return;
  }
  for (const ref of chunk) {
    if (ctx.input.signal?.aborted) break;
    await syncSignedAssetRef(driver, vault, config, ref, signed, ctx);
  }
};

export async function syncPendingAssets(
  driver: NotionDriver,
  vault: VaultStore,
  config: ResolvedConfig,
  input: SyncPendingAssetsInput,
): Promise<void> {
  if (input.pendingRefs.length === 0 || input.signal?.aborted) return;
  const expectedById = snapshotPendingExpected(vault, input.pendingRefs);
  const eligible = input.pendingRefs.filter((ref) => {
    const exp = expectedById.get(ref.id);
    return canSyncPendingRef(vault, config, vault.getAsset(ref.id), exp, input.publicOnly);
  });
  const eligibleSet = new Set(eligible);
  for (const ref of input.pendingRefs) {
    if (!eligibleSet.has(ref)) input.onProgress?.(ref, 'skipped');
  }
  if (eligible.length === 0 || input.signal?.aborted) return;
  const limiter = input.limiter ?? getSharedDownloadLimiter(config, input.serverName);
  const controlledFetch = createControlledFetch({
    limiter,
    timeoutMs: config.limits.downloadTimeoutMs.value,
    fetchImpl: input.fetchImpl,
  });
  for (let start = 0; start < eligible.length && !input.signal?.aborted; start += ASSET_SIGN_CHUNK_SIZE) {
    await processAssetChunk(driver, vault, config, eligible.slice(start, start + ASSET_SIGN_CHUNK_SIZE), {
      expectedById,
      fetchImpl: controlledFetch,
      input,
    });
  }
}

export interface SyncPageAssetsInput {
  pageId: string;
  assets: readonly RemoteAssetRef[];
  details: string[];
  signal?: AbortSignal;
  serverName?: string;
  onError?: AssetErrorHandler;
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
  onError?: AssetErrorHandler,
): boolean => {
  let stored = false;
  for (const [id, expected] of expectedById) {
    if (expected.status === 'saved') continue;
    if (!vault.recordAssetDownloadError({ assetId: id, expected, lastError: message })) continue;
    quarantineAssetIfPresent(vault, config, id);
    stored = true;
    onError?.(`asset ${id}: ${message}`, { assetId: id, storedOutcome: true });
  }
  return stored;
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
    await syncPendingAssets(driver, vault, config, {
      pendingRefs: input.assets,
      signal: input.signal,
      serverName: input.serverName,
      onError: (detail, meta) => {
        input.details.push(detail);
        input.onError?.(detail, meta);
      },
    });
  } catch (error) {
    if (isAbortError(error, input.signal)) return;
    const message = sanitizeDiagnosticError(error instanceof Error ? error.message : String(error));
    input.details.push(`${input.pageId} assets: ${message}`);
    const stored = markAssetsErrored(vault, config, expectedById, message, input.onError);
    if (!stored) input.onError?.(`${input.pageId} assets: ${message}`);
  }
}

export async function syncPageAssetsBatch(
  driver: NotionDriver,
  vault: VaultStore,
  config: ResolvedConfig,
  input: {
    assets: readonly RemoteAssetRef[];
    details: string[];
    signal?: AbortSignal;
    serverName?: string;
    onError?: AssetErrorHandler;
  },
): Promise<void> {
  if (input.assets.length === 0 || input.signal?.aborted) return;
  await syncPageAssetsSafely(driver, vault, config, {
    pageId: 'batch',
    assets: input.assets,
    details: input.details,
    signal: input.signal,
    serverName: input.serverName,
    onError: input.onError,
  });
}
