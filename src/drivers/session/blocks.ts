import { normalizeNotionId } from '../../storage/links.js';
import { escapeParagraphMarkdown, formatCodeBlockMarkdown } from '../markdownText.js';
import type { RemoteAssetRef, RemoteDatabaseRef } from '../types.js';
import {
  type BlockRenderContext,
  EMBED_TYPES,
  MEDIA_TYPES,
  renderDatabaseBlock,
  renderEmbedFence,
  renderMediaBlock,
  renderTable,
} from './blockMedia.js';
import { resolveCollectionIdFromMap } from './records.js';
import { extractPlainText, type NotionBlockRecord, type NotionRecordMap, renderRichText } from './richText.js';

export type { NotionBlockRecord, NotionRecordMap };
export { extractPlainText };

export interface RenderedBlockSlice {
  blockId: string;
  blockType: string;
  markdown: string;
  nestedBlockIds?: string[];
}

export interface RenderedPageBlocks {
  markdown: string;
  childPageIds: string[];
  linkedPageIds: string[];
  assets: RemoteAssetRef[];
  databases: RemoteDatabaseRef[];
  blocks: RenderedBlockSlice[];
}

const LIST_TYPES = new Set(['bulleted_list', 'numbered_list', 'to_do']);
const HEADING_PREFIX: Record<string, string> = { header: '# ', sub_header: '## ', sub_sub_header: '### ', quote: '> ' };

export const resolveCollectionId = (block: NotionBlockRecord, map?: NotionRecordMap): string | null =>
  resolveCollectionIdFromMap(block, map);

const renderColumnsContainer = (block: NotionBlockRecord, ctx: BlockRenderContext, indent: string): boolean => {
  if (block.type !== 'column_list' && block.type !== 'column') return false;
  ctx.lines.push(block.type === 'column_list' ? ':::columns' : ':::column');
  visitSiblings(block.content ?? [], ctx, indent);
  ctx.lines.push(':::');
  return true;
};

const isToggleHeadingBlock = (block: NotionBlockRecord): boolean =>
  HEADING_PREFIX[block.type] !== undefined &&
  block.type !== 'quote' &&
  block.format?.toggleable === true &&
  (block.content?.length ?? 0) > 0;

const calloutHeader = (block: NotionBlockRecord): string => {
  const icon = typeof block.format?.page_icon === 'string' ? block.format.page_icon : '';
  const color = typeof block.format?.block_color === 'string' ? block.format.block_color : '';
  return `:::callout ${color ? `${icon}|${color}` : icon}`.trim();
};

const toggleHeader = (block: NotionBlockRecord, text: string): string => {
  const color = typeof block.format?.block_color === 'string' ? block.format.block_color : '';
  const colorPart = color && color !== 'default' ? `color=${color} ` : '';
  return `:::toggle ${colorPart}${text}`.trim();
};

const renderContainerBlock = (block: NotionBlockRecord, ctx: BlockRenderContext, indent: string): boolean => {
  if (renderColumnsContainer(block, ctx, indent)) return true;
  if (block.type !== 'toggle' && block.type !== 'callout' && !isToggleHeadingBlock(block)) return false;
  const text = renderRichText(block.properties?.title, ctx.origin, ctx.links, ctx.map);
  ctx.lines.push(block.type === 'callout' ? calloutHeader(block) : toggleHeader(block, text));
  if (block.type === 'callout' && text !== '') ctx.lines.push(escapeParagraphMarkdown(text));
  visitSiblings(block.content ?? [], ctx, indent);
  ctx.lines.push(':::');
  return true;
};

const extractFormatPointerId = (value: unknown): string | null => {
  if (value && typeof value === 'object' && 'id' in value && typeof value.id === 'string') {
    return normalizeNotionId(value.id);
  }
  return null;
};

const handleAliasBlock = (block: NotionBlockRecord, ctx: BlockRenderContext): boolean => {
  if (block.type !== 'alias' && block.type !== 'link_to_page') return false;
  const normalized = extractFormatPointerId(block.format?.alias_pointer);
  if (normalized) {
    ctx.links.add(normalized);
    const title = extractPlainText(ctx.map.block[normalized]?.properties?.title) || normalized;
    ctx.lines.push(`[${title}](notion-page:${normalized}?ref=shortcut)`);
  }
  return true;
};

