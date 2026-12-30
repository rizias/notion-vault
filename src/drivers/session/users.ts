import { normalizeNotionId } from '../../storage/links.js';
import type { RemoteUserRecord } from '../types.js';
import type { SessionClient } from './client.js';
import { unwrapRecord } from './records.js';
import type { NotionBlockRecord } from './richText.js';
import { NotionUserSchema, RecordValuesResponseSchema } from './schemas.js';

const formatUserName = (user: { name?: string; given_name?: string; family_name?: string; email?: string }): string => {
  if (typeof user.name === 'string' && user.name.trim() !== '') return user.name.trim();
  const full = `${user.given_name ?? ''} ${user.family_name ?? ''}`.trim();
  if (full !== '') return full;
  return typeof user.email === 'string' ? user.email.trim() : '';
};

export const parseNotionUserRecord = (rawId: string, raw: unknown): RemoteUserRecord | null => {
  const parsed = NotionUserSchema.safeParse(unwrapRecord(raw));
  if (!parsed.success) return null;
  const user = parsed.data;
  const id = normalizeNotionId(user.id ?? rawId) ?? user.id ?? rawId;
  if (!id) return null;
  return {
    id,
    name: formatUserName(user),
    email: typeof user.email === 'string' && user.email.trim() !== '' ? user.email.trim() : null,
    avatarUrl:
      typeof user.profile_photo === 'string' && user.profile_photo.trim() !== '' ? user.profile_photo.trim() : null,
  };
};

export const mergeUserIntoCache = (cache: Map<string, RemoteUserRecord>, incoming: RemoteUserRecord): void => {
  const normId = normalizeNotionId(incoming.id) ?? incoming.id;
  const prev = cache.get(normId);
  cache.set(normId, {
    id: normId,
    name: incoming.name.trim() !== '' ? incoming.name.trim() : (prev?.name ?? ''),
    email: incoming.email ?? prev?.email ?? null,
    avatarUrl: incoming.avatarUrl ?? prev?.avatarUrl ?? null,
  });
};

export const absorbRecordMapUsers = (
  recordMap: { notion_user?: Record<string, unknown> } | undefined,
  cache: Map<string, RemoteUserRecord>,
): void => {
  for (const [rawId, entry] of Object.entries(recordMap?.notion_user ?? {})) {
    const parsed = parseNotionUserRecord(rawId, entry);
    if (parsed) mergeUserIntoCache(cache, parsed);
  }
};

export const lookupCachedUserName = (
  rawId: string | undefined,
  cache?: ReadonlyMap<string, { id: string; name: string }>,
): string => {
  if (!rawId || !cache) return '';
  const norm = normalizeNotionId(rawId) ?? rawId;
  return cache.get(norm)?.name || cache.get(rawId)?.name || '';
};

const pushMarkUserId = (mark: unknown, out: Set<string>): void => {
  if (!Array.isArray(mark)) return;
  if (mark[0] === 'u' && typeof mark[1] === 'string') {
    out.add(normalizeNotionId(mark[1]) ?? mark[1]);
    return;
  }
  if (mark[0] === '‣' && Array.isArray(mark[1]) && mark[1][0] === 'u' && typeof mark[1][1] === 'string') {
    out.add(normalizeNotionId(mark[1][1]) ?? mark[1][1]);
  }
};

export const collectUserIdsFromRichText = (raw: unknown, out: Set<string>): void => {
  if (!Array.isArray(raw)) return;
  for (const part of raw) {
    if (!Array.isArray(part) || !Array.isArray(part[1])) continue;
    for (const mark of part[1]) pushMarkUserId(mark, out);
  }
};

export const collectUserIdsFromBlocks = (blocks: readonly NotionBlockRecord[]): string[] => {
  const out = new Set<string>();
  for (const block of blocks) {
    if (block.created_by_id) out.add(normalizeNotionId(block.created_by_id) ?? block.created_by_id);
    if (block.last_edited_by_id) out.add(normalizeNotionId(block.last_edited_by_id) ?? block.last_edited_by_id);
    for (const val of Object.values(block.properties ?? {})) collectUserIdsFromRichText(val, out);
  }
  return [...out];
};

const cacheFetchedUsers = (
  missing: readonly string[],
  results: readonly unknown[],
  cache: Map<string, RemoteUserRecord>,
): void => {
  missing.forEach((id, i) => {
    const parsed = parseNotionUserRecord(id, results[i]);
    if (parsed) mergeUserIntoCache(cache, parsed);
    else if (!cache.has(id)) cache.set(id, { id, name: '' });
  });
};

export async function resolveNotionUsers(
  userIds: readonly (string | undefined)[],
  cache: Map<string, RemoteUserRecord>,
  opts: { client: SessionClient; workspaceId?: string; signal?: AbortSignal },
): Promise<void> {
  const unique = new Set<string>();
  for (const rawId of userIds) {
    if (typeof rawId !== 'string' || rawId.trim() === '') continue;
    const norm = normalizeNotionId(rawId) ?? rawId.trim();
    if (!cache.get(norm)?.name) unique.add(norm);
  }
  const missing = [...unique];
  for (let start = 0; start < missing.length && !opts.signal?.aborted; start += 100) {
    const batch = missing.slice(start, start + 100);
    try {
      const { data } = await opts.client.postSchema(
        'getRecordValues',
        { requests: batch.map((id) => ({ table: 'notion_user', id })) },
        RecordValuesResponseSchema,
        { workspaceId: opts.workspaceId, signal: opts.signal },
      );
      cacheFetchedUsers(batch, Array.isArray(data.results) ? data.results : [], cache);
    } catch {
      return;
    }
  }
}

export const collectUsersSubset = (
  ids: readonly string[],
  cache: ReadonlyMap<string, RemoteUserRecord>,
): RemoteUserRecord[] => {
  const seen = new Set<string>();
  const out: RemoteUserRecord[] = [];
  for (const rawId of ids) {
    const id = normalizeNotionId(rawId) ?? rawId;
    if (!id || seen.has(id)) continue;
    const user = cache.get(id);
    if (!user || !user.name) continue;
    seen.add(id);
    out.push(user);
  }
  return out;
};
