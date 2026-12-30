import { z } from 'zod';
import { normalizeNotionId } from '../../storage/links.js';
import type { RemoteDatabaseRef, RemoteDatabaseViewsResult } from '../types.js';
import { buildCollectionSchema } from './blockMedia.js';
import { SessionApiError, type SessionClient } from './client.js';
import { parseCollectionViewsForIds } from './collectionViews.js';
import { mergeRecordMap } from './records.js';
import type { NotionRecordMap } from './richText.js';
import { RecordMapResponseSchema } from './schemas.js';

type RecordTable = 'collection' | 'collection_view' | 'block';

const BoardColPointerSchema = z.object({
  value: z.object({ value: z.object({ id: z.string() }).passthrough() }).passthrough(),
});

const fetchRecordBatchIsolated = async (
  client: SessionClient,
  table: RecordTable,
  batch: readonly string[],
  ctx: { map: NotionRecordMap; workspaceId?: string; signal?: AbortSignal },
): Promise<void> => {
  if (batch.length === 0 || ctx.signal?.aborted) return;
  try {
    const { data } = await client.postSchema(
      'syncRecordValuesMain',
      { requests: batch.map((id) => ({ table, id, version: -1 })) },
      RecordMapResponseSchema,
      { workspaceId: ctx.workspaceId, signal: ctx.signal },
    );
    mergeRecordMap(ctx.map, data.recordMap);
  } catch (err) {
    if (ctx.signal?.aborted) throw err;
    const isIsolatable =
      err instanceof SessionApiError && (err.status === 400 || err.status === 403 || err.status === 404);
    if (!isIsolatable) throw err;
    if (batch.length === 1) return;
    const mid = Math.ceil(batch.length / 2);
    await fetchRecordBatchIsolated(client, table, batch.slice(0, mid), ctx);
    await fetchRecordBatchIsolated(client, table, batch.slice(mid), ctx);
  }
};

const fetchRecordsInBatches = async (
  client: SessionClient,
  table: RecordTable,
  ids: readonly string[],
  ctx: { map: NotionRecordMap; workspaceId?: string; signal?: AbortSignal },
): Promise<void> => {
  const unique = [...new Set(ids.map((id) => normalizeNotionId(id) ?? id).filter(Boolean))];
  for (let start = 0; start < unique.length && !ctx.signal?.aborted; start += 100) {
    await fetchRecordBatchIsolated(client, table, unique.slice(start, start + 100), ctx);
  }
};

const collectViewRelationIds = (
  format: Record<string, unknown> | undefined,
  map: NotionRecordMap,
  out: Set<string>,
) => {
  const rawCols = format && Array.isArray(format.board_columns) ? format.board_columns : [];
  for (const col of rawCols) {
    const parsed = BoardColPointerSchema.safeParse(col);
    if (!parsed.success) continue;
    const id = normalizeNotionId(parsed.data.value.value.id) ?? parsed.data.value.value.id;
    if (id && !map.block[id]) out.add(id);
  }
};

const collectRelationColumnBlockIds = (
  viewIdsByDb: ReadonlyMap<string, readonly string[]>,
  map: NotionRecordMap,
): string[] => {
  const views = map.collection_view ?? {};
  const missing = new Set<string>();
  for (const viewIds of viewIdsByDb.values()) {
    for (const rawVid of viewIds)
      collectViewRelationIds(views[normalizeNotionId(rawVid) ?? rawVid]?.format, map, missing);
  }
  return [...missing];
};

const resolveViewIdsForRef = (ref: RemoteDatabaseRef, map: NotionRecordMap): string[] => {
  const blockId = ref.blockId ? (normalizeNotionId(ref.blockId) ?? ref.blockId) : '';
  const liveBlock = blockId ? map.block[blockId] : undefined;
  if (liveBlock && Array.isArray(liveBlock.view_ids) && liveBlock.view_ids.length > 0) {
    return liveBlock.view_ids.map((id) => normalizeNotionId(id) ?? id).filter(Boolean);
  }
  return ref.viewIds.map((id) => normalizeNotionId(id) ?? id).filter(Boolean);
};

const collectUnresolvedBlockIds = (refs: readonly RemoteDatabaseRef[], map: NotionRecordMap): string[] => {
  const viewsMap = map.collection_view ?? {};
  const ids: string[] = [];
  for (const ref of refs) {
    const hasAnyView = ref.viewIds.some((vid) => Boolean(viewsMap[normalizeNotionId(vid) ?? vid]));
    if (!hasAnyView && ref.blockId) ids.push(ref.blockId);
  }
  return ids;
};

const collectExtraViewIds = (refs: readonly RemoteDatabaseRef[], map: NotionRecordMap): string[] => {
  const viewsMap = map.collection_view ?? {};
  return refs.flatMap((ref) => resolveViewIdsForRef(ref, map)).filter((vid) => !viewsMap[vid]);
};

