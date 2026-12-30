import { safeSyncError } from './syncOverview.js';
import fs from 'node:fs';
import type http from 'node:http';
import { pipeline } from 'node:stream/promises';
import { resolveHumanAssetPath, resolvePublicAssetPath, resolveThumbPath } from '../assets/paths.js';
import { generateLazyThumbnail, renderThumbnail } from '../assets/store.js';
import { z } from 'zod';
import { computeNamesakeNameSet } from '../secrets/personRedaction.js';
import {
  collectAssetAffectedPages,
  collectDatabaseAffectedPages,
  isAssetEffectivelySecretDb,
  isPageEffectivelyLocked,
} from '../secrets/policy.js';
import { reconcileBlobTier } from '../secrets/reconcile.js';
import { redactPageDiscussionsForAgentDb } from '../secrets/redactionComments.js';
import { redactDatabaseForAgentDb } from '../secrets/redactionDb.js';
import { syncSearchIndexForPages } from '../secrets/searchIndex.js';
import { normalizeNotionId } from '../storage/links.js';
import { parseDatabaseSchemaStrict, parseSecretColumnsStrict, readStrictStr } from '../storage/rowParsers.js';
import type { PageRecord } from '../storage/vaultStore.js';
import { ensureAssetDownloaded } from '../sync/assetRetry.js';
import { formatApiError, sendApiError } from './apiErrors.js';
import { readBody, type RouteContext, sendJson } from './httpUtils.js';
import type { RouteRequest } from './routeRequest.js';

const ScopeDepthEnum = z.enum(['all', 'smart', 'table_only', 'recent_days']);

const CreateScopeBodySchema = z.object({
  url: z.string().catch(''),
  label: z
    .string()
    .transform((v) => v.trim())
    .transform((v) => (v !== '' ? v : undefined))
    .catch(undefined)
    .optional(),
  serverName: z.string().optional().catch(undefined),
  dbDepth: ScopeDepthEnum.catch('all'),
  dbDays: z.number().positive().catch(30),
});

const UpdateScopeBodySchema = z.object({
  dbDepth: ScopeDepthEnum.optional(),
  dbDays: z.number().positive().optional(),
  label: z
    .string()
    .transform((v) => v.trim())
    .optional(),
});

const handleScopePatch = async (ctx: RouteContext, scopeId: string, route: RouteRequest): Promise<void> => {
  const existing = ctx.vault.listScopes().find((s) => s.id === scopeId);
  if (!existing) {
    sendApiError(ctx, route.res, 404, 'not_found');
    return;
  }
  const parsed = UpdateScopeBodySchema.safeParse(await readBody(route.req));
  if (!parsed.success) {
    sendApiError(ctx, route.res, 400, 'invalid_json');
    return;
  }
  const scope = {
    ...existing,
    ...(parsed.data.dbDepth ? { dbDepth: parsed.data.dbDepth } : {}),
    ...(parsed.data.dbDays ? { dbDays: Math.floor(parsed.data.dbDays) } : {}),
    ...(parsed.data.label ? { label: parsed.data.label } : {}),
  };
  ctx.vault.upsertScope(scope);
  sendJson(route.res, 200, { scope });
};

export function ensureScopeRootStubForLock(ctx: RouteContext, pageId: string): PageRecord | undefined {
  const existing = ctx.vault.getPage(pageId);
  if (existing) return existing;
  const scope = ctx.vault.listScopes().find((s) => s.rootPageId === pageId);
  if (!scope) return undefined;
  const srv = ctx.config.servers.find((s) => s.name === scope.serverName) ?? ctx.config.servers[0];
  ctx.vault.upsertPage({
    id: pageId,
    parentId: null,
    scopeId: scope.id,
    title: scope.label || pageId,
    isDatabaseRow: false,
    databaseId: null,
    isFavorite: false,
    secretLock: 'none',
    isNotionLocked: false,
    agentHint: '',
    baseMarkdown: '',
    localMarkdown: '',
    remoteMarkdown: '',
    remoteVersion: 0,
    remoteCreatedAt: null,
    remoteEditedAt: null,
    createdBy: null,
    lastEditedBy: null,
    syncedAt: null,
    syncStatus: 'synced',
    lastError: null,
    icon: null,
    cover: null,
    origin: srv ? srv.origin.value : 'https://www.notion.so',
    position: 0,
    viewedAt: null,
  });
  return ctx.vault.getPage(pageId);
}

