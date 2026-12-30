import { z } from 'zod';
import { computeEffectivelyLockedPageIds } from '../secrets/policy.js';
import { withReadTransaction } from '../storage/db.js';
import { normalizeNotionId } from '../storage/links.js';
import type { SyncStatus } from '../storage/vaultTypes.js';
import { retryPendingAssets } from '../sync/assetRetry.js';
import { sanitizeDiagnosticError } from '../sync/download.js';
import { runSync } from '../sync/engine.js';
import { sendApiError } from './apiErrors.js';
import { readBody, type RouteContext, sendJson, summarizePage } from './httpUtils.js';
import type { RouteRequest } from './routeRequest.js';
import { SyncConflictError } from './syncCoordinator.js';

import { projectProgress, queryAiDiagnostics, querySyncMap, readSyncOverview } from './syncOverview.js';

const ExclusionBodySchema = z.object({ pageId: z.string().catch(''), reason: z.string().catch('') });
const SyncTriggerBodySchema = z.object({ force: z.boolean().catch(false), async: z.boolean().catch(false) });
const SyncCancelBodySchema = z.object({ profile: z.string().catch('') });

const handleExclusionRoutes = async (ctx: RouteContext, route: RouteRequest): Promise<boolean> => {
  if (route.method === 'GET') {
    sendJson(route.res, 200, { exclusions: ctx.vault.listExclusions() });
    return true;
  }
  if (route.method === 'POST') {
    const body = ExclusionBodySchema.parse(await readBody(route.req));
    const pageId = normalizeNotionId(body.pageId) ?? body.pageId.trim();
    if (!pageId) {
      sendApiError(ctx, route.res, 400, 'page_id_required');
      return true;
    }
    const reason = body.reason.trim() !== '' ? body.reason.trim() : 'user';
    ctx.vault.addExclusion(pageId, reason);
    sendJson(route.res, 201, { ok: true, pageId, reason });
    return true;
  }
  if (route.method === 'DELETE' && route.parts[2]) {
    const id = decodeURIComponent(route.parts[2]);
    const removed = ctx.vault.removeExclusion(id);
    sendJson(route.res, 200, { ok: true, pageId: id, removed, stillExcluded: ctx.vault.isExcluded(id) });
    return true;
  }
  return false;
};

const hasConfiguredAuth = (ctx: RouteContext): boolean =>
  Boolean(ctx.driverOverride) ||
  ctx.config.servers.some((s) => s.credentials.tokenV2.set || s.credentials.cookie.set || s.credentials.apiToken.set);

const handleSyncTrigger = async (ctx: RouteContext, route: RouteRequest): Promise<void> => {
  if (!hasConfiguredAuth(ctx)) {
    sendApiError(ctx, route.res, 400, 'notion_not_connected');
    return;
  }
  if (ctx.vault.listScopes().length === 0) {
    sendApiError(ctx, route.res, 400, 'no_scopes_added');
    return;
  }
  const body = SyncTriggerBodySchema.parse(await readBody(route.req));
  const force = route.url.searchParams.get('force') === '1' || body.force;
  const wantAsync = route.url.searchParams.get('async') === '1' || body.async;
  if (wantAsync) {
    if (!ctx.syncCoordinator.isBusy()) {
      void ctx.syncCoordinator
        .runExclusive('scope', (signal) =>
          runSync(ctx.vault, ctx.config, { progress: ctx.progress, force, signal }, ctx.driverOverride),
        )
        .catch((err: unknown) => ctx.progress.fail(err instanceof Error ? err.message : String(err)));
    }
    sendJson(route.res, 202, {
      started: true,
      progress: ctx.progress.getSnapshot(),
      backgroundSyncs: ctx.listBackgroundSyncs(),
    });
    return;
  }
  try {
    const summary = await ctx.syncCoordinator.runExclusive('scope', (signal) =>
      runSync(ctx.vault, ctx.config, { progress: ctx.progress, force, signal }, ctx.driverOverride),
    );
    sendJson(route.res, 200, summary);
  } catch (error) {
    if (error instanceof SyncConflictError) sendApiError(ctx, route.res, 409, error.code, { mode: error.mode ?? '' });
    else throw error;
  }
};

