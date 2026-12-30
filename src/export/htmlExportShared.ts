import path from 'node:path';
import {
  findCachedPageMedia,
  PAGE_MEDIA_EXT_MIME,
  pageMediaCacheKey,
  type PageMediaKind,
} from '../assets/pageMedia.js';
import { resolveHumanAssetPath, resolvePublicAssetPath } from '../assets/paths.js';
import { rewriteMarkdownOutsideCode, skipCodeSpan } from '../markdown/index.js';
import { stripSecretMarkersForHumanExport } from '../secrets/redactor.js';
import type { AssetRecord, PageRecord } from '../storage/vaultTypes.js';
import type { HtmlExportMode } from './htmlCleanRedactor.js';

export const BRACKET_SECRET_OPEN = '[secret]';
export const BRACKET_SECRET_CLOSE = '[/secret]';

export const isMarkdownLinkAfterBracket = (text: string, afterOpen: number): boolean => {
  const next = text[afterOpen];
  return next === '(' || next === '[' || next === ':';
};

const unwrapBracketSecretsInChunk = (chunk: string): string => {
  const parts: string[] = [];
  let cursor = 0;
  const lower = chunk.toLowerCase();
  while (cursor < chunk.length) {
    const afterOpen = cursor + BRACKET_SECRET_OPEN.length;
    if (lower.startsWith(BRACKET_SECRET_OPEN, cursor) && !isMarkdownLinkAfterBracket(chunk, afterOpen)) {
      const closeIdx = lower.indexOf(BRACKET_SECRET_CLOSE, afterOpen);
      if (closeIdx !== -1) {
        parts.push(chunk.slice(afterOpen, closeIdx));
        cursor = closeIdx + BRACKET_SECRET_CLOSE.length;
        continue;
      }
    }
    const afterCode = skipCodeSpan(chunk, cursor, chunk.length);
    if (afterCode > cursor) {
      parts.push(chunk.slice(cursor, afterCode));
      cursor = afterCode;
      continue;
    }
    parts.push(chunk[cursor] ?? '');
    cursor += 1;
  }
  return parts.join('');
};

export const unwrapOriginalMarkdown = (markdown: string): string =>
  rewriteMarkdownOutsideCode(stripSecretMarkersForHumanExport(markdown), unwrapBracketSecretsInChunk, {
    blockOnly: true,
  });

export class HtmlExportNotFoundError extends Error {
  readonly pageId: string;
  constructor(pageId: string) {
    super(`Page not found: ${pageId}`);
    this.pageId = pageId;
  }
}

export class HtmlExportLockedError extends Error {
  readonly pageId: string;
  constructor(pageId: string) {
    super(`Page is secret-locked and cannot be exported in clean mode: ${pageId}`);
    this.pageId = pageId;
  }
}

export interface HtmlExportPaths {
  publicAssetsDir: string;
  privateAssetsDir?: string;
}

const EXT_MIME_FALLBACK: Record<string, string> = {
  ...PAGE_MEDIA_EXT_MIME,
  '.jpeg': 'image/jpeg',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.mp4': 'video/mp4',
  '.mp3': 'audio/mpeg',
};

export const isImageIconValue = (icon: string | null | undefined): boolean =>
  typeof icon === 'string' && (icon.startsWith('/') || /^https?:\/\//i.test(icon) || icon.startsWith('attachment:'));

export const inferAssetMime = (mime: string | null | undefined, filePath: string): string => {
  const clean = (mime ?? '').split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (clean && clean !== 'application/octet-stream') return clean;
  return EXT_MIME_FALLBACK[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream';
};

export const resolveLocalAssetFile = (
  asset: AssetRecord,
  mode: HtmlExportMode,
  paths: HtmlExportPaths,
): string | null => {
  if (mode === 'clean' || !paths.privateAssetsDir) return resolvePublicAssetPath(asset, paths);
  return resolveHumanAssetPath(asset, {
    publicAssetsDir: paths.publicAssetsDir,
    privateAssetsDir: paths.privateAssetsDir,
  });
};

export const resolveCachedPageMediaFile = (
  page: PageRecord,
  kind: PageMediaKind,
  mode: HtmlExportMode,
  paths: HtmlExportPaths,
): string | null => {
  if (mode === 'clean' || !paths.privateAssetsDir) return null;
  const raw = kind === 'covers' ? page.cover : page.icon;
  if (!raw) return null;
  if (kind === 'icons' && !isImageIconValue(raw)) return null;
  const key = pageMediaCacheKey(raw, page.origin, page.id);
  return findCachedPageMedia({ privateAssetsDir: paths.privateAssetsDir }, kind, key);
};
