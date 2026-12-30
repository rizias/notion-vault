import type { Language } from '../i18n/index.js';
import { NOTION_COLOR_SET } from '../markdown/rules.js';
import { normalizeNotionId } from '../storage/links.js';
import type { DatabaseSchemaColumn } from '../storage/vaultTypes.js';
import type { CleanHtmlDatabase, CleanHtmlRowProperty } from './htmlCleanDb.js';

export interface ExportTocNode {
  id: string;
  title: string;
  emojiIcon: string | null;
  children: ExportTocNode[];
}

export interface FullHtmlDocumentInput {
  language: Language;
  title: string;
  stylesheetHref?: string;
  inlineStyles?: string;
  sidebarHtml?: string;
  coverSrc?: string | null;
  emojiIcon?: string | null;
  imageIconSrc?: string | null;
  metaLine?: string;
  propertiesHtml?: string;
  bodyHtml: string;
  isWide?: boolean;
}

export const escapeHtmlText = (raw: string): string =>
  raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');

export const buildExportPageSlug = (title: string): string => {
  const cleaned = title
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '');
  const capped = cleaned.slice(0, 48).replace(/-+$/g, '');
  return capped || 'page';
};

const buildAsciiPageSlug = (title: string): string => {
  const cleaned = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const capped = cleaned.slice(0, 48).replace(/-+$/g, '');
  return capped || 'page';
};

const buildExportShortId = (pageId: string): string => {
  const norm = normalizeNotionId(pageId) ?? pageId;
  const alnum = norm
    .replaceAll('-', '')
    .replace(/[^a-z0-9]/gi, '')
    .toLowerCase();
  return alnum.slice(-8) || 'page';
};

export const buildExportFileName = (title: string, pageId: string): string =>
  `${buildExportPageSlug(title)}-${buildExportShortId(pageId)}.html`;

export const buildAsciiExportFileName = (title: string, pageId: string): string =>
  `${buildAsciiPageSlug(title)}-${buildExportShortId(pageId)}.html`;

const resolveOptionColorClass = (col: DatabaseSchemaColumn, optName: string): string => {
  const target = optName.trim().toLowerCase();
  const hit = col.options?.find((o) => o.name.trim().toLowerCase() === target);
  const color = hit?.color ? `${hit.color}_background` : '';
  return color && NOTION_COLOR_SET.has(color) ? ` nv-color-${color.replaceAll('_', '-')}` : '';
};

const renderOptionPillsHtml = (col: DatabaseSchemaColumn, raw: string): string => {
  const items = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (items.length === 0) return '';
  return items
    .map((item) => `<span class="nv-db-pill${resolveOptionColorClass(col, item)}">${escapeHtmlText(item)}</span>`)
    .join('');
};

const renderFormattedCellValue = (
  col: DatabaseSchemaColumn,
  raw: string,
  renderInlineMarkdown: (md: string) => string,
): string => {
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  if (col.type === 'checkbox') {
    const checked = trimmed === 'true' || trimmed === '1' || trimmed.toLowerCase() === 'yes';
    return checked ? '✓' : '—';
  }
  if (col.type === 'select' || col.type === 'multi_select' || col.type === 'status') {
    return renderOptionPillsHtml(col, trimmed);
  }
  if (col.type === 'url' && /^https?:\/\//i.test(trimmed)) {
    const esc = escapeHtmlText(trimmed);
    return `<a href="${esc}" target="_blank" rel="noopener noreferrer">${esc}</a>`;
  }
  if (trimmed.includes('](') || trimmed.includes('notion-page:') || trimmed.includes('https://')) {
    return renderInlineMarkdown(trimmed);
  }
  return escapeHtmlText(raw).replace(/\r?\n/g, '<br />');
};

export function renderPropertiesTableHtml(
  props: readonly CleanHtmlRowProperty[],
  renderInlineMarkdown: (md: string) => string,
): string {
  if (props.length === 0) return '';
  const rows = props
    .map(
      (prop) =>
        `<tr><th scope="row">${escapeHtmlText(prop.name)}</th>` +
        `<td>${renderFormattedCellValue(prop.col, prop.value, renderInlineMarkdown)}</td></tr>`,
    )
    .join('');
  return `<table class="nv-props-table"><tbody>${rows}</tbody></table>`;
}

