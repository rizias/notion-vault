import type { Token } from 'markdown-it';
import { assetUrl, formatSize, renderAssetControlsSlot, safeDecode } from './media.js';
import type { MarkdownLinkStatus, RenderAssetInfo, RenderLabels, TocHeading } from './types.js';

export const TOC_SENTINEL = '\u0000NV_TOC_SLOT\u0000';

const EN_LABELS: RenderLabels = {
  tocAriaLabel: 'Table of contents',
  tocEmpty: 'Add headings to populate this table of contents',
  toggleFallback: 'Details',
  secretBlockTitle: 'SECRET',
  hiddenFromAi: 'Hidden from AI',
  secretInlineTitle: 'Hidden from AI agents — click to reveal',
  notSynced: 'Not synced',
  noAccess: 'No access',
  codePlaintext: 'text',
  sizeUnits: ['B', 'KB', 'MB'],
  embedKinds: { bookmark: 'Bookmark', embed: 'Embed', link_preview: 'Link preview', video: 'Video' },
};

const RU_LABELS: RenderLabels = {
  tocAriaLabel: 'Оглавление',
  tocEmpty: 'Добавьте заголовки, чтобы здесь появилось оглавление',
  toggleFallback: 'Подробнее',
  secretBlockTitle: 'СЕКРЕТ',
  hiddenFromAi: 'Скрыто от ИИ',
  secretInlineTitle: 'Скрыто от ИИ — нажмите, чтобы показать',
  notSynced: 'Не синхронизирована',
  noAccess: 'Нет доступа',
  codePlaintext: 'текст',
  sizeUnits: ['Б', 'КБ', 'МБ'],
  embedKinds: { bookmark: 'Закладка', embed: 'Встраивание', link_preview: 'Предпросмотр', video: 'Видео' },
};

export const getMarkdownLabels = (lang: 'en' | 'ru' = 'en'): RenderLabels => (lang === 'ru' ? RU_LABELS : EN_LABELS);

export const renderInlineTocHtml = (
  toc: readonly TocHeading[],
  esc: (s: string) => string,
  emptyLabel: string,
  ariaLabel = EN_LABELS.tocAriaLabel,
): string => {
  if (toc.length === 0) {
    return `<nav class="nv-inline-toc is-empty" aria-label="${esc(ariaLabel)}"><span>${esc(emptyLabel)}</span></nav>\n`;
  }
  const minLevel = Math.min(...toc.map((h) => h.level));
  const links = toc
    .map((item) => {
      const pad = Math.max(0, item.level - minLevel) * 20;
      return (
        `<a class="nv-inline-toc-link" href="#${esc(item.anchor)}" style="padding-left:${pad}px">` +
        `${esc(item.text)}</a>`
      );
    })
    .join('');
  return `<nav class="nv-inline-toc" aria-label="${esc(ariaLabel)}">${links}</nav>\n`;
};

export interface LinkAnnotateEnv {
  currentPageId?: string;
  aiView?: boolean;
  profile?: string;
  linkStatuses?: Record<string, MarkdownLinkStatus>;
  assetsById?: Record<string, RenderAssetInfo>;
  labels?: RenderLabels;
}