const handleEmbedBlock = (block: NotionBlockRecord, ctx: BlockRenderContext): boolean => {
  if (!EMBED_TYPES.has(block.type)) return false;
  const link = extractPlainText(block.properties?.link) || extractPlainText(block.properties?.source);
  const caption = extractPlainText(block.properties?.title) || extractPlainText(block.properties?.description);
  if (link !== '') ctx.lines.push(renderEmbedFence(block.type, link, caption));
  return true;
};

const childPageTitle = (blockId: string, block: NotionBlockRecord, map: NotionRecordMap): string => {
  const direct = extractPlainText(block.properties?.title);
  if (direct !== '') return direct;
  const colId = block.type === 'collection_view_page' ? resolveCollectionId(block, map) : null;
  const colTitle = colId ? extractPlainText(map.collection[colId]?.name) : '';
  return colTitle !== '' ? colTitle : blockId;
};

const handleLeafSpecial = (blockId: string, block: NotionBlockRecord, ctx: BlockRenderContext): boolean => {
  if ((blockId === ctx.rootId && block.type === 'collection_view_page') || block.type === 'collection_view') {
    renderDatabaseBlock(block, ctx);
    return true;
  }
  if (blockId !== ctx.rootId && (block.type === 'page' || block.type === 'collection_view_page')) {
    ctx.children.add(blockId);
    ctx.lines.push(`[${childPageTitle(blockId, block, ctx.map)}](notion-page:${blockId})`);
    return true;
  }
  if (handleAliasBlock(block, ctx) || handleEmbedBlock(block, ctx)) return true;
  if (MEDIA_TYPES.has(block.type)) {
    renderMediaBlock(block, ctx);
    return true;
  }
  return false;
};

const resolveTransclusion = (block: NotionBlockRecord): string | null => {
  if (block.type !== 'transclusion_reference') return null;
  return extractFormatPointerId(block.format?.transclusion_reference_pointer ?? block.format?.synced_block_pointer);
};

const SIMPLE_FORMATTERS: Record<string, (b: NotionBlockRecord, text: string, indent: string, n: number) => string> = {
  code: (b) =>
    formatCodeBlockMarkdown(
      extractPlainText(b.properties?.language),
      extractPlainText(b.properties?.title),
      b.format?.code_preview_format,
    ),
  equation: (b) => `$$\n${extractPlainText(b.properties?.title)}\n$$`,
  to_do: (b, text, indent) => `${indent}- [${extractPlainText(b.properties?.checked) === 'Yes' ? 'x' : ' '}] ${text}`,
  bulleted_list: (_b, text, indent) => `${indent}- ${text}`,
  numbered_list: (_b, text, indent, n) => `${indent}${n}. ${text}`,
  divider: () => '---',
  table_of_contents: () => '[[TOC]]',
  breadcrumb: () => '[[BREADCRUMB]]',
};

const renderSessionField = (raw: unknown, ctx: BlockRenderContext): string =>
  typeof raw === 'string' ? raw : renderRichText(raw, ctx.origin, ctx.links, ctx.map);

const extractFallbackSessionText = (block: NotionBlockRecord, ctx: BlockRenderContext): string => {
  const props = block.properties ?? {};
  const parts: string[] = [];
  for (const key of ['caption', 'description', 'text', 'expression']) {
    const rendered = renderSessionField(props[key], ctx).trim();
    if (rendered !== '' && !parts.includes(rendered)) parts.push(rendered);
  }
  return parts.join('\n');
};

const formatSimpleBlock = (block: NotionBlockRecord, text: string, indent: string, numberedIdx: number): string => {
  const fn = SIMPLE_FORMATTERS[block.type];
  if (fn) return fn(block, text, indent, numberedIdx);
  const prefix = HEADING_PREFIX[block.type];
  if (prefix !== undefined && text !== '') return `${prefix}${text}`;
  return block.type === 'text' ? escapeParagraphMarkdown(text) : text;
};

const nextNumberedIndex = (block: NotionBlockRecord | undefined, prevIndex: number): number => {
  if (!block || block.alive === false || block.type !== 'numbered_list') return 0;
  const startRaw = block.format?.list_start_index;
  if (typeof startRaw === 'number' && Number.isFinite(startRaw) && startRaw > 0 && prevIndex === 0) {
    return Math.floor(startRaw);
  }
  return prevIndex + 1;
};

