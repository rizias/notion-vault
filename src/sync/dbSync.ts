import type { NotionDriver, RemoteDatabaseRef } from '../drivers/types.js';
import {
  collectExistingDatabaseAffectedPages,
  collectLockAffectedPages,
  isDatabaseEffectivelyLocked,
} from '../secrets/policy.js';
import { reconcileAssetsForPage } from '../secrets/reconcile.js';
import { isDatabaseTitleColumnSecret } from '../secrets/redactionCore.js';
import { syncSearchIndexForPages } from '../secrets/searchIndex.js';
import type { ProfilePaths } from '../config/paths.js';
import type { DbDepth, ScopeRecord, VaultStore } from '../storage/vaultStore.js';

export const AUTO_FULL_DB_CARD_LIMIT = 200;
export const HUGE_DB_FRESH_CARD_LIMIT = 50;
export const HUGE_DB_SKIP_REHYDRATE_ROWS = 2000;
export const HUGE_DB_REHYDRATE_TTL_MS = 24 * 60 * 60 * 1000;

const shouldFetchDbRowPage = (dbDepth: DbDepth, dbDays: number, editedAt: string | null): boolean => {
  if (dbDepth === 'all' || dbDepth === 'smart') return true;
  if (dbDepth === 'table_only' || !editedAt) return false;
  const ageMs = Date.now() - Date.parse(editedAt);
  return Number.isFinite(ageMs) && ageMs <= dbDays * 86_400_000;
};

const needsCardPageFetch = (
  row: { pageId: string; hasBodyContent?: boolean | null; hasDiscussions?: boolean | null },
  existingSyncedRowPageIds: ReadonlySet<string>,
): boolean =>
  !(row.hasBodyContent === false && row.hasDiscussions === false) || existingSyncedRowPageIds.has(row.pageId);

export const selectAutoRowPageIds = (
  rows: readonly {
    pageId: string;
    databaseId: string;
    remoteEditedAt: string | null;
    hasDiscussions?: boolean | null;
    hasBodyContent?: boolean | null;
  }[],
  existingSyncedRowPageIds: ReadonlySet<string>,
  scope: Pick<ScopeRecord, 'dbDepth' | 'dbDays'>,
): { pageId: string; databaseId: string }[] => {
  const eligible = rows.filter(
    (row) =>
      needsCardPageFetch(row, existingSyncedRowPageIds) &&
      shouldFetchDbRowPage(scope.dbDepth, scope.dbDays, row.remoteEditedAt),
  );
  if (scope.dbDepth !== 'smart' || eligible.length <= AUTO_FULL_DB_CARD_LIMIT) {
    return eligible.map((row) => ({ pageId: row.pageId, databaseId: row.databaseId }));
  }
  const chosen = new Map<string, { pageId: string; databaseId: string }>();
  for (const row of eligible) {
    if (existingSyncedRowPageIds.has(row.pageId) || row.hasDiscussions) {
      chosen.set(row.pageId, { pageId: row.pageId, databaseId: row.databaseId });
    }
  }
  const newest = [...eligible].sort((a, b) => (b.remoteEditedAt ?? '').localeCompare(a.remoteEditedAt ?? ''));
  for (const row of newest.slice(0, HUGE_DB_FRESH_CARD_LIMIT)) {
    chosen.set(row.pageId, { pageId: row.pageId, databaseId: row.databaseId });
  }
  return [...chosen.values()];
};

export interface SyncDatabasesInput {
  hostPageId: string;
  dbs: readonly RemoteDatabaseRef[];
  scope: Pick<ScopeRecord, 'id' | 'dbDepth' | 'dbDays'>;
  signal?: AbortSignal;
  onError?: (detail: string, databaseId: string) => void;
  onProgress?: (detail: string) => void;
  paths?: Pick<ProfilePaths, 'publicAssetsDir' | 'privateAssetsDir'>;
  uiOpts?: { uiHost: string; uiPort: number };
  refreshedDbIds?: Set<string>;
  force?: boolean;
}

