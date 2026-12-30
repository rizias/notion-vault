import { extractDatabaseMarkerIds, extractNotionPageLinkIds } from '../markdown/index.js';
import type { RemoteAssetRef, RemotePageSnapshot } from '../drivers/types.js';
import { listRowDatabaseIds } from '../secrets/policy.js';
import { runSecretDetectionForPageDb } from '../secrets/searchIndex.js';
import { normalizeNotionId } from '../storage/links.js';
import type { PageRecord, VaultStore } from '../storage/vaultStore.js';
import type { AssetRecord } from '../storage/vaultTypes.js';

const computeMergeFields = (
  hasLocalEdit: boolean,
  existing: PageRecord | undefined,
  remoteMarkdown: string,
): { syncStatus: 'synced' | 'edited' | 'diverged'; baseMarkdown: string; localMarkdown: string } => {
  if (!existing || !hasLocalEdit || existing.localMarkdown === remoteMarkdown) {
    return { syncStatus: 'synced', baseMarkdown: remoteMarkdown, localMarkdown: remoteMarkdown };
  }
  const diverged =
    existing.remoteMarkdown !== remoteMarkdown ||
    existing.baseMarkdown !== remoteMarkdown ||
    existing.syncStatus === 'diverged';
  return {
    syncStatus: diverged ? 'diverged' : 'edited',
    baseMarkdown: existing.baseMarkdown,
    localMarkdown: existing.localMarkdown,
  };
};

const seedAssetForSnapshot = (
  vault: VaultStore,
  pageId: string,
  ref: RemoteAssetRef,
  context: { prev?: AssetRecord; blockPrevs: readonly AssetRecord[]; now: string },
): void => {
  const { prev, blockPrevs, now } = context;
  if (!prev) {
    const sameNameAuto = blockPrevs.find((b) => b.originalName === ref.originalName && b.autoSecretReason);
    vault.seedPendingAsset({
      id: ref.id,
      pageId,
      blockId: ref.blockId,
      ownerBlockId: ref.ownerBlockId ?? ref.blockId,
      sourceUrl: ref.sourceUrl,
      originalName: ref.originalName,
      isSecret: blockPrevs.some((b) => b.isSecret),
      secretOverride: blockPrevs.some((b) => b.secretOverride === 'hide') ? 'hide' : null,
      autoSecretReason: sameNameAuto?.autoSecretReason ?? null,
      updatedAt: now,
    });
    return;
  }
  const renamed = prev.originalName !== ref.originalName;
  const nextOverride = prev.secretOverride === 'hide' ? 'hide' : renamed ? null : (prev.secretOverride ?? null);
  vault.seedPendingAsset({
    id: prev.id,
    pageId,
    blockId: ref.blockId,
    ownerBlockId: ref.ownerBlockId ?? ref.blockId,
    sourceUrl: ref.sourceUrl,
    originalName: ref.originalName,
    isSecret: prev.isSecret,
    secretOverride: nextOverride,
    autoSecretReason: renamed ? null : (prev.autoSecretReason ?? null),
    updatedAt: now,
  });
};

const syncSnapshotAssets = (
  vault: VaultStore,
  pageId: string,
  assets: readonly RemoteAssetRef[],
  now: string,
): void => {
  const existingList = vault.listAssetsForPage(pageId);
  const existingAssets = new Map(existingList.map((item) => [item.id, item]));
  const byBlock = new Map<string, AssetRecord[]>();
  for (const item of existingList) {
    if (!item.blockId) continue;
    const list = byBlock.get(item.blockId) ?? [];
    list.push(item);
    byBlock.set(item.blockId, list);
  }
  for (const ref of assets) {
    seedAssetForSnapshot(vault, pageId, ref, {
      prev: existingAssets.get(ref.id),
      blockPrevs: byBlock.get(ref.blockId) ?? [],
      now,
    });
  }
};

const defaultMeta = (existing: PageRecord | undefined) => ({
  isFavorite: Boolean(existing?.isFavorite),
  secretLock: existing?.secretLock ?? 'none',
  agentHint: existing?.agentHint ?? '',
  position: existing?.position ?? 0,
  viewedAt: existing?.viewedAt ?? null,
});

const pickAuthor = (incoming: string | null | undefined, prev: string | null | undefined): string | null => {
  if (incoming === undefined) return prev ?? null;
  if (incoming === '' && prev && prev !== '') return prev;
  return incoming;
};

const resolveParentId = (
  snapshot: RemotePageSnapshot,
  discoveredParentId: string | null,
  existingParentId: string | null | undefined,
): string | null => {
  if (snapshot.parentId !== null) return snapshot.parentId;
  if (discoveredParentId !== null) return discoveredParentId;
  return existingParentId ?? null;
};

