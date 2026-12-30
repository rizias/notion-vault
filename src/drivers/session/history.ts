import { computeLineDiff } from '../../diff/merge3.js';
import { normalizeNotionId } from '../../storage/links.js';
import type { PageHistoryEntry, RemoteUserRecord } from '../types.js';
import { extractPlainText, type NotionBlockRecord } from './blocks.js';
import type { SessionClient } from './client.js';
import { toIsoTime, unwrapRecord } from './records.js';
import type { z } from 'zod';
import {
  type ActivityEditSchema,
  ActivityLogResponseSchema,
  ActivityRecordSchema,
  BlockSpaceSchema,
  RecordMapResponseSchema,
  SnapshotsListResponseSchema,
} from './schemas.js';
import { absorbRecordMapUsers, lookupCachedUserName, resolveNotionUsers } from './users.js';

type RawActivityEdit = z.infer<typeof ActivityEditSchema>;
type RawActivity = z.infer<typeof ActivityRecordSchema>;

const blockReadableText = (block: NotionBlockRecord | undefined): string => {
  if (!block) return '';
  const title = extractPlainText(block.properties?.title);
  if (title !== '') return title;
  return extractPlainText(block.properties?.link) || extractPlainText(block.properties?.source);
};

const resolveSpaceFromSnapshot = async (
  client: SessionClient,
  pageId: string,
  signal?: AbortSignal,
): Promise<string | undefined> => {
  const emptySnaps: { data: { snapshots?: { space_id?: string }[] } } = { data: {} };
  const snaps = await client
    .postSchema('getSnapshotsList', { blockId: pageId, size: 1 }, SnapshotsListResponseSchema, { signal })
    .catch(() => emptySnaps);
  const snapSpace = snaps.data.snapshots?.[0]?.space_id;
  return snapSpace ? (normalizeNotionId(snapSpace) ?? snapSpace) : undefined;
};

const resolveSpaceIdForPage = async (
  client: SessionClient,
  pageId: string,
  workspaceId: string | undefined,
  signal?: AbortSignal,
): Promise<string | undefined> => {
  const emptyMap: { data: { recordMap?: { block?: Record<string, unknown> } } } = { data: {} };
  const { data } = await client
    .postSchema(
      'syncRecordValues',
      { requests: [{ table: 'block', id: pageId, version: -1 }] },
      RecordMapResponseSchema,
      { workspaceId, signal },
    )
    .catch(() => emptyMap);
  const parsed = BlockSpaceSchema.safeParse(unwrapRecord(data.recordMap?.block?.[pageId]));
  if (parsed.success && parsed.data.space_id) {
    return normalizeNotionId(parsed.data.space_id) ?? parsed.data.space_id;
  }
  return workspaceId ?? resolveSpaceFromSnapshot(client, pageId, signal);
};

const extractEditPair = (edit: RawActivityEdit): { before: string; after: string } => {
  const data = edit.block_data;
  if (!data) return { before: '', after: '' };
  if (edit.type === 'block-created') return { before: '', after: blockReadableText(data.block_value) };
  if (edit.type === 'block-deleted') return { before: blockReadableText(data.block_value), after: '' };
  return {
    before: blockReadableText(data.before?.block_value),
    after: blockReadableText(data.after?.block_value),
  };
};

const collectEditAuthors = (edits: readonly RawActivityEdit[], userCache: Map<string, RemoteUserRecord>): string[] => {
  const authorSet = new Set<string>();
  const authors = edits.flatMap((edit) => edit.authors ?? []);
  for (const author of authors) {
    const name = lookupCachedUserName(author.id, userCache);
    if (name) authorSet.add(name);
  }
  return [...authorSet];
};

const formatActivityTimestamp = (activity: RawActivity): string => {
  const tsRaw = activity.end_time ?? activity.start_time;
  const tsNum = typeof tsRaw === 'number' ? tsRaw : Number(tsRaw);
  return Number.isFinite(tsNum) ? (toIsoTime(tsNum) ?? String(tsRaw ?? '')) : String(tsRaw ?? '');
};

const buildEntryFromActivity = (
  id: string,
  activity: RawActivity,
  userCache: Map<string, RemoteUserRecord>,
): PageHistoryEntry => {
  const edits = activity.edits ?? [];
  const beforeLines: string[] = [];
  const afterLines: string[] = [];
  for (const edit of edits) {
    const pair = extractEditPair(edit);
    if (pair.before !== '') beforeLines.push(pair.before);
    if (pair.after !== '') afterLines.push(pair.after);
  }
  const diffLines = computeLineDiff(beforeLines.join('\n'), afterLines.join('\n'));
  const added = diffLines.filter((l) => l.kind === 'add').length;
  const removed = diffLines.filter((l) => l.kind === 'remove').length;
  const type = activity.type ?? 'update';
  return {
    id,
    timestamp: formatActivityTimestamp(activity),
    authors: collectEditAuthors(edits, userCache),
    type,
    summary: added === 0 && removed === 0 ? type : `+${added} / -${removed}`,
    diffLines,
  };
};

const collectMissingUsers = (
  edits: readonly RawActivityEdit[],
  cache: Map<string, RemoteUserRecord>,
  out: string[],
): void => {
  for (const author of edits.flatMap((edit) => edit.authors ?? [])) {
    if (author.id && !cache.get(normalizeNotionId(author.id) ?? author.id)?.name) out.push(author.id);
  }
};

const collectActivitiesAndMissingUsers = (
  activityIds: readonly string[],
  rawMap: Record<string, unknown> | undefined,
  userCache: Map<string, RemoteUserRecord>,
): { activities: { id: string; value: RawActivity }[]; missingUsers: string[] } => {
  const activities: { id: string; value: RawActivity }[] = [];
  const missingUsers: string[] = [];
  for (const aid of activityIds) {
    const parsed = ActivityRecordSchema.safeParse(unwrapRecord(rawMap?.[aid]));
    if (!parsed.success) continue;
    activities.push({ id: aid, value: parsed.data });
    collectMissingUsers(parsed.data.edits ?? [], userCache, missingUsers);
  }
  return { activities, missingUsers };
};

export interface FetchHistoryOptions {
  workspaceId?: string;
  userCache?: Map<string, RemoteUserRecord>;
  limit?: number;
  signal?: AbortSignal;
}

export async function fetchSessionPageHistory(
  client: SessionClient,
  pageId: string,
  opts: FetchHistoryOptions = {},
): Promise<PageHistoryEntry[]> {
  const userCache = opts.userCache ?? new Map<string, RemoteUserRecord>();
  const id = normalizeNotionId(pageId) ?? pageId;
  const spaceId = await resolveSpaceIdForPage(client, id, opts.workspaceId, opts.signal);
  const { data } = await client.postSchema(
    'getActivityLog',
    { navigableBlockId: id, ...(spaceId ? { spaceId } : {}), limit: opts.limit ?? 25 },
    ActivityLogResponseSchema,
    { workspaceId: spaceId, signal: opts.signal },
  );
  absorbRecordMapUsers(data.recordMap, userCache);
  const { activities, missingUsers } = collectActivitiesAndMissingUsers(
    data.activityIds ?? [],
    data.recordMap?.activity,
    userCache,
  );
  if (missingUsers.length > 0) {
    await resolveNotionUsers(missingUsers, userCache, { client, workspaceId: spaceId, signal: opts.signal });
  }
  return activities
    .map(({ id: aid, value }) => buildEntryFromActivity(aid, value, userCache))
    .sort((a, b) => b.timestamp.localeCompare(a.timestamp));
}
