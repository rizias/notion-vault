import { normalizeNotionId } from '../../storage/links.js';
import type { RemoteCommentRecord, RemoteDiscussionRecord, RemoteUserRecord } from '../types.js';
import type { SessionClient } from './client.js';
import { absorbDeniedTableIds, collectOwnedBlocks, mergeRecordMap, toIsoTime } from './records.js';
import {
  extractPlainTextWithUsers,
  type NotionBlockRecord,
  type NotionCommentRecord,
  type NotionDiscussionRecord,
  type NotionRecordMap,
  renderRichText,
} from './richText.js';
import { RecordMapResponseSchema } from './schemas.js';
import { absorbRecordMapUsers, collectUserIdsFromRichText, lookupCachedUserName } from './users.js';

const fetchRecordsInBatches = async (
  client: SessionClient,
  table: 'discussion' | 'comment',
  ids: readonly string[],
  ctx: {
    map: NotionRecordMap;
    userCache: Map<string, RemoteUserRecord>;
    deniedIds?: Set<string>;
    workspaceId?: string;
    signal?: AbortSignal;
  },
): Promise<boolean> => {
  for (let start = 0; start < ids.length && !ctx.signal?.aborted; start += 100) {
    const batch = ids.slice(start, start + 100);
    try {
      const { data } = await client.postSchema(
        'syncRecordValuesMain',
        { requests: batch.map((id) => ({ table, id, version: -1 })) },
        RecordMapResponseSchema,
        { workspaceId: ctx.workspaceId, signal: ctx.signal },
      );
      mergeRecordMap(ctx.map, data.recordMap);
      if (ctx.deniedIds) {
        const rawTable = table === 'discussion' ? data.recordMap?.discussion : data.recordMap?.comment;
        absorbDeniedTableIds(rawTable, ctx.deniedIds);
      }
      absorbRecordMapUsers(data.recordMap, ctx.userCache);
    } catch {
      return false;
    }
  }
  return !ctx.signal?.aborted;
};

const isOwnedBlock = (block: NotionBlockRecord, rootKey: string): boolean => {
  const id = normalizeNotionId(block.id) ?? block.id;
  return id === rootKey || (block.type !== 'page' && block.type !== 'collection_view_page');
};

const normId = (raw: string): string => normalizeNotionId(raw) ?? raw;

const addParentMatchedDiscussions = (map: NotionRecordMap, blockIds: ReadonlySet<string>, out: Set<string>): void => {
  for (const [rawId, disc] of Object.entries(map.discussion ?? {})) {
    const parentId = disc.parent_id ? normId(disc.parent_id) : '';
    if (parentId && blockIds.has(parentId)) out.add(normId(rawId));
  }
};

export const collectRelevantDiscussionIds = (
  reachable: readonly NotionBlockRecord[],
  map: NotionRecordMap,
  rootId?: string,
): string[] => {
  const rootKey = rootId ? normId(rootId) : '';
  const owned = rootKey ? reachable.filter((b) => isOwnedBlock(b, rootKey)) : reachable;
  const blockIds = new Set(owned.map((b) => normId(b.id)));
  const out = new Set<string>();
  for (const block of owned) {
    for (const rawId of block.discussions ?? []) {
      const id = normId(rawId);
      if (id) out.add(id);
    }
  }
  addParentMatchedDiscussions(map, blockIds, out);
  return [...out];
};

export const collectCommentUserIds = (discIds: readonly string[], map: NotionRecordMap): string[] => {
  const out = new Set<string>();
  for (const discId of discIds) {
    const disc = map.discussion?.[discId];
    if (!disc || disc.alive === false) continue;
    collectUserIdsFromRichText(disc.context, out);
    for (const rawCommId of disc.comments ?? []) {
      const commId = normalizeNotionId(rawCommId) ?? rawCommId;
      const comm = map.comment?.[commId];
      if (!comm || comm.alive === false) continue;
      if (comm.created_by_id) out.add(normalizeNotionId(comm.created_by_id) ?? comm.created_by_id);
      collectUserIdsFromRichText(comm.text, out);
    }
  }
  return [...out];
};

export const collectMissingCommentIds = (discIds: readonly string[], map: NotionRecordMap): string[] => {
  const discussions: Record<string, NotionDiscussionRecord> = map.discussion ?? {};
  const comments: Record<string, NotionCommentRecord> = map.comment ?? {};
  const missing = new Set<string>();
  for (const discId of discIds) {
    const disc = discussions[discId];
    if (!disc || disc.alive === false) continue;
    for (const rawCommId of disc.comments ?? []) {
      const commId = normalizeNotionId(rawCommId) ?? rawCommId;
      if (commId && !comments[commId]) missing.add(commId);
    }
  }
  return [...missing];
};

export const areDiscussionsComplete = (
  discIds: readonly string[],
  map: NotionRecordMap,
  deniedDiscIds: ReadonlySet<string>,
  deniedCommIds: ReadonlySet<string>,
): boolean => {
  const discussions = map.discussion ?? {};
  const comments = map.comment ?? {};
  for (const discId of discIds) {
    if (deniedDiscIds.has(discId)) return false;
    const disc = discussions[discId];
    if (!disc) return false;
    if (disc.alive === false) continue;
    for (const rawCommId of disc.comments ?? []) {
      const commId = normalizeNotionId(rawCommId) ?? rawCommId;
      if (!commId) continue;
      if (deniedCommIds.has(commId) || !comments[commId]) return false;
    }
  }
  return true;
};

