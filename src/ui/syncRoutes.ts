import { z } from 'zod';
import { computeEffectivelyLockedPageIds } from '../secrets/policy.js';
import { normalizeNotionId } from '../storage/links.js';
import { retryPendingAssets } from '../sync/assetRetry.js';
import { runSync } from '../sync/engine.js';
import { sendApiError } from './apiErrors.js';
import { readBody, type RouteContext, sendJson, summarizePage } from './httpUtils.js';
import type { RouteRequest } from './routeRequest.js';
import { SyncConflictError } from './syncCoordinator.js';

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

const collectAssetErrors = (ctx: RouteContext, titleById: Map<string, string>) =>
  ctx.vault
    .listAllAssets('error')
    .slice(0, 50)
    .map((a) => ({
      id: a.id,
      pageId: a.pageId,
      pageTitle: titleById.get(a.pageId) ?? a.pageId,
      originalName: a.originalName,
      lastError: a.lastError,
    }));

const sendSyncMap = (ctx: RouteContext, route: RouteRequest): void => {
  const allPages = ctx.vault.listPageSummaries(true);
  const rawPages = allPages.filter((p) => !p.isDatabaseRow);
  const titleById = new Map(allPages.map((p) => [p.id, p.title]));
  const lockedIds = computeEffectivelyLockedPageIds(ctx.vault.db);
  const excludedIds = ctx.vault.computeExcludedPageIds();
  const pages = rawPages.map((p) =>
    summarizePage(p, lockedIds.has(p.id), excludedIds.has(p.id), ctx.config.profileName),
  );
  sendJson(route.res, 200, {
    scopes: ctx.vault.listScopes(),
    exclusions: ctx.vault.listExclusions(),
    pages,
    dbRowPages: allPages.length - rawPages.length,
    assetCounts: ctx.vault.getAssetCounts(),
    assetErrors: collectAssetErrors(ctx, titleById),
    progress: ctx.progress.getSnapshot(),
    autoSyncMinutes: ctx.autoSyncMinutes,
    nextAutoSyncAt: ctx.getNextAutoSyncAt(),
    recentRuns: ctx.vault.listSyncRuns(15),
  });
};

const summarizePageCounts = (ctx: RouteContext) => {
  const allPages = ctx.vault.listPageSummaries(true);
  const regular = allPages.filter((p) => !p.isDatabaseRow);
  const counts = {
    total: allPages.length,
    regularPages: regular.length,
    dbRowPages: allPages.length - regular.length,
    synced: 0,
    edited: 0,
    diverged: 0,
    inaccessible: 0,
    error: 0,
  };
  for (const page of allPages) {
    if (page.syncStatus === 'synced') counts.synced += 1;
    else if (page.syncStatus === 'edited') counts.edited += 1;
    else if (page.syncStatus === 'diverged') counts.diverged += 1;
    else if (page.syncStatus === 'inaccessible') counts.inaccessible += 1;
    else if (page.syncStatus === 'error') counts.error += 1;
  }
  return { counts, titleById: new Map(allPages.map((p) => [p.id, p.title])) };
};

const handleSyncGet = (ctx: RouteContext, route: RouteRequest): boolean => {
  if (route.url.pathname === '/api/sync/status') {
    if (route.url.searchParams.get('lite') === '1') {
      sendJson(route.res, 200, {
        progress: ctx.progress.getSnapshot(),
        backgroundSyncs: ctx.listBackgroundSyncs(),
      });
      return true;
    }
    const { counts, titleById } = summarizePageCounts(ctx);
    sendJson(route.res, 200, {
      progress: ctx.progress.getSnapshot(),
      backgroundSyncs: ctx.listBackgroundSyncs(),
      nextAutoSyncAt: ctx.getNextAutoSyncAt(),
      recentRuns: ctx.vault.listSyncRuns(15),
      assetCounts: ctx.vault.getAssetCounts(),
      assetErrors: collectAssetErrors(ctx, titleById),
      pageCounts: counts,
    });
    return true;
  }
  if (route.url.pathname !== '/api/sync/map') return false;
  sendSyncMap(ctx, route);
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

const handleSyncPost = async (ctx: RouteContext, route: RouteRequest): Promise<boolean> => {
  if (route.url.pathname === '/api/assets/retry') {
    if (!hasConfiguredAuth(ctx)) sendApiError(ctx, route.res, 400, 'notion_not_connected');
    else sendJson(route.res, 200, await retryPendingAssets(ctx.vault, ctx.config, ctx.driverOverride));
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
