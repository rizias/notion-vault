import fs from 'node:fs';
import { resolveHumanAssetPath } from '../assets/paths.js';
import type { ResolvedConfig } from '../config/loader.js';
import type { NotionDriver } from '../drivers/types.js';
import { collectDatabaseAffectedPages, collectLockAffectedPages, isPageEffectivelyLocked } from '../secrets/policy.js';
import { reconcileAssetsForPage, reconcileBlobTier } from '../secrets/reconcile.js';
import { syncSearchIndexForPages } from '../secrets/searchIndex.js';
import type { PageRecord, VaultStore } from '../storage/vaultStore.js';
import { syncPageAssetsSafely, syncPendingAssets } from './assetSync.js';
import { refreshHostDatabases, syncDatabasesForPage } from './dbSync.js';
import { handleSyncItemError } from './failure.js';
import type { SyncJob } from './jobs.js';
import { syncPageCoverAndIcon } from './pageMediaSync.js';
import type { SyncProgressTracker } from './progress.js';
import { applySnapshotToVault } from './snapshotApply.js';
import { enqueueChildren, isAbortError, type QueueEntry, type VersionBatchChecker } from './versionCheck.js';

export interface SyncOptions {
  scopeId?: string;
  pageId?: string;
  branchRootId?: string;
  force?: boolean;
  signal?: AbortSignal;
  progress?: SyncProgressTracker;
}

export interface SyncSummary {
  synced: number;
  skipped: number;
  diverged: number;
  errors: number;
  details: string[];
}

export interface SyncRunContext {
  driver: NotionDriver;
  checker: VersionBatchChecker;
  vault: VaultStore;
  config: ResolvedConfig;
  job: SyncJob;
  visited: Set<string>;
  knownIds?: Set<string>;
  fetchedPages?: Set<string>;
  refreshedDbIds?: Set<string>;
  queue: QueueEntry[];
  deferredRowQueue?: QueueEntry[];
  options: SyncOptions;
  summary: SyncSummary;
}

const pushSyncError = (ctx: SyncRunContext, detail: string): void => {
  ctx.summary.errors += 1;
  ctx.summary.details.push(detail);
  ctx.options.progress?.recordDiagnosticError(detail);
};

const syncDatabasesAndMaybeRecurse = async (
  ctx: SyncRunContext,
  snapshot: Awaited<ReturnType<NotionDriver['fetchPage']>>,
): Promise<void> => {
  if (ctx.options.signal?.aborted) return;
  if (snapshot.databases.length === 0 && !ctx.job.recurse) return;
  try {
    const rows =
      snapshot.databases.length > 0
        ? await syncDatabasesForPage(ctx.driver, ctx.vault, {
            hostPageId: snapshot.id,
            dbs: snapshot.databases,
            scope: ctx.job.scope,
            signal: ctx.options.signal,
            onError: (detail) => pushSyncError(ctx, detail),
            onProgress: (detail) =>
              ctx.options.progress?.setCurrent(snapshot.id, `${snapshot.title || snapshot.id} · ${detail}`),
            paths: ctx.config.paths,
            uiOpts: { uiHost: ctx.config.ui.host.value, uiPort: ctx.config.ui.port.value },
            refreshedDbIds: ctx.refreshedDbIds,
            force: ctx.options.force,
          })
        : [];
    if (ctx.job.recurse) {
      enqueueChildren(
        snapshot.id,
        snapshot.childPageIds,
        rows,
        ctx.visited,
        ctx.queue,
        ctx.options.progress,
        ctx.deferredRowQueue,
        ctx.knownIds,
      );
    }
  } catch (error) {
    if (isAbortError(error, ctx.options.signal)) return;
    pushSyncError(ctx, `${snapshot.id} databases: ${error instanceof Error ? error.message : String(error)}`);
    if (ctx.job.recurse) {
      enqueueChildren(
        snapshot.id,
        snapshot.childPageIds,
        [],
        ctx.visited,
        ctx.queue,
        ctx.options.progress,
        ctx.deferredRowQueue,
        ctx.knownIds,
      );
    }
  }
};

const diffSet = (prev: ReadonlySet<string>, next: ReadonlySet<string>): string[] => [
  ...[...prev].filter((id) => !next.has(id)),
  ...[...next].filter((id) => !prev.has(id)),
];

const listHostDbBindingKeys = (vault: VaultStore, pageId: string): { keys: Set<string>; dbIds: Set<string> } => {
  const bindings = vault.listPageDatabaseBindings(pageId);
  return {
    keys: new Set(bindings.map((b) => `${b.databaseId}:${b.blockId}:${b.ownerBlockId}`)),
    dbIds: new Set(bindings.map((b) => b.databaseId)),
  };
};

const collectChangedBindingDbIds = (prev: ReadonlySet<string>, next: ReadonlySet<string>): string[] => {
  const changed = new Set<string>();
  for (const entry of diffSet(prev, next)) {
    const colon = entry.indexOf(':');
    changed.add(colon === -1 ? entry : entry.slice(0, colon));
  }
  return [...changed];
};

