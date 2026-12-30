import { createHash } from 'node:crypto';
import { z } from 'zod';
import { normalizeNotionId } from '../../storage/links.js';
import type { DatabaseSchemaColumn } from '../../storage/vaultTypes.js';
import type { RemoteAssetRef, RemoteDatabaseRef } from '../types.js';
import { extractAttachmentFilename } from './assetUrls.js';
import { buildImageLayoutQuery, formatImageCaptionMarkdown } from '../imageFormat.js';
import { parseCollectionViewsForBlock } from './collectionViews.js';
import { resolveCollectionIdFromMap } from './records.js';
import { extractPlainText, type NotionBlockRecord, type NotionRecordMap, renderRichText } from './richText.js';

export interface BlockRenderContext {
  rootId: string;
  rootBlockId?: string;
  map: NotionRecordMap;
  origin: string;
  visited: Set<string>;
  lines: string[];
  children: Set<string>;
  links: Set<string>;
  assets: RemoteAssetRef[];
  databases: RemoteDatabaseRef[];
}

export const EMBED_TYPES = new Set([
  'bookmark',
  'link_preview',
  'embed',
  'figma',
  'miro',
  'loom',
  'codepen',
  'tweet',
  'maps',
  'drive',
]);
export const MEDIA_TYPES = new Set(['image', 'file', 'pdf', 'audio', 'video']);

const assetIdFor = (blockId: string, sourceUrl: string): string =>
  createHash('sha256').update(`${blockId}:${sourceUrl}`).digest('hex').slice(0, 16);

const normalizeAssetUrl = (raw: string, origin: string): string | null => {
  if (raw === '') return null;
  if (raw.startsWith('attachment:')) return raw;
  if (raw.startsWith('/')) {
    try {
      return new URL(raw, origin).href;
    } catch {
      return null;
    }
  }
  return /^https?:\/\//i.test(raw) ? raw : null;
};

const isExternalVideoUrl = (url: string): boolean =>
  /^https?:\/\/(www\.)?(youtube\.com|youtu\.be|vimeo\.com|loom\.com|wistia\.com)/i.test(url);

const mediaKind = (blockType: string): RemoteAssetRef['kind'] =>
  blockType === 'image' || blockType === 'pdf' || blockType === 'audio' || blockType === 'video' ? blockType : 'file';

const collectTableColumnKeys = (rows: readonly NotionBlockRecord[], colOrder: readonly string[]): string[] => {
  if (colOrder.length > 0) return [...colOrder];
  const seen = new Set<string>();
  for (const row of rows) {
    for (const key of Object.keys(row.properties ?? {})) seen.add(key);
  }
  return [...seen];
};

export const renderTable = (block: NotionBlockRecord, ctx: BlockRenderContext): void => {
  const rowIds = (block.content ?? []).map((id) => normalizeNotionId(id) ?? id);
  const rawOrder = block.format?.table_block_column_order;
  const colOrder = Array.isArray(rawOrder) ? rawOrder.filter((item): item is string => typeof item === 'string') : [];
  const aliveRows = rowIds
    .map((id) => ctx.map.block[id])
    .filter((r): r is NotionBlockRecord => Boolean(r && r.alive !== false));
  const keys = collectTableColumnKeys(aliveRows, colOrder);
  const rows = aliveRows.map((row) =>
    keys.map((k) =>
      renderRichText((row.properties ?? {})[k], ctx.origin, ctx.links, ctx.map)
        .replace(/\r?\n/g, ' ')
        .replace(/\|/g, '\\|'),
    ),
  );
  if (rows.length === 0) return;
  const header = rows[0] ?? [];
  ctx.lines.push(
    [
      `| ${header.join(' | ')} |`,
      `| ${header.map(() => '---').join(' | ')} |`,
      ...rows.slice(1).map((row) => `| ${row.join(' | ')} |`),
    ].join('\n'),
  );
};

const RawStatusGroupSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  color: z.string().optional(),
  optionIds: z.array(z.string()).catch([]),
});

const parseStatusGroups = (rawGroups: unknown) => {
  if (!Array.isArray(rawGroups)) return undefined;
  const out: { id: string; name: string; color?: string; optionIds: string[] }[] = [];
  for (const item of rawGroups) {
    const parsed = RawStatusGroupSchema.safeParse(item);
    if (!parsed.success) continue;
    const { id, name, color, optionIds } = parsed.data;
    out.push({ id, name, ...(color ? { color } : {}), optionIds });
  }
  return out.length > 0 ? out : undefined;
};