const resolveLiveViewIds = async (
  client: SessionClient,
  refs: readonly RemoteDatabaseRef[],
  ctx: { map: NotionRecordMap; workspaceId?: string; signal?: AbortSignal },
): Promise<Map<string, string[]>> => {
  const missingBlockIds = collectUnresolvedBlockIds(refs, ctx.map);
  if (missingBlockIds.length > 0) {
    await fetchRecordsInBatches(client, 'block', missingBlockIds, ctx);
    const extraViewIds = collectExtraViewIds(refs, ctx.map);
    if (extraViewIds.length > 0) await fetchRecordsInBatches(client, 'collection_view', extraViewIds, ctx);
  }
  const viewIdsByDb = new Map<string, string[]>();
  for (const ref of refs) viewIdsByDb.set(ref.id, resolveViewIdsForRef(ref, ctx.map));
  return viewIdsByDb;
};

export async function fetchSessionDatabaseViewsBatch(
  client: SessionClient,
  workspaceId: string | undefined,
  refs: readonly RemoteDatabaseRef[],
  signal?: AbortSignal,
): Promise<Map<string, RemoteDatabaseViewsResult>> {
  const out = new Map<string, RemoteDatabaseViewsResult>();
  if (refs.length === 0 || signal?.aborted) return out;
  const map: NotionRecordMap = { block: {}, collection: {}, collection_view: {} };
  const ctx = { map, workspaceId, signal };
  const colIds = refs.map((r) => r.id);
  const viewIds = refs.flatMap((r) => r.viewIds);
  await fetchRecordsInBatches(client, 'collection', colIds, ctx);
  await fetchRecordsInBatches(client, 'collection_view', viewIds, ctx);
  const viewIdsByDb = await resolveLiveViewIds(client, refs, ctx);
  const relBlockIds = collectRelationColumnBlockIds(viewIdsByDb, map);
  if (relBlockIds.length > 0) await fetchRecordsInBatches(client, 'block', relBlockIds, ctx);
  for (const ref of refs) {
    const col = map.collection[normalizeNotionId(ref.id) ?? ref.id];
    const schema = col?.schema ? buildCollectionSchema(col.schema) : ref.schema;
    const effectiveViewIds = viewIdsByDb.get(ref.id) ?? [];
    const views = parseCollectionViewsForIds(effectiveViewIds, map, schema);
    if (views.length > 0) out.set(ref.id, { schema, views, viewIds: effectiveViewIds });
  }
  return out;
}

const DISCUSSION_CONTAINER_TYPES = new Set([
  'toggle',
  'callout',
  'column_list',
  'column',
  'bulleted_list',
  'numbered_list',
  'to_do',
  'quote',
  'header',
  'sub_header',
  'sub_sub_header',
  'table',
  'transclusion_container',
]);

const absorbDiscussionScanBatch = (
  batch: readonly string[],
  map: NotionRecordMap,
  discussedBlockIds: Set<string>,
  childBlockIdsByBlock: Map<string, string[]>,
): void => {
  for (const id of batch) {
    const block = map.block[id];
    if (!block || block.alive === false) continue;
    if (Array.isArray(block.discussions) && block.discussions.length > 0) discussedBlockIds.add(id);
    if (!DISCUSSION_CONTAINER_TYPES.has(block.type) || !Array.isArray(block.content)) continue;
    if (block.content.length > 0) {
      childBlockIdsByBlock.set(id, block.content.map((cid) => normalizeNotionId(cid) ?? cid).filter(Boolean));
    }
  }
};

export async function scanSessionBlocksForDiscussions(
  client: SessionClient,
  workspaceId: string | undefined,
  blockIds: readonly string[],
  signal?: AbortSignal,
): Promise<{ discussedBlockIds: Set<string>; childBlockIdsByBlock: Map<string, string[]> }> {
  const discussedBlockIds = new Set<string>();
  const childBlockIdsByBlock = new Map<string, string[]>();
  const unique = [...new Set(blockIds.map((id) => normalizeNotionId(id) ?? id).filter(Boolean))];
  for (let start = 0; start < unique.length && !signal?.aborted; start += 100) {
    const batch = unique.slice(start, start + 100);
    const map: NotionRecordMap = { block: {}, collection: {} };
    try {
      const { data } = await client.postSchema(
        'syncRecordValues',
        { requests: batch.map((id) => ({ table: 'block', id, version: -1 })) },
        RecordMapResponseSchema,
        { workspaceId, signal },
      );
      mergeRecordMap(map, data.recordMap);
    } catch (err) {
      if (signal?.aborted) break;
      if (err instanceof SessionApiError && [400, 403, 404].includes(err.status)) continue;
      throw err;
    }
    absorbDiscussionScanBatch(batch, map, discussedBlockIds, childBlockIdsByBlock);
  }
  return { discussedBlockIds, childBlockIdsByBlock };
}
