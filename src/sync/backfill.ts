import type { NotionDriver, RemoteDatabaseRef } from '../drivers/types.js';
import type { VaultStore } from '../storage/vaultStore.js';
import type { DatabaseRecord } from '../storage/vaultTypes.js';
import { applySnapshotToVault } from './snapshotApply.js';

export interface BackfillViewsResult {
  checked: number;
  updated: number;
}

const toDatabaseRef = (db: DatabaseRecord): RemoteDatabaseRef => ({
  id: db.id,
  title: db.title,
  schema: db.schema,
  viewIds: db.viewIds ?? [],
  blockId: db.blockId ?? '',
  hostPageId: db.pageId ?? undefined,
});

const backfillViewsViaSingleCalls = async (
  driver: NotionDriver,
  vault: VaultStore,
  refs: readonly RemoteDatabaseRef[],
  signal?: AbortSignal,
): Promise<number> => {
  if (!driver.fetchDatabaseViewsOnly) return 0;
  let updated = 0;
  for (const ref of refs) {
    if (signal?.aborted) break;
    const fresh = await driver.fetchDatabaseViewsOnly(ref, signal).catch(() => null);
    if (!fresh || fresh.views.length === 0 || signal?.aborted) continue;
    vault.updateDatabaseSchemaAndViews(ref.id, fresh.schema, fresh.views, ref.viewIds);
    updated += 1;
  }
  return updated;
};

export async function backfillMissingDatabaseViews(
  driver: NotionDriver,
  vault: VaultStore,
  opts: { signal?: AbortSignal; dbIds?: readonly string[] } = {},
): Promise<BackfillViewsResult> {
  if (opts.signal?.aborted) return { checked: 0, updated: 0 };
  const filterSet = opts.dbIds ? new Set(opts.dbIds) : null;
  const targets = vault.listDatabasesMissingViews().filter((db) => !filterSet || filterSet.has(db.id));
  if (targets.length === 0) return { checked: 0, updated: 0 };
  const refs = targets.map(toDatabaseRef);
  if (!driver.fetchDatabaseViewsBatch) {
    const updated = await backfillViewsViaSingleCalls(driver, vault, refs, opts.signal);
    return { checked: targets.length, updated };
  }
  const resolved = await driver.fetchDatabaseViewsBatch(refs, opts.signal);
  if (opts.signal?.aborted) return { checked: targets.length, updated: 0 };
  let updated = 0;
  vault.runInTransaction(() => {
    for (const [dbId, fresh] of resolved.entries()) {
      if (fresh.views.length === 0) continue;
      vault.updateDatabaseSchemaAndViews(dbId, fresh.schema, fresh.views, fresh.viewIds);
      updated += 1;
    }
  });
  return { checked: targets.length, updated };
}

export interface BackfillCommentsResult {
  pagesScanned: number;
  pagesFetched: number;
  pagesWithDiscussions: number;
  errors: number;
}

const collectCandidatePages = (
  vault: VaultStore,
  opts: {
    limitPages?: number;
    onlyRegularPages?: boolean;
    onlyDbRows?: boolean;
    onlyBoardRows?: boolean;
    pageIds?: readonly string[];
  },
): { id: string; isDatabaseRow: boolean }[] => {
  if (opts.pageIds && opts.pageIds.length > 0) {
    return opts.pageIds
      .map((id) => vault.getPageSummary(id))
      .filter((p): p is NonNullable<typeof p> => Boolean(p))
      .map((p) => ({ id: p.id, isDatabaseRow: p.isDatabaseRow }));
  }
  return vault.listPagesMissingCommentSync({
    limit: opts.limitPages,
    onlyRegularPages: opts.onlyRegularPages,
    onlyDbRows: opts.onlyDbRows,
    onlyBoardRows: opts.onlyBoardRows,
  });
};

const buildPageBlockIndex = (
  vault: VaultStore,
  candidates: readonly { id: string; isDatabaseRow: boolean }[],
): { blockToPage: Map<string, string>; rootBlocks: string[]; childPageIds: Set<string> } => {
  const blockToPage = new Map<string, string>();
  const rootBlocks: string[] = [];
  const childPageIds = new Set<string>();
  for (const page of candidates) {
    blockToPage.set(page.id, page.id);
    rootBlocks.push(page.id);
    childPageIds.add(page.id);
    for (const blk of vault.listRemotePageBlocks(page.id)) {
      if (blk.blockType === 'page' || blk.blockType === 'collection_view_page') {
        childPageIds.add(blk.blockId);
        continue;
      }
      if (!blockToPage.has(blk.blockId)) {
        blockToPage.set(blk.blockId, page.id);
        rootBlocks.push(blk.blockId);
      }
    }
  }
  return { blockToPage, rootBlocks, childPageIds };
};

