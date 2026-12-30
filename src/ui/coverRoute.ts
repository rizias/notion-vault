import fs from 'node:fs';
import type http from 'node:http';
import path from 'node:path';
import {
  findCachedPageMedia,
  PAGE_MEDIA_EXT_MIME,
  pageMediaCacheKey,
  type PageMediaKind,
} from '../assets/pageMedia.js';
import { formatApiError } from './apiErrors.js';
import type { RouteContext } from './httpUtils.js';

const SANDBOX_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; sandbox",
};

const FALLBACK_ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" ' +
  'stroke="#9b9a97" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
  '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>' +
  '<polyline points="14 2 14 8 20 8"/></svg>';

const FALLBACK_COVER_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 240" preserveAspectRatio="none">' +
  '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">' +
  '<stop offset="0%" stop-color="#e9e9e7"/><stop offset="100%" stop-color="#f4f4f2"/>' +
  '</linearGradient></defs><rect width="1200" height="240" fill="url(#g)"/></svg>';

const sendFallbackSvg = (res: http.ServerResponse, svg: string, cacheControl: string): void => {
  res.writeHead(200, {
    'Content-Type': 'image/svg+xml',
    'Cache-Control': cacheControl,
    ...SANDBOX_HEADERS,
  });
  res.end(svg);
};

const serveCachedOrFallback = (
  ctx: RouteContext,
  kind: PageMediaKind,
  cacheKey: string,
  fallbackSvg: string,
  res: http.ServerResponse,
): void => {
  const cached = findCachedPageMedia(ctx.config.paths, kind, cacheKey);
  if (!cached) {
    sendFallbackSvg(res, fallbackSvg, 'private, no-store');
    return;
  }
  const ext = path.extname(cached).toLowerCase();
  const stream = fs.createReadStream(cached);
  const cleanup = () => {
    if (!res.writableFinished) stream.destroy();
  };
  res.once('close', cleanup);
  stream.once('open', () => {
    if (res.destroyed) {
      stream.destroy();
      return;
    }
    res.writeHead(200, {
      'Content-Type': PAGE_MEDIA_EXT_MIME[ext] ?? 'image/jpeg',
      'Cache-Control': 'private, max-age=86400',
      ...SANDBOX_HEADERS,
    });
    stream.pipe(res);
  });
  stream.once('error', () => {
    res.removeListener('close', cleanup);
    if (!res.headersSent) sendFallbackSvg(res, fallbackSvg, 'private, no-store');
    else res.destroy();
  });
};

export function servePageCover(ctx: RouteContext, pageId: string, res: http.ServerResponse): void {
  const page = ctx.vault.getPage(pageId);
  if (!page || !page.cover) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(formatApiError(ctx.getLanguage(), 'page_not_found'));
    return;
  }
  const key = pageMediaCacheKey(page.cover, page.origin, pageId);
  serveCachedOrFallback(ctx, 'covers', key, FALLBACK_COVER_SVG, res);
}

export function servePageIcon(ctx: RouteContext, pageId: string, res: http.ServerResponse): void {
  const page = ctx.vault.getPage(pageId);
  if (!page || !page.icon) {
    sendFallbackSvg(res, FALLBACK_ICON_SVG, 'private, max-age=600');
    return;
  }
  const key = pageMediaCacheKey(page.icon, page.origin, pageId);
  serveCachedOrFallback(ctx, 'icons', key, FALLBACK_ICON_SVG, res);
}
