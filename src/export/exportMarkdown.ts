import { collectMarkdownDefinitions, collectMarkdownLinkSpans, replaceDatabaseMarkers } from '../markdown/index.js';
import { buildDualLinks, normalizeNotionId } from '../storage/links.js';

const safeDecode = (value: string): string => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

const formatTableCell = (value: string): string => value.replace(/\r?\n/g, '<br>').replace(/\|/g, '\\|');

export const renderDatabaseTable = (
  title: string,
  schema: Record<string, { name: string; type: string }>,
  rows: { title: string; properties: Record<string, string> }[],
): string => {
  const columns = Object.keys(schema);
  const headers = columns.length > 0 ? columns.map((key) => formatTableCell(schema[key]?.name ?? key)) : ['Title'];
  const lines = [`## ${title}`, '', `| ${headers.join(' | ')} |`, `| ${headers.map(() => '---').join(' | ')} |`];
  for (const row of rows) {
    const cells =
      columns.length > 0
        ? columns.map((key) => formatTableCell(row.properties[key] ?? ''))
        : [formatTableCell(row.title)];
    lines.push(`| ${cells.join(' | ')} |`);
  }
  return lines.join('\n');
};

export const expandDatabasesOutsideFences = (markdown: string, replacer: (dbId: string) => string): string =>
  replaceDatabaseMarkers(markdown, replacer);

type RewriteCtx = {
  assets: ReadonlyMap<string, string>;
  pages: ReadonlyMap<string, string>;
  origin: string;
};

type TextEdit = { start: number; end: number; replacement: string };

const encodeMarkdownLinkPath = (fileName: string): string =>
  encodeURIComponent(fileName).replace(/\(/g, '%28').replace(/\)/g, '%29');

const stripImageLayoutQuery = (suffix: string): string => {
  if (!suffix.startsWith('?')) return suffix;
  const hashIdx = suffix.indexOf('#');
  const queryPart = hashIdx === -1 ? suffix.slice(1) : suffix.slice(1, hashIdx);
  const hashPart = hashIdx === -1 ? '' : suffix.slice(hashIdx);
  const params = new URLSearchParams(queryPart);
  params.delete('align');
  params.delete('width');
  params.delete('fullWidth');
  const rest = params.toString();
  return `${rest ? `?${rest}` : ''}${hashPart}`;
};

const rewriteDestinationUrl = (url: string, ctx: RewriteCtx): string | null => {
  const assetMatch = /^nvault-asset:\/\/([^?#]+)([?#].*)?$/i.exec(url);
  if (assetMatch) {
    const mapped = ctx.assets.get(safeDecode(assetMatch[1] ?? '').toLowerCase());
    return mapped ? `${mapped}${stripImageLayoutQuery(assetMatch[2] ?? '')}` : null;
  }
  const pageMatch = /^notion-page:([^?#]+)([?#].*)?$/i.exec(url);
  if (!pageMatch) return null;
  const pageDecoded = safeDecode(pageMatch[1] ?? '');
  const suffix = pageMatch[2] ?? '';
  const norm = normalizeNotionId(pageDecoded) ?? pageDecoded;
  const fileName = ctx.pages.get(norm);
  return fileName
    ? `./${encodeMarkdownLinkPath(fileName)}${suffix}`
    : `${buildDualLinks(norm, '127.0.0.1', 4321, ctx.origin).notionUrl}${suffix}`;
};

const pushLinkEdit = (
  markdown: string,
  link: { start: number; end: number; destSpan?: { start: number; end: number }; url: string },
  ctx: RewriteCtx,
  edits: TextEdit[],
): void => {
  const span = link.destSpan;
  if (!span) return;
  const rewritten = rewriteDestinationUrl(link.url, ctx);
  if (rewritten === null) return;
  const rawFull = markdown.slice(link.start, link.end);
  const isAutolink = rawFull === `<${link.url}>` && (rewritten.startsWith('./') || rewritten.startsWith('../'));
  if (isAutolink) {
    edits.push({ start: link.start, end: link.end, replacement: `[${rewritten}](${rewritten})` });
    return;
  }
  const rawDest = markdown.slice(span.start, span.end);
  const replacement = rawDest.startsWith('<') && rawDest.endsWith('>') ? `<${rewritten}>` : rewritten;
  edits.push({ start: span.start, end: span.end, replacement });
};

const pushDestEdit = (
  markdown: string,
  span: { start: number; end: number } | undefined,
  url: string,
  ctx: RewriteCtx,
  edits: TextEdit[],
): void => {
  if (!span) return;
  const rewritten = rewriteDestinationUrl(url, ctx);
  if (rewritten === null) return;
  const rawDest = markdown.slice(span.start, span.end);
  const replacement = rawDest.startsWith('<') && rawDest.endsWith('>') ? `<${rewritten}>` : rewritten;
  edits.push({ start: span.start, end: span.end, replacement });
};

const applyTextEdits = (text: string, edits: TextEdit[]): string => {
  if (edits.length === 0) return text;
  edits.sort((a, b) => a.start - b.start);
  const parts: string[] = [];
  let cursor = 0;
  for (const edit of edits) {
    if (edit.start < cursor) continue;
    parts.push(text.slice(cursor, edit.start), edit.replacement);
    cursor = edit.end;
  }
  parts.push(text.slice(cursor));
  return parts.join('');
};

export const rewriteExportLinks = (
  markdown: string,
  assetFileById: ReadonlyMap<string, string>,
  fileNameByPageId: ReadonlyMap<string, string>,
  origin: string,
): string => {
  const assets = new Map<string, string>();
  for (const [k, v] of assetFileById) assets.set(k.toLowerCase(), v);
  const ctx: RewriteCtx = { assets, pages: fileNameByPageId, origin };
  const edits: TextEdit[] = [];
  for (const link of collectMarkdownLinkSpans(markdown)) {
    if (!link.isReference) pushLinkEdit(markdown, link, ctx, edits);
  }
  for (const def of collectMarkdownDefinitions(markdown)) {
    pushDestEdit(markdown, def.destSpan, def.url, ctx, edits);
  }
  return applyTextEdits(markdown, edits);
};
