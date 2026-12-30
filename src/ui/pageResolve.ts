import { createHash } from 'node:crypto';
import type http from 'node:http';
import { z } from 'zod';
import { hasUnresolvedConflictMarkers } from '../diff/conflictMarkers.js';
import { extractDatabaseMarkerIds, extractNotionPageLinkIds } from '../markdown/index.js';
import {
  collectAssetAffectedPages,
  collectDatabaseAffectedPages,
  collectLockAffectedPages,
} from '../secrets/policy.js';
import { reconcileAssetsForPage } from '../secrets/reconcile.js';
import { runSecretDetectionForPageDb, syncSearchIndexForPages } from '../secrets/searchIndex.js';
import { normalizeNotionId } from '../storage/links.js';
import { projectBlocksAcrossEdit } from '../storage/vaultBlocks.js';
import type { PageRecord } from '../storage/vaultStore.js';
import { sendApiError } from './apiErrors.js';
import { readBody, type RouteContext, sendJson } from './httpUtils.js';

const recordLocalRevision = (ctx: RouteContext, page: PageRecord, nextMarkdown: string, now: string): void => {
  ctx.vault.recordRevision({
    pageId: page.id,
    source: 'local-edit',
    remoteVersion: page.remoteVersion,
    author: null,
    markdown: nextMarkdown,
    createdAt: now,
    prevMarkdown: page.localMarkdown,
    prevVersion: page.remoteVersion,
    prevCreatedAt: page.remoteEditedAt ?? page.syncedAt ?? now,
  });
};

export const computePageRevisionStamp = (
  page: Pick<PageRecord, 'remoteVersion' | 'baseMarkdown' | 'remoteMarkdown' | 'localMarkdown'>,
): string =>
  createHash('sha256')
    .update(JSON.stringify([page.remoteVersion, page.baseMarkdown, page.remoteMarkdown, page.localMarkdown]))
    .digest('hex');

const sameProfile = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

const collectChangedBindingDbIds = (prevIds: ReadonlySet<string>, nextIds: ReadonlySet<string>): string[] => [
  ...[...prevIds].filter((id) => !nextIds.has(id)),
  ...[...nextIds].filter((id) => !prevIds.has(id)),
];

const listPageDbIdSet = (ctx: RouteContext, pageId: string): Set<string> =>
  new Set(ctx.vault.listPageDatabaseBindings(pageId).map((b) => b.databaseId));

const collectEditAffectedPages = (ctx: RouteContext, pageId: string, prevDbIds: ReadonlySet<string>) => {
  const nextDbIds = listPageDbIdSet(ctx, pageId);
  const changedDbIds = collectChangedBindingDbIds(prevDbIds, nextDbIds);
  const affected = new Set<string>([pageId]);
  const indexIds = new Set<string>([pageId]);
  for (const dbId of changedDbIds) {
    for (const rowPageId of collectDatabaseAffectedPages(ctx.vault.db, dbId)) {
      affected.add(rowPageId);
      const rowLock = collectLockAffectedPages(ctx.vault.db, rowPageId);
      for (const id of rowLock.affected) {
        affected.add(id);
        indexIds.add(id);
      }
      for (const id of rowLock.refs) indexIds.add(id);
    }
  }
  for (const targetId of affected) {
    for (const asset of ctx.vault.listAssetsForPage(targetId)) {
      for (const refPageId of collectAssetAffectedPages(ctx.vault.db, asset.id)) indexIds.add(refPageId);
    }
  }
  return { affected, indexIds: [...indexIds] };
};

const applyMergeResolution = (
  ctx: RouteContext,
  page: PageRecord,
  merged: string,
  res: http.ServerResponse,
): boolean => {
  if (hasUnresolvedConflictMarkers(merged, true)) {
    sendApiError(ctx, res, 400, 'conflict_markers_unresolved');
    return false;
  }
  const now = new Date().toISOString();
  const nextStatus = merged === page.remoteMarkdown ? 'synced' : 'edited';
  ctx.vault.upsertPage({ ...page, baseMarkdown: page.remoteMarkdown, localMarkdown: merged, syncStatus: nextStatus });
  if (nextStatus !== 'synced') {
    const prevBlocks = ctx.vault.listPageBlocks(page.id);
    const hiddenIds = ctx.vault.listHiddenBlockIds(page.id);
    const projected = projectBlocksAcrossEdit(prevBlocks, page.localMarkdown, merged, hiddenIds);
    if (projected) ctx.vault.replacePageBlocks(page.id, projected);
    else if (prevBlocks.length > 0) ctx.vault.clearLocalPageBlocks(page.id);
  }
  ctx.vault.syncPageDatabaseMarkers(page.id, [
    ...new Set([...extractDatabaseMarkerIds(page.remoteMarkdown), ...extractDatabaseMarkerIds(merged)]),
  ]);
  ctx.vault.replacePageLinks(
    page.id,
    extractNotionPageLinkIds(merged).map((id) => normalizeNotionId(id) ?? id),
  );
  recordLocalRevision(ctx, page, merged, now);
  return true;
};

