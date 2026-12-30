import { z } from 'zod';
import { normalizeNotionId } from '../../storage/links.js';
import type {
  NotionBlockRecord,
  NotionCollectionRecord,
  NotionCollectionViewRecord,
  NotionRecordMap,
} from './richText.js';

const PlainRecordSchema = z.record(z.string(), z.unknown());

export const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  PlainRecordSchema.safeParse(value).success;

export const unwrapRecord = (record: unknown): unknown => {
  let current: unknown = record;
  for (let i = 0; i < 4; i += 1) {
    if (!isPlainRecord(current) || current.value === undefined) break;
    current = current.value;
  }
  return current;
};

const BlockRecordGuardSchema = z.object({ id: z.string(), type: z.string() });

const isBlockRecord = (value: unknown): value is NotionBlockRecord => BlockRecordGuardSchema.safeParse(value).success;

const isCollectionRecord = (value: unknown): value is NotionCollectionRecord => isPlainRecord(value);

const isCollectionViewRecord = (value: unknown): value is NotionCollectionViewRecord => isPlainRecord(value);

const normIfText = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() !== '' ? (normalizeNotionId(value) ?? value) : null;

const extractPointerId = (raw: unknown): string | null => (isPlainRecord(raw) ? normIfText(raw.id) : null);

const mergeCollectionViews = (target: NotionRecordMap, incomingViews: Record<string, unknown> | undefined): void => {
  target.collection_view ??= {};
  for (const [id, raw] of Object.entries(incomingViews ?? {})) {
    const val = unwrapRecord(raw);
    if (isCollectionViewRecord(val)) target.collection_view[normalizeNotionId(id) ?? id] = val;
  }
};

const isAvailableMetaRecord = (val: unknown): val is Record<string, unknown> =>
  isPlainRecord(val) && val.role !== 'none' && typeof val.id === 'string' && val.id.trim() !== '';

const mergeDiscussionTables = (
  target: NotionRecordMap,
  incoming: { discussion?: Record<string, unknown>; comment?: Record<string, unknown> } | undefined,
): void => {
  target.discussion ??= {};
  target.comment ??= {};
  for (const [id, raw] of Object.entries(incoming?.discussion ?? {})) {
    const val = unwrapRecord(raw);
    if (isAvailableMetaRecord(val)) target.discussion[normalizeNotionId(id) ?? id] = val;
  }
  for (const [id, raw] of Object.entries(incoming?.comment ?? {})) {
    const val = unwrapRecord(raw);
    if (isAvailableMetaRecord(val)) target.comment[normalizeNotionId(id) ?? id] = val;
  }
};

export const mergeRecordMap = (
  target: NotionRecordMap,
  incoming:
    | {
        block?: Record<string, unknown>;
        collection?: Record<string, unknown>;
        collection_view?: Record<string, unknown>;
        discussion?: Record<string, unknown>;
        comment?: Record<string, unknown>;
      }
    | undefined,
): void => {
  for (const [id, raw] of Object.entries(incoming?.block ?? {})) {
    const val = unwrapRecord(raw);
    if (isBlockRecord(val)) target.block[normalizeNotionId(id) ?? id] = val;
  }
  for (const [id, raw] of Object.entries(incoming?.collection ?? {})) {
    const val = unwrapRecord(raw);
    if (isCollectionRecord(val)) target.collection[normalizeNotionId(id) ?? id] = val;
  }
  mergeCollectionViews(target, incoming?.collection_view);
  mergeDiscussionTables(target, incoming);
};

const isRoleNoneEnvelope = (raw: unknown): boolean => {
  const val = unwrapRecord(raw);
  return isPlainRecord(val) && val.role === 'none' && !isBlockRecord(val);
};

export const absorbDeniedTableIds = (incoming: Record<string, unknown> | undefined, deniedIds: Set<string>): void => {
  for (const [id, raw] of Object.entries(incoming ?? {})) {
    const val = unwrapRecord(raw);
    if (isPlainRecord(val) && val.role === 'none') deniedIds.add(normalizeNotionId(id) ?? id);
  }
};

export const absorbDeniedBlockIds = (
  incoming: { block?: Record<string, unknown> } | undefined,
  deniedIds: Set<string>,
): void => {
  for (const [id, raw] of Object.entries(incoming?.block ?? {})) {
    if (isRoleNoneEnvelope(raw)) deniedIds.add(normalizeNotionId(id) ?? id);
  }
};