const collectMembershipDiff = (
  prevIds: ReadonlySet<string>,
  nextIds: ReadonlySet<string>,
  includeAllNext: boolean,
): Set<string> => {
  const changed = new Set<string>(includeAllNext ? nextIds : []);
  for (const id of prevIds) {
    if (!nextIds.has(id)) changed.add(id);
  }
  for (const id of nextIds) {
    if (!prevIds.has(id)) changed.add(id);
  }
  return changed;
};

const refreshMembershipPolicy = (
  vault: VaultStore,
  dbId: string,
  prev: { ids: ReadonlySet<string>; titleSecret: boolean; wasLocked: boolean },
  input: SyncDatabasesInput,
): string[] => {
  if (!input.uiOpts) return [];
  const nowLocked = isDatabaseEffectivelyLocked(vault.db, dbId);
  const nowTitleSecret = isDatabaseTitleColumnSecret(vault.db, dbId);
  if (!nowLocked && !prev.wasLocked && !nowTitleSecret && !prev.titleSecret) {
    if (vault.getPageSummary(input.hostPageId)) syncSearchIndexForPages(vault.db, [input.hostPageId], input.uiOpts);
    return [];
  }
  const nextIds = collectExistingDatabaseAffectedPages(vault.db, dbId);
  const changed = collectMembershipDiff(
    prev.ids,
    nextIds,
    nowTitleSecret !== prev.titleSecret || nowLocked !== prev.wasLocked,
  );
  if (changed.size === 0) return [];
  const toIndex = new Set<string>();
  const assetPages = new Set<string>();
  for (const id of changed) {
    const { affected, refs } = collectLockAffectedPages(vault.db, id);
    for (const a of affected) {
      toIndex.add(a);
      assetPages.add(a);
    }
    for (const r of refs) toIndex.add(r);
  }
  syncSearchIndexForPages(vault.db, [...toIndex], input.uiOpts);
  return [...assetPages];
};

const saveFetchedDatabase = (
  vault: VaultStore,
  hostPageId: string,
  meta: { ref: RemoteDatabaseRef; expectedRevision: number | null },
  snap: Awaited<ReturnType<NotionDriver['fetchDatabase']>>,
  input: SyncDatabasesInput,
): boolean => {
  const now = new Date().toISOString();
  const tx = vault.runInTransaction(() => {
    if (snap.users && snap.users.length > 0) {
      const autoHideNew = vault.getImportPrivacyDefaults().hideNewPeople;
      vault.upsertUsers(
        snap.users.map((u) => ({
          id: u.id,
          name: u.name,
          email: u.email ?? null,
          avatarUrl: u.avatarUrl ?? null,
          updatedAt: now,
        })),
        { autoHideNew },
      );
    }
    const prevIds = collectExistingDatabaseAffectedPages(vault.db, snap.id);
    const prevTitleSecret = isDatabaseTitleColumnSecret(vault.db, snap.id);
    const prevWasLocked = isDatabaseEffectivelyLocked(vault.db, snap.id);
    const { applied } = vault.refreshDatabaseSnapshot({
      id: snap.id,
      pageId: hostPageId,
      blockId: meta.ref.blockId,
      viewIds: meta.ref.viewIds,
      title: snap.title,
      schema: snap.schema,
      syncedAt: now,
      rows: snap.rows.map((row) => ({ ...row, databaseId: snap.id, syncedAt: now })),
      expectedRevision: meta.expectedRevision,
    });
    if (applied) {
      if (snap.views && snap.views.length > 0) vault.replaceDatabaseViews(snap.id, snap.views);
      vault.replaceDatabaseRowPeople(
        snap.id,
        snap.rows.filter((r) => r.personIds).map((r) => ({ rowId: r.id, personIds: r.personIds ?? {} })),
      );
    }
    const assetPages = applied
      ? refreshMembershipPolicy(
          vault,
          snap.id,
          { ids: prevIds, titleSecret: prevTitleSecret, wasLocked: prevWasLocked },
          input,
        )
      : [];
    return { applied, assetPages };
  });
  if (input.paths) {
    for (const pageId of tx.assetPages) reconcileAssetsForPage(vault, input.paths, pageId, true);
  }
  return tx.applied;
};

