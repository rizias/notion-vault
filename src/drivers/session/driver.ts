import { normalizeNotionId } from '../../storage/links.js';
import type { DatabaseSchemaColumn, DatabaseViewConfig, WorkspaceNavMeta } from '../../storage/vaultTypes.js';
import type {
  AuthVerification,
  FetchDatabaseOptions,
  NotionDriver,
  PageVersionInfo,
  RemoteAssetRef,
  RemoteDatabaseRef,
  RemoteDatabaseSnapshot,
  RemotePageSnapshot,
  RemoteUserRecord,
  RootScopeCandidate,
  SignedAssetDownload,
} from '../types.js';
import { resolveSessionAssetDownloads } from './assetUrls.js';
import type { NotionBlockRecord, NotionRecordMap } from './blocks.js';
import { SessionApiError, SessionClient, type SessionClientOptions } from './client.js';
import { extractPageDiscussions, hydratePageDiscussionsAndComments } from './comments.js';
import { fetchSessionDatabase, fetchSessionDatabaseViewsOnly } from './database.js';
import { fetchSessionDatabaseViewsBatch, scanSessionBlocksForDiscussions } from './databaseViewsBatch.js';
import { fetchSessionPageHistory } from './history.js';
import { resolveEnclosingPageId } from './parentChain.js';
import {
  absorbDeniedBlockIds,
  collectMissingNestedBlockIds,
  collectReachableBlocks,
  mergeRecordMap,
  toIsoTime,
  unwrapRecord,
} from './records.js';
import { buildPageSnapshot, collectRootsFromUserContent, type SessionRecordMapPayload } from './rootDiscovery.js';
import { NotionUserSchema, PageChunkResponseSchema, RecordMapResponseSchema } from './schemas.js';
import {
  absorbRecordMapUsers,
  collectUserIdsFromBlocks,
  collectUsersSubset,
  lookupCachedUserName,
  mergeUserIntoCache,
  resolveNotionUsers,
} from './users.js';
import { ensureAllCollectionsLoaded, fetchSessionWorkspaceNav } from './workspaceNav.js';

const toPageVersionInfo = (id: string, block: NotionBlockRecord): PageVersionInfo => ({
  id,
  version: typeof block.version === 'number' ? block.version : 0,
  lastEditedTime: toIsoTime(block.last_edited_time),
  alive: block.alive !== false,
  hasDiscussions: Array.isArray(block.discussions) && block.discussions.length > 0,
});

const parseAuthUser = (recordMap: SessionRecordMapPayload | undefined) => {
  const firstUser = Object.values(recordMap?.notion_user ?? {})[0];
  const parsed = NotionUserSchema.safeParse(unwrapRecord(firstUser));
  const userVal = parsed.success ? parsed.data : undefined;
  const spaceId = Object.keys(recordMap?.space ?? {})[0];
  return { userVal, spaceId };
};

export class SessionDriver implements NotionDriver {
  readonly kind = 'session' as const;
  readonly origin: string;
  private readonly client: SessionClient;
  private workspaceId?: string;
  private cachedFileToken: string | null = null;
  private readonly userCache = new Map<string, RemoteUserRecord>();

  seedUsers(users: readonly RemoteUserRecord[]): void {
    for (const user of users) mergeUserIntoCache(this.userCache, user);
  }

  fetchWorkspaceNav = (signal?: AbortSignal): Promise<WorkspaceNavMeta> =>
    fetchSessionWorkspaceNav(this.client, signal);

  constructor(options: SessionClientOptions) {
    this.origin = options.origin.replace(/\/+$/, '');
    this.client = new SessionClient(options);
  }