const applyResetRemote = (ctx: RouteContext, page: PageRecord): true => {
  const now = new Date().toISOString();
  ctx.vault.upsertPage({
    ...page,
    baseMarkdown: page.remoteMarkdown,
    localMarkdown: page.remoteMarkdown,
    syncStatus: 'synced',
  });
  ctx.vault.syncPageDatabaseMarkers(page.id, [...new Set(extractDatabaseMarkerIds(page.remoteMarkdown))]);
  ctx.vault.replacePageLinks(
    page.id,
    extractNotionPageLinkIds(page.remoteMarkdown).map((id) => normalizeNotionId(id) ?? id),
  );
  recordLocalRevision(ctx, page, page.remoteMarkdown, now);
  return true;
};

const ResolveBodySchema = z.object({
  action: z.string().catch(''),
  mergedMarkdown: z.string().optional().catch(undefined),
  expectedRevisionStamp: z.string().optional().catch(undefined),
  expectedRemoteVersion: z.number().optional().catch(undefined),
  expectedProfile: z.string().optional().catch(undefined),
});

const PageEditBodySchema = z.object({
  localMarkdown: z.string().optional(),
  expectedRevisionStamp: z.string().min(1).optional(),
  expectedProfile: z.string().min(1).optional(),
});

const runResolveBranch = (
  ctx: RouteContext,
  page: PageRecord,
  body: Record<string, unknown>,
  res: http.ServerResponse,
): boolean => {
  const { action, mergedMarkdown: merged } = ResolveBodySchema.parse(body);
  if (action === 'keep-local') {
    const nextStatus = page.localMarkdown === page.remoteMarkdown ? 'synced' : 'edited';
    ctx.vault.upsertPage({ ...page, baseMarkdown: page.remoteMarkdown, syncStatus: nextStatus });
    return true;
  }
  if (action === 'reset-remote') return applyResetRemote(ctx, page);
  if (action === 'apply-merge' && merged !== undefined) return applyMergeResolution(ctx, page, merged, res);
  sendApiError(ctx, res, 400, 'invalid_resolve_action');
  return false;
};

const isStaleResolveRequest = (
  ctx: RouteContext,
  page: PageRecord,
  parsed: z.infer<typeof ResolveBodySchema>,
): boolean => {
  if (!parsed.expectedProfile || !sameProfile(parsed.expectedProfile, ctx.config.profileName)) return true;
  if (!parsed.expectedRevisionStamp || parsed.expectedRevisionStamp !== computePageRevisionStamp(page)) return true;
  if (parsed.expectedRemoteVersion !== undefined && parsed.expectedRemoteVersion !== page.remoteVersion) return true;
  return false;
};

export function handleResolveAction(
  ctx: RouteContext,
  pageId: string,
  body: Record<string, unknown>,
  res: http.ServerResponse,
): void {
  let missing = false;
  let stale = false;
  let updated: PageRecord | undefined;
  let affectedPages = new Set<string>();
  const parsed = ResolveBodySchema.parse(body);
  const ok = ctx.vault.runInTransaction(() => {
    const page = ctx.vault.getPage(pageId);
    if (!page) {
      missing = true;
      return false;
    }
    if (isStaleResolveRequest(ctx, page, parsed)) {
      stale = true;
      return false;
    }
    const prevDbIds = listPageDbIdSet(ctx, pageId);
    if (!runResolveBranch(ctx, page, body, res)) return false;
    const targets = collectEditAffectedPages(ctx, pageId, prevDbIds);
    affectedPages = targets.affected;
    runSecretDetectionForPageDb(ctx.vault.db, pageId);
    syncSearchIndexForPages(ctx.vault.db, targets.indexIds, { uiHost: ctx.host, uiPort: ctx.getPort() });
    updated = ctx.vault.getPage(pageId);
    return true;
  });
  if (ok) {
    for (const id of affectedPages) reconcileAssetsForPage(ctx.vault, ctx.config.paths, id, true);
  }
  if (missing) sendApiError(ctx, res, 404, 'page_not_found');
  else if (stale) sendApiError(ctx, res, 409, 'resolve_stale_conflict');
  else if (ok) sendJson(res, 200, { ok: true, page: updated });
}