const saveFallbackDatabase = (vault: VaultStore, hostPageId: string, ref: RemoteDatabaseRef, now: string): void => {
  vault.runInTransaction(() => {
    if (vault.getDatabaseMeta(ref.id)) return;
    vault.refreshDatabaseSnapshot({
      id: ref.id,
      pageId: hostPageId,
      blockId: ref.blockId,
      viewIds: ref.viewIds,
      title: ref.title,
      schema: ref.schema,
      syncedAt: now,
    });
  });
};

const mergeOptionalFlag = (prev: boolean | null | undefined, next: boolean | null | undefined): boolean | null => {
  if (prev === true || next === true) return true;
  if (prev === false && next === false) return false;
  return null;
};

const aggregateRowTargetsByPage = (
  databaseId: string,
  rows: readonly {
    pageId: string;
    remoteEditedAt: string | null;
    hasDiscussions?: boolean | null;
    hasBodyContent?: boolean | null;
  }[],
): {
  pageId: string;
  databaseId: string;
  remoteEditedAt: string | null;
  hasDiscussions: boolean | null;
  hasBodyContent: boolean | null;
}[] => {
  const byPage = new Map<
    string,
    {
      pageId: string;
      databaseId: string;
      remoteEditedAt: string | null;
      hasDiscussions: boolean | null;
      hasBodyContent: boolean | null;
    }
  >();
  for (const row of rows) {
    const prev = byPage.get(row.pageId);
    if (!prev) {
      byPage.set(row.pageId, {
        pageId: row.pageId,
        databaseId,
        remoteEditedAt: row.remoteEditedAt,
        hasDiscussions: row.hasDiscussions ?? null,
        hasBodyContent: row.hasBodyContent ?? null,
      });
      continue;
    }
    const newerEdit =
      prev.remoteEditedAt && row.remoteEditedAt
        ? prev.remoteEditedAt >= row.remoteEditedAt
          ? prev.remoteEditedAt
          : row.remoteEditedAt
        : (prev.remoteEditedAt ?? row.remoteEditedAt);
    byPage.set(row.pageId, {
      pageId: row.pageId,
      databaseId,
      remoteEditedAt: newerEdit,
      hasDiscussions: mergeOptionalFlag(prev.hasDiscussions, row.hasDiscussions),
      hasBodyContent: mergeOptionalFlag(prev.hasBodyContent, row.hasBodyContent),
    });
  }
  return [...byPage.values()];
};

const collectRowPageIds = (
  vault: VaultStore,
  databaseId: string,
  rows: readonly {
    pageId: string;
    remoteEditedAt: string | null;
    hasDiscussions?: boolean | null;
    hasBodyContent?: boolean | null;
  }[],
  scope: Pick<ScopeRecord, 'id' | 'dbDepth' | 'dbDays'>,
): { pageId: string; databaseId: string }[] => {
  const aggregated = aggregateRowTargetsByPage(databaseId, rows);
  const hasExplicitEmpty = aggregated.some((row) => row.hasBodyContent === false && row.hasDiscussions === false);
  const needsSyncedLookup =
    (scope.dbDepth === 'smart' && aggregated.length > AUTO_FULL_DB_CARD_LIMIT) || hasExplicitEmpty;
  const syncedIds = needsSyncedLookup ? vault.listExistingPageIds(aggregated.map((r) => r.pageId)) : new Set<string>();
  return selectAutoRowPageIds(aggregated, syncedIds, scope);
};

