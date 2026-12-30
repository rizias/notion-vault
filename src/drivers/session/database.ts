import { z } from 'zod';
import { normalizeNotionId } from '../../storage/links.js';
import type { DatabaseSchemaColumn, DatabaseViewConfig } from '../../storage/vaultTypes.js';
import type {
  FetchDatabaseOptions,
  RemoteDatabaseRef,
  RemoteDatabaseRow,
  RemoteDatabaseSnapshot,
  RemoteUserRecord,
} from '../types.js';
import { buildCollectionSchema } from './blockMedia.js';
import { extractPlainText, type NotionBlockRecord, type NotionRecordMap } from './blocks.js';
import type { SessionClient } from './client.js';
import { parseCollectionViewsForIds } from './collectionViews.js';
import { absorbDeniedBlockIds, mergeRecordMap, toIsoTime } from './records.js';
import { QueryCollectionResponseSchema, RecordMapResponseSchema } from './schemas.js';
import { extractLinkedPageId } from './richText.js';
import {
  absorbRecordMapUsers,
  collectUserIdsFromBlocks,
  collectUsersSubset,
  lookupCachedUserName,
  resolveNotionUsers,
} from './users.js';

const pushArrayMarks = (part: unknown, out: unknown[][]): void => {
  if (!Array.isArray(part) || !Array.isArray(part[1])) return;
  for (const mark of part[1]) {
    if (Array.isArray(mark)) out.push(mark);
  }
};

const iterMarks = (raw: unknown[]): unknown[][] => {
  const out: unknown[][] = [];
  for (const part of raw) pushArrayMarks(part, out);
  return out;
};

const readStartDate = (mark: unknown[]): string | null => {
  if (mark[0] !== 'd' || !mark[1] || typeof mark[1] !== 'object' || !('start_date' in mark[1])) return null;
  return typeof mark[1].start_date === 'string' ? mark[1].start_date : null;
};

const extractDateMark = (raw: unknown[]): string | null => {
  for (const mark of iterMarks(raw)) {
    const start = readStartDate(mark);
    if (start !== null) return start;
  }
  return null;
};

const extractInlinePageId = (mark: unknown[]): string | null => {
  if (mark[0] === 'p' && typeof mark[1] === 'string') return normalizeNotionId(mark[1]) ?? mark[1];
  if (mark[0] === '‣' && Array.isArray(mark[1]) && mark[1][0] === 'p' && typeof mark[1][1] === 'string') {
    return normalizeNotionId(mark[1][1]) ?? mark[1][1];
  }
  return null;
};

const extractRelationMark = (raw: unknown[], map: NotionRecordMap): string | null => {
  const names: string[] = [];
  for (const mark of iterMarks(raw)) {
    const targetId = extractInlinePageId(mark);
    if (targetId) names.push(extractPlainText(map.block[targetId]?.properties?.title) || targetId);
  }
  return names.length > 0 ? names.join(', ') : null;
};

const extractPersonId = (mark: unknown[]): string | null => {
  if (mark[0] === 'u' && typeof mark[1] === 'string') return mark[1];
  if (mark[0] === '‣' && Array.isArray(mark[1]) && mark[1][0] === 'u' && typeof mark[1][1] === 'string') {
    return mark[1][1];
  }
  return null;
};

const extractPersonMark = (
  raw: unknown[],
  users?: ReadonlyMap<string, { id: string; name: string }>,
): string | null => {
  const names: string[] = [];
  const seen = new Set<string>();
  for (const mark of iterMarks(raw)) {
    const uid = extractPersonId(mark);
    if (!uid) continue;
    const norm = normalizeNotionId(uid) ?? uid;
    if (seen.has(norm)) continue;
    seen.add(norm);
    names.push(lookupCachedUserName(norm, users) || norm);
  }
  return names.length > 0 ? names.join(', ') : null;
};

