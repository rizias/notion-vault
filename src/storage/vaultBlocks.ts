import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { readOptStr, readStr } from './rowParsers.js';
import { type BlockSliceInput, projectBlocksAcrossEdit } from './vaultBlockProject.js';
import type { PageBlockRecord } from './vaultTypes.js';

export type { BlockSliceInput };
export { projectBlocksAcrossEdit };

type CompactBlockTuple = [blockId: string, blockType: string, charLen: number, nestedBlockIds?: string[]];
type SpanBlockTuple = [blockId: string, blockType: string, markdown: string, nestedBlockIds?: string[]];

interface EncodedSpans {
  mode: 'spans';
  items: SpanBlockTuple[];
}

const NestedIdsSchema = z.array(z.string());
const SpanBlockTupleSchema = z.union([
  z.tuple([z.string(), z.string(), z.string(), NestedIdsSchema]),
  z.tuple([z.string(), z.string(), z.string()]),
]);
const CompactBlockTupleSchema = z.union([
  z.tuple([z.string(), z.string(), z.number().nonnegative(), NestedIdsSchema]),
  z.tuple([z.string(), z.string(), z.number().nonnegative()]),
]);
const EncodedSpansSchema = z.object({ mode: z.literal('spans'), items: z.array(z.unknown()) });
const UnknownArraySchema = z.array(z.unknown());

const toCompactTuple = (b: BlockSliceInput): CompactBlockTuple =>
  b.nestedBlockIds && b.nestedBlockIds.length > 0
    ? [b.blockId, b.blockType, b.markdown.length, b.nestedBlockIds]
    : [b.blockId, b.blockType, b.markdown.length];

const toSpanTuple = (b: BlockSliceInput): SpanBlockTuple =>
  b.nestedBlockIds && b.nestedBlockIds.length > 0
    ? [b.blockId, b.blockType, b.markdown, b.nestedBlockIds]
    : [b.blockId, b.blockType, b.markdown];

export function encodeRemoteBlockMap(blocks: readonly BlockSliceInput[], remoteMarkdown: string): string {
  if (blocks.length === 0) return '[]';
  const joined = blocks.map((b) => b.markdown).join('\n\n');
  if (joined === remoteMarkdown) return JSON.stringify(blocks.map(toCompactTuple));
  const fallback: EncodedSpans = { mode: 'spans', items: blocks.map(toSpanTuple) };
  return JSON.stringify(fallback);
}

const parseJsonUnknown = (raw: string): unknown => {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed;
  } catch {
    return null;
  }
};

const decodeSpanBlocks = (pageId: string, items: readonly unknown[]): PageBlockRecord[] => {
  const out: PageBlockRecord[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const parsed = SpanBlockTupleSchema.safeParse(items[i]);
    if (!parsed.success) continue;
    const [blockId, blockType, markdown, nestedBlockIds] = parsed.data;
    out.push({
      pageId,
      blockId,
      blockType,
      markdown,
      position: i,
      ...(nestedBlockIds && nestedBlockIds.length > 0 ? { nestedBlockIds } : {}),
    });
  }
  return out;
};

const decodeOffsetBlocks = (pageId: string, remoteMarkdown: string, parsed: readonly unknown[]): PageBlockRecord[] => {
  const blocks: PageBlockRecord[] = [];
  let cursor = 0;
  for (let i = 0; i < parsed.length; i += 1) {
    const tuple = CompactBlockTupleSchema.safeParse(parsed[i]);
    if (!tuple.success) continue;
    const [blockId, blockType, charLen, nestedBlockIds] = tuple.data;
    const end = cursor + charLen;
    if (end > remoteMarkdown.length) return [];
    blocks.push({
      pageId,
      blockId,
      blockType,
      markdown: remoteMarkdown.slice(cursor, end),
      position: i,
      ...(nestedBlockIds && nestedBlockIds.length > 0 ? { nestedBlockIds } : {}),
    });
    cursor = end + 2;
  }
  return blocks;
};

