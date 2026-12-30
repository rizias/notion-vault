import { normalizeNotionId } from '../../storage/links.js';
import type { PageFetchResult, RemotePageSnapshot, RemoteUserRecord } from '../types.js';
import type { NotionBlockRecord, NotionRecordMap } from './blocks.js';
import { SessionApiError, type SessionClient } from './client.js';
import {
  areDiscussionsComplete,
  collectCommentUserIds,
  collectMissingCommentIds,
  collectRelevantDiscussionIds,
  extractPageDiscussions,
} from './comments.js';
import {
  absorbDeniedBlockIds,
  absorbDeniedTableIds,
  collectMissingNestedBlockIds,
  collectOwnedBlocks,
  collectReachableBlocks,
  mergeRecordMap,
  resolveCollectionIdFromMap,
} from './records.js';
import { buildPageSnapshot } from './rootDiscovery.js';
import { RecordMapResponseSchema } from './schemas.js';
import {
  absorbRecordMapUsers,
  collectUserIdsFromBlocks,
  collectUsersSubset,
  lookupCachedUserName,
  resolveNotionUsers,
} from './users.js';

type SyncTable = 'block' | 'collection' | 'collection_view' | 'discussion' | 'comment';

const TABLE_CHUNK_SIZE = new Map<SyncTable, number>([
  ['block', 500],
  ['collection', 100],
  ['collection_view', 100],
  ['discussion', 100],
  ['comment', 100],
]);

export interface AssembleSnapshotInput {
  id: string;
  root: NotionBlockRecord;
  map: NotionRecordMap;
  origin: string;
  parentId: string | null;
  reachable: readonly NotionBlockRecord[];
  userCache: ReadonlyMap<string, RemoteUserRecord>;
  userIds: readonly string[];
  commentsOk: boolean;
}

export const assembleSessionPageSnapshot = (input: AssembleSnapshotInput): RemotePageSnapshot => {
  const { id, root, map, origin, parentId, userCache, userIds, commentsOk } = input;
  const discussions = commentsOk ? extractPageDiscussions(id, collectOwnedBlocks(id, map), map, origin) : undefined;
  const createdBy = lookupCachedUserName(root.created_by_id, userCache);
  const lastEditedBy = lookupCachedUserName(root.last_edited_by_id, userCache);
  const createdById = root.created_by_id ? (normalizeNotionId(root.created_by_id) ?? root.created_by_id) : null;
  const lastEditedById = root.last_edited_by_id
    ? (normalizeNotionId(root.last_edited_by_id) ?? root.last_edited_by_id)
    : null;
  const snap = buildPageSnapshot(root, map, origin, { id, parentId, createdBy, lastEditedBy });
  return {
    ...snap,
    discussions,
    commentsIncomplete: commentsOk ? undefined : true,
    createdById,
    lastEditedById,
    users: collectUsersSubset(userIds, userCache),
  };
};

interface BatchSyncCtx {
  client: SessionClient;
  map: NotionRecordMap;
  userCache: Map<string, RemoteUserRecord>;
  deniedBlocks: Set<string>;
  deniedDiscussions: Set<string>;
  deniedComments: Set<string>;
  workspaceId?: string;
  signal?: AbortSignal;
}

const absorbDeniedForTable = (
  table: SyncTable,
  recordMap: Parameters<typeof mergeRecordMap>[1],
  ctx: BatchSyncCtx,
): void => {
  if (table === 'block') absorbDeniedBlockIds(recordMap, ctx.deniedBlocks);
  else if (table === 'discussion') absorbDeniedTableIds(recordMap?.discussion, ctx.deniedDiscussions);
  else if (table === 'comment') absorbDeniedTableIds(recordMap?.comment, ctx.deniedComments);
};

const fetchIsolatedChunk = async (
  table: SyncTable,
  batch: readonly string[],
  ctx: BatchSyncCtx,
  failedIds: Set<string>,
): Promise<void> => {
  if (batch.length === 0 || ctx.signal?.aborted) return;
  try {
    const { data } = await ctx.client.postSchema(
      'syncRecordValuesMain',
      { requests: batch.map((id) => ({ table, id, version: -1 })) },
      RecordMapResponseSchema,
      { workspaceId: ctx.workspaceId, signal: ctx.signal },
    );
    mergeRecordMap(ctx.map, data.recordMap);
    absorbDeniedForTable(table, data.recordMap, ctx);
    absorbRecordMapUsers(data.recordMap, ctx.userCache);
  } catch (err) {
    if (ctx.signal?.aborted) throw err;
    const isolatable = err instanceof SessionApiError && [400, 403, 404].includes(err.status);
    if (!isolatable) throw err;
    if (batch.length === 1 && batch[0]) {
      failedIds.add(normalizeNotionId(batch[0]) ?? batch[0]);
      return;
    }
    const mid = Math.ceil(batch.length / 2);
    await fetchIsolatedChunk(table, batch.slice(0, mid), ctx, failedIds);
    await fetchIsolatedChunk(table, batch.slice(mid), ctx, failedIds);
  }
};