const formatRichPart = (text: string, marks: unknown[], map: NotionRecordMap): string => {
  const arrMarks = marks.filter((m): m is unknown[] => Array.isArray(m));
  const uid = arrMarks.map(extractPersonId).find((id) => id !== null);
  if (uid) {
    const name = lookupCachedUserName(uid, map.users);
    return name ? `@${name}` : `@${normalizeNotionId(uid) ?? uid}`;
  }
  const pageId = arrMarks.map(extractInlinePageId).find((id) => id !== null);
  if (pageId) {
    const title = extractPlainText(map.block[pageId]?.properties?.title) || pageId;
    return `[${title}](notion-page:${pageId})`;
  }
  const linkMark = arrMarks.find((m) => m[0] === 'a' && typeof m[1] === 'string');
  if (linkMark && typeof linkMark[1] === 'string') {
    const linkedPage = extractLinkedPageId(linkMark[1], 'https://www.notion.so');
    return linkedPage ? `[${text}](notion-page:${linkedPage})` : `[${text}](${linkMark[1]})`;
  }
  return text;
};

const formatRichMentionsPlain = (raw: unknown[], map: NotionRecordMap): string => {
  const out: string[] = [];
  for (const part of raw) {
    if (!Array.isArray(part) || typeof part[0] !== 'string') continue;
    out.push(formatRichPart(part[0], Array.isArray(part[1]) ? part[1] : [], map));
  }
  return out.join('').trim();
};

const formatPropertyValue = (raw: unknown, type: string | undefined, map: NotionRecordMap): string => {
  if (!Array.isArray(raw)) return '';
  if (type === 'date') return extractDateMark(raw) ?? extractPlainText(raw);
  if (type === 'relation') return extractRelationMark(raw, map) ?? extractPlainText(raw);
  if (type === 'person') return extractPersonMark(raw, map.users) ?? extractPlainText(raw).replaceAll('‣', '').trim();
  return formatRichMentionsPlain(raw, map);
};

const RECORD_SYNC_BATCH_SIZE = 500;

const isCompleteRowBlock = (block: NotionBlockRecord | undefined): block is NotionBlockRecord =>
  block !== undefined &&
  block.version !== undefined &&
  (block.parent_id !== undefined || block.created_time !== undefined);

const hydrateMissingRowBlocks = async (
  client: SessionClient,
  ids: readonly string[],
  map: NotionRecordMap,
  userCache: Map<string, RemoteUserRecord>,
  opts: {
    workspaceId?: string;
    signal?: AbortSignal;
    deniedIds?: Set<string>;
    requireComplete?: boolean;
    onProgress?: (detail: string) => void;
  },
): Promise<void> => {
  const missing = ids
    .map((id) => normalizeNotionId(id) ?? id)
    .filter((id) => !map.block[id] || (opts.requireComplete === true && !isCompleteRowBlock(map.block[id])));
  for (let start = 0; start < missing.length; start += RECORD_SYNC_BATCH_SIZE) {
    const batch = missing.slice(start, start + RECORD_SYNC_BATCH_SIZE);
    const { data } = await client.postSchema(
      'syncRecordValuesMain',
      { requests: batch.map((id) => ({ table: 'block', id, version: -1 })) },
      RecordMapResponseSchema,
      { workspaceId: opts.workspaceId, signal: opts.signal },
    );
    mergeRecordMap(map, data.recordMap);
    if (opts.deniedIds) absorbDeniedBlockIds(data.recordMap, opts.deniedIds);
    absorbRecordMapUsers(data.recordMap, userCache);
    opts.onProgress?.(`${Math.min(start + batch.length, missing.length)}/${missing.length}`);
  }
};

const extractPersonIdsList = (raw: unknown): string[] => {
  if (!Array.isArray(raw)) return [];
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const mark of iterMarks(raw)) {
    const uid = extractPersonId(mark);
    if (!uid) continue;
    const norm = normalizeNotionId(uid) ?? uid;
    if (seen.has(norm)) continue;
    seen.add(norm);
    ids.push(norm);
  }
  return ids;
};

