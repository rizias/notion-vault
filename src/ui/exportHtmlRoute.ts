import type http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { expandHomePath } from '../config/paths.js';
import { cleanPageTitleForHtml, loadCleanExportContext } from '../export/htmlCleanRedactor.js';
import { buildExportPageSlug } from '../export/htmlExportDocument.js';
import {
  exportHtmlToDisk,
  HtmlExportLockedError,
  type HtmlExportMode,
  HtmlExportNotFoundError,
  renderSinglePageHtml,
  type SinglePageHtmlResult,
} from '../export/htmlExporter.js';
import { normalizeNotionId } from '../storage/links.js';
import { getPageRecord } from '../storage/vaultPages.js';
import { sendApiError } from './apiErrors.js';
import { readBody, type RouteContext, sendJson } from './httpUtils.js';
import type { RouteRequest } from './routeRequest.js';

const ExportHtmlPostSchema = z.object({
  mode: z.enum(['original', 'clean']).default('original'),
  includeSubpages: z.boolean().default(false),
  outDir: z.string().optional(),
});

const formatTimestampSlug = (now = new Date()): string => {
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-` +
    `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  );
};

const buildContentDisposition = (result: Pick<SinglePageHtmlResult, 'fileName' | 'asciiFileName'>): string => {
  const ascii = result.asciiFileName.replace(/["\\]/g, '_');
  if (result.fileName === result.asciiFileName) return `attachment; filename="${ascii}"`;
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(result.fileName)}`;
};

const sendSingleHtmlAttachment = (
  ctx: RouteContext,
  pageId: string,
  mode: HtmlExportMode,
  res: http.ServerResponse,
) => {
  try {
    const rendered = renderSinglePageHtml(ctx.vault.db, ctx.config.paths, {
      pageId,
      mode,
      language: ctx.getLanguage(),
    });
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'private, no-store',
      'Content-Disposition': buildContentDisposition(rendered),
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(rendered.html);
  } catch (error) {
    if (error instanceof HtmlExportNotFoundError) sendApiError(ctx, res, 404, 'page_not_found');
    else if (error instanceof HtmlExportLockedError) sendApiError(ctx, res, 403, 'page_secret_locked');
    else throw error;
  }
};

export function handleExportHtmlGet(ctx: RouteContext, pageId: string, route: RouteRequest): void {
  const rawMode = route.url.searchParams.get('mode') ?? 'original';
  if (rawMode !== 'original' && rawMode !== 'clean') {
    sendApiError(ctx, route.res, 400, 'invalid_export_mode');
    return;
  }
  sendSingleHtmlAttachment(ctx, pageId, rawMode, route.res);
}

const buildDefaultDownloadsExportDir = (ctx: RouteContext, pageId: string, mode: HtmlExportMode): string => {
  const page = getPageRecord(ctx.vault.db, pageId) ?? getPageRecord(ctx.vault.db, normalizeNotionId(pageId) ?? pageId);
  const rawTitle =
    mode === 'clean' && page
      ? cleanPageTitleForHtml(ctx.vault.db, page, loadCleanExportContext(ctx.vault.db, ctx.getLanguage()))
      : (page?.title ?? 'page');
  const slug = buildExportPageSlug(rawTitle);
  return path.join(os.homedir(), 'Downloads', 'notion-vault-html', `${slug}-${formatTimestampSlug()}`);
};

export async function handleExportHtmlPost(ctx: RouteContext, pageId: string, route: RouteRequest): Promise<void> {
  const parsed = ExportHtmlPostSchema.safeParse(await readBody(route.req));
  if (!parsed.success) {
    sendApiError(ctx, route.res, 400, 'invalid_json');
    return;
  }
  const { mode, includeSubpages } = parsed.data;
  const trimmedOut = (parsed.data.outDir ?? '').trim();
  if (trimmedOut.includes('\0')) {
    sendApiError(ctx, route.res, 400, 'invalid_export_outdir');
    return;
  }
  if (!includeSubpages && trimmedOut === '') {
    sendSingleHtmlAttachment(ctx, pageId, mode, route.res);
    return;
  }
  const outPath =
    trimmedOut !== '' ? path.resolve(expandHomePath(trimmedOut)) : buildDefaultDownloadsExportDir(ctx, pageId, mode);
  try {
    const report = exportHtmlToDisk(ctx.vault.db, ctx.config.paths, {
      outPath,
      mode,
      language: ctx.getLanguage(),
      pageId,
      includeSubpages,
    });
    sendJson(route.res, 200, {
      ok: true,
      outPath: report.outPath,
      pageCount: report.pages,
      assetCount: report.assets,
      mode: report.mode,
    });
  } catch (error) {
    if (error instanceof HtmlExportNotFoundError) sendApiError(ctx, route.res, 404, 'page_not_found');
    else if (error instanceof HtmlExportLockedError) sendApiError(ctx, route.res, 403, 'page_secret_locked');
    else throw error;
  }
}
