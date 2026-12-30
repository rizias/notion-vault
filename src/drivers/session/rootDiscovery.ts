import { normalizeNotionId } from '../../storage/links.js';
import type { RemotePageSnapshot, RemoteUserRecord, RootScopeCandidate } from '../types.js';
import { normalizeCoverUrl } from './assetUrls.js';
import {
  type NotionBlockRecord,
  type NotionRecordMap,
  renderNotionBlocksToMarkdown,
  resolveCollectionId,
} from './blocks.js';
import { mergeRecordMap, toIsoTime, unwrapRecord } from './records.js';
import { extractPlainTextWithUsers } from './richText.js';
import { SpaceRecordSchema, SpaceViewSchema } from './schemas.js';
import { absorbRecordMapUsers } from './users.js';

const resolveRootTitle = (block: NotionBlockRecord, map: NotionRecordMap, fallbackId: string): string => {
  const direct = extractPlainTextWithUsers(block.properties?.title, map.users);
  if (direct !== '') return direct;
  if (block.type !== 'collection_view_page') return fallbackId;
  const colId = resolveCollectionId(block, map);
  const colName = colId ? extractPlainTextWithUsers(map.collection[colId]?.name, map.users) : '';
  return colName !== '' ? colName : fallbackId;
};

const isEligibleRootBlock = (block: NotionBlockRecord | undefined): block is NotionBlockRecord =>
  block !== undefined &&
  block.alive !== false &&
  block.parent_table !== 'collection' &&
  (block.type === 'page' || block.type === 'collection_view_page');

const addRootCandidate = (
  rawId: string,
  map: NotionRecordMap,
  roots: Map<string, RootScopeCandidate>,
  fallbackWsId?: string,
): void => {
  const id = normalizeNotionId(rawId);
  const block = id ? map.block[id] : undefined;
  if (!id || roots.has(id) || !isEligibleRootBlock(block)) return;
  const rawWs = block.space_id ?? fallbackWsId;
  const workspaceId = rawWs ? (normalizeNotionId(rawWs) ?? rawWs) : undefined;
  roots.set(id, { id, title: resolveRootTitle(block, map, id), workspaceId });
};

const collectSpaceViewRoots = (entry: unknown, map: NotionRecordMap, roots: Map<string, RootScopeCandidate>): void => {
  const parsed = SpaceViewSchema.safeParse(unwrapRecord(entry));
  if (!parsed.success) return;
  const view = parsed.data;
  const wsId = view.space_id ? (normalizeNotionId(view.space_id) ?? view.space_id) : undefined;
  const all = [
    ...(view.shared_page_ids ?? []),
    ...(view.private_page_ids ?? []),
    ...(view.shared_pages ?? []),
    ...(view.private_pages ?? []),
    ...(view.bookmarked_pages ?? []),
  ];
  for (const rawId of all) addRootCandidate(rawId, map, roots, wsId);
};

const collectSpaceRoots = (entry: unknown, map: NotionRecordMap, roots: Map<string, RootScopeCandidate>): void => {
  const parsed = SpaceRecordSchema.safeParse(unwrapRecord(entry));
  if (!parsed.success) return;
  for (const rawId of parsed.data.pages ?? []) addRootCandidate(rawId, map, roots, parsed.data.id);
};

export interface SessionRecordMapPayload {
  block?: Record<string, unknown>;
  collection?: Record<string, unknown>;
  collection_view?: Record<string, unknown>;
  discussion?: Record<string, unknown>;
  comment?: Record<string, unknown>;
  notion_user?: Record<string, unknown>;
  space?: Record<string, unknown>;
  space_view?: Record<string, unknown>;
  activity?: Record<string, unknown>;
}

export const collectRootsFromUserContent = (recordMap: SessionRecordMapPayload | undefined): RootScopeCandidate[] => {
  const users = new Map<string, RemoteUserRecord>();
  absorbRecordMapUsers(recordMap, users);
  const map: NotionRecordMap = { block: {}, collection: {}, users };
  mergeRecordMap(map, recordMap);
  const roots = new Map<string, RootScopeCandidate>();
  Object.values(recordMap?.space_view ?? {}).forEach((entry) => collectSpaceViewRoots(entry, map, roots));
  Object.values(recordMap?.space ?? {}).forEach((entry) => collectSpaceRoots(entry, map, roots));
  for (const [id, block] of Object.entries(map.block)) {
    if (block.parent_table === 'space' || block.parent_table === 'team') {
      addRootCandidate(id, map, roots, block.space_id);
    }
  }
  return [...roots.values()];
};

const pickStringOrFallback = (primary: unknown, fallback: unknown): unknown =>
  typeof primary === 'string' ? primary : fallback;

const readRootMedia = (root: NotionBlockRecord, map: NotionRecordMap, origin: string) => {
  const colId = root.type === 'collection_view_page' ? resolveCollectionId(root, map) : null;
  const col = colId ? map.collection[colId] : undefined;
  const rawIcon = pickStringOrFallback(root.format?.page_icon, col?.icon);
  const rawCover = pickStringOrFallback(root.format?.page_cover, col?.cover);
  return {
    icon: typeof rawIcon === 'string' && rawIcon !== '' ? rawIcon : null,
    cover: normalizeCoverUrl(rawCover, origin),
  };
};

export const buildPageSnapshot = (
  root: NotionBlockRecord,
  map: NotionRecordMap,
  origin: string,
  meta: { id: string; parentId: string | null; createdBy?: string; lastEditedBy?: string },
): RemotePageSnapshot => {
  const rendered = renderNotionBlocksToMarkdown(meta.id, map, origin);
  return {
    id: meta.id,
    parentId: meta.parentId,
    title: resolveRootTitle(root, map, meta.id),
    markdown: rendered.markdown,
    childPageIds: rendered.childPageIds,
    linkedPageIds: rendered.linkedPageIds,
    assets: rendered.assets,
    databases: rendered.databases,
    blocks: rendered.blocks,
    version: typeof root.version === 'number' ? root.version : 0,
    remoteCreatedAt: toIsoTime(root.created_time),
    remoteEditedAt: toIsoTime(root.last_edited_time),
    createdBy: meta.createdBy,
    lastEditedBy: meta.lastEditedBy,
    isNotionLocked: root.format?.block_locked === true,
    pageType: root.type === 'collection_view_page' ? 'collection_view_page' : 'page',
    isFullWidth: root.type === 'collection_view_page' || root.format?.page_full_width === true,
    deleted: root.alive === false,
    ...readRootMedia(root, map, origin),
    origin,
  };
};