const readRowPropertiesAndPeople = (
  blockProps: Record<string, unknown> | undefined,
  ref: RemoteDatabaseRef,
  map: NotionRecordMap,
) => {
  const properties: Record<string, string> = {};
  const personIds: Record<string, string[]> = {};
  for (const [key, val] of Object.entries(blockProps ?? {})) {
    const colType = ref.schema[key]?.type;
    properties[key] = formatPropertyValue(val, colType, map);
    if (colType !== 'person' && colType !== 'people') continue;
    const list = extractPersonIdsList(val);
    if (list.length > 0) personIds[key] = list;
  }
  return { properties, personIds };
};

const hasCardImageMedia = (block: NotionBlockRecord): boolean => {
  const cover = block.format?.page_cover;
  if (typeof cover === 'string' && cover.trim() !== '') return true;
  const icon = block.format?.page_icon;
  return typeof icon === 'string' && /^(?:https?:\/\/|\/|attachment:)/i.test(icon.trim());
};

const hasSessionRowBodyContent = (block: NotionBlockRecord): boolean =>
  (Array.isArray(block.content) && block.content.length > 0) ||
  block.type === 'collection_view_page' ||
  Boolean(block.collection_id) ||
  Boolean(block.format?.collection_pointer) ||
  (Array.isArray(block.view_ids) && block.view_ids.length > 0) ||
  hasCardImageMedia(block);

const collectDiscussedRowIds = (map: NotionRecordMap): Set<string> => {
  const out = new Set<string>();
  for (const disc of Object.values(map.discussion ?? {})) {
    if (disc.alive === false || !disc.parent_id) continue;
    out.add(normalizeNotionId(disc.parent_id) ?? disc.parent_id);
  }
  return out;
};

const mapSessionRows = (ids: readonly string[], map: NotionRecordMap, ref: RemoteDatabaseRef): RemoteDatabaseRow[] => {
  const rows: RemoteDatabaseRow[] = [];
  const discussedRowIds = collectDiscussedRowIds(map);
  for (const rawId of ids) {
    const rowId = normalizeNotionId(rawId) ?? rawId;
    const block = map.block[rowId];
    if (!block || block.alive === false) continue;
    const { properties, personIds } = readRowPropertiesAndPeople(block.properties, ref, map);
    const complete = isCompleteRowBlock(block);
    const hasDiscussions =
      (Array.isArray(block.discussions) && block.discussions.length > 0) || discussedRowIds.has(rowId);
    const hasBodyContent = hasSessionRowBodyContent(block);
    rows.push({
      id: rowId,
      pageId: rowId,
      title: properties.title || rowId,
      properties,
      ...(Object.keys(personIds).length > 0 ? { personIds } : {}),
      remoteEditedAt: toIsoTime(block.last_edited_time),
      ...(complete ? { hasDiscussions, hasBodyContent } : hasDiscussions ? { hasDiscussions: true } : {}),
    });
  }
  return rows;
};

const QUERY_RESULTS_LIMIT = 10_000;
const MAX_QUERY_PASSES = 8;

const queryCollectionResults = async (
  client: SessionClient,
  workspaceId: string | undefined,
  ref: RemoteDatabaseRef,
  params: { viewId: string; filters: unknown[]; limit: number; signal?: AbortSignal },
) => {
  const { data } = await client.postSchema(
    'queryCollection',
    {
      collection: { id: ref.id, spaceId: workspaceId },
      collectionView: { id: params.viewId, spaceId: workspaceId },
      source: { type: 'collection', id: ref.id },
      loader: {
        type: 'reducer',
        reducers: {
          collection_group_results: { type: 'results', limit: params.limit, loadContentCover: false },
        },
        filter: { operator: 'and', filters: params.filters },
        sort: [],
        searchQuery: '',
        userTimeZone: 'UTC',
      },
    },
    QueryCollectionResponseSchema,
    { workspaceId, signal: params.signal },
  );
  return data;
};

const isQueryResultComplete = (count: number, limit: number, hasMore: boolean, total?: number): boolean =>
  count < limit && !hasMore && (total === undefined || count >= total);

