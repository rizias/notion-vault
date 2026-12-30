import { normalizeNotionId } from '../../storage/links.js';
import type { NotionBlockRecord, NotionRecordMap } from './blocks.js';
import type { SessionClient } from './client.js';
import { mergeRecordMap } from './records.js';
import { RecordMapResponseSchema } from './schemas.js';

export interface SessionLookupCtx {
  map: NotionRecordMap;
  client: SessionClient;
  workspaceId?: string;
  signal?: AbortSignal;
}

const fetchBlock = async (id: string, ctx: SessionLookupCtx): Promise<NotionBlockRecord | undefined> => {
  const existing = ctx.map.block[id];
  if (existing) return existing;
  try {
    const { data } = await ctx.client.postSchema(
      'syncRecordValuesMain',
      { requests: [{ table: 'block', id, version: -1 }] },
      RecordMapResponseSchema,
      { workspaceId: ctx.workspaceId, signal: ctx.signal },
    );
    mergeRecordMap(ctx.map, data.recordMap);
    return ctx.map.block[id];
  } catch {
    return undefined;
  }
};

const fetchCollection = async (id: string, ctx: SessionLookupCtx) => {
  const existing = ctx.map.collection[id];
  if (existing) return existing;
  try {
    const { data } = await ctx.client.postSchema(
      'syncRecordValuesMain',
      { requests: [{ table: 'collection', id, version: -1 }] },
      RecordMapResponseSchema,
      { workspaceId: ctx.workspaceId, signal: ctx.signal },
    );
    mergeRecordMap(ctx.map, data.recordMap);
    return ctx.map.collection[id];
  } catch {
    return undefined;
  }
};

const stepParentBlock = async (
  parentId: string,
  ctx: SessionLookupCtx,
): Promise<{ done: boolean; resolved: string | null; next?: NotionBlockRecord }> => {
  const id = normalizeNotionId(parentId);
  if (!id) return { done: true, resolved: null };
  const block = await fetchBlock(id, ctx);
  if (!block) return { done: true, resolved: null };
  if (block.type === 'page' || block.type === 'collection_view_page') return { done: true, resolved: id };
  return { done: false, resolved: null, next: block };
};

const resolveDirectBlockParentId = async (
  current: NotionBlockRecord,
  ctx: SessionLookupCtx,
): Promise<string | null> => {
  const pTable = current.parent_table;
  const pId = current.parent_id;
  if (!pId || pTable === 'space' || pTable === 'team') return null;
  if (pTable === 'block') return pId;
  if (pTable !== 'collection') return null;
  const colId = normalizeNotionId(pId);
  const col = colId ? await fetchCollection(colId, ctx) : undefined;
  return col?.parent_table === 'block' && col.parent_id ? col.parent_id : null;
};

export async function resolveEnclosingPageId(root: NotionBlockRecord, ctx: SessionLookupCtx): Promise<string | null> {
  const visited = new Set<string>([root.id]);
  let current: NotionBlockRecord | undefined = root;
  for (let hop = 0; hop < 20 && current; hop += 1) {
    const nextParentId = await resolveDirectBlockParentId(current, ctx);
    if (!nextParentId) return null;
    const step = await stepParentBlock(nextParentId, ctx);
    if (step.done) return step.resolved;
    if (!step.next || visited.has(step.next.id)) return null;
    visited.add(step.next.id);
    current = step.next;
  }
  return null;
}