const emitBlockLine = (
  block: NotionBlockRecord,
  ctx: BlockRenderContext,
  indent: string,
  numberedIdx: number,
): void => {
  const rawText = renderRichText(block.properties?.title, ctx.origin, ctx.links, ctx.map);
  const text = rawText !== '' ? rawText : extractFallbackSessionText(block, ctx);
  const line = formatSimpleBlock(block, text, indent, numberedIdx);
  if (line !== '' && block.id !== ctx.rootId) ctx.lines.push(line);
};

const visitBlock = (rawId: string, ctx: BlockRenderContext, indent: string, numberedIdx: number): void => {
  const blockId = normalizeNotionId(rawId) ?? rawId;
  if (ctx.visited.has(blockId)) return;
  ctx.visited.add(blockId);
  const block = ctx.map.block[blockId];
  if (!block || block.alive === false) return;
  if (handleLeafSpecial(blockId, block, ctx) || renderContainerBlock(block, ctx, indent)) return;
  if (block.type === 'table') {
    renderTable(block, ctx);
    return;
  }
  emitBlockLine(block, ctx, indent, numberedIdx);
  const transclusionId = resolveTransclusion(block);
  if (transclusionId) visitBlock(transclusionId, ctx, indent, 0);
  const childIndent = LIST_TYPES.has(block.type)
    ? indent + ' '.repeat(block.type === 'numbered_list' ? Math.max(3, `${numberedIdx}. `.length) : 3)
    : indent;
  visitSiblings(block.content ?? [], ctx, childIndent);
};

const visitSiblings = (ids: readonly string[], ctx: BlockRenderContext, indent: string): void => {
  let numberedIdx = 0;
  for (const rawId of ids) {
    const id = normalizeNotionId(rawId) ?? rawId;
    numberedIdx = nextNumberedIndex(ctx.map.block[id], numberedIdx);
    visitBlock(rawId, ctx, indent, numberedIdx);
  }
};

const collectNestedBlockIds = (
  visitedBefore: ReadonlySet<string>,
  visitedAfter: ReadonlySet<string>,
  rootChildId: string,
  childPageIds: ReadonlySet<string>,
): string[] => {
  const nested: string[] = [];
  for (const id of visitedAfter) {
    if (!visitedBefore.has(id) && id !== rootChildId && !childPageIds.has(id)) nested.push(id);
  }
  return nested;
};

export function renderNotionBlocksToMarkdown(rootId: string, map: NotionRecordMap, origin: string): RenderedPageBlocks {
  const ctx: BlockRenderContext = {
    rootId,
    map,
    origin,
    visited: new Set(),
    lines: [],
    children: new Set(),
    links: new Set(),
    assets: [],
    databases: [],
  };
  const blocks: RenderedBlockSlice[] = [];
  const rootNorm = normalizeNotionId(rootId) ?? rootId;
  const root = map.block[rootNorm];
  if (root && root.type !== 'collection_view_page' && root.alive !== false) {
    ctx.visited.add(rootNorm);
    let numberedIdx = 0;
    for (const rawChildId of root.content ?? []) {
      const startLen = ctx.lines.length;
      const visitedBefore = new Set(ctx.visited);
      const cid = normalizeNotionId(rawChildId) ?? rawChildId;
      numberedIdx = nextNumberedIndex(ctx.map.block[cid], numberedIdx);
      ctx.rootBlockId = cid;
      visitBlock(rawChildId, ctx, '', numberedIdx);
      ctx.rootBlockId = undefined;
      if (ctx.lines.length > startLen) {
        const nestedBlockIds = collectNestedBlockIds(visitedBefore, ctx.visited, cid, ctx.children);
        blocks.push({
          blockId: cid,
          blockType: ctx.map.block[cid]?.type ?? 'block',
          markdown: ctx.lines.slice(startLen).join('\n\n'),
          ...(nestedBlockIds.length > 0 ? { nestedBlockIds } : {}),
        });
      }
    }
  } else {
    visitBlock(rootId, ctx, '', 0);
  }
  return {
    markdown: ctx.lines.join('\n\n'),
    childPageIds: [...ctx.children],
    linkedPageIds: [...ctx.links],
    assets: ctx.assets,
    databases: ctx.databases,
    blocks,
  };
}