export async function handleScopeRoute(ctx: RouteContext, route: RouteRequest): Promise<boolean> {
  if (route.method === 'GET' && !route.id) {
    sendJson(route.res, 200, { scopes: ctx.vault.listScopes() });
    return true;
  }
  if (route.method === 'POST' && !route.id) {
    const parsed = CreateScopeBodySchema.parse(await readBody(route.req));
    const rootPageId = normalizeNotionId(parsed.url);
    if (!rootPageId) {
      sendApiError(ctx, route.res, 400, 'valid_notion_url_required');
      return true;
    }
    const scope = {
      id: Math.random().toString(16).slice(2, 10),
      serverName: parsed.serverName ?? ctx.config.defaultServer ?? 'main',
      rootPageId,
      label: parsed.label ?? rootPageId,
      dbDepth: parsed.dbDepth,
      dbDays: Math.floor(parsed.dbDays),
      createdAt: new Date().toISOString(),
    };
    ctx.vault.upsertScope(scope);
    sendJson(route.res, 201, { scope });
    return true;
  }
  if (route.method === 'PATCH' && route.id) {
    await handleScopePatch(ctx, route.id, route);
    return true;
  }
  if (route.method === 'DELETE' && route.id) {
    ctx.vault.deleteScope(route.id);
    sendJson(route.res, 200, { ok: true });
    return true;
  }
  return false;
}

const SecretColumnsBodySchema = z.union([
  z.object({ toggleColumn: z.string().min(1), secret: z.boolean() }),
  z.object({ secretColumns: z.array(z.string()) }),
]);

const resolveNextSecretColumns = (
  current: readonly string[],
  input: z.infer<typeof SecretColumnsBodySchema>,
): string[] => {
  if ('secretColumns' in input) return input.secretColumns;
  const next = new Set(current);
  if (input.secret) next.add(input.toggleColumn);
  else next.delete(input.toggleColumn);
  return [...next];
};

const recordDbSecretColumnsAudit = (
  ctx: RouteContext,
  dbId: string,
  prevColumns: string[],
  nextColumns: string[],
): void => {
  const dbRow = ctx.vault.getDatabaseMeta(dbId);
  const detail = nextColumns.map((k) => dbRow?.schema[k]?.name ?? k).join(', ') || 'none';
  ctx.vault.appendPrivacyAudit({
    action: 'db_secret_columns',
    targetLabel: dbRow?.title ?? dbId,
    detail,
    revertJson: JSON.stringify({
      kind: 'db_secret_columns',
      dbId,
      pageId: dbRow?.pageId ?? null,
      prevColumns,
    }),
  });
};

const updateDatabaseSecretColumns = async (ctx: RouteContext, dbId: string, route: RouteRequest): Promise<void> => {
  const parsed = SecretColumnsBodySchema.safeParse(await readBody(route.req));
  if (!parsed.success) {
    sendApiError(ctx, route.res, 400, 'invalid_json');
    return;
  }
  let missing = false;
  let corrupt = false;
  let nextColumns: string[] = [];
  ctx.vault.runInTransaction(() => {
    const rawRow = ctx.vault.db
      .prepare('SELECT schema_json, secret_columns_json FROM databases WHERE id = ?')
      .get(dbId);
    if (!rawRow) {
      missing = true;
      return;
    }
    const colsRaw = readStrictStr(rawRow, 'secret_columns_json');
    const schemaRaw = readStrictStr(rawRow, 'schema_json');
    const strictCols = colsRaw === null ? null : parseSecretColumnsStrict(colsRaw);
    const strictSchema = schemaRaw === null ? null : parseDatabaseSchemaStrict(schemaRaw);
    if ((!strictCols || !strictSchema) && 'toggleColumn' in parsed.data) {
      corrupt = true;
      return;
    }
    const prevColumns = strictCols ?? [];
    nextColumns = resolveNextSecretColumns(prevColumns, parsed.data);
    ctx.vault.setDatabaseSecretColumns(dbId, nextColumns);
    recordDbSecretColumnsAudit(ctx, dbId, prevColumns, nextColumns);
    const affected = collectDatabaseAffectedPages(ctx.vault.db, dbId);
    if (affected.size > 0) {
      syncSearchIndexForPages(ctx.vault.db, [...affected], { uiHost: ctx.host, uiPort: ctx.getPort() });
    }
  });
  if (missing) sendApiError(ctx, route.res, 404, 'database_not_found');
  else if (corrupt) sendApiError(ctx, route.res, 409, 'corrupt_secret_metadata');
  else sendJson(route.res, 200, { secretColumns: nextColumns });
};

