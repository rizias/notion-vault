import type { NotionDriver, PageVersionInfo } from '../drivers/types.js';
import type { PageVersionMeta } from '../storage/vaultPages.js';
import type { PageRecord, VaultStore } from '../storage/vaultStore.js';
import type { SyncProgressTracker } from './progress.js';

export interface QueueEntry {
  id: string;
  isRow: boolean;
  dbId: string | null;
  parentPageId: string | null;
}

export const enqueueChildren = (
  parentPageId: string,
  childIds: readonly string[],
  rows: readonly { pageId: string; databaseId: string }[],
  visited: ReadonlySet<string>,
  queue: QueueEntry[],
  progress?: SyncProgressTracker,
  deferredRowQueue?: QueueEntry[],
  knownIds?: Set<string>,
): void => {
  const known =
    knownIds ??
    new Set<string>([
      ...visited,
      ...queue.map((entry) => entry.id),
      ...(deferredRowQueue ?? []).map((entry) => entry.id),
    ]);
  let added = 0;
  for (const childId of childIds) {
    if (!known.has(childId)) {
      known.add(childId);
      queue.push({ id: childId, isRow: false, dbId: null, parentPageId });
      added += 1;
    }
  }
  const rowTarget = deferredRowQueue ?? queue;
  for (const row of rows) {
    if (!known.has(row.pageId)) {
      known.add(row.pageId);
      rowTarget.push({ id: row.pageId, isRow: true, dbId: row.databaseId, parentPageId });
      if (!deferredRowQueue) added += 1;
    }
  }
  if (added > 0) progress?.addQueued(added);
};

export const isAbortError = (error: unknown, signal?: AbortSignal): boolean => {
  if (signal?.aborted) return true;
  if (error instanceof DOMException && error.name === 'AbortError') return true;
  if (error instanceof Error && (error.name === 'AbortError' || /operation was aborted/i.test(error.message))) {
    return true;
  }
  return false;
};

const RECOVERY_SYNC_STATUSES = new Set(['error', 'inaccessible', 'deleted']);
const PRIME_WINDOW = 250;

const isMetaEligibleForVersionSkip = (
  meta: PageVersionMeta | undefined,
  existingParents: ReadonlySet<string>,
  jobRootId: string,
): meta is PageVersionMeta => {
  if (!meta || meta.remoteVersion <= 0 || RECOVERY_SYNC_STATUSES.has(meta.syncStatus)) return false;
  if (meta.createdBy === null || meta.createdBy === undefined) return false;
  if (meta.id !== jobRootId && !meta.isDatabaseRow && meta.parentId !== null) {
    if (!existingParents.has(meta.parentId)) return false;
  }
  return true;
};

const isEligibleForVersionSkip = (
  vault: VaultStore,
  existing: PageRecord | undefined,
  itemId: string,
  jobRootId: string,
): existing is PageRecord => {
  if (!existing || existing.remoteVersion <= 0 || RECOVERY_SYNC_STATUSES.has(existing.syncStatus)) return false;
  if (existing.createdBy === null || existing.createdBy === undefined) return false;
  if (itemId !== jobRootId && !existing.isDatabaseRow && existing.parentId !== null) {
    if (!vault.getPageSummary(existing.parentId)) return false;
  }
  return true;
};

export interface VersionBatchChecker {
  primeQueue(
    queue: readonly { id: string }[],
    startIndex: number,
    jobRootId: string,
    maxBatch?: number,
  ): Promise<number>;
  isUnchanged(existing: PageRecord | undefined, itemId: string, jobRootId: string): Promise<boolean>;
}

const collectWindowBatch = (
  vault: VaultStore,
  windowIds: readonly string[],
  jobRootId: string,
  maxBatch: number,
): { batch: string[]; scannedCount: number } => {
  const metas = vault.getPageVersionMetas(windowIds);
  const parentIds: string[] = [];
  for (const id of windowIds) {
    const meta = metas.get(id);
    if (meta && meta.id !== jobRootId && !meta.isDatabaseRow && meta.parentId !== null) parentIds.push(meta.parentId);
  }
  const existingParents = vault.listExistingPageIds([...new Set(parentIds)]);
  const batch: string[] = [];
  const seen = new Set<string>();
  let scannedCount = 0;
  for (const id of windowIds) {
    scannedCount += 1;
    if (seen.has(id) || !isMetaEligibleForVersionSkip(metas.get(id), existingParents, jobRootId)) continue;
    seen.add(id);
    batch.push(id);
    if (batch.length >= maxBatch) break;
  }
  return { batch, scannedCount };
};

const gatherWindowCandidates = (
  queue: readonly { id: string }[],
  startIndex: number,
  end: number,
  cache: ReadonlyMap<string, PageVersionInfo | null>,
  excludedIds: ReadonlySet<string>,
): { candidates: string[]; offsets: number[] } => {
  const candidates: string[] = [];
  const offsets: number[] = [];
  for (let i = startIndex; i < end; i += 1) {
    const id = queue[i]?.id;
    if (!id || cache.has(id) || excludedIds.has(id)) continue;
    candidates.push(id);
    offsets.push(i + 1);
  }
  return { candidates, offsets };
};

export function createVersionBatchChecker(
  driver: NotionDriver,
  vault: VaultStore,
  force: boolean | undefined,
  signal?: AbortSignal,
): VersionBatchChecker {
  const cache = new Map<string, PageVersionInfo | null>();
  const excludedIds = vault.computeExcludedPageIds();

  const fetchBatchVersions = async (batch: readonly string[]): Promise<void> => {
    try {
      const remoteMap = await driver.checkVersions(batch, signal);
      for (const id of batch) cache.set(id, remoteMap.get(id) ?? null);
    } catch {
      for (const id of batch) cache.set(id, null);
    }
  };

  const primeQueue = async (
    queue: readonly { id: string }[],
    startIndex: number,
    jobRootId: string,
    maxBatch = 100,
  ): Promise<number> => {
    if (force || signal?.aborted || startIndex >= queue.length) return queue.length;
    const end = Math.min(queue.length, startIndex + PRIME_WINDOW);
    const { candidates, offsets } = gatherWindowCandidates(queue, startIndex, end, cache, excludedIds);
    if (candidates.length === 0) return end;
    const { batch, scannedCount } = collectWindowBatch(vault, candidates, jobRootId, maxBatch);
    if (batch.length > 0) await fetchBatchVersions(batch);
    return batch.length >= maxBatch ? (offsets[scannedCount - 1] ?? end) : end;
  };

  const isUnchanged = async (existing: PageRecord | undefined, itemId: string, jobRootId: string): Promise<boolean> => {
    if (force || signal?.aborted || !isEligibleForVersionSkip(vault, existing, itemId, jobRootId)) return false;
    if (!cache.has(existing.id)) {
      try {
        const remote = (await driver.checkVersions([existing.id], signal)).get(existing.id) ?? null;
        cache.set(existing.id, remote);
      } catch {
        return false;
      }
    }
    const cached = cache.get(existing.id);
    if (!cached || !cached.alive || cached.version !== existing.remoteVersion) return false;
    return cached.hasDiscussions ? vault.hasSyncedComments(existing.id) : !vault.hasIncompleteCommentSync(existing.id);
  };

  return { primeQueue, isUnchanged };
}