const pickTimestampsAndLock = (snapshot: RemotePageSnapshot, existing: PageRecord | undefined) => ({
  remoteVersion: snapshot.version,
  remoteCreatedAt: snapshot.remoteCreatedAt ?? existing?.remoteCreatedAt ?? null,
  remoteEditedAt: snapshot.remoteEditedAt,
  createdBy: pickAuthor(snapshot.createdBy, existing?.createdBy),
  lastEditedBy: pickAuthor(snapshot.lastEditedBy, existing?.lastEditedBy),
  isNotionLocked: snapshot.isNotionLocked ?? existing?.isNotionLocked ?? false,
});

export interface ApplySnapshotMeta {
  scopeId: string | null;
  isDatabaseRow: boolean;
  databaseId: string | null;
  discoveredParentId?: string | null;
}

const toVaultPage = (
  snapshot: RemotePageSnapshot,
  existing: PageRecord | undefined,
  merged: { syncStatus: 'synced' | 'edited' | 'diverged'; baseMarkdown: string; localMarkdown: string },
  meta: Required<ApplySnapshotMeta> & { now: string },
): PageRecord => ({
  id: snapshot.id,
  scopeId: meta.scopeId ?? existing?.scopeId ?? null,
  parentId: resolveParentId(snapshot, meta.discoveredParentId, existing?.parentId),
  title: snapshot.title,
  isDatabaseRow: meta.isDatabaseRow || Boolean(existing?.isDatabaseRow),
  databaseId: meta.databaseId ?? existing?.databaseId ?? null,
  ...defaultMeta(existing),
  ...pickTimestampsAndLock(snapshot, existing),
  syncedAt: meta.now,
  syncStatus: merged.syncStatus,
  lastError: null,
  baseMarkdown: merged.baseMarkdown,
  localMarkdown: merged.localMarkdown,
  remoteMarkdown: snapshot.markdown,
  icon: snapshot.icon,
  cover: snapshot.cover,
  origin: snapshot.origin,
});

const hasActiveLocalEdit = (vault: VaultStore, existing: PageRecord | undefined): boolean =>
  existing !== undefined &&
  (vault.hasLocalEdit(existing.id) || existing.syncStatus === 'edited' || existing.syncStatus === 'diverged');

const recordRemoteRevision = (
  vault: VaultStore,
  snapshot: RemotePageSnapshot,
  existing: PageRecord,
  now: string,
): void => {
  vault.recordRevision({
    pageId: snapshot.id,
    source: 'sync',
    remoteVersion: snapshot.version,
    author: snapshot.lastEditedBy ?? existing.lastEditedBy ?? null,
    markdown: snapshot.markdown,
    createdAt: snapshot.remoteEditedAt ?? now,
    prevMarkdown: existing.remoteMarkdown,
    prevVersion: existing.remoteVersion,
    prevAuthor: existing.lastEditedBy ?? null,
    prevCreatedAt: existing.remoteEditedAt ?? existing.syncedAt ?? now,
  });
};

const syncSnapshotBlocks = (
  vault: VaultStore,
  snapshot: RemotePageSnapshot,
  existing: PageRecord | undefined,
): void => {
  if (snapshot.blocks) vault.replaceRemotePageBlocks(snapshot.id, snapshot.blocks, snapshot.markdown);
  else if (existing !== undefined && existing.remoteMarkdown !== snapshot.markdown) {
    vault.clearRemotePageBlocks(snapshot.id);
  }
};

const syncSnapshotDatabases = (vault: VaultStore, snapshot: RemotePageSnapshot, localMarkdown: string): void => {
  const bindings: { databaseId: string; blockId: string; ownerBlockId?: string; viewIds?: string[] }[] =
    snapshot.databases.map((d) => ({
      databaseId: d.id,
      blockId: d.blockId,
      ownerBlockId: d.ownerBlockId ?? d.blockId,
      viewIds: d.viewIds,
    }));
  const coveredDbIds = new Set(bindings.map((b) => b.databaseId));
  const markerDbIds = new Set<string>([
    ...extractDatabaseMarkerIds(snapshot.markdown),
    ...extractDatabaseMarkerIds(localMarkdown),
  ]);
  for (const dbId of markerDbIds) {
    if (!coveredDbIds.has(dbId)) bindings.push({ databaseId: dbId, blockId: '', ownerBlockId: '' });
  }
  vault.replacePageDatabases(snapshot.id, bindings);
  for (const ref of snapshot.databases) {
    if (!vault.getDatabaseMeta(ref.id)) {
      vault.refreshDatabaseSnapshot({
        id: ref.id,
        pageId: snapshot.id,
        blockId: ref.blockId,
        viewIds: ref.viewIds,
        title: ref.title,
        schema: ref.schema,
        syncedAt: null,
      });
    }
    if (ref.views && ref.views.length > 0) vault.replaceDatabaseViews(ref.id, ref.views);
  }
};

