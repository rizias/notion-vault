import { createHash } from 'node:crypto';
import { normalizeNotionId } from '../../storage/links.js';
import { formatImageCaptionMarkdown } from '../imageFormat.js';
import { escapeParagraphMarkdown, formatCodeBlockMarkdown } from '../markdownText.js';
import type { RemoteAssetRef, RemoteDatabaseRef } from '../types.js';
import { isJsonRecord, joinRichText } from './properties.js';

export interface OfficialBlock {
  id: string;
  type: string;
  has_children?: boolean;
  children?: OfficialBlock[];
  [key: string]: unknown;
}

const extractFileUrl = (payload: Record<string, unknown>): string | null => {
  const bucket = payload.type === 'external' ? payload.external : payload.type === 'file' ? payload.file : undefined;
  return isJsonRecord(bucket) && typeof bucket.url === 'string' ? bucket.url : null;
};

const assetIdFor = (blockId: string, url: string): string =>
  createHash('sha256').update(`${blockId}:${url}`).digest('hex').slice(0, 16);

const OFFICIAL_PREFIXES: Record<string, string> = {
  heading_1: '# ',
  heading_2: '## ',
  heading_3: '### ',
  bulleted_list_item: '- ',
  numbered_list_item: '1. ',
  quote: '> ',
};
const EMBED_BLOCK_TYPES = new Set(['bookmark', 'embed', 'link_preview']);
const CONTAINER_BLOCK_TYPES = new Set(['toggle', 'callout', 'column_list', 'column']);

const parseMediaKind = (type: string): RemoteAssetRef['kind'] | null => {
  if (type === 'image' || type === 'file' || type === 'pdf' || type === 'audio' || type === 'video') return type;
  return null;
};

export interface OfficialRenderTarget {
  lines: string[];
  children: string[];
  links: Set<string>;
  assets: RemoteAssetRef[];
  databases: RemoteDatabaseRef[];
  blocks: { blockId: string; blockType: string; markdown: string }[];
  hostPageId?: string;
  origin?: string;
  rootBlockId?: string;
}

const renderOfficialTable = (block: OfficialBlock, target: OfficialRenderTarget): void => {
  const rows: string[][] = [];
  for (const child of block.children ?? []) {
    if (child.type !== 'table_row') continue;
    const tableRow = isJsonRecord(child.table_row) ? child.table_row : {};
    const cells = Array.isArray(tableRow.cells) ? tableRow.cells : [];
    rows.push(
      cells.map((cell) =>
        joinRichText(cell, target.links, target.origin).replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>'),
      ),
    );
  }
  if (rows.length === 0) return;
  const header = rows[0] ?? [];
  target.lines.push(
    [
      `| ${header.join(' | ')} |`,
      `| ${header.map(() => '---').join(' | ')} |`,
      ...rows.slice(1).map((row) => `| ${row.join(' | ')} |`),
    ].join('\n'),
  );
};

const escapeMdLabel = (label: string): string => label.replace(/([[\]])/g, '\\$1');

const extractUrlFileName = (url: string): string => {
  try {
    const base = decodeURIComponent(new URL(url).pathname.split('/').pop() ?? '').trim();
    return base !== '' ? base : '';
  } catch {
    return '';
  }
};

const renderOfficialMedia = (
  block: OfficialBlock,
  mediaKind: RemoteAssetRef['kind'],
  payload: Record<string, unknown>,
  target: OfficialRenderTarget,
): void => {
  const url = extractFileUrl(payload);
  if (!url) return;
  const caption = joinRichText(payload.caption, target.links, target.origin);
  const explicitName = typeof payload.name === 'string' && payload.name.trim() !== '' ? payload.name.trim() : '';
  const originalName = explicitName || extractUrlFileName(url) || caption || block.type;
  const label = escapeMdLabel(caption || originalName);
  if (mediaKind === 'video' && payload.type === 'external') {
    target.lines.push(`:::embed video ${url}\n${caption || originalName}\n:::`);
    return;
  }
  const id = assetIdFor(block.id, url);
  target.assets.push({
    id,
    blockId: block.id,
    ownerBlockId: target.rootBlockId ?? block.id,
    sourceUrl: url,
    originalName,
    kind: mediaKind,
  });
  target.lines.push(
    mediaKind === 'image'
      ? `![${formatImageCaptionMarkdown(caption)}](nvault-asset://${id})`
      : `[${label}](nvault-asset://${id})`,
  );
};

