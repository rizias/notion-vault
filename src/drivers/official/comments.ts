import { z } from 'zod';
import { normalizeNotionId } from '../../storage/links.js';
import type { RemoteCommentRecord, RemoteDiscussionRecord, RemoteUserRecord } from '../types.js';
import { joinRichText, mergeOfficialUserFields, parseOfficialUser } from './properties.js';

const OfficialCommentSchema = z
  .object({
    id: z.string(),
    discussion_id: z.string(),
    parent: z
      .object({
        type: z.string().optional(),
        page_id: z.string().optional(),
        block_id: z.string().optional(),
      })
      .passthrough()
      .optional(),
    rich_text: z.unknown().optional(),
    created_time: z.string().optional(),
    last_edited_time: z.string().optional(),
    created_by: z.unknown().optional(),
  })
  .passthrough();

export const OfficialCommentsResponseSchema = z
  .object({
    results: z.array(OfficialCommentSchema).optional(),
    has_more: z.boolean().optional(),
    next_cursor: z.string().nullable().optional(),
  })
  .passthrough();

type OfficialCommentPayload = z.infer<typeof OfficialCommentSchema>;

const extractBlockId = (comment: OfficialCommentPayload): string | null => {
  const raw = comment.parent?.block_id ?? comment.parent?.page_id;
  return raw ? (normalizeNotionId(raw) ?? raw) : null;
};

const resolveCommentAuthor = (
  raw: unknown,
  cache: Map<string, RemoteUserRecord>,
  out: Map<string, RemoteUserRecord>,
): { authorId: string | null; authorName: string | null } => {
  const parsed = parseOfficialUser(raw);
  if (!parsed) return { authorId: null, authorName: null };
  const withCache = mergeOfficialUserFields(cache.get(parsed.id), out.get(parsed.id) ?? parsed);
  const merged = mergeOfficialUserFields(withCache, parsed);
  if (merged.name || merged.email || merged.avatarUrl) cache.set(parsed.id, merged);
  out.set(parsed.id, merged);
  return { authorId: merged.id, authorName: merged.name || null };
};

const fetchCommentPages = async (
  pageId: string,
  requestFn: (endpoint: string, signal?: AbortSignal) => Promise<z.infer<typeof OfficialCommentsResponseSchema>>,
  signal?: AbortSignal,
): Promise<OfficialCommentPayload[]> => {
  const all: OfficialCommentPayload[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  while (!signal?.aborted) {
    const qs = new URLSearchParams({ block_id: pageId, page_size: '100' });
    if (cursor) qs.set('start_cursor', cursor);
    const data = await requestFn(`/comments?${qs.toString()}`, signal);
    all.push(...(data.results ?? []));
    if (!data.has_more || !data.next_cursor || seenCursors.has(data.next_cursor)) break;
    seenCursors.add(data.next_cursor);
    cursor = data.next_cursor;
  }
  return all;
};

const groupOfficialComments = (
  pageId: string,
  all: readonly OfficialCommentPayload[],
  userCache: Map<string, RemoteUserRecord>,
  usersOut: Map<string, RemoteUserRecord>,
): RemoteDiscussionRecord[] => {
  const groups = new Map<string, { blockId: string | null; comments: RemoteCommentRecord[] }>();
  for (const item of all) {
    const discId = normalizeNotionId(item.discussion_id) ?? item.discussion_id;
    const group = groups.get(discId) ?? { blockId: extractBlockId(item), comments: [] };
    const { authorId, authorName } = resolveCommentAuthor(item.created_by, userCache, usersOut);
    group.comments.push({
      id: normalizeNotionId(item.id) ?? item.id,
      discussionId: discId,
      pageId,
      authorId,
      authorName,
      markdown: joinRichText(item.rich_text).trim(),
      createdAt: item.created_time ?? null,
      editedAt: item.last_edited_time ?? null,
      position: group.comments.length,
    });
    groups.set(discId, group);
  }
  return [...groups.entries()].map(([id, group], position) => ({
    id,
    pageId,
    blockId: group.blockId,
    context: null,
    resolved: false,
    position,
    comments: [...group.comments]
      .sort((a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? ''))
      .map((c, idx) => ({ ...c, position: idx })),
  }));
};

export async function fetchOfficialPageComments(
  pageId: string,
  requestFn: (endpoint: string, signal?: AbortSignal) => Promise<z.infer<typeof OfficialCommentsResponseSchema>>,
  userCache: Map<string, RemoteUserRecord>,
  usersOut: Map<string, RemoteUserRecord>,
  signal?: AbortSignal,
): Promise<RemoteDiscussionRecord[] | undefined> {
  try {
    const all = await fetchCommentPages(pageId, requestFn, signal);
    return all.length === 0 ? [] : groupOfficialComments(pageId, all, userCache, usersOut);
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (/HTTP (403|404)\b/.test(message)) return undefined;
    throw error;
  }
}