const shouldSkipHugeRehydrate = (
  vault: VaultStore,
  databaseId: string,
  scope: Pick<ScopeRecord, 'dbDepth'>,
  params: { syncedAt: string | null | undefined; force?: boolean },
): boolean => {
  if (scope.dbDepth !== 'smart' || params.force || !params.syncedAt) return false;
  const ageMs = Date.now() - Date.parse(params.syncedAt);
  if (!Number.isFinite(ageMs) || ageMs >= HUGE_DB_REHYDRATE_TTL_MS) return false;
  return vault.countDatabaseRows(databaseId) >= HUGE_DB_SKIP_REHYDRATE_ROWS;
};

const backfillViewsOnlySafely = async (
  driver: NotionDriver,
  vault: VaultStore,
  ref: RemoteDatabaseRef,
  signal?: AbortSignal,
): Promise<void> => {
  if (!driver.fetchDatabaseViewsOnly || vault.listDatabaseViews(ref.id).length > 0 || ref.viewIds.length === 0) return;
  try {
    const fresh = await driver.fetchDatabaseViewsOnly(ref, signal);
    if (!fresh || fresh.views.length === 0 || signal?.aborted) return;
    vault.updateDatabaseSchemaAndViews(ref.id, fresh.schema, fresh.views, ref.viewIds);
  } catch {
    void 0;
  }
};

const fetchAndApplySingleDatabase = async (
  driver: NotionDriver,
  vault: VaultStore,
  ref: RemoteDatabaseRef,
  input: SyncDatabasesInput,
  params: { dbRef: RemoteDatabaseRef; expectedRevision: number | null; now: string },
): Promise<{ status: 'ok' | 'stale' | 'error'; rows: { pageId: string; databaseId: string }[] }> => {
  try {
    const snap = await driver.fetchDatabase(params.dbRef, {
      dbDepth: input.scope.dbDepth,
      dbDays: input.scope.dbDays,
      signal: input.signal,
      onProgress: input.onProgress,
    });
    if (input.signal?.aborted) return { status: 'stale', rows: [] };
    const applied = saveFetchedDatabase(
      vault,
      input.hostPageId,
      { ref, expectedRevision: params.expectedRevision },
      snap,
      input,
    );
    if (!applied) return { status: 'stale', rows: [] };
    input.refreshedDbIds?.add(ref.id);
    return { status: 'ok', rows: collectRowPageIds(vault, snap.id, snap.rows, input.scope) };
  } catch (error) {
    if (input.signal?.aborted) return { status: 'stale', rows: [] };
    input.onError?.(`db ${ref.id}: ${error instanceof Error ? error.message : String(error)}`, ref.id);
    saveFallbackDatabase(vault, input.hostPageId, ref, params.now);
    return { status: 'error', rows: [] };
  }
};

const syncSingleDatabase = async (
  driver: NotionDriver,
  vault: VaultStore,
  ref: RemoteDatabaseRef,
  input: SyncDatabasesInput,
): Promise<{ status: 'ok' | 'stale' | 'error' | 'skipped'; rows: { pageId: string; databaseId: string }[] }> => {
  const dbRef: RemoteDatabaseRef = { ...ref, hostPageId: ref.hostPageId ?? input.hostPageId };
  if (input.refreshedDbIds?.has(ref.id)) {
    await backfillViewsOnlySafely(driver, vault, dbRef, input.signal);
    const stored = vault.listDatabaseRowTargets(ref.id);
    return { status: 'skipped', rows: collectRowPageIds(vault, ref.id, stored, input.scope) };
  }
  const meta = vault.getDatabaseMeta(ref.id);
  if (shouldSkipHugeRehydrate(vault, ref.id, input.scope, { syncedAt: meta?.syncedAt, force: input.force })) {
    await backfillViewsOnlySafely(driver, vault, dbRef, input.signal);
    const stored = vault.listDatabaseRowTargets(ref.id);
    return { status: 'skipped', rows: collectRowPageIds(vault, ref.id, stored, input.scope) };
  }
  return fetchAndApplySingleDatabase(driver, vault, ref, input, {
    dbRef,
    expectedRevision: meta?.revision ?? null,
    now: new Date().toISOString(),
  });
};