export function decodeRemoteBlockMap(pageId: string, remoteMarkdown: string, rawMap: string | null): PageBlockRecord[] {
  if (!rawMap) return [];
  const parsed = parseJsonUnknown(rawMap);
  const encoded = EncodedSpansSchema.safeParse(parsed);
  if (encoded.success) return decodeSpanBlocks(pageId, encoded.data.items);
  const arr = UnknownArraySchema.safeParse(parsed);
  return arr.success ? decodeOffsetBlocks(pageId, remoteMarkdown, arr.data) : [];
}

export function replaceRemotePageBlockRecords(
  db: DatabaseSync,
  pageId: string,
  blocks: readonly BlockSliceInput[],
  remoteMarkdown?: string,
): void {
  const row = db.prepare('SELECT remote_markdown FROM page_bodies WHERE page_id = ?').get(pageId);
  const existingMd = row ? readOptStr(row, 'remote_markdown') : null;
  const md = remoteMarkdown ?? existingMd ?? blocks.map((b) => b.markdown).join('\n\n');
  const encoded = encodeRemoteBlockMap(blocks, md);
  db.prepare(
    `INSERT INTO page_bodies (page_id, remote_markdown, remote_block_map)
     VALUES (?, ?, ?)
     ON CONFLICT(page_id) DO UPDATE SET remote_block_map = excluded.remote_block_map`,
  ).run(pageId, md, encoded);
}

export function listRemotePageBlockRecords(db: DatabaseSync, pageId: string): PageBlockRecord[] {
  const row = db.prepare('SELECT remote_markdown, remote_block_map FROM page_bodies WHERE page_id = ?').get(pageId);
  if (!row) return [];
  return decodeRemoteBlockMap(pageId, readStr(row, 'remote_markdown'), readOptStr(row, 'remote_block_map'));
}

export function replacePageBlockRecords(db: DatabaseSync, pageId: string, blocks: readonly BlockSliceInput[]): void {
  const hasEdit = db.prepare('SELECT 1 FROM page_local_edits WHERE page_id = ?').get(pageId) !== undefined;
  if (hasEdit) {
    db.prepare('UPDATE page_local_edits SET local_blocks_json = ? WHERE page_id = ?').run(
      JSON.stringify(blocks.map(toSpanTuple)),
      pageId,
    );
    return;
  }
  replaceRemotePageBlockRecords(db, pageId, blocks);
}

export function listPageBlockRecords(db: DatabaseSync, pageId: string): PageBlockRecord[] {
  const edit = db.prepare('SELECT local_blocks_json FROM page_local_edits WHERE page_id = ?').get(pageId);
  const raw = edit ? readOptStr(edit, 'local_blocks_json') : null;
  if (!raw) return listRemotePageBlockRecords(db, pageId);
  const arr = UnknownArraySchema.safeParse(parseJsonUnknown(raw));
  return arr.success ? decodeSpanBlocks(pageId, arr.data) : [];
}

export function clearRemotePageBlockMap(db: DatabaseSync, pageId: string): void {
  db.prepare('UPDATE page_bodies SET remote_block_map = NULL WHERE page_id = ?').run(pageId);
}

export function clearLocalPageBlockMap(db: DatabaseSync, pageId: string): void {
  db.prepare('UPDATE page_local_edits SET local_blocks_json = NULL WHERE page_id = ?').run(pageId);
}

export function listHiddenBlockIdSet(db: DatabaseSync, pageId: string): Set<string> {
  const rows = db.prepare('SELECT block_id FROM hidden_blocks WHERE page_id = ?').all(pageId);
  return new Set(rows.map((row) => readStr(row, 'block_id')));
}

export function setBlockHiddenRecord(db: DatabaseSync, pageId: string, blockId: string, hidden: boolean): void {
  if (hidden) {
    db.prepare(
      `INSERT INTO hidden_blocks (page_id, block_id, created_at)
       VALUES (?, ?, ?)
       ON CONFLICT(page_id, block_id) DO NOTHING`,
    ).run(pageId, blockId, new Date().toISOString());
  } else {
    db.prepare('DELETE FROM hidden_blocks WHERE page_id = ? AND block_id = ?').run(pageId, blockId);
  }
}