const collectReconcileTargets = (
  ctx: SyncRunContext,
  pageId: string,
  prev: { parentId: string | null; bindingKeys: ReadonlySet<string>; locked: boolean },
): { affected: Set<string>; indexIds: string[] } => {
  const moved = (ctx.vault.getPageSummary(pageId)?.parentId ?? null) !== prev.parentId;
  const nextLocked = isPageEffectivelyLocked(ctx.vault.db, pageId);
  const changedDbIds = collectChangedBindingDbIds(prev.bindingKeys, listHostDbBindingKeys(ctx.vault, pageId).keys);
  if (!moved && nextLocked === prev.locked && changedDbIds.length === 0) {
    return { affected: new Set(), indexIds: [pageId] };
  }
  const { affected, refs } = collectLockAffectedPages(ctx.vault.db, pageId);
  for (const dbId of changedDbIds) {
    for (const rowPageId of collectDatabaseAffectedPages(ctx.vault.db, dbId)) {
      affected.add(rowPageId);
      const rowLock = collectLockAffectedPages(ctx.vault.db, rowPageId);
      for (const id of rowLock.affected) affected.add(id);
      for (const id of rowLock.refs) refs.add(id);
    }
  }
  return { affected, indexIds: [...affected, ...refs] };
};

const applyAndIndex = (
  ctx: SyncRunContext,
  fetched: Awaited<ReturnType<NotionDriver['fetchPage']>>,
  item: QueueEntry,
  prevParentId: string | null,
): boolean => {
  const projection = { uiHost: ctx.config.ui.host.value, uiPort: ctx.config.ui.port.value };
  const txResult = ctx.vault.runInTransaction(() => {
    const prevBindings = listHostDbBindingKeys(ctx.vault, fetched.id);
    const prevLocked = isPageEffectivelyLocked(ctx.vault.db, fetched.id);
    const prevAssets = ctx.vault.listAssetsForPage(fetched.id);
    const scopeId = ctx.job.scope.id === 'manual' ? null : ctx.job.scope.id;
    const status = applySnapshotToVault(ctx.vault, fetched, {
      scopeId,
      isDatabaseRow: item.isRow,
      databaseId: item.dbId,
      discoveredParentId: item.parentPageId,
    });
    if (status === 'stale' || fetched.deleted) {
      return { skip: true as const, status, prevAssets, activeAssets: [], affected: new Set<string>() };
    }
    const activeAssets = ctx.vault.listAssetsForPage(fetched.id);
    const targets = collectReconcileTargets(ctx, fetched.id, {
      parentId: prevParentId,
      bindingKeys: prevBindings.keys,
      locked: prevLocked,
    });
    syncSearchIndexForPages(ctx.vault.db, targets.indexIds, projection);
    return { skip: false as const, status, prevAssets, activeAssets, affected: targets.affected };
  });
  if (txResult.skip) {
    markSkipped(ctx);
    return false;
  }
  const activeIds = new Set(txResult.activeAssets.map((a) => a.id));
  for (const old of txResult.prevAssets) {
    if (!activeIds.has(old.id) && old.sha256) {
      reconcileBlobTier(ctx.vault, ctx.config.paths, old.sha256, old.ext, old.fileName ? [old.fileName] : []);
    }
  }
  for (const asset of txResult.activeAssets) {
    if (asset.status !== 'saved' && asset.sha256) {
      reconcileBlobTier(ctx.vault, ctx.config.paths, asset.sha256, asset.ext);
    }
  }
  for (const id of txResult.affected) reconcileAssetsForPage(ctx.vault, ctx.config.paths, id, true);
  if (txResult.status === 'diverged') ctx.summary.diverged += 1;
  else ctx.summary.synced += 1;
  ctx.options.progress?.markOutcome(txResult.status);
  return true;
};

const markSkipped = (ctx: SyncRunContext): true => {
  ctx.summary.skipped += 1;
  ctx.options.progress?.markOutcome('skipped');
  return true;
};

const retryIncompletePageMedia = async (ctx: SyncRunContext, existing: PageRecord): Promise<void> => {
  await syncPageCoverAndIcon(ctx.driver, ctx.config, {
    pageId: existing.id,
    origin: existing.origin,
    cover: existing.cover,
    icon: existing.icon,
    signal: ctx.options.signal,
    details: ctx.summary.details,
  });
  const incompleteRefs = ctx.vault
    .listAssetsForPage(existing.id)
    .filter((asset) => {
      if (asset.status !== 'saved') return true;
      const diskPath = resolveHumanAssetPath(asset, ctx.config.paths);
      return !diskPath || !fs.existsSync(diskPath);
    })
    .map((asset) => ({
      id: asset.id,
      blockId: asset.blockId ?? existing.id,
      sourceUrl: asset.sourceUrl,
      originalName: asset.originalName,
      kind: 'file' as const,
    }));
  if (incompleteRefs.length === 0 || ctx.options.signal?.aborted) return;
  try {
    await syncPendingAssets(ctx.driver, ctx.vault, ctx.config, {
      pendingRefs: incompleteRefs,
      signal: ctx.options.signal,
    });
  } catch (error) {
    if (isAbortError(error, ctx.options.signal)) return;
    ctx.summary.details.push(`${existing.id} assets: ${error instanceof Error ? error.message : String(error)}`);
  }
};