export const buildCollectionSchema = (
  rawSchema: Record<
    string,
    {
      name?: string;
      type?: string;
      options?: { id?: string; value?: unknown; color?: string }[];
      groups?: { id?: string; name?: string; color?: string; optionIds?: string[] }[];
    }
  >,
): Record<string, DatabaseSchemaColumn> => {
  const schema: Record<string, DatabaseSchemaColumn> = {};
  for (const [key, def] of Object.entries(rawSchema)) {
    const options = def.options
      ?.filter((opt): opt is { id?: string; value: string; color?: string } => typeof opt.value === 'string')
      .map((opt) => ({
        ...(opt.id ? { id: opt.id } : {}),
        name: opt.value,
        ...(opt.color ? { color: opt.color } : {}),
      }));
    const groups = parseStatusGroups(def.groups);
    schema[key] = {
      name: def.name ?? key,
      type: def.type ?? 'text',
      ...(options?.length ? { options } : {}),
      ...(groups?.length ? { groups } : {}),
    };
  }
  return schema;
};

export const renderDatabaseBlock = (block: NotionBlockRecord, ctx: BlockRenderContext): void => {
  const collectionId = resolveCollectionIdFromMap(block, ctx.map);
  if (!collectionId) {
    ctx.lines.push('> ⚠ Linked database view unavailable');
    return;
  }
  const collection = ctx.map.collection[collectionId];
  const title = extractPlainText(collection?.name) || extractPlainText(block.properties?.title) || collectionId;
  const viewIds = (block.view_ids ?? []).map((id) => normalizeNotionId(id) ?? id);
  const schema = buildCollectionSchema(collection?.schema ?? {});
  const views = parseCollectionViewsForBlock(block, ctx.map, schema);
  ctx.databases.push({
    id: collectionId,
    title,
    schema,
    viewIds,
    views,
    blockId: block.id,
    ownerBlockId: ctx.rootBlockId ?? block.id,
    hostPageId: ctx.rootId,
  });
  ctx.lines.push(`:::database ${collectionId}`);
};

export const renderEmbedFence = (kind: string, url: string, caption: string): string =>
  caption !== '' ? `:::embed ${kind} ${url}\n${caption}\n:::` : `:::embed ${kind} ${url}\n:::`;

const escapeMdLabel = (label: string): string => label.replace(/([[\]])/g, '\\$1');

const emitImageBlock = (block: NotionBlockRecord, id: string, ctx: BlockRenderContext): void => {
  const richCaption = renderRichText(block.properties?.caption, ctx.origin, ctx.links, ctx.map);
  const caption = formatImageCaptionMarkdown(richCaption);
  ctx.lines.push(`![${caption}](nvault-asset://${id}${buildImageLayoutQuery(block.format)})`);
};

export const renderMediaBlock = (block: NotionBlockRecord, ctx: BlockRenderContext): void => {
  const source = extractPlainText(block.properties?.source);
  const normalized = normalizeAssetUrl(source, ctx.origin);
  const originalName = extractPlainText(block.properties?.title) || extractAttachmentFilename(source) || block.type;
  if (!normalized) {
    if (source !== '') ctx.lines.push(source);
    return;
  }
  const rawCaption = extractPlainText(block.properties?.caption);
  if (block.type === 'video' && isExternalVideoUrl(normalized)) {
    ctx.lines.push(renderEmbedFence('video', normalized, rawCaption || originalName));
    return;
  }
  const id = assetIdFor(block.id, normalized);
  ctx.assets.push({
    id,
    blockId: block.id,
    ownerBlockId: ctx.rootBlockId ?? block.id,
    sourceUrl: normalized,
    originalName,
    kind: mediaKind(block.type),
  });
  if (block.type === 'image') return emitImageBlock(block, id, ctx);
  ctx.lines.push(`[${escapeMdLabel(originalName)}](nvault-asset://${id})`);
  if (rawCaption !== '' && rawCaption !== originalName) ctx.lines.push(`{{color:gray|${rawCaption}}}`);
};