const fetchCompleteRowIds = async (
  client: SessionClient,
  workspaceId: string | undefined,
  ref: RemoteDatabaseRef,
  params: { viewId: string; filters: unknown[]; signal?: AbortSignal },
  map: NotionRecordMap,
  userCache: Map<string, RemoteUserRecord>,
): Promise<string[]> => {
  let limit = QUERY_RESULTS_LIMIT;
  let lastCount = -1;
  let minRequiredTotal = 0;
  for (let pass = 0; pass < MAX_QUERY_PASSES; pass += 1) {
    const data = await queryCollectionResults(client, workspaceId, ref, { ...params, limit });
    mergeRecordMap(map, data.recordMap);
    absorbRecordMapUsers(data.recordMap, userCache);
    const groupResults = data.result?.reducerResults?.collection_group_results;
    if (!groupResults || !Array.isArray(groupResults.blockIds)) {
      throw new Error(`Session database query returned incomplete results for ${ref.id}`);
    }
    const ids = groupResults.blockIds;
    const total = typeof groupResults.total === 'number' ? groupResults.total : undefined;
    const hasMore = groupResults.hasMore === true;
    if (total !== undefined && total > minRequiredTotal) minRequiredTotal = total;
    if (hasMore && ids.length + 1 > minRequiredTotal) minRequiredTotal = ids.length + 1;
    const effectiveTotal = minRequiredTotal > 0 ? minRequiredTotal : total;
    if (isQueryResultComplete(ids.length, limit, hasMore, effectiveTotal)) return ids;
    if (ids.length === lastCount) {
      throw new Error(`Session database query stalled at ${ids.length} rows for ${ref.id}`);
    }
    lastCount = ids.length;
    limit = Math.max(limit * 2, effectiveTotal !== undefined ? effectiveTotal + 1 : 0);
  }
  throw new Error(`Session database query incomplete after ${MAX_QUERY_PASSES} passes for ${ref.id}`);
};

const BoardColPointerSchema = z.object({
  value: z.object({ value: z.object({ id: z.string() }).passthrough() }).passthrough(),
});

const collectMissingRelationColumnIds = (viewIds: readonly string[], map: NotionRecordMap): string[] => {
  const views = map.collection_view ?? {};
  const missing = new Set<string>();
  for (const rawVid of viewIds) {
    const format = views[normalizeNotionId(rawVid) ?? rawVid]?.format;
    const rawCols = format && Array.isArray(format.board_columns) ? format.board_columns : [];
    for (const col of rawCols) {
      const parsed = BoardColPointerSchema.safeParse(col);
      if (!parsed.success) continue;
      const id = normalizeNotionId(parsed.data.value.value.id) ?? parsed.data.value.value.id;
      if (id && !map.block[id]) missing.add(id);
    }
  }
  return [...missing];
};

const backfillMissingViews = async (
  client: SessionClient,
  workspaceId: string | undefined,
  ref: RemoteDatabaseRef,
  map: NotionRecordMap,
  signal?: AbortSignal,
) => {
  if (ref.viewIds.length === 0 || (ref.views && ref.views.length > 0)) {
    return { schema: ref.schema, views: ref.views };
  }
  const requests = [
    { table: 'collection', id: ref.id, version: -1 },
    ...ref.viewIds.map((id) => ({ table: 'collection_view', id, version: -1 })),
  ];
  try {
    const { data } = await client.postSchema('syncRecordValuesMain', { requests }, RecordMapResponseSchema, {
      workspaceId,
      signal,
    });
    mergeRecordMap(map, data.recordMap);
  } catch {
    return { schema: ref.schema, views: ref.views };
  }
  const relIds = collectMissingRelationColumnIds(ref.viewIds, map);
  if (relIds.length > 0) {
    try {
      await hydrateMissingRowBlocks(client, relIds, map, new Map(), { workspaceId, signal });
    } catch {
      void 0;
    }
  }
  const col = map.collection[normalizeNotionId(ref.id) ?? ref.id];
  const schema = col?.schema ? buildCollectionSchema(col.schema) : ref.schema;
  const views = parseCollectionViewsForIds(ref.viewIds, map, schema);
  return { schema, views: views.length > 0 ? views : ref.views };
};