const stringifyField = (value: unknown): string => {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
};

const extractOfficialFieldText = (val: unknown, target: OfficialRenderTarget): string =>
  joinRichText(val, target.links, target.origin) || stringifyField(val);

const extractOfficialText = (payload: Record<string, unknown>, target: OfficialRenderTarget): string => {
  const ordered = [
    payload.rich_text,
    payload.title,
    payload.text,
    payload.caption,
    payload.description,
    payload.expression,
  ];
  const parts: string[] = [];
  for (const val of ordered) {
    const text = extractOfficialFieldText(val, target).trim();
    if (text !== '' && !parts.includes(text)) parts.push(text);
  }
  return parts.join('\n');
};

const simpleOfficialLine = (
  type: string,
  payload: Record<string, unknown>,
  target: OfficialRenderTarget,
  indent: string,
  numberedIndex: number,
): string | null => {
  if (type === 'code') {
    const codeText = joinRichText(payload.rich_text, target.links, target.origin);
    return formatCodeBlockMarkdown(stringifyField(payload.language), codeText);
  }
  const text = extractOfficialText(payload, target);
  if (type === 'equation') return `$$\n${stringifyField(payload.expression)}\n$$`;
  if (type === 'to_do') return `${indent}- [${payload.checked === true ? 'x' : ' '}] ${text}`;
  if (type === 'numbered_list_item') return `${indent}${numberedIndex}. ${text}`;
  if (type === 'bulleted_list_item') return `${indent}- ${text}`;
  if (type === 'divider') return '---';
  if (type === 'table_of_contents') return '[[TOC]]';
  if (type === 'breadcrumb') return '[[BREADCRUMB]]';
  const prefix = OFFICIAL_PREFIXES[type];
  if (prefix !== undefined) return `${prefix}${text}`;
  if (text === '') return null;
  return type === 'paragraph' ? escapeParagraphMarkdown(text) : text;
};

const renderContainerOfficial = (
  block: OfficialBlock,
  payload: Record<string, unknown>,
  target: OfficialRenderTarget,
  depth: number,
): void => {
  if (block.type === 'column_list' || block.type === 'column') {
    target.lines.push(block.type === 'column_list' ? ':::columns' : ':::column');
    renderOfficialBlocks(block.children ?? [], target, depth + 1);
    target.lines.push(':::');
    return;
  }
  const text = joinRichText(payload.rich_text, target.links, target.origin);
  const icon = isJsonRecord(payload.icon) && typeof payload.icon.emoji === 'string' ? payload.icon.emoji : '';
  const color = typeof payload.color === 'string' && payload.color !== 'default' ? payload.color : '';
  const header = color ? `${icon}|${color}` : icon;
  target.lines.push(block.type === 'toggle' ? `:::toggle ${text}` : `:::callout ${header}`.trim());
  if (block.type === 'callout' && text !== '') target.lines.push(escapeParagraphMarkdown(text));
  renderOfficialBlocks(block.children ?? [], target, depth + 1);
  target.lines.push(':::');
};

const handleEmbedOfficial = (
  block: OfficialBlock,
  payload: Record<string, unknown>,
  target: OfficialRenderTarget,
): boolean => {
  if (!EMBED_BLOCK_TYPES.has(block.type)) return false;
  const url = typeof payload.url === 'string' ? payload.url : '';
  const caption = joinRichText(payload.caption, target.links, target.origin);
  if (url !== '') {
    target.lines.push(
      caption ? `:::embed ${block.type} ${url}\n${caption}\n:::` : `:::embed ${block.type} ${url}\n:::`,
    );
  }
  return true;
};

