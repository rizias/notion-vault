import type http from 'node:http';
import { z } from 'zod';
import { initProfileFiles, updateProfileLanguage } from '../config/loader.js';
import { parseLanguage } from '../i18n/index.js';
import { renderPageMarkdown } from '../markdown/index.js';
import { computeEffectivelyLockedPageIds } from '../secrets/policy.js';
import { createDriverForServer } from '../sync/driverFactory.js';
import { runSync } from '../sync/engine.js';
import { launchExternalUrl } from './appBrowser.js';
import { sendApiError } from './apiErrors.js';
import { handleAuthRoutes } from './authRoutes.js';
import { getAppVersion } from './buildVersionCheck.js';
import { appendUiErrorLog, ClientErrorPayloadSchema, readUiErrorLog, resolveUiErrorLogPath } from './errorLog.js';
import { isCrossOriginRequest, readBody, type RouteContext, sendJson, summarizePage } from './httpUtils.js';
import { handlePagesRoute } from './pageRoutes.js';
import { collectAllNamesakeWarnings } from './privacyQueries.js';
import { handlePrivacyRoutes } from './privacyRoutes.js';
import { handleProfileRoutes } from './profileRoutes.js';
import { handleAssetRoute, handleDatabaseRoute, handleScopeRoute } from './resourceRoutes.js';
import type { RouteRequest } from './routeRequest.js';
import { handleSecretRoutes, sanitizeFindingForClient } from './secretRoutes.js';
import { SyncConflictError } from './syncCoordinator.js';
import { readSyncOverview, projectProgress } from './syncOverview.js';
import { handleSyncRoutes } from './syncRoutes.js';
import { searchWithOfflineUrlResolution } from './urlSearch.js';
import { handleUserRoutes } from './userRoutes.js';

export { sendJson };

const hasServerCreds = (s: RouteContext['config']['servers'][number]): boolean =>
  s.credentials.tokenV2.set || s.credentials.cookie.set || s.credentials.apiToken.set;

const handleStateRoute = (ctx: RouteContext, res: http.ServerResponse, aiView: boolean): void => {
  const { progress, pageCounts, assetCounts, tabCounts, skippedMetric, favorites } = readSyncOverview(ctx, aiView);
  const globalFps = new Set(ctx.vault.listSecretRules().map((r) => r.fingerprint));
  const pendingFindings = ctx.vault.listPendingFindings().map((f) => sanitizeFindingForClient(f, globalFps));
  const pendingNamesakes = collectAllNamesakeWarnings(ctx, ctx.vault.listUsers()).length;
  sendJson(res, 200, {
    version: getAppVersion(),
    profile: ctx.config.profileName,
    language: ctx.getLanguage(),
    serverStartedMs: ctx.serverStartedMs,
    autoSyncMinutes: ctx.autoSyncMinutes,
    nextAutoSyncAt: ctx.getNextAutoSyncAt(),
    assetMaxBytes: ctx.config.limits.assetMaxBytes.value,
    updateStatus: ctx.getUpdateStatus(),
    scopes: ctx.vault.listScopes(),
    pageCounts,
    assetCounts,
    tabCounts,
    skippedMetric,
    counts: {
      total: pageCounts.total,
      regularPages: pageCounts.regularPages,
      dbRowPages: pageCounts.dbRowPages,
      favorites,
      synced: pageCounts.synced,
      edited: pageCounts.edited,
      diverged: pageCounts.diverged,
      errors: pageCounts.error,
      inaccessible: pageCounts.inaccessible,
      deleted: pageCounts.deleted,
      assetErrors: assetCounts.error,
      findings: pendingFindings.length + pendingNamesakes,
    },
    progress,
    backgroundSyncs: ctx.listBackgroundSyncs().map((entry) => ({
      ...entry,
      progress: projectProgress(entry.progress, aiView),
    })),
    pendingFindings,
    authConfigured: ctx.config.servers.some(hasServerCreds),
    servers: ctx.config.servers.map((s) => ({
      name: s.name,
      kind: s.kind,
      origin: s.origin.value,
      configured: hasServerCreds(s),
    })),
  });
};