const collectNextFrontier = (
  childBlockIdsByBlock: ReadonlyMap<string, string[]>,
  blockToPage: Map<string, string>,
  visited: Set<string>,
  childPageIds: ReadonlySet<string>,
): string[] => {
  const nextFrontier: string[] = [];
  for (const [parentBid, children] of childBlockIdsByBlock.entries()) {
    const owner = blockToPage.get(parentBid);
    if (!owner) continue;
    for (const cid of children) {
      if (visited.has(cid) || childPageIds.has(cid)) continue;
      visited.add(cid);
      blockToPage.set(cid, owner);
      nextFrontier.push(cid);
    }
  }
  return nextFrontier;
};

const findPagesWithDiscussions = async (
  driver: NotionDriver,
  vault: VaultStore,
  candidates: readonly { id: string; isDatabaseRow: boolean }[],
  signal?: AbortSignal,
): Promise<Set<string>> => {
  const pagesHit = new Set(candidates.filter((p) => vault.hasIncompleteCommentSync(p.id)).map((p) => p.id));
  if (!driver.scanBlocksForDiscussions) return pagesHit;
  const { blockToPage, rootBlocks, childPageIds } = buildPageBlockIndex(vault, candidates);
  const visited = new Set<string>(rootBlocks);
  let frontier = rootBlocks;
  for (let pass = 0; pass < 4 && frontier.length > 0 && !signal?.aborted; pass += 1) {
    const res = await driver.scanBlocksForDiscussions(frontier, signal);
    for (const bid of res.discussedBlockIds) {
      const owner = blockToPage.get(bid);
      if (owner) pagesHit.add(owner);
    }
    frontier = collectNextFrontier(res.childBlockIdsByBlock, blockToPage, visited, childPageIds);
  }
  return pagesHit;
};

const hydrateAndPersistDiscussedPages = async (
  driver: NotionDriver,
  vault: VaultStore,
  candidates: readonly { id: string; isDatabaseRow: boolean }[],
  pagesHit: ReadonlySet<string>,
  signal?: AbortSignal,
): Promise<BackfillCommentsResult> => {
  let pagesFetched = 0;
  let pagesWithDiscussions = 0;
  let errors = 0;
  for (const cand of candidates) {
    if (signal?.aborted) break;
    if (!pagesHit.has(cand.id)) {
      vault.markPageCommentsSynced(cand.id);
      continue;
    }
    try {
      const snapshot = await driver.fetchPage(cand.id, signal);
      if (signal?.aborted) break;
      const existing = vault.getPageSummary(cand.id);
      applySnapshotToVault(vault, snapshot, {
        scopeId: existing?.scopeId ?? null,
        isDatabaseRow: cand.isDatabaseRow,
        databaseId: existing?.databaseId ?? null,
      });
      pagesFetched += 1;
      if ((snapshot.discussions?.length ?? 0) > 0) pagesWithDiscussions += 1;
    } catch {
      errors += 1;
    }
  }
  return { pagesScanned: candidates.length, pagesFetched, pagesWithDiscussions, errors };
};

export async function backfillMissingPageComments(
  driver: NotionDriver,
  vault: VaultStore,
  opts: {
    signal?: AbortSignal;
    limitPages?: number;
    onlyRegularPages?: boolean;
    onlyDbRows?: boolean;
    onlyBoardRows?: boolean;
    pageIds?: readonly string[];
    chunkSize?: number;
  } = {},
): Promise<BackfillCommentsResult> {
  const candidates = collectCandidatePages(vault, opts);
  const total: BackfillCommentsResult = { pagesScanned: 0, pagesFetched: 0, pagesWithDiscussions: 0, errors: 0 };
  if (candidates.length === 0 || opts.signal?.aborted) return total;
  const chunkSize = opts.chunkSize && opts.chunkSize > 0 ? opts.chunkSize : 150;
  for (let start = 0; start < candidates.length && !opts.signal?.aborted; start += chunkSize) {
    const chunk = candidates.slice(start, start + chunkSize);
    const pagesHit = await findPagesWithDiscussions(driver, vault, chunk, opts.signal);
    if (opts.signal?.aborted) break;
    const part = await hydrateAndPersistDiscussedPages(driver, vault, chunk, pagesHit, opts.signal);
    total.pagesScanned += part.pagesScanned;
    total.pagesFetched += part.pagesFetched;
    total.pagesWithDiscussions += part.pagesWithDiscussions;
    total.errors += part.errors;
  }
  return total;
}