const fetchTableRecords = async (
  table: SyncTable,
  ids: readonly string[],
  ctx: BatchSyncCtx,
  chunkOverride?: number,
): Promise<Set<string>> => {
  const unique = [...new Set(ids.map((id) => normalizeNotionId(id) ?? id).filter(Boolean))];
  const step = chunkOverride ?? TABLE_CHUNK_SIZE.get(table) ?? 100;
  const failedIds = new Set<string>();
  for (let start = 0; start < unique.length && !ctx.signal?.aborted; start += step) {
    await fetchIsolatedChunk(table, unique.slice(start, start + step), ctx, failedIds);
  }
  return failedIds;
};

const collectUnattemptedNested = (
  cardIds: readonly string[],
  map: NotionRecordMap,
  attempted: ReadonlySet<string>,
): string[] => {
  const missing = new Set<string>();
  for (const id of cardIds) {
    if (!map.block[id]) continue;
    for (const bid of collectMissingNestedBlockIds(id, map)) {
      if (!attempted.has(bid)) missing.add(bid);
    }
  }
  return [...missing];
};

const hydrateNestedBlocksForCards = async (cardIds: readonly string[], ctx: BatchSyncCtx): Promise<void> => {
  const attempted = new Set<string>();
  for (let pass = 0; pass < 200 && !ctx.signal?.aborted; pass += 1) {
    const list = collectUnattemptedNested(cardIds, ctx.map, attempted);
    if (list.length === 0) break;
    list.forEach((bid) => attempted.add(bid));
    await fetchTableRecords('block', list, ctx);
  }
};

const hydrateCollectionsForCards = async (allReachable: readonly NotionBlockRecord[], ctx: BatchSyncCtx) => {
  ctx.map.collection_view ??= {};
  const colBlocks = allReachable.filter((b) => b.type === 'collection_view_page' || b.type === 'collection_view');
  const viewIds = colBlocks
    .flatMap((b) => b.view_ids ?? [])
    .map((id) => normalizeNotionId(id) ?? id)
    .filter((id) => !ctx.map.collection_view?.[id]);
  if (viewIds.length > 0) await fetchTableRecords('collection_view', viewIds, ctx).catch(() => false);
  const colIds = colBlocks
    .map((b) => resolveCollectionIdFromMap(b, ctx.map))
    .filter((id): id is string => Boolean(id && !ctx.map.collection[id]));
  if (colIds.length > 0) await fetchTableRecords('collection', colIds, ctx).catch(() => false);
};

const stepParentReq = (
  cur: NotionBlockRecord,
  map: NotionRecordMap,
  blocks: Set<string>,
  collections: Set<string>,
): NotionBlockRecord | null => {
  if (!cur.parent_id || cur.parent_table === 'space' || cur.parent_table === 'team') return null;
  const pid = normalizeNotionId(cur.parent_id) ?? cur.parent_id;
  if (cur.parent_table === 'collection') {
    const col = map.collection[pid];
    if (!col) return (collections.add(pid), null);
    if (col.parent_table !== 'block' || !col.parent_id) return null;
    const hostId = normalizeNotionId(col.parent_id) ?? col.parent_id;
    return map.block[hostId] ?? (blocks.add(hostId), null);
  }
  if (cur.parent_table !== 'block') return null;
  const next = map.block[pid];
  if (!next) return (blocks.add(pid), null);
  return next.type === 'page' || next.type === 'collection_view_page' ? null : next;
};

const collectParentRequests = (
  roots: readonly NotionBlockRecord[],
  map: NotionRecordMap,
): { blocks: string[]; collections: string[] } => {
  const blocks = new Set<string>();
  const collections = new Set<string>();
  const visited = new Set<string>();
  for (const root of roots) {
    let cur: NotionBlockRecord | null = root;
    for (let hop = 0; hop < 20 && cur; hop += 1) {
      const curKey = normalizeNotionId(cur.id) ?? cur.id;
      if (visited.has(curKey)) break;
      visited.add(curKey);
      cur = stepParentReq(cur, map, blocks, collections);
    }
  }
  return { blocks: [...blocks], collections: [...collections] };
};