const handleSimpleGet = (ctx: RouteContext, url: URL, res: http.ServerResponse): boolean => {
  if (url.pathname === '/api/health') {
    sendJson(res, 200, {
      ok: true,
      app: 'notion-vault',
      version: getAppVersion(),
      pid: process.pid,
      profile: ctx.config.profileName,
      serverStartedMs: ctx.serverStartedMs,
    });
    return true;
  }
  if (url.pathname === '/api/state') {
    if (url.searchParams.get('updates') === '1') sendJson(res, 200, { updateStatus: ctx.getUpdateStatus() });
    else handleStateRoute(ctx, res, url.searchParams.get('view') === 'ai');
    return true;
  }
  if (url.pathname === '/api/tree') {
    const lockedIds = computeEffectivelyLockedPageIds(ctx.vault.db);
    const excludedIds = ctx.vault.computeExcludedPageIds();
    const dbRowDescendants = ctx.vault.listDbRowDescendantIds();
    const scopeRootIds = ctx.vault.listScopeRootIds();
    const pages = ctx.vault
      .listPageSummaries(false)
      .filter((p) => !dbRowDescendants.has(p.id))
      .map((p) =>
        summarizePage(p, lockedIds.has(p.id), excludedIds.has(p.id), ctx.config.profileName, scopeRootIds.has(p.id)),
      );
    sendJson(res, 200, { pages, workspaceNav: ctx.vault.getWorkspaceNav() });
    return true;
  }
  if (url.pathname === '/api/logs/errors') {
    const rawLimit = Number(url.searchParams.get('limit') ?? '50');
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 50;
    sendJson(res, 200, {
      logFile: resolveUiErrorLogPath(ctx.config.paths.stateDir),
      entries: readUiErrorLog(ctx.config.paths.stateDir, limit),
    });
    return true;
  }
  if (url.pathname !== '/api/search') return false;
  const q = url.searchParams.get('q') ?? '';
  const caseFlag = url.searchParams.get('caseSensitive');
  const payload = searchWithOfflineUrlResolution(ctx, q, caseFlag === '1' || caseFlag === 'true');
  sendJson(res, 200, payload);
  return true;
};

const handleNavRefresh = async (ctx: RouteContext, res: http.ServerResponse): Promise<true> => {
  const driver = ctx.driverOverride ?? createDriverForServer(ctx.config);
  const nav = driver.fetchWorkspaceNav ? await driver.fetchWorkspaceNav() : ctx.vault.getWorkspaceNav();
  if (driver.fetchWorkspaceNav) ctx.vault.setWorkspaceNav(nav);
  sendJson(res, 200, { workspaceNav: nav });
  return true;
};

const OpenExternalBodySchema = z.object({ url: z.string().catch('') });
const RenderMarkdownBodySchema = z.object({ markdown: z.string().catch('') });
const LanguageBodySchema = z.object({ language: z.string().catch('') });

const handleMiscPost = async (ctx: RouteContext, route: RouteRequest): Promise<boolean> => {
  const { url, req, res } = route;
  if (url.pathname === '/api/open-external') {
    const { url: targetUrl } = OpenExternalBodySchema.parse(await readBody(req));
    const trimmed = targetUrl.trim();
    if (!/^https?:\/\//i.test(trimmed)) {
      sendApiError(ctx, res, 400, 'http_only_url');
      return true;
    }
    const ok = await launchExternalUrl(trimmed);
    if (ok) sendJson(res, 200, { ok: true });
    else sendApiError(ctx, res, 500, 'external_open_failed');
    return true;
  }
  if (url.pathname === '/api/render-markdown') {
    const { markdown } = RenderMarkdownBodySchema.parse(await readBody(req));
    sendJson(res, 200, renderPageMarkdown(markdown, { language: ctx.getLanguage() }));
    return true;
  }
  if (url.pathname === '/api/workspace-nav/refresh') return handleNavRefresh(ctx, res);
  if (url.pathname === '/api/client-errors') {
    const parsed = ClientErrorPayloadSchema.safeParse(await readBody(req));
    if (!parsed.success) {
      sendApiError(ctx, res, 400, 'invalid_json');
      return true;
    }
    appendUiErrorLog(ctx.config.paths.stateDir, {
      ts: new Date().toISOString(),
      source: parsed.data.source,
      profile: ctx.config.profileName,
      route: parsed.data.route,
      message: parsed.data.message,
      stack: parsed.data.stack,
      componentStack: parsed.data.componentStack,
    });
    sendJson(res, 200, { ok: true });
    return true;
  }
  if (url.pathname !== '/api/shutdown') return false;
  res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    Connection: 'close',
  });
  res.end(JSON.stringify({ ok: true }));
  setTimeout(() => ctx.requestShutdown(), 50);
  return true;
};

