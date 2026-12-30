import { z } from 'zod';
import { normalizeNotionId } from '../../storage/links.js';
import { parseRetryAfterMs, RateLimiter, waitBackoff } from '../rateLimiter.js';
import type {
  AuthVerification,
  FetchDatabaseOptions,
  NotionDriver,
  PageVersionInfo,
  RemoteAssetRef,
  RemoteDatabaseRef,
  RemoteDatabaseRow,
  RemoteDatabaseSnapshot,
  RemotePageSnapshot,
  RemoteUserRecord,
  RootScopeCandidate,
  SignedAssetDownload,
} from '../types.js';
import { type OfficialBlock, type OfficialRenderTarget, renderOfficialBlocks } from './blocks.js';
import { fetchOfficialPageComments, OfficialCommentsResponseSchema } from './comments.js';
import {
  buildOfficialSchemaAndMap,
  collectOfficialUsersFromProps,
  collectOfficialUsersFromRichText,
  extractOfficialParentId,
  INDEPENDENT_CHILD_TYPES,
  isJsonRecord,
  joinRichText,
  mapOfficialRow,
  mergeOfficialUserFields,
  pageTitleFromProps,
  parseOfficialCover,
  parseOfficialIcon,
  parseOfficialUser,
} from './properties.js';

export interface OfficialDriverOptions {
  apiToken: string;
  baseUrl?: string;
  origin?: string;
  rateLimitMs: number;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
}

const ParentSchema = z
  .object({
    type: z.string().optional(),
    page_id: z.string().optional(),
    database_id: z.string().optional(),
    block_id: z.string().optional(),
  })
  .passthrough();

const UserMeSchema = z.object({ name: z.string().optional() }).passthrough();

const SearchResultSchema = z
  .object({
    results: z
      .array(
        z
          .object({
            id: z.string(),
            object: z.string(),
            properties: z.record(z.string(), z.unknown()).optional(),
            title: z.unknown().optional(),
          })
          .passthrough(),
      )
      .optional(),
    has_more: z.boolean().optional(),
    next_cursor: z.string().nullable().optional(),
  })
  .passthrough();

const PageMetaSchema = z
  .object({
    last_edited_time: z.string().optional(),
    archived: z.boolean().optional(),
    in_trash: z.boolean().optional(),
  })
  .passthrough();

const BlockParentSchema = z.object({ parent: ParentSchema.optional() }).passthrough();

const OfficialBlockSchema = z
  .object({
    id: z.string(),
    type: z.string(),
    has_children: z.boolean().optional(),
  })
  .passthrough();

const BlockChildrenSchema = z
  .object({
    results: z.array(OfficialBlockSchema),
    has_more: z.boolean().optional(),
    next_cursor: z.string().nullable().optional(),
  })
  .passthrough();

const PageDetailSchema = z
  .object({
    id: z.string(),
    parent: ParentSchema.optional(),
    properties: z.record(z.string(), z.unknown()).optional(),
    created_time: z.string().optional(),
    last_edited_time: z.string().optional(),
    created_by: z.object({ name: z.string().optional() }).passthrough().optional(),
    last_edited_by: z.object({ name: z.string().optional() }).passthrough().optional(),
    archived: z.boolean().optional(),
    in_trash: z.boolean().optional(),
    icon: z.unknown().optional(),
    cover: z.unknown().optional(),
  })
  .passthrough();

const DatabaseMetaSchema = z
  .object({
    title: z.unknown().optional(),
    properties: z.record(z.string(), z.record(z.string(), z.unknown())),
  })
  .passthrough();

const DatabaseQuerySchema = z
  .object({
    results: z.array(
      z
        .object({
          id: z.string(),
          last_edited_time: z.string().optional(),
          properties: z.record(z.string(), z.unknown()).optional(),
        })
        .passthrough(),
    ),
    has_more: z.boolean().optional(),
    next_cursor: z.string().nullable().optional(),
  })
  .passthrough();

const collectUsersFromCells = (cells: unknown, out: Map<string, RemoteUserRecord>): void => {
  if (!Array.isArray(cells)) return;
  for (const cell of cells) collectOfficialUsersFromRichText(cell, out);
};

const collectUsersFromOfficialBlocks = (blocks: readonly OfficialBlock[], out: Map<string, RemoteUserRecord>): void => {
  for (const block of blocks) {
    const payload = block[block.type];
    if (isJsonRecord(payload)) {
      collectOfficialUsersFromRichText(payload.rich_text, out);
      collectOfficialUsersFromRichText(payload.caption, out);
      collectOfficialUsersFromRichText(payload.title, out);
      collectUsersFromCells(payload.cells, out);
    }
    if (block.children?.length) collectUsersFromOfficialBlocks(block.children, out);
  }
};

const mergeUserMapIntoCache = (
  cache: Map<string, RemoteUserRecord>,
  users: ReadonlyMap<string, RemoteUserRecord>,
): void => {
  for (const u of users.values()) {
    if (u.name || u.email || u.avatarUrl) {
      cache.set(u.id, mergeOfficialUserFields(cache.get(u.id), u));
    }
  }
};