const parseDbPagination = (url: URL): { limit: number; offset: number } => {
  const rawLimit = Number(url.searchParams.get('limit') ?? '2000');
  const rawOffset = Number(url.searchParams.get('offset') ?? '0');
  const limit = Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.min(Math.floor(rawLimit), 10_000) : 2000;
  const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? Math.floor(rawOffset) : 0;
  return { limit, offset };
};

const filterRowPersonIds = (
  all: Record<string, Record<string, string[]>>,
  rows: readonly { id: string }[],
): Record<string, Record<string, string[]>> => {
  const out: Record<string, Record<string, string[]>> = {};
  for (const row of rows) {
    const entry = all[row.id];
    if (entry) out[row.id] = entry;
  }
  return out;
};

const buildRowCommentCounts = (
  ctx: RouteContext,
  rows: readonly { id: string; pageId: string }[],
  aiView: boolean,
): Record<string, { open: number; total: number }> => {
  const pageIds = rows.map((r) => r.pageId).filter(Boolean);
  const rawCounts = ctx.vault.countCommentsForPages(pageIds);
  if (Object.keys(rawCounts).length === 0) return {};
  const out: Record<string, { open: number; total: number }> = {};
  for (const row of rows) {
    const raw = rawCounts[row.pageId];
    if (!raw || raw.total <= 0) continue;
    if (!aiView) {
      out[row.id] = raw;
      continue;
    }
    if (isPageEffectivelyLocked(ctx.vault.db, row.pageId)) continue;
    const redacted = redactPageDiscussionsForAgentDb(ctx.vault.db, row.pageId);
    let total = 0;
    let open = 0;
    for (const disc of redacted) {
      const cnt = disc.comments.length;
      total += cnt;
      if (!disc.resolved) open += cnt;
    }
    if (total > 0) out[row.id] = { open, total };
  }
  return out;
};

export async function handleDatabaseRoute(ctx: RouteContext, route: RouteRequest): Promise<boolean> {
  const dbId = route.id ?? '';
  if (route.method === 'POST' && route.action === 'secret-columns') {
    await updateDatabaseSecretColumns(ctx, dbId, route);
    return true;
  }
  if (route.method !== 'GET' || route.action) return false;
  const pageOpts = parseDbPagination(route.url);
  const found = ctx.vault.getDatabase(dbId, pageOpts);
  if (!found) {
    sendApiError(ctx, route.res, 404, 'database_not_found');
    return true;
  }
  if (route.url.searchParams.get('view') === 'ai') {
    const redacted = redactDatabaseForAgentDb(ctx.vault.db, dbId, undefined, pageOpts);
    if (!redacted) {
      sendJson(route.res, 200, {
        database: { ...found.database, title: '[SECRET PAGE]', schema: {}, secretColumns: [] },
        rows: [],
        totalRows: 0,
        users: [],
        rowPersonIds: {},
        rowCommentCounts: {},
      });
      return true;
    }
    const syncedAiIds = ctx.vault.listExistingPageIds(redacted.rows.map((r) => r.pageId).filter(Boolean));
    const rowCommentCounts = buildRowCommentCounts(ctx, redacted.rows, true);
    sendJson(route.res, 200, {
      database: redacted.database,
      rows: redacted.rows.map((row) => ({ ...row, hasPage: syncedAiIds.has(row.pageId) })),
      totalRows: redacted.totalRows,
      users: [],
      rowPersonIds: {},
      rowCommentCounts,
    });
    return true;
  }
  const syncedPageIds = ctx.vault.listExistingPageIds(found.rows.map((r) => r.pageId).filter(Boolean));
  const rows = found.rows.map((row) => ({ ...row, hasPage: syncedPageIds.has(row.pageId) }));
  const allUsers = ctx.vault.listUsers();
  const namesakes = computeNamesakeNameSet(allUsers);
  const users = allUsers.map((u) => ({
    id: u.id,
    name: u.name,
    isSecret: u.isSecret,
    pseudonym: u.pseudonym ?? null,
    hasNamesake: namesakes.has(u.name.trim().toLowerCase()),
  }));
  const rowPersonIds = filterRowPersonIds(ctx.vault.listDatabaseRowPeople(dbId), rows);
  const rowCommentCounts = buildRowCommentCounts(ctx, rows, false);
  sendJson(route.res, 200, {
    database: found.database,
    rows,
    totalRows: found.totalRows,
    users,
    rowPersonIds,
    rowCommentCounts,
  });
  return true;
}