const parsePaginationParams = (url: URL): { offset: number; limit: number; q: string } => {
  const rawOffset = Number(url.searchParams.get('offset') ?? '0');
  const rawLimit = Number(url.searchParams.get('limit') ?? '50');
  const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? Math.floor(rawOffset) : 0;
  const limit = Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.min(Math.floor(rawLimit), 200) : 50;
  return { offset, limit, q: (url.searchParams.get('q') ?? '').trim() };
};

const ALLOWED_DIAG_STATUSES: readonly SyncStatus[] = ['error', 'inaccessible', 'diverged', 'edited'];

const parseDiagStatuses = (raw: string | null): SyncStatus[] => {
  if (!raw || raw.trim() === '') return ['error', 'inaccessible'];
  const requested = raw.split(',').map((s) => s.trim());
  const valid = ALLOWED_DIAG_STATUSES.filter((s) => requested.includes(s));
  return valid.length > 0 ? valid : ['error', 'inaccessible'];
};

const diagnosticAssets = (
  ctx: RouteContext,
  status: 'error' | 'pending',
  opts: ReturnType<typeof parsePaginationParams>,
  ai: boolean,
) => {
  if (ai) return queryAiDiagnostics(ctx, { status }, opts);
  const page = ctx.vault.listAssetsPageByStatus(status, opts);
  return {
    total: page.total,
    items: page.items.map((a) => ({ ...a, lastError: a.lastError ? sanitizeDiagnosticError(a.lastError) : null })),
  };
};

const sendSyncAssetsPage = (ctx: RouteContext, route: RouteRequest, forcedStatus?: 'error' | 'pending'): void => {
  const status = forcedStatus ?? (route.url.searchParams.get('status') === 'pending' ? 'pending' : 'error');
  const opts = parsePaginationParams(route.url);
  const result = diagnosticAssets(ctx, status, opts, route.url.searchParams.get('view') === 'ai');
  sendJson(route.res, 200, { status, offset: opts.offset, limit: opts.limit, ...result });
};

const sendSyncPagesByStatus = (ctx: RouteContext, route: RouteRequest): void => {
  const statuses = parseDiagStatuses(route.url.searchParams.get('status'));
  const { offset, limit, q } = parsePaginationParams(route.url);
  if (route.url.searchParams.get('view') === 'ai') {
    const page = queryAiDiagnostics(ctx, { statuses }, { offset, limit, q });
    sendJson(route.res, 200, { statuses, offset, limit, ...page });
    return;
  }
  const page = ctx.vault.listPagesByStatusPage(statuses, { offset, limit, q });
  const lockedIds = computeEffectivelyLockedPageIds(ctx.vault.db);
  const excludedIds = ctx.vault.computeExcludedPageIds();
  sendJson(route.res, 200, {
    statuses,
    offset,
    limit,
    total: page.total,
    items: page.items.map((p) => ({
      ...summarizePage(p, lockedIds.has(p.id), excludedIds.has(p.id), ctx.config.profileName),
      isDatabaseRow: p.isDatabaseRow,
      lastError: p.lastError ? sanitizeDiagnosticError(p.lastError) : null,
    })),
  });
};

const handleSyncGet = (ctx: RouteContext, route: RouteRequest): boolean => {
  const { pathname, searchParams } = route.url;
  if (pathname === '/api/sync/asset-errors') return (sendSyncAssetsPage(ctx, route, 'error'), true);
  if (pathname === '/api/sync/assets') return (sendSyncAssetsPage(ctx, route), true);
  if (pathname === '/api/sync/pages') return (sendSyncPagesByStatus(ctx, route), true);
  if (pathname !== '/api/sync/status' && pathname !== '/api/sync/map') return false;
  const ai = searchParams.get('view') === 'ai';
  const backgroundSyncs = ctx.listBackgroundSyncs().map((entry) => ({
    ...entry,
    progress: projectProgress(entry.progress, ai),
  }));
  if (pathname === '/api/sync/status' && searchParams.get('lite') === '1') {
    sendJson(route.res, 200, { progress: projectProgress(ctx.progress.getSnapshot(), ai), backgroundSyncs });
    return true;
  }
  const payload = withReadTransaction(ctx.vault.db, () => {
    const common = { recentRuns: ctx.vault.listSyncRuns(30), nextAutoSyncAt: ctx.getNextAutoSyncAt() };
    if (pathname === '/api/sync/map') {
      const map = querySyncMap(ctx, searchParams);
      return {
        ...common,
        ...map,
        autoSyncMinutes: ctx.autoSyncMinutes,
        assetErrorsTotal: map.assetCounts.error,
        dbRowPages: map.pageCounts.dbRowPages,
      };
    }
    const { progress, pageCounts, assetCounts, tabCounts, skippedMetric, skippedRun } = readSyncOverview(ctx, ai);
    const { items } = diagnosticAssets(ctx, 'error', { offset: 0, limit: 50, q: '' }, ai);
    return {
      ...common,
      progress,
      backgroundSyncs,
      pageCounts,
      assetCounts,
      tabCounts,
      skippedMetric,
      skippedRun,
      assetErrorsTotal: assetCounts.error,
      assetErrors: items,
    };
  });
  sendJson(route.res, 200, payload);
  return true;
};