const nextEditStatus = (existing: PageRecord, nextMd: string): PageRecord['syncStatus'] => {
  if (existing.remoteMarkdown !== existing.baseMarkdown) return 'diverged';
  return nextMd === existing.baseMarkdown ? 'synced' : 'edited';
};

const resolveEditPageState = (existing: PageRecord, nextMd: string): PageRecord => {
  if (nextMd === existing.remoteMarkdown) {
    return { ...existing, baseMarkdown: existing.remoteMarkdown, localMarkdown: nextMd, syncStatus: 'synced' };
  }
  return { ...existing, localMarkdown: nextMd, syncStatus: nextEditStatus(existing, nextMd) };
};

const isStaleEditRequest = (
  ctx: RouteContext,
  existing: PageRecord,
  body: z.infer<typeof PageEditBodySchema>,
): boolean => {
  if (body.expectedProfile !== undefined && !sameProfile(body.expectedProfile, ctx.config.profileName)) return true;
  if (body.expectedRevisionStamp !== undefined && body.expectedRevisionStamp !== computePageRevisionStamp(existing)) {
    return true;
  }
  return false;
};

const applyPageEditTx = (
  ctx: RouteContext,
  pageId: string,
  parsed: z.infer<typeof PageEditBodySchema>,
  now: string,
): { outcome: 'ok' | 'missing' | 'stale' | 'unresolved'; affected: Set<string> } => {
  let affected = new Set<string>();
  const outcome = ctx.vault.runInTransaction((): 'ok' | 'missing' | 'stale' | 'unresolved' => {
    const existing = ctx.vault.getPage(pageId);
    if (!existing) return 'missing';
    if (isStaleEditRequest(ctx, existing, parsed)) return 'stale';
    const nextMd = parsed.localMarkdown ?? existing.localMarkdown;
    if (hasUnresolvedConflictMarkers(nextMd, existing.syncStatus === 'diverged')) return 'unresolved';
    const prevDbIds = listPageDbIdSet(ctx, pageId);
    const nextState = resolveEditPageState(existing, nextMd);
    ctx.vault.upsertPage(nextState);
    if (nextState.syncStatus !== 'synced') {
      const prevBlocks = ctx.vault.listPageBlocks(pageId);
      const hiddenIds = ctx.vault.listHiddenBlockIds(pageId);
      const projected = projectBlocksAcrossEdit(prevBlocks, existing.localMarkdown, nextMd, hiddenIds);
      if (projected) ctx.vault.replacePageBlocks(pageId, projected);
      else if (prevBlocks.length > 0) ctx.vault.clearLocalPageBlocks(pageId);
    }
    ctx.vault.syncPageDatabaseMarkers(pageId, [
      ...new Set([...extractDatabaseMarkerIds(existing.remoteMarkdown), ...extractDatabaseMarkerIds(nextMd)]),
    ]);
    ctx.vault.replacePageLinks(
      pageId,
      extractNotionPageLinkIds(nextMd).map((id) => normalizeNotionId(id) ?? id),
    );
    recordLocalRevision(ctx, existing, nextMd, now);
    const targets = collectEditAffectedPages(ctx, pageId, prevDbIds);
    affected = targets.affected;
    runSecretDetectionForPageDb(ctx.vault.db, pageId);
    syncSearchIndexForPages(ctx.vault.db, targets.indexIds, { uiHost: ctx.host, uiPort: ctx.getPort() });
    return 'ok';
  });
  return { outcome, affected };
};

export async function handlePageEditRequest(
  ctx: RouteContext,
  pageId: string,
  io: { req: http.IncomingMessage; res: http.ServerResponse },
  sendDetail: (ctx: RouteContext, pageId: string, res: http.ServerResponse) => void,
): Promise<void> {
  const parsedResult = PageEditBodySchema.safeParse(await readBody(io.req));
  if (!parsedResult.success) {
    sendApiError(ctx, io.res, 400, 'invalid_json');
    return;
  }
  const { outcome, affected } = applyPageEditTx(ctx, pageId, parsedResult.data, new Date().toISOString());
  if (outcome === 'ok') {
    for (const id of affected) reconcileAssetsForPage(ctx.vault, ctx.config.paths, id, true);
    sendDetail(ctx, pageId, io.res);
  } else if (outcome === 'missing') sendApiError(ctx, io.res, 404, 'page_not_found');
  else if (outcome === 'stale') sendApiError(ctx, io.res, 409, 'edit_stale_conflict');
  else sendApiError(ctx, io.res, 400, 'conflict_markers_unresolved');
}
