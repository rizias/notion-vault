import type http from 'node:http';
import { buildDiffBundle } from '../diff/merge3.js';
import {
  collectMarkdownLinkSpans,
  decodeMarkdownDestination,
  highlightSecretPeopleHtml,
  highlightSecretPhrasesHtml,
  projectVisibleMarkdown,
  type RenderAssetInfo,
  renderPageMarkdown,
  rewriteMarkdownOutsideCode,
} from '../markdown/index.js';
import { z } from 'zod';
import {
  computeEffectiveHiddenUserMap,
  computeNamesakeNameSet,
  detectPageNamesakeWarnings,
  getUserPlaceholder,
} from '../secrets/personRedaction.js';
import {
  collectAssetAffectedPages,
  collectLockAffectedPages,
  computeEffectivelyLockedPageIds,
  isPageEffectivelyLocked,
} from '../secrets/policy.js';
import { redactPageDiscussionsForAgentDb } from '../secrets/redactionComments.js';
import { redactPageForAgentDb } from '../secrets/redactionCore.js';
import { loadAssetNameRedactor } from '../secrets/redactionMetadata.js';
import { reconcileAssetsForPage } from '../secrets/reconcile.js';
import { syncSearchIndexForPages } from '../secrets/searchIndex.js';
import { buildDualLinks, normalizeNotionId } from '../storage/links.js';
import type { PageRecord, SecretLock } from '../storage/vaultStore.js';
import { runSync } from '../sync/engine.js';
import { projectAsset } from './syncOverview.js';
import { sendApiError } from './apiErrors.js';
import { servePageCover, servePageIcon } from './coverRoute.js';
import { handleExportHtmlGet, handleExportHtmlPost } from './exportHtmlRoute.js';
import { handleAgentHintPut, handleHiddenBlockPost, handlePageHistoryRoute } from './historyRoute.js';
import { isImageIcon, readBody, type RouteContext, sendJson } from './httpUtils.js';
import { computePageRevisionStamp, handlePageEditRequest, handleResolveAction } from './pageResolve.js';
import { ensureScopeRootStubForLock } from './resourceRoutes.js';
import type { RouteRequest } from './routeRequest.js';
import { buildRowPropertiesPayload, buildVirtualDatabaseRowDetail } from './rowPropertiesPayload.js';
import { enrichFindingForHumanClient } from './secretRoutes.js';
import { SyncConflictError } from './syncCoordinator.js';

const safeDecodeId = (raw: string): string => {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
};