const isItemExcluded = (ctx: SyncRunContext, itemId: string): boolean => {
  if (ctx.options.force && ctx.options.pageId && ctx.job.rootId === itemId) return false;
  const forcedBranchRoot = ctx.options.force && ctx.options.branchRootId ? ctx.job.rootId : null;
  return ctx.vault.isExcluded(itemId, forcedBranchRoot);
};

const refreshSkippedHostDatabases = async (
  ctx: SyncRunContext,
  existing: PageRecord,
  alreadyFetched: boolean,
): Promise<void> => {
  if (ctx.options.signal?.aborted) return;
  const shouldRefreshDbs =
    ctx.job.recurse || (!alreadyFetched && ctx.vault.listDatabasesForHost(existing.id).length > 0);
  if (!shouldRefreshDbs) return;
  const rows = await refreshHostDatabases(ctx.driver, ctx.vault, {
    hostPageId: existing.id,
    scope: ctx.job.scope,
    signal: ctx.options.signal,
    onError: (detail) => pushSyncError(ctx, detail),
    paths: ctx.config.paths,
    uiOpts: { uiHost: ctx.config.ui.host.value, uiPort: ctx.config.ui.port.value },
    refreshedDbIds: ctx.refreshedDbIds,
    force: ctx.options.force,
  });
  if (!ctx.job.recurse) return;
  const children = ctx.vault.listDirectChildIds(existing.id);
  enqueueChildren(
    existing.id,
    children,
    rows,
    ctx.visited,
    ctx.queue,
    ctx.options.progress,
    ctx.deferredRowQueue,
    ctx.knownIds,
  );
};

const shouldSkipExisting = async (
  ctx: SyncRunContext,
  existing: PageRecord | undefined,
  item: QueueEntry,
): Promise<boolean> => {
  if (isItemExcluded(ctx, item.id)) return markSkipped(ctx);
  ctx.options.progress?.setCurrent(item.id, existing?.title ?? null);
  const alreadyFetched = ctx.fetchedPages?.has(item.id) === true;
  const unchanged = alreadyFetched || (await ctx.checker.isUnchanged(existing, item.id, ctx.job.rootId));
  if (!unchanged) return false;
  if (!alreadyFetched && existing && !ctx.options.signal?.aborted) await retryIncompletePageMedia(ctx, existing);
  if (existing) await refreshSkippedHostDatabases(ctx, existing, alreadyFetched);
  return markSkipped(ctx);
};

const fetchAndApplyItem = async (
  ctx: SyncRunContext,
  existing: PageRecord | undefined,
  item: QueueEntry,
): Promise<Awaited<ReturnType<NotionDriver['fetchPage']>> | null> => {
  try {
    const fetched = await ctx.driver.fetchPage(item.id, ctx.options.signal);
    if (ctx.options.signal?.aborted) return null;
    ctx.fetchedPages?.add(fetched.id);
    ctx.options.progress?.setCurrent(fetched.id, fetched.title);
    return applyAndIndex(ctx, fetched, item, existing?.parentId ?? null) ? fetched : null;
  } catch (error) {
    if (isAbortError(error, ctx.options.signal)) return null;
    const projection = { uiHost: ctx.config.ui.host.value, uiPort: ctx.config.ui.port.value };
    handleSyncItemError({
      vault: ctx.vault,
      itemId: item.id,
      isRow: item.isRow,
      dbId: item.dbId,
      existing,
      origin: ctx.driver.origin,
      error,
      projection,
      summary: ctx.summary,
      onOutcome: (k, d) => ctx.options.progress?.markOutcome(k, d),
    });
    return null;
  }
};

const finishFetchedItem = async (
  ctx: SyncRunContext,
  fetched: Awaited<ReturnType<NotionDriver['fetchPage']>>,
): Promise<void> => {
  await syncPageCoverAndIcon(ctx.driver, ctx.config, {
    pageId: fetched.id,
    origin: fetched.origin,
    cover: fetched.cover,
    icon: fetched.icon,
    signal: ctx.options.signal,
    details: ctx.summary.details,
  });
  await syncPageAssetsSafely(ctx.driver, ctx.vault, ctx.config, {
    pageId: fetched.id,
    assets: fetched.assets,
    details: ctx.summary.details,
    signal: ctx.options.signal,
  });
  if (!ctx.options.signal?.aborted) await syncDatabasesAndMaybeRecurse(ctx, fetched);
};

export const processQueueItem = async (ctx: SyncRunContext, item: QueueEntry): Promise<void> => {
  if (ctx.options.signal?.aborted) return;
  const existing = ctx.vault.getPage(item.id);
  if (await shouldSkipExisting(ctx, existing, item)) return;
  const fetched = await fetchAndApplyItem(ctx, existing, item);
  if (fetched && !ctx.options.signal?.aborted) await finishFetchedItem(ctx, fetched);
};
