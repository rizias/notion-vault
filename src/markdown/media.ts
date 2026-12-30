import type { RenderAssetInfo } from './types.js';

export const safeDecode = (value: string): string => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

export const formatSize = (
  bytes: number | null,
  units: readonly [string, string, string] = ['B', 'KB', 'MB'],
): string => {
  if (bytes === null || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} ${units[0]}`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} ${units[1]}`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} ${units[2]}`;
};

export const stripDuplicateLeadingTitle = (markdown: string, pageTitle?: string): string => {
  if (!pageTitle) return markdown;
  const trimmedTitle = pageTitle.trim().toLowerCase();
  if (trimmedTitle === '') return markdown;
  const match = /^\s*#\s+([^\r\n]+)(?:(?:\r?\n){1,2}|$)/.exec(markdown);
  if (match?.[1] && match[1].trim().toLowerCase() === trimmedTitle) {
    return markdown.slice(match[0].length);
  }
  return markdown;
};

export const renderAssetControlsSlot = (
  asset: RenderAssetInfo | undefined,
  assetId: string,
  mode: 'image' | 'file',
  esc: (s: string) => string,
): string => {
  const locked = asset?.isSecret === true;
  const reason = locked && asset?.autoSecretReason ? ` data-reason="${esc(asset.autoSecretReason)}"` : '';
  return (
    `<span class="nv-slot-asset-controls not-prose" data-asset-id="${esc(assetId)}" ` +
    `data-is-secret="${locked ? '1' : '0'}" data-mode="${mode}"${reason}></span>`
  );
};

export type ImageAlign = 'left' | 'center' | 'right';

export interface ImageLayoutMeta {
  align?: ImageAlign;
  width?: number;
  fullWidth?: boolean;
}

const isValidAlign = (val: string | null): val is ImageAlign => val === 'left' || val === 'center' || val === 'right';

export const parseAssetImageUrl = (rawAfterScheme: string): { assetId: string; layout: ImageLayoutMeta } => {
  const withoutHash = rawAfterScheme.split('#', 1)[0] ?? rawAfterScheme;
  const qIdx = withoutHash.indexOf('?');
  const assetId = safeDecode(qIdx === -1 ? withoutHash : withoutHash.slice(0, qIdx));
  if (qIdx === -1) return { assetId, layout: {} };
  const params = new URLSearchParams(withoutHash.slice(qIdx + 1));
  const fullFlag = params.get('fullWidth');
  if (fullFlag === '1' || fullFlag === 'true') return { assetId, layout: { fullWidth: true } };
  const alignRaw = params.get('align');
  const widthRaw = params.get('width');
  const widthNum = widthRaw && /^\d+$/.test(widthRaw) ? Math.min(4096, Math.max(16, Number(widthRaw))) : undefined;
  return {
    assetId,
    layout: {
      ...(isValidAlign(alignRaw) ? { align: alignRaw } : {}),
      ...(widthNum !== undefined ? { width: widthNum } : {}),
    },
  };
};

const isGenericAlt = (value: string): boolean =>
  value === '' || /^(image|image\.(png|jpe?g|webp|gif))$/i.test(value.trim());

export interface RenderImageCardInput {
  asset: RenderAssetInfo | undefined;
  aiView?: boolean;
  assetId: string;
  plainAlt: string;
  captionHtml: string;
  layout: ImageLayoutMeta;
  esc: (s: string) => string;
  profile?: string;
}

const buildFigureClasses = (isSecret: boolean, layout: ImageLayoutMeta): string => {
  const classes = ['nv-media-card'];
  if (isSecret) classes.push('is-secret');
  if (layout.fullWidth) {
    classes.push('nv-media-full');
    return classes.join(' ');
  }
  if (layout.align) classes.push(`nv-align-${layout.align}`);
  if (layout.width !== undefined) classes.push('nv-media-sized');
  return classes.join(' ');
};

export function assetUrl(id: string, profile?: string | null, aiView?: boolean, thumb = false): string {
  const params = new URLSearchParams();
  if (thumb) params.set('thumb', '1');
  if (profile) params.set('profile', profile);
  if (aiView) params.set('view', 'ai');
  return `/api/assets/${encodeURIComponent(id)}${params.size ? '?' + params.toString() : ''}`;
}

export const renderImageCardHtml = (input: RenderImageCardInput): string => {
  const { asset, assetId, plainAlt, captionHtml, layout, esc, profile } = input;
  if (asset?.status === 'error' || asset?.status === 'pending') {
    return (
      `<figure class="nv-media-card is-${asset.status}" data-asset-id="${esc(assetId)}" ` +
      `data-asset-status="${asset.status}">` +
      `<div class="nv-media-toolbar not-prose">${renderAssetControlsSlot(asset, assetId, 'image', esc)}</div>` +
      `<figcaption class="nv-media-caption">${plainAlt || esc(asset.originalName)}</figcaption></figure>`
    );
  }
  const fullUrl = assetUrl(assetId, profile, input.aiView);
  const thumbUrl = assetUrl(assetId, profile, input.aiView, true);
  const showCaption = captionHtml.trim() !== '' && !(plainAlt.trim() !== '' && isGenericAlt(plainAlt));
  const caption = showCaption ? `<figcaption class="nv-media-caption">${captionHtml}</figcaption>` : '';
  const cls = buildFigureClasses(asset?.isSecret === true, layout);
  const styleAttr = !layout.fullWidth && layout.width !== undefined ? ` style="width:${layout.width}px"` : '';
  return (
    `<figure class="${cls}" data-asset-id="${esc(assetId)}"${styleAttr}>` +
    `<div class="nv-media-toolbar not-prose">${renderAssetControlsSlot(asset, assetId, 'image', esc)}</div>` +
    `<img src="${thumbUrl}" alt="${plainAlt}" loading="lazy" data-full-src="${fullUrl}" />` +
    `${caption}</figure>`
  );
};

const fileBadgeMeta = (asset: RenderAssetInfo | undefined): { prefix: string; iconCls: string } => {
  const isPdf = asset?.mime === 'application/pdf' || /\.pdf$/i.test(asset?.originalName ?? '');
  if (asset?.isSecret) return { prefix: '🔒', iconCls: 'nv-file-icon' };
  return isPdf ? { prefix: 'PDF', iconCls: 'nv-file-icon is-pdf' } : { prefix: '📎', iconCls: 'nv-file-icon' };
};

export const renderFileCardPrefix = (
  asset: RenderAssetInfo | undefined,
  assetId: string,
  openTagHtml: string,
  esc: (s: string) => string,
): string => {
  const { prefix, iconCls } = fileBadgeMeta(asset);
  const secretCls = asset?.isSecret ? ' is-secret' : '';
  const status = asset?.status === 'error' || asset?.status === 'pending' ? asset.status : '';
  const cls = status ? ` is-${status}` : '';
  const attr = status ? ` data-asset-status="${status}"` : '';
  return (
    `<span class="nv-file-card${cls}${secretCls}" data-asset-id="${esc(assetId)}"${attr}>` +
    `<span class="${iconCls}">${prefix}</span>${openTagHtml}`
  );
};
