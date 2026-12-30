import { normalizeNotionId } from '../../storage/links.js';
import type { WorkspaceNavMeta } from '../../storage/vaultTypes.js';
import { SessionApiError, type SessionClient } from './client.js';
import { collectReachableBlocks, mergeRecordMap, resolveCollectionIdFromMap, unwrapRecord } from './records.js';
import type { NotionBlockRecord, NotionRecordMap } from './richText.js';
import { RecordMapResponseSchema, SpaceRecordSchema, SpaceViewSchema, TeamRecordSchema } from './schemas.js';

const fetchBatchIsolated = async (
  client: SessionClient,
  table: 'collection_view' | 'collection',
  batch: readonly string[],
  ctx: { map: NotionRecordMap; workspaceId?: string; signal?: AbortSignal },
): Promise<void> => {
  if (batch.length === 0) return;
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
    await fetchBatchIsolated(client, table, batch.slice(0, mid), ctx);
    await fetchBatchIsolated(client, table, batch.slice(mid), ctx);
  }
};

const fetchMissingRecords = async (
  client: SessionClient,
  table: 'collection_view' | 'collection',
  ids: readonly string[],
  ctx: { map: NotionRecordMap; workspaceId?: string; signal?: AbortSignal },
): Promise<void> => {
  for (let start = 0; start < ids.length; start += 100) {
    await fetchBatchIsolated(client, table, ids.slice(start, start + 100), ctx);
  }
};

const isCollectionBlock = (block: NotionBlockRecord): boolean =>
  block.type === 'collection_view_page' || block.type === 'collection_view';

const collectMissingViewIds = (allBlocks: readonly NotionBlockRecord[], map: NotionRecordMap): string[] => {
  const views = map.collection_view ?? {};
  const missing = new Set<string>();
  for (const block of allBlocks.filter(isCollectionBlock)) {
    const ids = (block.view_ids ?? []).map((raw) => normalizeNotionId(raw) ?? raw);
    for (const vid of ids.filter((id) => !views[id])) missing.add(vid);
  }
  return [...missing];
};

const collectMissingColIds = (allBlocks: readonly NotionBlockRecord[], map: NotionRecordMap): string[] => {
  const missing = new Set<string>();
  for (const block of allBlocks.filter(isCollectionBlock)) {
    const colId = resolveCollectionIdFromMap(block, map);
    if (colId && !map.collection[colId]) missing.add(colId);
  }
  return [...missing];
};

export async function ensureAllCollectionsLoaded(
  root: NotionBlockRecord,
  map: NotionRecordMap,
  client: SessionClient,
  opts: { workspaceId?: string; signal?: AbortSignal } = {},
): Promise<void> {
  map.collection_view ??= {};
  const reachable = collectReachableBlocks(root.id, map);
  const allBlocks = reachable.length > 0 ? reachable : [root];
  const ctx = { map, workspaceId: opts.workspaceId, signal: opts.signal };
  await fetchMissingRecords(client, 'collection_view', collectMissingViewIds(allBlocks, map), ctx);
  await fetchMissingRecords(client, 'collection', collectMissingColIds(allBlocks, map), ctx);
}

const pushNormalizedIds = (target: Set<string>, rawList: readonly string[] | undefined): void => {
  for (const raw of rawList ?? []) {
    const id = normalizeNotionId(raw);
    if (id) target.add(id);
  }
};

const collectAlivePageIds = (rawList: readonly string[] | undefined, isBlockDead: (id: string) => boolean): string[] =>
  (rawList ?? []).filter((raw) => {
    const id = normalizeNotionId(raw);
    return id ? !isBlockDead(id) : false;
  });

const collectTeamBlockRoots = (
  blockMap: Record<string, unknown>,
  target: Set<string>,
  isBlockDead: (id: string) => boolean,
): void => {
  for (const [rawId, entry] of Object.entries(blockMap)) {
    const rec = unwrapRecord(entry);
    if (typeof rec !== 'object' || rec === null) continue;
    const parentTable = 'parent_table' in rec ? rec.parent_table : undefined;
    const blockType = 'type' in rec ? rec.type : undefined;
    if (parentTable !== 'team' || (blockType !== 'page' && blockType !== 'collection_view_page')) continue;
    const id = normalizeNotionId(rawId);
    if (id && !isBlockDead(id)) target.add(id);
  }
};

const createDeadBlockChecker = (blockMap: Record<string, unknown>): ((id: string) => boolean) => {
  const deadIds = new Set<string>();
  for (const [rawId, raw] of Object.entries(blockMap)) {
    const rec = unwrapRecord(raw);
    if (typeof rec === 'object' && rec !== null && 'alive' in rec && rec.alive === false) {
      deadIds.add(normalizeNotionId(rawId) ?? rawId);
    }
  }
  return (id: string): boolean => deadIds.has(normalizeNotionId(id) ?? id);
};

const collectSpaceViewNav = (
  spaceViews: Record<string, unknown>,
  favorites: Set<string>,
  shared: Set<string>,
  privates: Set<string>,
): void => {
  for (const entry of Object.values(spaceViews)) {
    const parsed = SpaceViewSchema.safeParse(unwrapRecord(entry));
    if (!parsed.success) continue;
    const sv = parsed.data;
    pushNormalizedIds(favorites, sv.bookmarked_pages);
    pushNormalizedIds(shared, sv.shared_pages_manual_sort);
    pushNormalizedIds(shared, sv.shared_pages);
    pushNormalizedIds(shared, sv.shared_page_ids);
    pushNormalizedIds(privates, sv.private_pages);
    pushNormalizedIds(privates, sv.private_page_ids);
  }
};

const collectContainerPages = (
  records: Record<string, unknown>,
  schema: typeof SpaceRecordSchema | typeof TeamRecordSchema,
  target: Set<string>,
  isBlockDead: (id: string) => boolean,
): void => {
  for (const entry of Object.values(records)) {
    const parsed = schema.safeParse(unwrapRecord(entry));
    if (parsed.success) pushNormalizedIds(target, collectAlivePageIds(parsed.data.pages, isBlockDead));
  }
};

export async function fetchSessionWorkspaceNav(client: SessionClient, signal?: AbortSignal): Promise<WorkspaceNavMeta> {
  const { data } = await client.postSchema('loadUserContent', {}, RecordMapResponseSchema, { signal });
  const favorites = new Set<string>();
  const shared = new Set<string>();
  const privates = new Set<string>();
  const rm = data.recordMap;
  collectSpaceViewNav(rm?.space_view ?? {}, favorites, shared, privates);
  const blockMap = rm?.block ?? {};
  const isBlockDead = createDeadBlockChecker(blockMap);
  collectContainerPages(rm?.space ?? {}, SpaceRecordSchema, shared, isBlockDead);
  collectContainerPages(rm?.team ?? {}, TeamRecordSchema, shared, isBlockDead);
  collectTeamBlockRoots(blockMap, shared, isBlockDead);
  for (const id of privates) shared.delete(id);
  return { favoriteIds: [...favorites], sharedRootIds: [...shared], privateRootIds: [...privates] };
}