const handleSpecialOfficial = (
  block: OfficialBlock,
  payload: Record<string, unknown>,
  target: OfficialRenderTarget,
): boolean => {
  if (handleEmbedOfficial(block, payload, target)) return true;
  if (block.type === 'child_page') {
    const childId = normalizeNotionId(block.id) ?? block.id;
    target.children.push(childId);
    target.lines.push(`- [${stringifyField(payload.title) || childId}](notion-page:${childId})`);
    return true;
  }
  if (block.type === 'link_to_page') {
    const rawTarget =
      typeof payload.page_id === 'string'
        ? payload.page_id
        : typeof payload.database_id === 'string'
          ? payload.database_id
          : undefined;
    const linkId = rawTarget ? (normalizeNotionId(rawTarget) ?? rawTarget) : null;
    if (linkId) {
      target.links.add(linkId);
      target.lines.push(`- [${linkId}](notion-page:${linkId})`);
    }
    return true;
  }
  if (block.type === 'child_database') {
    const dbId = normalizeNotionId(block.id) ?? block.id;
    target.databases.push({
      id: dbId,
      title: stringifyField(payload.title),
      schema: {},
      viewIds: [],
      blockId: dbId,
      ownerBlockId: target.rootBlockId ?? dbId,
      hostPageId: target.hostPageId,
    });
    target.lines.push(`:::database ${dbId}`);
    return true;
  }
  return false;
};

const OFFICIAL_LIST_TYPES = new Set(['bulleted_list_item', 'numbered_list_item', 'to_do']);

const renderOfficialBlock = (
  block: OfficialBlock,
  target: OfficialRenderTarget,
  depth: number,
  indent: string,
  numberedIndex: number,
): void => {
  const rawPayload = block[block.type];
  const payload = isJsonRecord(rawPayload) ? rawPayload : {};
  if (handleSpecialOfficial(block, payload, target)) return;
  if (block.type === 'table') return renderOfficialTable(block, target);
  if (CONTAINER_BLOCK_TYPES.has(block.type)) return renderContainerOfficial(block, payload, target, depth);
  const mediaKind = parseMediaKind(block.type);
  if (mediaKind) return renderOfficialMedia(block, mediaKind, payload, target);
  const line = simpleOfficialLine(block.type, payload, target, indent, numberedIndex);
  if (line !== null) target.lines.push(line);
  if (block.children?.length) {
    const childIndent = OFFICIAL_LIST_TYPES.has(block.type)
      ? indent + ' '.repeat(block.type === 'numbered_list_item' ? Math.max(3, `${numberedIndex}. `.length) : 3)
      : indent;
    renderOfficialBlocks(block.children, target, depth + 1, childIndent);
  }
};

export function renderOfficialBlocks(
  blocks: readonly OfficialBlock[],
  target: OfficialRenderTarget,
  depth = 0,
  indent = '',
): void {
  let numberedIndex = 0;
  for (const block of blocks) {
    if (block.type === 'numbered_list_item') numberedIndex += 1;
    else numberedIndex = 0;
    const startLen = target.lines.length;
    const prevRoot = target.rootBlockId;
    if (depth === 0) target.rootBlockId = normalizeNotionId(block.id) ?? block.id;
    renderOfficialBlock(block, target, depth, indent, numberedIndex);
    target.rootBlockId = prevRoot;
    if (depth === 0 && target.lines.length > startLen) {
      target.blocks.push({
        blockId: normalizeNotionId(block.id) ?? block.id,
        blockType: block.type,
        markdown: target.lines.slice(startLen).join('\n\n'),
      });
    }
  }
}