  async verifyAuth(signal?: AbortSignal): Promise<AuthVerification> {
    try {
      const { data } = await this.client.postSchema('loadUserContent', {}, RecordMapResponseSchema, { signal });
      const { userVal, spaceId } = parseAuthUser(data.recordMap);
      if (!userVal && !spaceId) {
        return { ok: false, error: 'Notion returned an empty session response (not authenticated).' };
      }
      if (spaceId) this.workspaceId = normalizeNotionId(spaceId) ?? spaceId;
      return { ok: true, userName: userVal?.name ?? userVal?.email, workspaceId: this.workspaceId };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async listRootScopes(signal?: AbortSignal): Promise<RootScopeCandidate[]> {
    const { data } = await this.client.postSchema('loadUserContent', {}, RecordMapResponseSchema, { signal });
    return collectRootsFromUserContent(data.recordMap);
  }

  async checkVersions(pageIds: readonly string[], signal?: AbortSignal): Promise<Map<string, PageVersionInfo>> {
    const result = new Map<string, PageVersionInfo>();
    const normalized = pageIds.map((id) => normalizeNotionId(id) ?? id);
    for (let start = 0; start < normalized.length; start += 100) {
      const batch = normalized.slice(start, start + 100);
      const { data } = await this.client.postSchema(
        'syncRecordValues',
        { requests: batch.map((id) => ({ table: 'block', id, version: -1 })) },
        RecordMapResponseSchema,
        { workspaceId: this.workspaceId, signal },
      );
      const map: NotionRecordMap = { block: {}, collection: {} };
      mergeRecordMap(map, data.recordMap);
      batch.forEach((id) => {
        if (map.block[id]) result.set(id, toPageVersionInfo(id, map.block[id]));
      });
    }
    return result;
  }

  private async fetchBlockBatches(
    list: readonly string[],
    map: NotionRecordMap,
    workspaceId: string | undefined,
    signal?: AbortSignal,
    deniedIds?: Set<string>,
  ): Promise<void> {
    for (let start = 0; start < list.length && !signal?.aborted; start += 500) {
      const batch = list.slice(start, start + 500);
      const { data } = await this.client.postSchema(
        'syncRecordValuesMain',
        { requests: batch.map((id) => ({ table: 'block', id, version: -1 })) },
        RecordMapResponseSchema,
        { workspaceId, signal },
      );
      mergeRecordMap(map, data.recordMap);
      if (deniedIds) absorbDeniedBlockIds(data.recordMap, deniedIds);
      absorbRecordMapUsers(data.recordMap, this.userCache);
    }
  }

  private async fillMissingBlocks(
    rootId: string,
    map: NotionRecordMap,
    workspaceId: string | undefined,
    signal?: AbortSignal,
  ): Promise<void> {
    const attempted = new Set<string>();
    const deniedIds = new Set<string>();
    for (let pass = 0; pass < 200 && !signal?.aborted; pass += 1) {
      const list = collectMissingNestedBlockIds(rootId, map).filter((id) => !attempted.has(id));
      if (list.length === 0) break;
      list.forEach((id) => attempted.add(id));
      await this.fetchBlockBatches(list, map, workspaceId, signal, deniedIds);
    }
    if (signal?.aborted) return;
    const remaining = collectMissingNestedBlockIds(rootId, map).filter((id) => !deniedIds.has(id));
    if (remaining.length > 0) {
      throw new Error(`Session block hydration incomplete for ${rootId} (${remaining.length} unresolved blocks)`);
    }
  }

  private async loadAllPageChunks(id: string, map: NotionRecordMap, signal?: AbortSignal): Promise<void> {
    let cursor: { stack: unknown[] } = { stack: [] };
    const seenCursors = new Set<string>();
    let pageSpaceId = this.workspaceId;
    for (let chunk = 0; chunk < 200; chunk += 1) {
      const { data } = await this.client.postSchema(
        'loadPageChunk',
        { pageId: id, limit: 100, chunkNumber: chunk, cursor, verticalColumns: false },
        PageChunkResponseSchema,
        { workspaceId: pageSpaceId, signal },
      );
      mergeRecordMap(map, data.recordMap);
      absorbRecordMapUsers(data.recordMap, this.userCache);
      const loadedSpace = map.block[id]?.space_id;
      if (loadedSpace) pageSpaceId = normalizeNotionId(loadedSpace) ?? loadedSpace;
      cursor = data.cursor?.stack ? { stack: data.cursor.stack } : { stack: [] };
      if (!Array.isArray(cursor.stack) || cursor.stack.length === 0) return;
      const key = JSON.stringify(cursor);
      if (seenCursors.has(key)) throw new Error(`Session loadPageChunk returned cyclic cursor for ${id}`);
      seenCursors.add(key);
    }
    if (cursor.stack.length > 0) {
      throw new Error(`Session loadPageChunk pagination incomplete for ${id}`);
    }
  }

  async fetchPage(pageId: string, signal?: AbortSignal): Promise<RemotePageSnapshot> {
    const id = normalizeNotionId(pageId) ?? pageId;
    const map: NotionRecordMap = { block: {}, collection: {}, users: this.userCache };
    await this.loadAllPageChunks(id, map, signal);
    const chunkRootSpace = map.block[id]?.space_id;
    const initialSpaceId = chunkRootSpace ? (normalizeNotionId(chunkRootSpace) ?? chunkRootSpace) : this.workspaceId;
    await this.fillMissingBlocks(id, map, initialSpaceId, signal);
    const root = map.block[id];
    if (!root) throw new SessionApiError(`Page not returned by Notion: ${id}`, 404);
    const pageSpaceId = root.space_id ? (normalizeNotionId(root.space_id) ?? root.space_id) : initialSpaceId;
    if (pageSpaceId && !this.workspaceId) this.workspaceId = pageSpaceId;
    const lookupOpts = { workspaceId: pageSpaceId, signal };
    await ensureAllCollectionsLoaded(root, map, this.client, lookupOpts);
    const parentId = await resolveEnclosingPageId(root, { map, client: this.client, ...lookupOpts });
    const reachable = collectReachableBlocks(id, map);
    const commentHydration = await hydratePageDiscussionsAndComments(reachable, map, this.client, this.userCache, {
      ...lookupOpts,
    });
    const userIds = [...new Set([...collectUserIdsFromBlocks(reachable), ...commentHydration.userIds])];
    await resolveNotionUsers(userIds, this.userCache, { client: this.client, ...lookupOpts });
    const discussions = commentHydration.ok ? extractPageDiscussions(id, reachable, map, this.origin) : undefined;
    const createdBy = lookupCachedUserName(root.created_by_id, this.userCache);
    const lastEditedBy = lookupCachedUserName(root.last_edited_by_id, this.userCache);
    const createdById = root.created_by_id ? (normalizeNotionId(root.created_by_id) ?? root.created_by_id) : null;
    const lastEditedById = root.last_edited_by_id
      ? (normalizeNotionId(root.last_edited_by_id) ?? root.last_edited_by_id)
      : null;
    const snap = buildPageSnapshot(root, map, this.origin, { id, parentId, createdBy, lastEditedBy });
    return {
      ...snap,
      discussions,
      createdById,
      lastEditedById,
      users: collectUsersSubset(userIds, this.userCache),
    };
  }

  fetchDatabase = (ref: RemoteDatabaseRef, options: FetchDatabaseOptions): Promise<RemoteDatabaseSnapshot> =>
    fetchSessionDatabase(this.client, this.workspaceId, ref, options, this.userCache);

  fetchDatabaseViewsOnly = (
    ref: RemoteDatabaseRef,
    signal?: AbortSignal,
  ): Promise<{ schema: Record<string, DatabaseSchemaColumn>; views: DatabaseViewConfig[] } | null> =>
    fetchSessionDatabaseViewsOnly(this.client, this.workspaceId, ref, signal);

  fetchDatabaseViewsBatch = (refs: readonly RemoteDatabaseRef[], signal?: AbortSignal) =>
    fetchSessionDatabaseViewsBatch(this.client, this.workspaceId, refs, signal);

  scanBlocksForDiscussions = (blockIds: readonly string[], signal?: AbortSignal) =>
    scanSessionBlocksForDiscussions(this.client, this.workspaceId, blockIds, signal);

  fetchPageHistory = (pageId: string, limit = 25, signal?: AbortSignal) =>
    fetchSessionPageHistory(this.client, pageId, {
      workspaceId: this.workspaceId,
      userCache: this.userCache,
      limit,
      signal,
    });

  private async ensureFileToken(fromSign: string | null, signal?: AbortSignal): Promise<string | null> {
    if (fromSign) return (this.cachedFileToken = fromSign);
    if (this.cachedFileToken) return this.cachedFileToken;
    const refreshed = await this.client.fetchFileToken(signal).catch(() => null);
    if (refreshed) this.cachedFileToken = refreshed;
    return this.cachedFileToken;
  }

  resolveAssetDownloads = (
    assets: readonly RemoteAssetRef[],
    signal?: AbortSignal,
  ): Promise<Map<string, SignedAssetDownload>> => {
    const getToken = (fromSign: string | null) => this.ensureFileToken(fromSign, signal);
    return resolveSessionAssetDownloads(this.client, assets, getToken, {
      workspaceId: this.workspaceId,
      signal,
      origin: this.origin,
    });
  };
}