const isImgIcon = (icon: string | null | undefined): boolean =>
  typeof icon === 'string' && (icon.startsWith('/') || /^https?:\/\//i.test(icon) || icon.startsWith('attachment:'));

const parsePageLinkTarget = (rawRest: string): { pageId: string; isShortcut: boolean; hash: string } => {
  const hashIdx = rawRest.indexOf('#');
  const beforeHash = hashIdx === -1 ? rawRest : rawRest.slice(0, hashIdx);
  const hash = hashIdx === -1 ? '' : rawRest.slice(hashIdx);
  const match = /^([^?#]+)(?:\?([^#]*))?/.exec(beforeHash);
  const idPart = match?.[1] ?? beforeHash;
  const queryPart = match?.[2] ?? '';
  return { pageId: safeDecode(idPart), isShortcut: queryPart.includes('ref=shortcut'), hash };
};

const renderPageRefIcon = (
  pageId: string,
  status: MarkdownLinkStatus | undefined,
  showArrow: boolean,
  esc: (s: string) => string,
  profile?: string,
): string => {
  const icon = status?.icon;
  const iconSuffix = profile ? `?profile=${encodeURIComponent(profile)}` : '';
  const glyph =
    icon && isImgIcon(icon)
      ? `<img class="nv-page-link-img" src="/api/pages/${encodeURIComponent(pageId)}/icon${iconSuffix}" alt="" />`
      : icon
        ? `<span class="nv-page-link-emoji">${esc(icon)}</span>`
        : '<span class="nv-page-link-emoji">📄</span>';
  const arrow = showArrow ? '<span class="nv-page-link-arrow" aria-hidden="true">↗</span>' : '';
  return `<span class="nv-page-link-icon">${glyph}${arrow}</span>`;
};

export const renderLinkOpenPrefix = (
  token: Token,
  env: LinkAnnotateEnv,
  openHtml: string,
  esc: (s: string) => string,
): string => {
  const pageId = token.attrGet('data-page-id');
  if (typeof pageId !== 'string') return openHtml;
  const st = env.linkStatuses?.[pageId];
  const isExplicitShortcut = token.attrGet('data-ref-shortcut') === '1';
  const isDirectChild = Boolean(env.currentPageId && st?.parentId === env.currentPageId);
  const iconHtml = renderPageRefIcon(pageId, st, isExplicitShortcut || !isDirectChild, esc, env.profile);
  return `${openHtml}${iconHtml}<span class="nv-page-link-title">`;
};

const annotateAssetLink = (token: Token, rawRest: string, env: LinkAnnotateEnv): string => {
  const assetId = safeDecode(/^([^?#]+)/.exec(rawRest)?.[1] ?? rawRest);
  const asset = env.assetsById?.[assetId];
  if (asset?.status === 'error' || asset?.status === 'pending') {
    token.attrs = token.attrs?.filter(([key]) => !['href', 'target', 'rel'].includes(key)) ?? null;
    token.attrSet('class', 'nv-file-link is-unavailable');
    token.attrSet('data-asset-id', assetId);
    token.attrSet('aria-disabled', 'true');
    return assetId;
  }
  token.attrSet('href', assetUrl(assetId, env.profile, env.aiView));
  token.attrSet('target', '_blank');
  token.attrSet('rel', 'noopener noreferrer');
  token.attrSet('class', `nv-file-link${asset?.isSecret ? ' is-secret' : ''}`);
  token.attrSet('data-asset-id', assetId);
  return assetId;
};

export const annotateLinkToken = (token: Token, href: string, env: LinkAnnotateEnv): string | null => {
  if (href.startsWith('nvault-asset://')) return annotateAssetLink(token, href.slice('nvault-asset://'.length), env);
  if (!href.startsWith('notion-page:')) return null;
  const { pageId, isShortcut, hash } = parsePageLinkTarget(href.slice('notion-page:'.length));
  const st = env.linkStatuses?.[pageId];
  const status = st?.status ?? 'unsynced';
  token.attrSet('href', `/page/${encodeURIComponent(pageId)}`);
  token.attrSet('data-page-id', pageId);
  if (hash) token.attrSet('data-page-hash', hash);
  token.attrSet('data-link-status', status);
  if (isShortcut) token.attrSet('data-ref-shortcut', '1');
  token.attrSet('class', `nv-internal-link nv-page-link-ref is-${status}`);
  if (st?.lastError) token.attrSet('title', st.lastError);
  return null;
};

const formatAssetCloseSuffix = (assetId: string, env: LinkAnnotateEnv, esc: (s: string) => string): string => {
  const labels = env.labels ?? EN_LABELS;
  const asset = env.assetsById?.[assetId];
  const size = formatSize(asset?.sizeBytes ?? null, labels.sizeUnits);
  const sizeHtml = size ? `<span class="nv-file-size">${esc(size)}</span>` : '';
  return `${sizeHtml}${renderAssetControlsSlot(asset, assetId, 'file', esc)}</span>`;
};

export const formatLinkCloseSuffix = (openTok: Token, env: LinkAnnotateEnv, esc: (s: string) => string): string => {
  const assetId = openTok.attrGet('data-asset-id');
  if (typeof assetId === 'string') return formatAssetCloseSuffix(assetId, env, esc);
  const labels = env.labels ?? EN_LABELS;
  const status = openTok.attrGet('data-link-status');
  if (typeof openTok.attrGet('data-page-id') !== 'string') return '';
  if (status === 'unsynced') return `<span class="nv-link-pill is-unsynced">${esc(labels.notSynced)}</span>`;
  if (status === 'inaccessible') return `<span class="nv-link-pill is-inaccessible">${esc(labels.noAccess)}</span>`;
  return '';
};