export async function syncDatabasesForPage(
  driver: NotionDriver,
  vault: VaultStore,
  input: SyncDatabasesInput,
): Promise<{ pageId: string; databaseId: string }[]> {
  const rowPageIds: { pageId: string; databaseId: string }[] = [];
  for (const ref of input.dbs) {
    if (input.signal?.aborted) break;
    const outcome = await syncSingleDatabase(driver, vault, ref, input);
    for (const row of outcome.rows) rowPageIds.push(row);
  }
  return rowPageIds;
}

export interface RefreshHostDatabasesInput {
  hostPageId: string;
  scope: Pick<ScopeRecord, 'id' | 'dbDepth' | 'dbDays'>;
  signal?: AbortSignal;
  onError?: (detail: string, databaseId: string) => void;
  onProgress?: (detail: string) => void;
  paths?: Pick<ProfilePaths, 'publicAssetsDir' | 'privateAssetsDir'>;
  uiOpts?: { uiHost: string; uiPort: number };
  refreshedDbIds?: Set<string>;
  force?: boolean;
}

const collectFallbackRowsByDb = (
  vault: VaultStore,
  hostPageId: string,
  excludedDbIds: ReadonlySet<string>,
  scope: Pick<ScopeRecord, 'id' | 'dbDepth' | 'dbDays'>,
  byPage: Map<string, { pageId: string; databaseId: string }>,
): void => {
  const grouped = new Map<
    string,
    {
      pageId: string;
      databaseId: string;
      remoteEditedAt: string | null;
      hasBodyContent?: boolean;
      hasDiscussions?: boolean;
    }[]
  >();
  for (const fallback of vault.listDatabaseRowIdsForHost(hostPageId)) {
    if (excludedDbIds.has(fallback.databaseId)) continue;
    const list = grouped.get(fallback.databaseId) ?? [];
    list.push(fallback);
    grouped.set(fallback.databaseId, list);
  }
  for (const [dbId, list] of grouped.entries()) {
    for (const row of collectRowPageIds(vault, dbId, list, scope)) {
      const key = `${row.databaseId}:${row.pageId}`;
      if (!byPage.has(key)) byPage.set(key, row);
    }
  }
};

export async function refreshHostDatabases(
  driver: NotionDriver,
  vault: VaultStore,
  input: RefreshHostDatabasesInput,
): Promise<{ pageId: string; databaseId: string }[]> {
  const queryable: RemoteDatabaseRef[] = vault
    .listDatabasesForHost(input.hostPageId)
    .filter((db) => driver.kind === 'official-api' || (db.viewIds?.length ?? 0) > 0)
    .map((db) => ({
      id: db.id,
      title: db.title,
      schema: db.schema,
      viewIds: db.viewIds ?? [],
      blockId: db.blockId ?? db.id,
      hostPageId: input.hostPageId,
    }));
  const byPage = new Map<string, { pageId: string; databaseId: string }>();
  const excludedDbIds = new Set<string>();
  if (queryable.length > 0 && !input.signal?.aborted) {
    for (const ref of queryable) {
      if (input.signal?.aborted) break;
      const outcome = await syncSingleDatabase(driver, vault, ref, { ...input, dbs: queryable });
      if (outcome.status !== 'error') excludedDbIds.add(ref.id);
      for (const row of outcome.rows) byPage.set(`${row.databaseId}:${row.pageId}`, row);
    }
  }
  collectFallbackRowsByDb(vault, input.hostPageId, excludedDbIds, input.scope, byPage);
  return [...byPage.values()];
}