export function renderDatabaseStaticHtml(
  database: CleanHtmlDatabase,
  renderInlineMarkdown: (md: string) => string,
  language: Language,
): string {
  const emptyText = language === 'ru' ? 'Записей нет' : 'No rows';
  const titleHtml = database.title.trim()
    ? `<h3 class="nv-export-db-title">${escapeHtmlText(database.title)}</h3>`
    : '';
  const thead = database.columns.map(({ col }) => `<th scope="col">${escapeHtmlText(col.name)}</th>`).join('');
  if (database.rows.length === 0) {
    const span = Math.max(1, database.columns.length);
    return (
      `${titleHtml}<table class="nv-db-table"><thead><tr>${thead}</tr></thead>` +
      `<tbody><tr><td colspan="${span}">${escapeHtmlText(emptyText)}</td></tr></tbody></table>`
    );
  }
  const tbody = database.rows
    .map((row) => {
      const tds = database.columns
        .map(({ key, col }) => {
          const val = row.cells[key] ?? '';
          if (key === database.titleKey && row.pageId) {
            const label = escapeHtmlText(val || (language === 'ru' ? 'Без названия' : 'Untitled'));
            return `<td><a href="notion-page:${escapeHtmlText(row.pageId)}">${label}</a></td>`;
          }
          return `<td>${renderFormattedCellValue(col, val, renderInlineMarkdown)}</td>`;
        })
        .join('');
      return `<tr>${tds}</tr>`;
    })
    .join('');
  return `${titleHtml}<table class="nv-db-table"><thead><tr>${thead}</tr></thead><tbody>${tbody}</tbody></table>`;
}

const renderTocTreeNodes = (
  nodes: readonly ExportTocNode[],
  activeId: string,
  resolveHref: (id: string) => string,
): string =>
  nodes
    .map((node) => {
      const href = escapeHtmlText(resolveHref(node.id));
      const active = node.id === activeId;
      const cls = active ? 'nv-toc-link is-active' : 'nv-toc-link';
      const aria = active ? ' aria-current="page"' : '';
      const icon = node.emojiIcon ? `<span>${escapeHtmlText(node.emojiIcon)}</span>` : '';
      const link = `<a class="${cls}" href="${href}"${aria}>${icon}<span>${escapeHtmlText(node.title)}</span></a>`;
      if (node.children.length === 0) return `<div class="nv-toc-leaf">${link}</div>`;
      const childrenHtml = renderTocTreeNodes(node.children, activeId, resolveHref);
      return (
        `<details class="nv-toc-branch" open><summary>${link}</summary>` +
        `<div class="nv-toc-children">${childrenHtml}</div></details>`
      );
    })
    .join('');

export function renderSidebarTocHtml(
  tree: readonly ExportTocNode[],
  activeId: string,
  resolveHref: (id: string) => string,
  language: Language,
): string {
  if (tree.length === 0) return '';
  const heading = language === 'ru' ? 'Страницы' : 'Pages';
  const navItems = renderTocTreeNodes(tree, activeId, resolveHref);
  return (
    `<aside class="nv-export-sidebar-wrap">` +
    `<details class="nv-export-sidebar" open>` +
    `<summary>${escapeHtmlText(heading)}</summary>` +
    `<nav class="nv-export-nav" aria-label="${escapeHtmlText(heading)}">${navItems}</nav>` +
    `</details></aside>`
  );
}

const renderHeaderIcon = (emojiIcon?: string | null, imageIconSrc?: string | null): string => {
  if (imageIconSrc) {
    const src = escapeHtmlText(imageIconSrc);
    return `<div class="nv-export-icon"><img class="nv-export-icon-img" src="${src}" alt="" /></div>`;
  }
  if (emojiIcon) {
    return `<div class="nv-export-icon"><span class="nv-export-icon-emoji">${escapeHtmlText(emojiIcon)}</span></div>`;
  }
  return '';
};

export function renderFullHtmlDocument(doc: FullHtmlDocumentInput): string {
  const styleTag = doc.stylesheetHref
    ? `<link rel="stylesheet" href="${escapeHtmlText(doc.stylesheetHref)}" />`
    : `<style>${doc.inlineStyles ?? ''}</style>`;
  const coverHtml = doc.coverSrc
    ? `<div class="nv-export-cover"><img src="${escapeHtmlText(doc.coverSrc)}" alt="" /></div>`
    : '';
  const iconHtml = renderHeaderIcon(doc.emojiIcon, doc.imageIconSrc);
  const metaHtml = doc.metaLine ? `<div class="nv-export-meta">${escapeHtmlText(doc.metaLine)}</div>` : '';
  const articleCls = doc.isWide ? 'nv-export-article is-wide' : 'nv-export-article';
  return [
    '<!doctype html>',
    `<html lang="${doc.language}">`,
    '<head>',
    '  <meta charset="utf-8" />',
    '  <meta name="viewport" content="width=device-width, initial-scale=1" />',
    `  <title>${escapeHtmlText(doc.title)}</title>`,
    `  ${styleTag}`,
    '</head>',
    '<body>',
    `<div class="nv-export-layout">`,
    doc.sidebarHtml ?? '',
    '<main class="nv-export-main">',
    coverHtml,
    `<article class="${articleCls}">`,
    `<header class="nv-export-header">${iconHtml}` +
      `<h1 class="nv-export-title">${escapeHtmlText(doc.title)}</h1>${metaHtml}</header>`,
    doc.propertiesHtml ?? '',
    `<div class="nv-prose">${doc.bodyHtml}</div>`,
    '</article>',
    '</main>',
    '</div>',
    '</body>',
    '</html>',
    '',
  ].join('\n');
}