const mergeOfficialUser = (
  raw: unknown,
  cache: Map<string, RemoteUserRecord>,
  out: Map<string, RemoteUserRecord>,
): string => {
  const parsed = parseOfficialUser(raw);
  if (!parsed) return '';
  const withCache = mergeOfficialUserFields(cache.get(parsed.id), out.get(parsed.id) ?? parsed);
  const merged = mergeOfficialUserFields(withCache, parsed);
  if (merged.name || merged.email || merged.avatarUrl) cache.set(parsed.id, merged);
  out.set(parsed.id, merged);
  return merged.name || merged.id;
};

export class OfficialApiDriver implements NotionDriver {
  readonly kind = 'official-api' as const;
  readonly origin: string;
  private readonly baseUrl: string;
  private readonly apiToken: string;
  private readonly limiter: RateLimiter;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly userCache = new Map<string, RemoteUserRecord>();

  seedUsers(users: readonly RemoteUserRecord[]): void {
    for (const u of users) {
      const id = normalizeNotionId(u.id) ?? u.id;
      if (id && (u.name || u.email || u.avatarUrl)) {
        this.userCache.set(id, mergeOfficialUserFields(this.userCache.get(id), { ...u, id }));
      }
    }
  }

  constructor(options: OfficialDriverOptions) {
    this.apiToken = options.apiToken;
    this.baseUrl = (options.baseUrl ?? 'https://api.notion.com/v1').replace(/\/+$/, '');
    this.origin = (options.origin ?? 'https://www.notion.so').replace(/\/+$/, '');
    this.limiter = new RateLimiter(options.rateLimitMs);
    this.timeoutMs = options.timeoutMs;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private async request<T>(
    method: 'GET' | 'POST',
    endpoint: string,
    schema: z.ZodType<T>,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiToken}`,
      'Notion-Version': '2022-06-28',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    };
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await this.limiter.wait(signal);
      const timeout = AbortSignal.timeout(this.timeoutMs);
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const response = await this.fetchImpl(`${this.baseUrl}${endpoint}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: combined,
      });
      if ([429, 502, 503, 504].includes(response.status) && attempt < 3) {
        const delay = parseRetryAfterMs(response.headers.get('retry-after'), 500 * 2 ** attempt);
        await response.body?.cancel().catch(() => void 0);
        await waitBackoff(delay, signal);
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => void 0);
        throw new Error(`Notion API ${method} ${endpoint} returned HTTP ${response.status}`);
      }
      const raw: unknown = await response.json();
      return schema.parse(raw);
    }
    throw new Error(`Notion API ${method} ${endpoint} exhausted retry attempts`);
  }

  async verifyAuth(signal?: AbortSignal): Promise<AuthVerification> {
    try {
      const data = await this.request('GET', '/users/me', UserMeSchema, undefined, signal);
      return { ok: true, userName: data.name };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async listRootScopes(signal?: AbortSignal): Promise<RootScopeCandidate[]> {
    const roots: RootScopeCandidate[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    while (true) {
      const body: Record<string, unknown> = { filter: { property: 'object', value: 'page' }, page_size: 100 };
      if (cursor) body.start_cursor = cursor;
      const data = await this.request('POST', '/search', SearchResultSchema, body, signal);
      for (const item of data.results ?? []) {
        roots.push({
          id: normalizeNotionId(item.id) ?? item.id,
          title: pageTitleFromProps(item.properties) || joinRichText(item.title) || item.id,
        });
      }
      if (!data.has_more) break;
      if (!data.next_cursor || seenCursors.has(data.next_cursor)) {
        throw new Error('Notion API root scope discovery pagination incomplete or cyclic');
      }
      seenCursors.add(data.next_cursor);
      cursor = data.next_cursor;
    }
    return roots;
  }

  async checkVersions(pageIds: readonly string[], signal?: AbortSignal): Promise<Map<string, PageVersionInfo>> {
    const result = new Map<string, PageVersionInfo>();
    for (const rawId of pageIds) {
      const id = normalizeNotionId(rawId) ?? rawId;
      try {
        const page = await this.request('GET', `/pages/${id}`, PageMetaSchema, undefined, signal);
        const editedAt = page.last_edited_time ?? null;
        result.set(id, {
          id,
          version: editedAt ? Date.parse(editedAt) : 0,
          lastEditedTime: editedAt,
          alive: !(page.archived === true || page.in_trash === true),
        });
      } catch {
        continue;
      }
    }
    return result;
  }

  private async listChildren(blockId: string, signal?: AbortSignal): Promise<OfficialBlock[]> {
    const all: OfficialBlock[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    while (true) {
      const suffix = cursor ? `?page_size=100&start_cursor=${encodeURIComponent(cursor)}` : '?page_size=100';
      const data = await this.request(
        'GET',
        `/blocks/${blockId}/children${suffix}`,
        BlockChildrenSchema,
        undefined,
        signal,
      );
      for (const rawBlock of data.results ?? []) {
        const block: OfficialBlock = { ...rawBlock };
        if (block.has_children && !INDEPENDENT_CHILD_TYPES.has(block.type)) {
          block.children = await this.listChildren(block.id, signal);
        }
        all.push(block);
      }
      if (!data.has_more) break;
      if (!data.next_cursor || seenCursors.has(data.next_cursor)) {
        throw new Error(`Notion API block children pagination incomplete or cyclic for ${blockId}`);
      }
      seenCursors.add(data.next_cursor);
      cursor = data.next_cursor;
    }
    return all;
  }

  private async resolveOfficialParentId(
    parent: z.infer<typeof ParentSchema> | undefined,
    signal?: AbortSignal,
  ): Promise<string | null> {
    let current = parent;
    const seen = new Set<string>();
    for (let hop = 0; hop < 15 && current; hop += 1) {
      const direct = extractOfficialParentId(current);
      if (direct) return direct;
      if (current.type !== 'block_id' || !current.block_id || seen.has(current.block_id)) return null;
      seen.add(current.block_id);
      try {
        const block = await this.request('GET', `/blocks/${current.block_id}`, BlockParentSchema, undefined, signal);
        current = block.parent;
      } catch {
        return null;
      }
    }
    return null;
  }

  async fetchPage(pageId: string, signal?: AbortSignal): Promise<RemotePageSnapshot> {
    const id = normalizeNotionId(pageId) ?? pageId;
    const page = await this.request('GET', `/pages/${id}`, PageDetailSchema, undefined, signal);
    const blocks = await this.listChildren(id, signal);
    const target: OfficialRenderTarget = {
      lines: [],
      children: [],
      links: new Set<string>(),
      assets: [],
      databases: [],
      blocks: [],
      hostPageId: id,
      origin: this.origin,
    };
    renderOfficialBlocks(blocks, target);
    const parentId = await this.resolveOfficialParentId(page.parent, signal);
    const users = new Map<string, RemoteUserRecord>();
    collectOfficialUsersFromProps(page.properties, users);
    collectUsersFromOfficialBlocks(blocks, users);
    const discussions = await fetchOfficialPageComments(
      id,
      (endpoint, sig) => this.request('GET', endpoint, OfficialCommentsResponseSchema, undefined, sig),
      this.userCache,
      users,
      signal,
    );
    const createdBy = mergeOfficialUser(page.created_by, this.userCache, users);
    const lastEditedBy = mergeOfficialUser(page.last_edited_by, this.userCache, users);
    const createdById = parseOfficialUser(page.created_by)?.id ?? null;
    const lastEditedById = parseOfficialUser(page.last_edited_by)?.id ?? null;
    mergeUserMapIntoCache(this.userCache, users);
    const editedAt = page.last_edited_time ?? null;
    return {
      id,
      parentId,
      title: pageTitleFromProps(page.properties) || id,
      markdown: target.lines.join('\n\n'),
      childPageIds: target.children,
      linkedPageIds: [...target.links],
      assets: target.assets,
      databases: target.databases,
      discussions,
      blocks: target.blocks,
      version: editedAt ? Date.parse(editedAt) : 0,
      remoteCreatedAt: page.created_time ?? null,
      remoteEditedAt: editedAt,
      createdBy,
      createdById,
      lastEditedBy,
      lastEditedById,
      users: [...users.values()],
      deleted: page.archived === true || page.in_trash === true,
      icon: parseOfficialIcon(page.icon),
      cover: parseOfficialCover(page.cover),
      origin: this.origin,
    };
  }

  async fetchDatabase(ref: RemoteDatabaseRef, options: FetchDatabaseOptions): Promise<RemoteDatabaseSnapshot> {
    const meta = await this.request('GET', `/databases/${ref.id}`, DatabaseMetaSchema, undefined, options.signal);
    const { schema, idByKey } = buildOfficialSchemaAndMap(meta.properties);
    const rows: RemoteDatabaseRow[] = [];
    const users = new Map<string, RemoteUserRecord>();
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    while (true) {
      const body: Record<string, unknown> = { page_size: 100 };
      if (cursor) body.start_cursor = cursor;
      const data = await this.request('POST', `/databases/${ref.id}/query`, DatabaseQuerySchema, body, options.signal);
      for (const row of data.results ?? []) rows.push(mapOfficialRow(row, idByKey, users, this.userCache));
      if (!data.has_more) break;
      if (!data.next_cursor || seenCursors.has(data.next_cursor)) {
        throw new Error(`Notion API database query pagination incomplete or cyclic for ${ref.id}`);
      }
      seenCursors.add(data.next_cursor);
      cursor = data.next_cursor;
    }
    mergeUserMapIntoCache(this.userCache, users);
    return {
      id: ref.id,
      pageId: ref.hostPageId ?? ref.blockId,
      title: joinRichText(meta.title) || ref.title,
      schema,
      rows,
      users: [...users.values()],
    };
  }

  async resolveAssetDownloads(assets: readonly RemoteAssetRef[]): Promise<Map<string, SignedAssetDownload>> {
    const result = new Map<string, SignedAssetDownload>();
    for (const asset of assets) result.set(asset.id, { url: asset.sourceUrl, headers: {} });
    return result;
  }
}