const handleSyncCancel = async (ctx: RouteContext, route: RouteRequest): Promise<void> => {
  const body = SyncCancelBodySchema.parse(await readBody(route.req));
  const queryProfile = route.url.searchParams.get('profile')?.trim();
  const bodyProfile = body.profile.trim();
  const targetProfile = bodyProfile || queryProfile || ctx.config.profileName;
  if (targetProfile === ctx.config.profileName) {
    await ctx.syncCoordinator.abortAndWait();
    sendJson(route.res, 200, {
      ok: true,
      cancelled: true,
      profile: targetProfile,
      progress: ctx.progress.getSnapshot(),
      backgroundSyncs: ctx.listBackgroundSyncs(),
    });
    return;
  }
  const progress = await ctx.cancelProfileSync(targetProfile);
  sendJson(route.res, 200, {
    ok: true,
    cancelled: progress !== null,
    profile: targetProfile,
    progress: progress ?? ctx.progress.getSnapshot(),
    backgroundSyncs: ctx.listBackgroundSyncs(),
  });
};

const handleAssetsRetryPost = async (ctx: RouteContext, route: RouteRequest): Promise<void> => {
  if (!hasConfiguredAuth(ctx)) {
    sendApiError(ctx, route.res, 400, 'notion_not_connected');
    return;
  }
  const body = SyncTriggerBodySchema.parse(await readBody(route.req));
  const wantAsync = route.url.searchParams.get('async') === '1' || body.async;
  if (wantAsync) {
    if (ctx.syncCoordinator.isBusy()) {
      sendApiError(ctx, route.res, 409, 'sync_busy');
      return;
    }
    void ctx.syncCoordinator
      .runExclusive('assets', (signal) =>
        retryPendingAssets(ctx.vault, ctx.config, ctx.driverOverride, { signal, progress: ctx.progress }),
      )
      .catch((err: unknown) =>
        ctx.progress.fail(sanitizeDiagnosticError(err instanceof Error ? err.message : String(err))),
      );
    sendJson(route.res, 202, {
      started: true,
      progress: ctx.progress.getSnapshot(),
      backgroundSyncs: ctx.listBackgroundSyncs(),
    });
    return;
  }
  sendJson(route.res, 200, await retryPendingAssets(ctx.vault, ctx.config, ctx.driverOverride));
};

const handleSyncPost = async (ctx: RouteContext, route: RouteRequest): Promise<boolean> => {
  if (route.url.pathname === '/api/assets/retry') {
    await handleAssetsRetryPost(ctx, route);
    return true;
  }
  if (route.url.pathname === '/api/sync/cancel') {
    await handleSyncCancel(ctx, route);
    return true;
  }
  if (route.url.pathname !== '/api/sync') return false;
  await handleSyncTrigger(ctx, route);
  return true;
};

export async function handleSyncRoutes(ctx: RouteContext, route: RouteRequest): Promise<boolean> {
  if (route.method === 'GET' && handleSyncGet(ctx, route)) return true;
  if (route.method === 'POST' && (await handleSyncPost(ctx, route))) return true;
  return route.parts[1] === 'exclusions' ? handleExclusionRoutes(ctx, route) : false;
}