const colIdFromView = (view: NotionCollectionViewRecord | undefined): string | null =>
  normIfText(view?.format?.collection_pointer?.id) ?? normIfText(view?.collection_pointer?.id);

export const resolveCollectionIdFromMap = (block: NotionBlockRecord, map?: NotionRecordMap): string | null => {
  const direct = normIfText(block.collection_id) ?? extractPointerId(block.format?.collection_pointer);
  if (direct) return direct;
  const views = map?.collection_view;
  if (!views) return null;
  for (const rawViewId of block.view_ids ?? []) {
    const fromView = colIdFromView(views[normalizeNotionId(rawViewId) ?? rawViewId]);
    if (fromView) return fromView;
  }
  return null;
};

const addMissingChildIds = (block: NotionBlockRecord, map: NotionRecordMap, missing: Set<string>): void => {
  for (const rawChildId of block.content ?? []) {
    const childId = normalizeNotionId(rawChildId) ?? rawChildId;
    if (!map.block[childId]) missing.add(childId);
  }
};

const addMissingSyncedTarget = (block: NotionBlockRecord, map: NotionRecordMap, missing: Set<string>): void => {
  if (block.type !== 'transclusion_reference') return;
  const rawPtr = block.format?.transclusion_reference_pointer ?? block.format?.synced_block_pointer;
  const targetId = extractPointerId(rawPtr);
  if (targetId && !map.block[targetId]) missing.add(targetId);
};

const pushIfUnvisited = (
  rawId: string | null,
  map: NotionRecordMap,
  visited: Set<string>,
  stack: NotionBlockRecord[],
): void => {
  if (!rawId) return;
  const id = normalizeNotionId(rawId) ?? rawId;
  const record = map.block[id];
  if (record && !visited.has(id)) {
    visited.add(id);
    stack.push(record);
  }
};

const enqueueBlockChildren = (
  block: NotionBlockRecord,
  rootKey: string,
  map: NotionRecordMap,
  visited: Set<string>,
  stack: NotionBlockRecord[],
  followTransclusion: boolean,
): void => {
  const isRoot = (normalizeNotionId(block.id) ?? block.id) === rootKey;
  if (!isRoot && (block.type === 'page' || block.type === 'collection_view_page')) return;
  for (const rawChild of block.content ?? []) pushIfUnvisited(rawChild, map, visited, stack);
  if (!followTransclusion || block.type !== 'transclusion_reference') return;
  const rawPtr = block.format?.transclusion_reference_pointer ?? block.format?.synced_block_pointer;
  pushIfUnvisited(extractPointerId(rawPtr), map, visited, stack);
};

const collectBlocksFromRoot = (
  rootId: string,
  map: NotionRecordMap,
  followTransclusion: boolean,
): NotionBlockRecord[] => {
  const rootKey = normalizeNotionId(rootId) ?? rootId;
  const root = map.block[rootKey];
  if (!root) return [];
  const visited = new Set<string>([rootKey]);
  const stack: NotionBlockRecord[] = [root];
  const out: NotionBlockRecord[] = [];
  while (stack.length > 0) {
    const block = stack.pop();
    if (!block) continue;
    out.push(block);
    enqueueBlockChildren(block, rootKey, map, visited, stack, followTransclusion);
  }
  return out;
};

export const collectReachableBlocks = (rootId: string, map: NotionRecordMap): NotionBlockRecord[] =>
  collectBlocksFromRoot(rootId, map, true);

export const collectOwnedBlocks = (rootId: string, map: NotionRecordMap): NotionBlockRecord[] =>
  collectBlocksFromRoot(rootId, map, false);

export const collectMissingNestedBlockIds = (rootId: string, map: NotionRecordMap): string[] => {
  const rootKey = normalizeNotionId(rootId) ?? rootId;
  const missing = new Set<string>();
  for (const block of collectReachableBlocks(rootKey, map)) {
    const isRoot = (normalizeNotionId(block.id) ?? block.id) === rootKey;
    const expand = isRoot || (block.type !== 'page' && block.type !== 'collection_view_page');
    if (expand) addMissingChildIds(block, map, missing);
    addMissingSyncedTarget(block, map, missing);
  }
  return [...missing];
};

export const toIsoTime = (ms: number | undefined): string | null => {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return null;
  return new Date(ms).toISOString();
};