const sendAssetError = (res: http.ServerResponse, message: string, status = 404): null => {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(message);
  return null;
};

const resolveAssetFile = async (
  ctx: RouteContext,
  assetId: string,
  res: http.ServerResponse,
  aiView = false,
): Promise<{ asset: NonNullable<ReturnType<RouteContext['vault']['getAsset']>>; filePath: string } | null> => {
  const initial = ctx.vault.getAsset(assetId);
  if (!initial) return sendAssetError(res, formatApiError(ctx.getLanguage(), 'not_found'));
  if (aiView && isAssetEffectivelySecretDb(ctx.vault.db, initial)) return sendAssetError(res, 'Forbidden', 403);
  const resolvePath = aiView ? resolvePublicAssetPath : resolveHumanAssetPath;
  const existingPath = resolvePath(initial, ctx.config.paths);
  if (existingPath) return { asset: initial, filePath: existingPath };
  const base = formatApiError(ctx.getLanguage(), 'asset_not_found');
  if (aiView && initial.storageZone === 'private') return sendAssetError(res, base);
  const downloaded = await ensureAssetDownloaded(ctx.vault, ctx.config, assetId, ctx.driverOverride, aiView);
  if (!downloaded) return sendAssetError(res, formatApiError(ctx.getLanguage(), 'not_found'));
  if (aiView && isAssetEffectivelySecretDb(ctx.vault.db, downloaded)) {
    return sendAssetError(res, 'Forbidden', 403);
  }
  const fetchedPath = resolvePath(downloaded, ctx.config.paths);
  if (fetchedPath) return { asset: downloaded, filePath: fetchedPath };
  const reason = aiView ? null : safeSyncError(downloaded.lastError);
  return sendAssetError(res, reason ? `${base}: ${reason}` : base);
};

const resolveThumbIfRequested = async (
  ctx: RouteContext,
  asset: NonNullable<ReturnType<RouteContext['vault']['getAsset']>>,
  originalPath: string,
  wantThumb: boolean,
  aiView: boolean,
): Promise<{ target: string | Buffer; contentType: string }> => {
  const fallback = { target: originalPath, contentType: asset.mime ?? 'application/octet-stream' };
  if (!wantThumb) return fallback;
  if (aiView) {
    const preview = await renderThumbnail(originalPath);
    return preview ? { target: preview, contentType: 'image/webp' } : fallback;
  }
  let thumbPath = resolveThumbPath(asset, ctx.config.paths);
  if (!thumbPath && asset.sha256) {
    const generated = await generateLazyThumbnail(originalPath, ctx.config.paths, asset.sha256);
    if (generated) {
      ctx.vault.setAssetThumbName(asset.id, asset.sha256, generated);
      thumbPath = resolveThumbPath({ thumbName: generated }, ctx.config.paths);
    }
  }
  return thumbPath && fs.existsSync(thumbPath) ? { target: thumbPath, contentType: 'image/webp' } : fallback;
};