const resolvePageBlockStep = (
  id: string,
  map: NotionRecordMap,
): { resolved: string | null; next: NotionBlockRecord | null } => {
  const next = map.block[id];
  if (!next) return { resolved: null, next: null };
  return next.type === 'page' || next.type === 'collection_view_page'
    ? { resolved: id, next: null }
    : { resolved: null, next };
};

const resolveParentStep = (
  cur: NotionBlockRecord,
  map: NotionRecordMap,
): { resolved: string | null; next: NotionBlockRecord | null } => {
  if (!cur.parent_id || cur.parent_table === 'space' || cur.parent_table === 'team') {
    return { resolved: null, next: null };
  }
  const pid = normalizeNotionId(cur.parent_id) ?? cur.parent_id;
  if (cur.parent_table === 'collection') {
    const col = map.collection[pid];
    if (!col || col.parent_table !== 'block' || !col.parent_id) return { resolved: null, next: null };
    return resolvePageBlockStep(normalizeNotionId(col.parent_id) ?? col.parent_id, map);
  }
  return cur.parent_table === 'block' ? resolvePageBlockStep(pid, map) : { resolved: null, next: null };
};

const readParentFromMap = (root: NotionBlockRecord, map: NotionRecordMap): string | null => {
  const visited = new Set<string>();
  let cur: NotionBlockRecord | null = root;
  for (let hop = 0; hop < 20 && cur; hop += 1) {
    const curKey = normalizeNotionId(cur.id) ?? cur.id;
    if (visited.has(curKey)) return null;
    visited.add(curKey);
    const step = resolveParentStep(cur, map);
    if (step.resolved !== null) return step.resolved;
    cur = step.next;
  }
  return null;
};

const hydrateParentChainsBatch = async (roots: readonly NotionBlockRecord[], ctx: BatchSyncCtx): Promise<void> => {
  const attemptedBlocks = new Set<string>();
  const attemptedCols = new Set<string>();
  for (let hop = 0; hop < 20 && !ctx.signal?.aborted; hop += 1) {
    const req = collectParentRequests(roots, ctx.map);
    const cols = req.collections.filter((id) => !attemptedCols.has(id));
    const blks = req.blocks.filter((id) => !attemptedBlocks.has(id));
    if (cols.length === 0 && blks.length === 0) break;
    cols.forEach((id) => attemptedCols.add(id));
    blks.forEach((id) => attemptedBlocks.add(id));
    if (cols.length > 0) await fetchTableRecords('collection', cols, ctx).catch(() => false);
    if (blks.length > 0) await fetchTableRecords('block', blks, ctx).catch(() => false);
  }
};

const partitionCardResults = (
  ids: readonly string[],
  ctx: BatchSyncCtx,
  out: Map<string, PageFetchResult>,
): { validIds: string[]; reachableById: Map<string, NotionBlockRecord[]> } => {
  const validIds: string[] = [];
  const reachableById = new Map<string, NotionBlockRecord[]>();
  for (const id of ids) {
    const root = ctx.map.block[id];
    if (!root) {
      if (ctx.deniedBlocks.has(id)) {
        out.set(id, { ok: false, kind: 'error', error: new SessionApiError(`Page denied by Notion: ${id}`, 403) });
      } else {
        out.set(id, { ok: false, kind: 'fallback' });
      }
      continue;
    }
    const missingNested = collectMissingNestedBlockIds(id, ctx.map).filter((bid) => !ctx.deniedBlocks.has(bid));
    if (missingNested.length > 0) {
      out.set(id, { ok: false, kind: 'fallback' });
      continue;
    }
    validIds.push(id);
    reachableById.set(id, collectReachableBlocks(id, ctx.map));
  }
  return { validIds, reachableById };
};

const fetchMissingRecordsSafe = async (
  table: 'discussion' | 'comment',
  ids: readonly string[],
  ctx: BatchSyncCtx,
): Promise<Set<string>> => {
  if (ids.length === 0) return new Set();
  try {
    return await fetchTableRecords(table, ids, ctx);
  } catch {
    return new Set(ids.map((id) => normalizeNotionId(id) ?? id));
  }
};