const handleBranchSync = async (ctx: RouteContext, route: RouteRequest): Promise<boolean> => {
  if (route.method !== 'POST' || !route.id || route.parts[1] !== 'branches' || route.action !== 'sync') return false;
  const id = route.id;
  try {
    const summary = await ctx.syncCoordinator.runExclusive('branch', (signal) =>
      runSync(
        ctx.vault,
        ctx.config,
        { branchRootId: id, force: true, progress: ctx.progress, signal },
        ctx.driverOverride,
      ),
    );
    sendJson(route.res, 200, summary);
  } catch (error) {
    if (error instanceof SyncConflictError) sendApiError(ctx, route.res, 409, error.code, { mode: error.mode ?? '' });
    else throw error;
  }
  return true;
};

const handleResourceRoute = async (ctx: RouteContext, base: RouteRequest): Promise<boolean> => {
  const section = base.parts[1];
  const route: RouteRequest = {
    ...base,
    id: base.parts[2] ? decodeURIComponent(base.parts[2]) : undefined,
    action: base.parts[3],
  };
  if (section === 'scopes') return handleScopeRoute(ctx, route);
  if (section === 'pages' && route.id) return handlePagesRoute(ctx, route);
  if (section === 'databases' && route.id) return handleDatabaseRoute(ctx, route);
  if (section === 'assets' && route.id) return handleAssetRoute(ctx, route);
  return handleBranchSync(ctx, route);
};

const isSafeHttpMethod = (method: string): boolean => method === 'GET' || method === 'HEAD' || method === 'OPTIONS';
const ALLOWED_LANGS = new Set(['en', 'ru', 'en-us', 'en-gb', 'ru-ru']);

const handleLanguagePut = async (ctx: RouteContext, route: RouteRequest): Promise<void> => {
  const { language: raw } = LanguageBodySchema.parse(await readBody(route.req));
  if (!ALLOWED_LANGS.has(raw.toLowerCase())) {
    sendApiError(ctx, route.res, 400, 'invalid_language');
    return;
  }
  const lang = parseLanguage(raw);
  ctx.setLanguage(lang);
  if (!ctx.config.explicitConfigFile && !ctx.config.profileFileExists) initProfileFiles(ctx.config.profileName);
  updateProfileLanguage(ctx.config, lang);
  ctx.reloadConfig();
  sendJson(route.res, 200, { language: lang });
};

const dispatchCoreRoutes = async (ctx: RouteContext, route: RouteRequest): Promise<boolean> => {
  if (route.method === 'GET' && handleSimpleGet(ctx, route.url, route.res)) return true;
  if (await handleProfileRoutes(ctx, route.method, route.url, route.req, route.res)) return true;
  if (await handleAuthRoutes(ctx, route.method, route.url, route.req, route.res)) return true;
  if (await handleSecretRoutes(ctx, route)) return true;
  if (await handleUserRoutes(ctx, route)) return true;
  if (await handlePrivacyRoutes(ctx, route)) return true;
  return handleSyncRoutes(ctx, route);
};

const dispatchSecondaryRoutes = async (ctx: RouteContext, route: RouteRequest): Promise<boolean> => {
  if (route.method === 'POST' && (await handleMiscPost(ctx, route))) return true;
  if (route.method === 'PUT' && route.url.pathname === '/api/settings/language') {
    await handleLanguagePut(ctx, route);
    return true;
  }
  return handleResourceRoute(ctx, route);
};

export async function dispatchApiRequest(
  ctx: RouteContext,
  req: http.IncomingMessage,
  url: URL,
  res: http.ServerResponse,
): Promise<boolean> {
  const route: RouteRequest = {
    method: req.method ?? 'GET',
    parts: url.pathname.split('/').filter(Boolean),
    url,
    req,
    res,
  };
  if (route.parts[0] !== 'api') return false;
  if (!isSafeHttpMethod(route.method) && isCrossOriginRequest(req, ctx.host, ctx.getPort())) {
    sendApiError(ctx, res, 403, 'cross_origin_rejected');
    return true;
  }
  if ((await dispatchCoreRoutes(ctx, route)) || (await dispatchSecondaryRoutes(ctx, route))) return true;
  sendApiError(ctx, res, 404, 'api_route_not_found');
  return true;
}