const serveAsset = async (
  ctx: RouteContext,
  assetId: string,
  wantThumb: boolean,
  res: http.ServerResponse,
  aiView = false,
) => {
  const resolved = await resolveAssetFile(ctx, assetId, res, aiView);
  if (!resolved) return;
  const { target, contentType } = await resolveThumbIfRequested(
    ctx,
    resolved.asset,
    resolved.filePath,
    wantThumb,
    aiView,
  );
  if (aiView) {
    const latest = ctx.vault.getAsset(assetId);
    if (!latest || isAssetEffectivelySecretDb(ctx.vault.db, latest) || latest.revision !== resolved.asset.revision) {
      sendAssetError(res, 'Forbidden', 403);
      return;
    }
  }
  res.writeHead(200, {
    'Content-Type': contentType,
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
  });
  try {
    if (Buffer.isBuffer(target)) res.end(target);
    else await pipeline(fs.createReadStream(target), res);
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
    if (res.destroyed || code === 'ERR_STREAM_PREMATURE_CLOSE') return;
    if (!res.headersSent) sendAssetError(res, formatApiError(ctx.getLanguage(), 'not_found'));
    else res.destroy();
  }
};

const AssetSecretBodySchema = z.object({ isSecret: z.boolean() });

const toggleAssetSecret = async (ctx: RouteContext, assetId: string, route: RouteRequest): Promise<void> => {
  const parsed = AssetSecretBodySchema.safeParse(await readBody(route.req));
  if (!parsed.success) {
    sendApiError(ctx, route.res, 400, 'invalid_json');
    return;
  }
  const nextSecret = parsed.data.isSecret;
  let result: { isSecret: boolean } | null = null;
  let shaToReconcile: { sha256: string; ext: string | null } | null = null;
  ctx.vault.runInTransaction(() => {
    const existing = ctx.vault.getAsset(assetId);
    if (!existing) return;
    const pageLocked = isPageEffectivelyLocked(ctx.vault.db, existing.pageId);
    const keepOverride = pageLocked ? (existing.secretOverride ?? null) : 'show';
    const nextOverride = nextSecret ? 'hide' : keepOverride;
    const nextAuto = nextSecret || pageLocked ? (existing.autoSecretReason ?? null) : null;
    ctx.vault.setAssetSecretDecision({
      assetId,
      isSecret: nextSecret,
      secretOverride: nextOverride,
      autoSecretReason: nextAuto,
    });
    ctx.vault.appendPrivacyAudit({
      action: 'asset_secret',
      targetLabel: existing.originalName || assetId,
      detail: nextSecret ? 'hide' : 'show',
      revertJson: JSON.stringify({
        kind: 'asset_secret',
        assetId,
        pageId: existing.pageId,
        prevIsSecret: existing.isSecret,
        prevOverride: existing.secretOverride ?? null,
        prevAutoReason: existing.autoSecretReason ?? null,
      }),
    });
    if (existing.sha256) shaToReconcile = { sha256: existing.sha256, ext: existing.ext };
    const affectedPages = collectAssetAffectedPages(ctx.vault.db, assetId);
    syncSearchIndexForPages(ctx.vault.db, [...affectedPages], { uiHost: ctx.host, uiPort: ctx.getPort() });
    const updated = { ...existing, isSecret: nextSecret, secretOverride: nextOverride, autoSecretReason: nextAuto };
    result = { isSecret: isAssetEffectivelySecretDb(ctx.vault.db, updated, pageLocked) };
  });
  if (shaToReconcile) {
    const target: { sha256: string; ext: string | null } = shaToReconcile;
    reconcileBlobTier(ctx.vault, ctx.config.paths, target.sha256, target.ext);
  }
  if (!result) sendApiError(ctx, route.res, 404, 'asset_not_found');
  else sendJson(route.res, 200, result);
};

export async function handleAssetRoute(ctx: RouteContext, route: RouteRequest): Promise<boolean> {
  const assetId = route.id ?? '';
  if (route.method === 'GET') {
    const aiView = route.url.searchParams.get('view') === 'ai';
    await serveAsset(ctx, assetId, route.url.searchParams.get('thumb') === '1', route.res, aiView);
    return true;
  }
  if (route.method === 'POST' && route.action === 'secret') {
    await toggleAssetSecret(ctx, assetId, route);
    return true;
  }
  return false;
}