const collectReferencedPageIds = (markdown: string): string[] => {
  const ids = new Set<string>();
  const addId = (raw: string) => {
    const decoded = safeDecodeId(raw);
    const id = normalizeNotionId(decoded) ?? decoded;
    if (id) ids.add(id);
  };
  for (const link of collectMarkdownLinkSpans(markdown)) {
    const match = /^notion-page:([^?#]+)/i.exec(link.url);
    if (match?.[1]) addId(match[1]);
  }
  rewriteMarkdownOutsideCode(markdown, (chunk) => {
    for (const match of chunk.matchAll(/notion-page:([^)\s?#"'<>]+)/gi)) {
      if (match[1]) addId(decodeMarkdownDestination(match[1]));
    }
    return chunk;
  });
  return [...ids];
};

const renderPageBody = (ctx: RouteContext, page: PageRecord, assetsById: Record<string, RenderAssetInfo>) => {
  const storedBlocks = ctx.vault.listPageBlocks(page.id);
  const useBlocks = storedBlocks.length > 0 && storedBlocks.map((b) => b.markdown).join('\n\n') === page.localMarkdown;
  const linkStatuses = ctx.vault.resolveLinkStatuses(collectReferencedPageIds(page.localMarkdown), (id) =>
    isPageEffectivelyLocked(ctx.vault.db, id),
  );
  return renderPageMarkdown(page.localMarkdown, {
    pageTitle: page.title,
    currentPageId: page.id,
    profile: ctx.config.profileName,
    language: ctx.getLanguage(),
    linkStatuses,
    assetsById,
    ...(useBlocks ? { blocks: storedBlocks, hiddenBlockIds: ctx.vault.listHiddenBlockIds(page.id) } : {}),
  });
};

const isSingleDatabasePageMarkdown = (markdown: string): boolean => /^:::database\s+\S+\s*$/.test(markdown.trim());

const resolvePageLayout = (ctx: RouteContext, page: PageRecord) => {
  const stored = ctx.vault.getPageLayout(page.id);
  const fullDb = stored?.pageType === 'collection_view_page' || isSingleDatabasePageMarkdown(page.localMarkdown);
  return {
    pageType: fullDb ? 'collection_view_page' : (stored?.pageType ?? 'page'),
    isFullWidth: Boolean(stored?.isFullWidth) || fullDb,
  };
};

const buildPagePayload = (
  ctx: RouteContext,
  page: PageRecord,
  pageLocked: boolean,
  viewedAt: string,
  secretNames: ReadonlySet<string>,
) => {
  const links = buildDualLinks(page.id, ctx.host, ctx.getPort(), page.origin);
  const pq = `?profile=${encodeURIComponent(ctx.config.profileName)}`;
  const encId = encodeURIComponent(page.id);
  const isSecretAuthor = (name: string | null | undefined) =>
    Boolean(name && secretNames.has(name.trim().toLowerCase()));
  const layout = resolvePageLayout(ctx, page);
  const { id, parentId, title, icon, isFavorite, secretLock, syncStatus, syncedAt, remoteEditedAt, lastError, cover } =
    page;
  const { localMarkdown, baseMarkdown, remoteMarkdown } = page;
  const iconUrl = isImageIcon(icon) ? `/api/pages/${encId}/icon${pq}` : null;
  const coverUrl = cover ? `/api/pages/${encId}/cover${pq}` : null;
  const createdBy = page.createdBy ?? null;
  const lastEditedBy = page.lastEditedBy ?? null;
  return {
    ...{ id, parentId, title, icon, iconUrl, isFavorite, secretLock, isSecretLocked: pageLocked },
    ...{ isNotionLocked: Boolean(page.isNotionLocked), ...layout, agentHint: page.agentHint ?? '' },
    ...{
      isExcluded: ctx.vault.isExcluded(page.id),
      syncStatus,
      syncedAt,
      remoteCreatedAt: page.remoteCreatedAt ?? null,
    },
    ...{ remoteEditedAt, createdBy, createdBySecret: isSecretAuthor(createdBy), lastEditedBy },
    ...{ lastEditedBySecret: isSecretAuthor(lastEditedBy), viewedAt, lastError, localMarkdown, baseMarkdown },
    ...{ remoteMarkdown, ...links, cover, coverUrl },
  };
};

const collectPageUsersMeta = (ctx: RouteContext, page: PageRecord, commentAuthorIds: ReadonlySet<string>) => {
  const allUsers = ctx.vault.listUsers();
  const namesakes = computeNamesakeNameSet(allUsers);
  const overrides = ctx.vault.listPageUserOverrides(page.id);
  const overrideMap = new Map(overrides.map((o) => [o.userId, o.mode]));
  const hiddenMap = computeEffectiveHiddenUserMap(allUsers, overrides);
  const authors = ctx.vault.getPageAuthors(page.id);
  const lowerMd = page.localMarkdown.toLowerCase();
  const onPage = allUsers.filter((u) => {
    if (overrideMap.has(u.id) || commentAuthorIds.has(u.id)) return true;
    if (authors.createdById === u.id || authors.lastEditedById === u.id) return true;
    const name = u.name.trim().toLowerCase();
    return Boolean(name && (lowerMd.includes(`@${name}`) || lowerMd.includes(name)));
  });
  const pageUsers = onPage.map((u) => ({
    id: u.id,
    name: u.name,
    isSecret: u.isSecret,
    pseudonym: u.pseudonym ?? null,
    localOverride: overrideMap.get(u.id) ?? null,
    effectiveSecret: hiddenMap.has(u.id),
    hasNamesake: namesakes.has(u.name.trim().toLowerCase()),
  }));
  const namesakeWarnings = detectPageNamesakeWarnings(ctx.vault.db, page.id, page.localMarkdown, allUsers);
  return { allUsers, hiddenMap, pageUsers, namesakeWarnings };
};

const buildDiscussionsPayload = (
  ctx: RouteContext,
  page: PageRecord,
  rawDiscussions: ReturnType<RouteContext['vault']['listPageDiscussions']>,
  opts: {
    aiView: boolean;
    hiddenMap: ReturnType<typeof computeEffectiveHiddenUserMap>;
    secretPhrases: ReturnType<RouteContext['vault']['listSecretPhrasesForPage']>;
    secretPeopleTerms: readonly string[];
    assetsById: Record<string, RenderAssetInfo>;
  },
) => {
  const renderOpts = {
    pageTitle: page.title,
    aiView: opts.aiView,
    currentPageId: page.id,
    profile: ctx.config.profileName,
    language: ctx.getLanguage(),
    assetsById: opts.assetsById,
  };
  return rawDiscussions.map((disc) => ({
    id: disc.id,
    blockId: disc.blockId,
    context: disc.context,
    resolved: disc.resolved,
    position: disc.position,
    comments: disc.comments.map((c) => {
      const rendered = renderPageMarkdown(c.markdown, renderOpts);
      const html = opts.aiView
        ? rendered.html
        : highlightSecretPeopleHtml(highlightSecretPhrasesHtml(rendered.html, opts.secretPhrases), [
            ...opts.secretPeopleTerms,
          ]);
      const hiddenUser = !opts.aiView && c.authorId ? opts.hiddenMap.get(c.authorId) : undefined;
      const { id, authorName, markdown, createdAt, editedAt } = c;
      return {
        id,
        authorId: opts.aiView ? null : c.authorId,
        authorName,
        authorSecret: Boolean(hiddenUser),
        authorPseudonym: hiddenUser?.pseudonym ?? null,
        markdown,
        html,
        createdAt,
        editedAt,
      };
    }),
  }));
};

const collectExtraPersonIds = (
  rawDiscussions: ReturnType<RouteContext['vault']['listPageDiscussions']>,
  rowPersonIds: Record<string, string[]>,
  aiView: boolean,
): Set<string> => {
  if (aiView) return new Set();
  const commentIds = rawDiscussions.flatMap((d) =>
    d.comments.map((c) => c.authorId).filter((id): id is string => Boolean(id)),
  );
  const propIds = Object.values(rowPersonIds).flat();
  return new Set([...commentIds, ...propIds]);
};

const collectSecretPeopleTerms = (hiddenMap: ReturnType<typeof computeEffectiveHiddenUserMap>): string[] =>
  [...hiddenMap.values()].flatMap((u) => [
    ...(u.name.trim() ? [`@${u.name.trim()}`, u.name.trim()] : []),
    ...(u.email?.trim() ? [u.email.trim()] : []),
  ]);

const buildFindingsPayload = (ctx: RouteContext, page: PageRecord, aiView: boolean) => {
  if (aiView) return [];
  const pageFindings = ctx.vault.listFindingsForPage(page.id);
  const globalFps = new Set(ctx.vault.listSecretRules().map((r) => r.fingerprint));
  const boundaries = new Map(ctx.vault.listFindingBoundaries().map((b) => [b.fingerprint, b.boundary]));
  const projection =
    pageFindings.length > 0 ? projectVisibleMarkdown(page.localMarkdown.replace(/\r\n/g, '\n')) : undefined;
  return pageFindings.map((f) =>
    enrichFindingForHumanClient(f, page.localMarkdown, boundaries, globalFps, { pageTitle: page.title, projection }),
  );
};

const resolveAiMaskedAuthor = (
  rawName: string | null | undefined,
  authorId: string | null | undefined,
  hiddenMap: ReturnType<typeof computeEffectiveHiddenUserMap>,
  pageLocked: boolean,
): string | null => {
  if (pageLocked) return null;
  if (authorId && hiddenMap.has(authorId)) {
    const u = hiddenMap.get(authorId);
    return u ? getUserPlaceholder(u) : '[REDACTED:person]';
  }
  const lower = rawName?.trim().toLowerCase();
  if (!lower) return rawName ?? null;
  for (const u of hiddenMap.values()) {
    if (u.name.trim().toLowerCase() === lower || u.email?.trim().toLowerCase() === lower) return getUserPlaceholder(u);
  }
  return rawName ?? null;
};

const buildPageAssetsPayload = (ctx: RouteContext, pageId: string, pageLocked: boolean, aiView: boolean) => {
  const assets = ctx.vault.listAssetsForPage(pageId);
  const redactName = aiView && assets.length ? loadAssetNameRedactor(ctx.vault.db, pageId) : undefined;
  return assets.map((a) => projectAsset(ctx.vault.db, a, pageLocked, redactName));
};

const buildBreadcrumbsAndBacklinks = (ctx: RouteContext, pageId: string, aiView: boolean) => {
  const pq = `?profile=${encodeURIComponent(ctx.config.profileName)}`;
  const lockedIds = aiView ? computeEffectivelyLockedPageIds(ctx.vault.db) : undefined;
  const breadcrumbs = ctx.vault
    .getBreadcrumbs(pageId)
    .map((c) =>
      lockedIds?.has(c.id)
        ? { ...c, title: '[SECRET PAGE]', icon: null, iconUrl: null }
        : { ...c, iconUrl: isImageIcon(c.icon) ? `/api/pages/${encodeURIComponent(c.id)}/icon${pq}` : null },
    );
  const rawBacklinks = ctx.vault.getBacklinks(pageId);
  return { breadcrumbs, backlinks: lockedIds ? rawBacklinks.filter((b) => !lockedIds.has(b.id)) : rawBacklinks };
};

const buildRenderedAndPagePayload = (
  ctx: RouteContext,
  page: PageRecord,
  params: {
    aiView: boolean;
    pageLocked: boolean;
    viewedAt: string;
    hiddenMap: ReturnType<typeof computeEffectiveHiddenUserMap>;
    secretPhrases: ReturnType<RouteContext['vault']['listSecretPhrasesForPage']>;
    secretPeopleTerms: readonly string[];
    assetsById: Record<string, RenderAssetInfo>;
  },
) => {
  const secretNames = new Set([...params.hiddenMap.values()].map((u) => u.name.trim().toLowerCase()).filter(Boolean));
  const basePayload = buildPagePayload(ctx, page, params.pageLocked, params.viewedAt, secretNames);
  if (!params.aiView) {
    const rendered = renderPageBody(ctx, page, params.assetsById);
    const html = highlightSecretPeopleHtml(
      highlightSecretPhrasesHtml(rendered.html, params.secretPhrases),
      params.secretPeopleTerms,
    );
    return { pagePayload: basePayload, html, toc: rendered.toc };
  }
  const agentView = redactPageForAgentDb(ctx.vault.db, page.id, { uiHost: ctx.host, uiPort: ctx.getPort() });
  const aiMd = !agentView || agentView.isSecretLocked ? '[SECRET PAGE]' : agentView.redactedMarkdown;
  const aiTitle = agentView?.title ?? '[SECRET PAGE]';
  const rendered = renderPageMarkdown(aiMd, {
    pageTitle: aiTitle,
    aiView: true,
    currentPageId: page.id,
    profile: ctx.config.profileName,
    language: ctx.getLanguage(),
    assetsById: params.assetsById,
  });
  const authors = ctx.vault.getPageAuthors(page.id);
  const pagePayload = {
    ...basePayload,
    title: aiTitle,
    createdBy: resolveAiMaskedAuthor(page.createdBy, authors.createdById, params.hiddenMap, params.pageLocked),
    lastEditedBy: resolveAiMaskedAuthor(page.lastEditedBy, authors.lastEditedById, params.hiddenMap, params.pageLocked),
    lastError: null,
    localMarkdown: aiMd,
    baseMarkdown: aiMd,
    remoteMarkdown: aiMd,
  };
  return { pagePayload, html: rendered.html, toc: rendered.toc };
};

const sendPageDetail = (ctx: RouteContext, pageId: string, res: http.ServerResponse, aiView = false): void => {
  const page = ctx.vault.getPage(pageId);
  if (!page) {
    const virtual = buildVirtualDatabaseRowDetail(ctx, pageId, aiView);
    if (virtual) sendJson(res, 200, virtual);
    else sendApiError(ctx, res, 404, 'page_not_found');
    return;
  }
  const viewedAt = new Date().toISOString();
  ctx.vault.touchPageViewedAt(page.id, viewedAt);
  const pageLocked = isPageEffectivelyLocked(ctx.vault.db, page.id);
  const assets = buildPageAssetsPayload(ctx, page.id, pageLocked, aiView);
  const assetsById: Record<string, RenderAssetInfo> = Object.fromEntries(assets.map((a) => [a.id, a]));
  const rawDiscussions = aiView
    ? redactPageDiscussionsForAgentDb(ctx.vault.db, page.id)
    : ctx.vault.listPageDiscussions(page.id);
  const rowProperties = buildRowPropertiesPayload(ctx, page, aiView);
  const { hiddenMap, pageUsers, namesakeWarnings } = collectPageUsersMeta(
    ctx,
    page,
    collectExtraPersonIds(rawDiscussions, rowProperties?.personIds ?? {}, aiView),
  );
  const secretPhrases = ctx.vault.listSecretPhrasesForPage(page.id);
  const secretPeopleTerms = collectSecretPeopleTerms(hiddenMap);
  const { pagePayload, html, toc } = buildRenderedAndPagePayload(ctx, page, {
    aiView,
    pageLocked,
    viewedAt,
    hiddenMap,
    secretPhrases,
    secretPeopleTerms,
    assetsById,
  });
  sendJson(res, 200, {
    profile: ctx.config.profileName,
    revisionStamp: computePageRevisionStamp(page),
    aiView,
    page: pagePayload,
    html,
    toc,
    ...buildBreadcrumbsAndBacklinks(ctx, page.id, aiView),
    findings: buildFindingsPayload(ctx, page, aiView),
    secretPhrases: aiView ? [] : secretPhrases,
    pageUsers,
    namesakeWarnings,
    assets,
    orphanAssets: assets.filter((a) => !page.localMarkdown.includes(`nvault-asset://${a.id}`)),
    rowProperties,
    discussions: buildDiscussionsPayload(ctx, page, rawDiscussions, {
      aiView,
      hiddenMap,
      secretPhrases,
      secretPeopleTerms,
      assetsById,
    }),
  });
};

const SecretLockBodySchema = z.object({ lock: z.enum(['none', 'page', 'branch']) });

const handleSecretLockPost = async (ctx: RouteContext, pageId: string, route: RouteRequest): Promise<void> => {
  const parsed = SecretLockBodySchema.safeParse(await readBody(route.req));
  if (!parsed.success) return sendApiError(ctx, route.res, 400, 'invalid_json');
  const lock: SecretLock = parsed.data.lock;
  const uiOpts = { uiHost: ctx.host, uiPort: ctx.getPort() };
  const affectedForAssets = ctx.vault.runInTransaction(() => {
    const summary = ctx.vault.getPageSummary(pageId);
    const prevLock = summary?.secretLock ?? 'none';
    const { affected, refs } = collectLockAffectedPages(ctx.vault.db, pageId);
    ctx.vault.updatePageSecretLock(pageId, lock);
    ctx.vault.appendPrivacyAudit({
      action: 'page_secret_lock',
      targetLabel: summary?.title ?? pageId,
      detail: `${prevLock} -> ${lock}`,
      revertJson: JSON.stringify({ kind: 'page_secret_lock', pageId, prevLock }),
    });
    const assetRefs = [...affected].flatMap((id) =>
      ctx.vault.listAssetsForPage(id).flatMap((a) => [...collectAssetAffectedPages(ctx.vault.db, a.id)]),
    );
    syncSearchIndexForPages(ctx.vault.db, [...new Set([...affected, ...refs, ...assetRefs])], uiOpts);
    return [...affected];
  });
  for (const id of affectedForAssets) reconcileAssetsForPage(ctx.vault, ctx.config.paths, id, true);
  sendJson(route.res, 200, { secretLock: lock, isSecretLocked: isPageEffectivelyLocked(ctx.vault.db, pageId) });
};

const handlePageSyncPost = async (ctx: RouteContext, pageId: string, res: http.ServerResponse): Promise<void> => {
  try {
    const summary = await ctx.syncCoordinator.runPageSync(pageId, (signal) =>
      runSync(ctx.vault, ctx.config, { pageId, force: true, signal }, ctx.driverOverride),
    );
    sendJson(res, 200, summary);
  } catch (error) {
    if (error instanceof SyncConflictError) sendApiError(ctx, res, 409, error.code, { mode: error.mode ?? '' });
    else throw error;
  }
};

const PageUserOverrideSchema = z.object({ userId: z.string().min(1), mode: z.enum(['show', 'hide', 'inherit']) });

const handlePageUserOverridePost = async (ctx: RouteContext, pageId: string, route: RouteRequest): Promise<void> => {
  const parsed = PageUserOverrideSchema.safeParse(await readBody(route.req));
  if (!parsed.success) return sendApiError(ctx, route.res, 400, 'invalid_json');
  const { userId, mode } = parsed.data;
  const user = ctx.vault.getUser(userId);
  if (!user) return sendApiError(ctx, route.res, 404, 'not_found');
  const uiOpts = { uiHost: ctx.host, uiPort: ctx.getPort() };
  ctx.vault.runInTransaction(() => {
    const prevMode = ctx.vault.listPageUserOverrides(pageId).find((o) => o.userId === userId)?.mode ?? null;
    if (mode === 'inherit') ctx.vault.deletePageUserOverride(pageId, userId);
    else {
      ctx.vault.setPageUserOverride(pageId, userId, mode);
      if (mode === 'hide') ctx.vault.ensureUserPseudonym(userId);
    }
    ctx.vault.appendPrivacyAudit({
      action: 'page_user_override',
      targetLabel: user.name || user.id,
      detail: `${mode} on ${pageId}`,
      revertJson: JSON.stringify({ kind: 'page_user_override', pageId, userId, prevMode }),
    });
    syncSearchIndexForPages(ctx.vault.db, [pageId], uiOpts);
  });
  reconcileAssetsForPage(ctx.vault, ctx.config.paths, pageId);
  const assetRefs = ctx.vault
    .listAssetsForPage(pageId)
    .flatMap((a) => [...collectAssetAffectedPages(ctx.vault.db, a.id)]);
  syncSearchIndexForPages(ctx.vault.db, [...new Set([pageId, ...assetRefs])], uiOpts);
  sendJson(route.res, 200, { ok: true, userId, mode });
};

const handlePageActionPost = async (ctx: RouteContext, pageId: string, route: RouteRequest): Promise<boolean> => {
  if (route.action === 'sync') return (await handlePageSyncPost(ctx, pageId, route.res), true);
  if (route.action === 'resolve') return (handleResolveAction(ctx, pageId, await readBody(route.req), route.res), true);
  if (route.action === 'export-html') return (await handleExportHtmlPost(ctx, pageId, route), true);
  const existing = route.action === 'secret-lock' ? ensureScopeRootStubForLock(ctx, pageId) : ctx.vault.getPage(pageId);
  if (!existing) return (sendApiError(ctx, route.res, 404, 'page_not_found'), true);
  if (route.action === 'favorite') {
    const isFavorite = !existing.isFavorite;
    ctx.vault.updatePageFavorite(pageId, isFavorite);
    sendJson(route.res, 200, { isFavorite });
    return true;
  }
  if (route.action === 'hidden-blocks') return (await handleHiddenBlockPost(ctx, pageId, route.req, route.res), true);
  if (route.action === 'secret-lock') return (await handleSecretLockPost(ctx, pageId, route), true);
  if (route.action === 'user-override') return (await handlePageUserOverridePost(ctx, pageId, route), true);
  return false;
};

const handlePageGetAction = async (ctx: RouteContext, pageId: string, route: RouteRequest): Promise<boolean> => {
  if (!route.action) return (sendPageDetail(ctx, pageId, route.res, route.url.searchParams.get('view') === 'ai'), true);
  if (route.action === 'icon') return (servePageIcon(ctx, pageId, route.res), true);
  if (route.action === 'cover') return (servePageCover(ctx, pageId, route.res), true);
  if (route.action === 'export-html') return (handleExportHtmlGet(ctx, pageId, route), true);
  if (route.action === 'history') return (await handlePageHistoryRoute(ctx, pageId, route.res), true);
  if (route.action !== 'diff') return false;
  const page = ctx.vault.getPage(pageId);
  if (!page) sendApiError(ctx, route.res, 404, 'page_not_found');
  else {
    const { syncStatus, baseMarkdown, localMarkdown, remoteMarkdown } = page;
    sendJson(route.res, 200, {
      profile: ctx.config.profileName,
      revisionStamp: computePageRevisionStamp(page),
      syncStatus,
      baseMarkdown,
      localMarkdown,
      remoteMarkdown,
      ...buildDiffBundle(baseMarkdown, localMarkdown, remoteMarkdown),
    });
  }
  return true;
};

export async function handlePagesRoute(ctx: RouteContext, route: RouteRequest): Promise<boolean> {
  const pageId = route.id ?? '';
  if (route.method === 'GET') return handlePageGetAction(ctx, pageId, route);
  if (route.method === 'PUT' && !route.action) {
    await handlePageEditRequest(ctx, pageId, { req: route.req, res: route.res }, sendPageDetail);
    return true;
  }
  if (route.method === 'PUT' && route.action === 'agent-hint') {
    await handleAgentHintPut(ctx, pageId, route.req, route.res);
    return true;
  }
  return route.method === 'POST' && route.action ? handlePageActionPost(ctx, pageId, route) : false;
}