export async function fetchSessionDatabaseViewsOnly(
  client: SessionClient,
  workspaceId: string | undefined,
  ref: RemoteDatabaseRef,
  signal?: AbortSignal,
): Promise<{ schema: Record<string, DatabaseSchemaColumn>; views: DatabaseViewConfig[] } | null> {
  if (ref.viewIds.length === 0) return null;
  const map: NotionRecordMap = { block: {}, collection: {} };
  const result = await backfillMissingViews(client, workspaceId, { ...ref, views: undefined }, map, signal);
  if (!result.views || result.views.length === 0) return null;
  return { schema: result.schema, views: result.views };
}

const collectMissingBlockRefsFromValue = (val: unknown, map: NotionRecordMap, missing: Set<string>): void => {
  if (!Array.isArray(val)) return;
  for (const mark of iterMarks(val)) {
    const targetId = extractInlinePageId(mark);
    if (targetId && !map.block[targetId]) missing.add(targetId);
  }
};

const collectMissingReferencedPageIds = (
  rowBlocks: readonly NonNullable<NotionRecordMap['block'][string]>[],
  map: NotionRecordMap,
): string[] => {
  const missing = new Set<string>();
  for (const block of rowBlocks) {
    for (const val of Object.values(block.properties ?? {})) collectMissingBlockRefsFromValue(val, map, missing);
  }
  return [...missing];
};

export async function fetchSessionDatabase(
  client: SessionClient,
  workspaceId: string | undefined,
  ref: RemoteDatabaseRef,
  options: FetchDatabaseOptions,
  userCache = new Map<string, RemoteUserRecord>(),
): Promise<RemoteDatabaseSnapshot> {
  const viewId = ref.viewIds[0];
  const hostId = ref.hostPageId ?? ref.blockId;
  if (!viewId) throw new Error(`Session database query unavailable (missing viewId) for ${ref.id}`);
  const filters: unknown[] = [];
  const map: NotionRecordMap = { block: {}, collection: {}, users: userCache };
  const ids = await fetchCompleteRowIds(
    client,
    workspaceId,
    ref,
    { viewId, filters, signal: options.signal },
    map,
    userCache,
  );
  const deniedIds = new Set<string>();
  const dbLabel = ref.title || ref.id;
  await hydrateMissingRowBlocks(client, ids, map, userCache, {
    workspaceId,
    signal: options.signal,
    deniedIds,
    requireComplete: true,
    onProgress: options.onProgress ? (p) => options.onProgress?.(`${dbLabel}: ${p}`) : undefined,
  });
  const missingCount = ids.filter((rawId) => {
    const id = normalizeNotionId(rawId) ?? rawId;
    return !map.block[id] && !deniedIds.has(id);
  }).length;
  if (missingCount > 0) {
    throw new Error(`Session database row hydration incomplete for ${ref.id} (${missingCount} missing rows)`);
  }
  const { schema, views } = await backfillMissingViews(client, workspaceId, ref, map, options.signal);
  const effectiveRef: RemoteDatabaseRef = { ...ref, schema, ...(views ? { views } : {}) };
  const rowBlocks = ids
    .map((rawId) => map.block[normalizeNotionId(rawId) ?? rawId])
    .filter((b): b is NonNullable<typeof b> => Boolean(b && b.alive !== false));
  const missingRefs = collectMissingReferencedPageIds(rowBlocks, map);
  if (missingRefs.length > 0) {
    await hydrateMissingRowBlocks(client, missingRefs, map, userCache, {
      workspaceId,
      signal: options.signal,
      onProgress: options.onProgress ? (p) => options.onProgress?.(`${dbLabel} (relations): ${p}`) : undefined,
    }).catch(() => void 0);
  }
  const userIds = collectUserIdsFromBlocks(rowBlocks);
  await resolveNotionUsers(userIds, userCache, { client, workspaceId, signal: options.signal });
  return {
    id: ref.id,
    pageId: hostId,
    title: ref.title,
    schema,
    ...(views ? { views } : {}),
    rows: mapSessionRows(ids, map, effectiveRef),
    users: collectUsersSubset(userIds, userCache),
  };
}