const isCardDiscussionComplete = (
  discIds: readonly string[],
  ctx: BatchSyncCtx,
  failedDiscs: ReadonlySet<string>,
  failedComms: ReadonlySet<string>,
): boolean => {
  if (discIds.length === 0) return true;
  if (discIds.some((did) => failedDiscs.has(did))) return false;
  const mergedDeniedComms = new Set([...ctx.deniedComments, ...failedComms]);
  return areDiscussionsComplete(discIds, ctx.map, ctx.deniedDiscussions, mergedDeniedComms);
};

const hydrateBatchDiscussions = async (
  validIds: readonly string[],
  _reachableById: ReadonlyMap<string, NotionBlockRecord[]>,
  ctx: BatchSyncCtx,
): Promise<{ discIdsByCard: Map<string, string[]>; okByCard: Map<string, boolean> }> => {
  ctx.map.discussion ??= {};
  ctx.map.comment ??= {};
  const discIdsByCard = new Map<string, string[]>();
  const allMissingDiscs = new Set<string>();
  for (const id of validIds) {
    const discIds = collectRelevantDiscussionIds(collectOwnedBlocks(id, ctx.map), ctx.map, id);
    discIdsByCard.set(id, discIds);
    for (const did of discIds) {
      if (!ctx.map.discussion[did]) allMissingDiscs.add(did);
    }
  }
  const failedDiscs = await fetchMissingRecordsSafe('discussion', [...allMissingDiscs], ctx);
  const loadedDiscIds = [...new Set([...discIdsByCard.values()].flat())].filter((did) => !failedDiscs.has(did));
  const failedComms = await fetchMissingRecordsSafe('comment', collectMissingCommentIds(loadedDiscIds, ctx.map), ctx);
  const okByCard = new Map<string, boolean>();
  for (const id of validIds) {
    okByCard.set(id, isCardDiscussionComplete(discIdsByCard.get(id) ?? [], ctx, failedDiscs, failedComms));
  }
  return { discIdsByCard, okByCard };
};

export async function fetchSessionPagesBatch(
  client: SessionClient,
  origin: string,
  pageIds: readonly string[],
  opts: { workspaceId?: string; userCache: Map<string, RemoteUserRecord>; signal?: AbortSignal },
): Promise<Map<string, PageFetchResult>> {
  const out = new Map<string, PageFetchResult>();
  const uniqueIds = [...new Set(pageIds.map((id) => normalizeNotionId(id) ?? id).filter(Boolean))];
  if (uniqueIds.length === 0 || opts.signal?.aborted) return out;
  const map: NotionRecordMap = { block: {}, collection: {}, users: opts.userCache };
  const ctx: BatchSyncCtx = {
    client,
    map,
    userCache: opts.userCache,
    deniedBlocks: new Set(),
    deniedDiscussions: new Set(),
    deniedComments: new Set(),
    workspaceId: opts.workspaceId,
    signal: opts.signal,
  };
  await fetchTableRecords('block', uniqueIds, ctx, 100);
  if (opts.signal?.aborted) return out;
  await hydrateNestedBlocksForCards(uniqueIds, ctx);
  if (opts.signal?.aborted) return out;
  const { validIds, reachableById } = partitionCardResults(uniqueIds, ctx, out);
  if (validIds.length === 0) return out;
  const allReachable = [...reachableById.values()].flat();
  const validRoots = validIds.map((id) => map.block[id]).filter((b): b is NotionBlockRecord => Boolean(b));
  await hydrateCollectionsForCards(allReachable, ctx);
  await hydrateParentChainsBatch(validRoots, ctx);
  const { discIdsByCard, okByCard } = await hydrateBatchDiscussions(validIds, reachableById, ctx);
  const allDiscIds = [...new Set([...discIdsByCard.values()].flat())];
  const allUserIds = [
    ...new Set([...collectUserIdsFromBlocks(allReachable), ...collectCommentUserIds(allDiscIds, map)]),
  ];
  await resolveNotionUsers(allUserIds, opts.userCache, { client, workspaceId: opts.workspaceId, signal: opts.signal });
  for (const id of validIds) {
    const root = map.block[id];
    if (!root) continue;
    const reachable = reachableById.get(id) ?? [];
    const discIds = discIdsByCard.get(id) ?? [];
    const userIds = [...new Set([...collectUserIdsFromBlocks(reachable), ...collectCommentUserIds(discIds, map)])];
    const snapshot = assembleSessionPageSnapshot({
      id,
      root,
      map,
      origin,
      parentId: readParentFromMap(root, map),
      reachable,
      userCache: opts.userCache,
      userIds,
      commentsOk: okByCard.get(id) === true,
    });
    out.set(id, { ok: true, snapshot });
  }
  return out;
}