const persistSnapshotUsers = (vault: VaultStore, snapshot: RemotePageSnapshot, now: string): void => {
  if (!snapshot.users || snapshot.users.length === 0) return;
  const autoHideNew = vault.getImportPrivacyDefaults().hideNewPeople;
  vault.upsertUsers(
    snapshot.users.map((u) => ({
      id: u.id,
      name: u.name,
      email: u.email ?? null,
      avatarUrl: u.avatarUrl ?? null,
      updatedAt: now,
    })),
    { autoHideNew },
  );
};

const pruneUnreferencedAssets = (vault: VaultStore, snapshot: RemotePageSnapshot, localMarkdown: string): void => {
  const keepAssetIds = new Set(snapshot.assets.map((a) => a.id.toLowerCase()));
  const localLow = localMarkdown.toLowerCase();
  for (const oldAsset of vault.listAssetsForPage(snapshot.id)) {
    if (!keepAssetIds.has(oldAsset.id.toLowerCase()) && !localLow.includes(oldAsset.id.toLowerCase())) {
      vault.db.prepare('DELETE FROM assets WHERE id = ?').run(oldAsset.id);
    }
  }
};

const persistPageLayout = (vault: VaultStore, snapshot: RemotePageSnapshot): void => {
  if (snapshot.pageType === undefined && snapshot.isFullWidth === undefined) return;
  vault.upsertPageLayout(snapshot.id, {
    pageType: snapshot.pageType ?? 'page',
    isFullWidth: snapshot.isFullWidth ?? snapshot.pageType === 'collection_view_page',
  });
};

const resolveSnapshotRowMeta = (
  vault: VaultStore,
  pageId: string,
  existing: PageRecord | undefined,
  meta: ApplySnapshotMeta,
  now: string,
): Required<ApplySnapshotMeta> & { now: string } => {
  const knownRowDbId = meta.databaseId ?? existing?.databaseId ?? listRowDatabaseIds(vault.db, pageId)[0] ?? null;
  const isDatabaseRow = meta.isDatabaseRow || Boolean(existing?.isDatabaseRow) || knownRowDbId !== null;
  return {
    ...meta,
    isDatabaseRow,
    databaseId: knownRowDbId,
    discoveredParentId: meta.discoveredParentId ?? null,
    now,
  };
};

export function applySnapshotToVault(
  vault: VaultStore,
  snapshot: RemotePageSnapshot,
  meta: ApplySnapshotMeta,
): 'synced' | 'diverged' | 'stale' {
  return vault.runInTransaction(() => {
    const existing = vault.getPage(snapshot.id);
    const now = new Date().toISOString();
    if (existing && existing.remoteVersion > snapshot.version) return 'stale';
    if (snapshot.deleted) {
      if (existing) vault.setPageSyncError(snapshot.id, 'deleted', null, now);
      return 'synced';
    }
    const merged = computeMergeFields(hasActiveLocalEdit(vault, existing), existing, snapshot.markdown);
    const pageMeta = resolveSnapshotRowMeta(vault, snapshot.id, existing, meta, now);
    const nextPage = toVaultPage(snapshot, existing, merged, pageMeta);
    persistSnapshotUsers(vault, snapshot, now);
    vault.upsertPage(nextPage);
    persistPageLayout(vault, snapshot);
    vault.setPageAuthors(snapshot.id, snapshot.createdById ?? null, snapshot.lastEditedById ?? null);
    if (existing === undefined || existing.parentId !== nextPage.parentId) {
      vault.pruneStalePageChildEdges(snapshot.id, nextPage.parentId);
    }
    if (existing !== undefined && existing.remoteMarkdown !== snapshot.markdown) {
      recordRemoteRevision(vault, snapshot, existing, now);
    }
    syncSnapshotBlocks(vault, snapshot, existing);
    vault.replacePageChildren(snapshot.id, snapshot.childPageIds);
    if (snapshot.discussions !== undefined) vault.replacePageDiscussions(snapshot.id, snapshot.discussions);
    else if (snapshot.commentsIncomplete) vault.markPageCommentsIncomplete(snapshot.id);
    syncSnapshotDatabases(vault, snapshot, merged.localMarkdown);
    const localEditActive = hasActiveLocalEdit(vault, existing);
    syncSnapshotAssets(vault, snapshot.id, snapshot.assets, now);
    pruneUnreferencedAssets(vault, snapshot, merged.localMarkdown);
    const localLinks = extractNotionPageLinkIds(merged.localMarkdown).map((id) => normalizeNotionId(id) ?? id);
    const mergedLinks = localEditActive
      ? [...new Set(localLinks)]
      : [...new Set([...snapshot.linkedPageIds, ...localLinks])];
    vault.replacePageLinks(snapshot.id, mergedLinks);
    runSecretDetectionForPageDb(vault.db, snapshot.id);
    return merged.syncStatus === 'diverged' ? 'diverged' : 'synced';
  });
}
