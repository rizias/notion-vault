import { normalizeNotionId } from '../../storage/links.js';
import type { RemoteCommentRecord, RemoteDiscussionRecord, RemoteUserRecord } from '../types.js';
import type { SessionClient } from './client.js';
import { mergeRecordMap, toIsoTime } from './records.js';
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
      absorbRecordMapUsers(data.recordMap, ctx.userCache);
    } catch {
      return false;
    }
  }
  return !ctx.signal?.aborted;
};

const collectRelevantDiscussionIds = (reachable: readonly NotionBlockRecord[], map: NotionRecordMap): string[] => {
  const blockIds = new Set(reachable.map((b) => normalizeNotionId(b.id) ?? b.id));
  const out = new Set<string>();
  for (const block of reachable) {
    for (const rawId of block.discussions ?? []) {
      const id = normalizeNotionId(rawId) ?? rawId;
      if (id) out.add(id);
    }
  }
  for (const [rawId, disc] of Object.entries(map.discussion ?? {})) {
    const parentId = disc.parent_id ? (normalizeNotionId(disc.parent_id) ?? disc.parent_id) : '';
    if (parentId && blockIds.has(parentId)) out.add(normalizeNotionId(rawId) ?? rawId);
  }
  return [...out];
};

const collectCommentUserIds = (discIds: readonly string[], map: NotionRecordMap): string[] => {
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

const collectMissingCommentIds = (discIds: readonly string[], map: NotionRecordMap): string[] => {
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

export async function hydratePageDiscussionsAndComments(
  reachable: readonly NotionBlockRecord[],
  map: NotionRecordMap,
  client: SessionClient,
  userCache: Map<string, RemoteUserRecord>,
  opts: { workspaceId?: string; signal?: AbortSignal },
): Promise<{ userIds: string[]; ok: boolean }> {
  const discMap: Record<string, NotionDiscussionRecord> = map.discussion ?? {};
  const commMap: Record<string, NotionCommentRecord> = map.comment ?? {};
  map.discussion = discMap;
  map.comment = commMap;
  const discIds = collectRelevantDiscussionIds(reachable, map);
  if (discIds.length === 0) return { userIds: [], ok: true };
  const ctx = { map, userCache, workspaceId: opts.workspaceId, signal: opts.signal };
  const missingDiscs = discIds.filter((id) => !discMap[id]);
  let ok = true;
  if (missingDiscs.length > 0) ok = await fetchRecordsInBatches(client, 'discussion', missingDiscs, ctx);
  const missingComments = ok ? collectMissingCommentIds(discIds, map) : [];
  if (ok && missingComments.length > 0) ok = await fetchRecordsInBatches(client, 'comment', missingComments, ctx);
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
  const discIds = collectRelevantDiscussionIds(reachable, map);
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