export async function hydratePageDiscussionsAndComments(
  reachable: readonly NotionBlockRecord[],
  map: NotionRecordMap,
  client: SessionClient,
  userCache: Map<string, RemoteUserRecord>,
  opts: { workspaceId?: string; signal?: AbortSignal; rootId?: string },
): Promise<{ userIds: string[]; ok: boolean }> {
  const discMap: Record<string, NotionDiscussionRecord> = map.discussion ?? {};
  const commMap: Record<string, NotionCommentRecord> = map.comment ?? {};
  map.discussion = discMap;
  map.comment = commMap;
  const ownershipBlocks = opts.rootId ? collectOwnedBlocks(opts.rootId, map) : reachable;
  const discIds = collectRelevantDiscussionIds(ownershipBlocks, map, opts.rootId);
  if (discIds.length === 0) return { userIds: [], ok: true };
  const deniedDiscIds = new Set<string>();
  const deniedCommIds = new Set<string>();
  const missingDiscs = discIds.filter((id) => !discMap[id]);
  let ok = true;
  if (missingDiscs.length > 0) {
    ok = await fetchRecordsInBatches(client, 'discussion', missingDiscs, {
      map,
      userCache,
      deniedIds: deniedDiscIds,
      workspaceId: opts.workspaceId,
      signal: opts.signal,
    });
  }
  const missingComments = ok ? collectMissingCommentIds(discIds, map) : [];
  if (ok && missingComments.length > 0) {
    ok = await fetchRecordsInBatches(client, 'comment', missingComments, {
      map,
      userCache,
      deniedIds: deniedCommIds,
      workspaceId: opts.workspaceId,
      signal: opts.signal,
    });
  }
  if (ok) ok = areDiscussionsComplete(discIds, map, deniedDiscIds, deniedCommIds);
  return { userIds: collectCommentUserIds(discIds, map), ok };
}

const toRemoteComment = (
  commId: string,
  comm: NotionCommentRecord,
  ctx: { discId: string; pageId: string; position: number; map: NotionRecordMap; origin: string },
): RemoteCommentRecord => {
  const authorId = comm.created_by_id ? (normalizeNotionId(comm.created_by_id) ?? comm.created_by_id) : null;
  const authorName = authorId ? lookupCachedUserName(authorId, ctx.map.users) || null : null;
  return {
    id: commId,
    discussionId: ctx.discId,
    pageId: ctx.pageId,
    authorId,
    authorName,
    markdown: renderRichText(comm.text, ctx.origin, new Set<string>(), ctx.map).trim(),
    createdAt: toIsoTime(comm.created_time),
    editedAt: toIsoTime(comm.last_edited_time),
    position: ctx.position,
  };
};

const extractCommentsForDiscussion = (
  discId: string,
  disc: NotionDiscussionRecord,
  pageId: string,
  map: NotionRecordMap,
  origin: string,
): RemoteCommentRecord[] => {
  const rawList: { commId: string; comm: NotionCommentRecord }[] = [];
  for (const rawCommId of disc.comments ?? []) {
    const commId = normalizeNotionId(rawCommId) ?? rawCommId;
    const comm = map.comment?.[commId];
    if (!comm || comm.alive === false) continue;
    rawList.push({ commId, comm });
  }
  rawList.sort((a, b) => (a.comm.created_time ?? 0) - (b.comm.created_time ?? 0));
  return rawList.map(({ commId, comm }, position) =>
    toRemoteComment(commId, comm, { discId, pageId, position, map, origin }),
  );
};

export function extractPageDiscussions(
  rootId: string,
  reachable: readonly NotionBlockRecord[],
  map: NotionRecordMap,
  origin: string,
): RemoteDiscussionRecord[] {
  const discIds = collectRelevantDiscussionIds(reachable, map, rootId);
  if (discIds.length === 0) return [];
  const blockOrder = new Map<string, number>();
  reachable.forEach((b, idx) => blockOrder.set(normalizeNotionId(b.id) ?? b.id, idx));
  const items: { blockRank: number; disc: RemoteDiscussionRecord }[] = [];
  for (const discId of discIds) {
    const disc = map.discussion?.[discId];
    if (!disc || disc.alive === false) continue;
    const comments = extractCommentsForDiscussion(discId, disc, rootId, map, origin);
    if (comments.length === 0) continue;
    const blockId = disc.parent_id ? (normalizeNotionId(disc.parent_id) ?? disc.parent_id) : null;
    const contextRaw = extractPlainTextWithUsers(disc.context, map.users);
    items.push({
      blockRank: blockId ? (blockOrder.get(blockId) ?? Number.MAX_SAFE_INTEGER) : Number.MAX_SAFE_INTEGER,
      disc: {
        id: discId,
        pageId: rootId,
        blockId,
        context: contextRaw !== '' ? contextRaw : null,
        resolved: disc.resolved === true,
        position: 0,
        comments,
      },
    });
  }
  items.sort((a, b) => {
    if (a.blockRank !== b.blockRank) return a.blockRank - b.blockRank;
    const ta = a.disc.comments[0]?.createdAt ?? '';
    const tb = b.disc.comments[0]?.createdAt ?? '';
    return ta.localeCompare(tb);
  });
  return items.map((item, position) => ({ ...item.disc, position }));
}
