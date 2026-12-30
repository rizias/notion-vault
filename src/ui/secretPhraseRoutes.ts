import type http from 'node:http';
import { z } from 'zod';
import { collectAssetAffectedPages } from '../secrets/policy.js';
import { reconcileAllScannableAssets, reconcileAssetsForPage } from '../secrets/reconcile.js';
import { syncSearchIndexForAll, syncSearchIndexForPages } from '../secrets/searchIndex.js';
import { sendApiError } from './apiErrors.js';
import { readBody, type RouteContext, sendJson } from './httpUtils.js';

export type FindingScope = 'page' | 'global';

export const parseScope = (raw: unknown): FindingScope | null => {
  if (raw === undefined || raw === 'page') return 'page';
  return raw === 'global' ? 'global' : null;
};

export const syncSearchAfterSecretChange = (
  ctx: RouteContext,
  globalChanged: boolean,
  affectedPages: string[],
): void => {
  const opts = { uiHost: ctx.host, uiPort: ctx.getPort() };
  if (globalChanged) {
    syncSearchIndexForAll(ctx.vault.db, opts);
    return;
  }
  const toIndex = new Set<string>(affectedPages);
  for (const pageId of affectedPages) {
    for (const asset of ctx.vault.listAssetsForPage(pageId)) {
      for (const pid of collectAssetAffectedPages(ctx.vault.db, asset.id)) toIndex.add(pid);
    }
  }
  syncSearchIndexForPages(ctx.vault.db, [...toIndex], opts);
};

export const reconcileAssetsAfterSecretChange = (
  ctx: RouteContext,
  globalChanged: boolean,
  affectedPages: string[],
): void => {
  const opts = { uiHost: ctx.host, uiPort: ctx.getPort() };
  if (globalChanged) {
    reconcileAllScannableAssets(ctx.vault, ctx.config.paths, opts);
    return;
  }
  for (const pageId of affectedPages) reconcileAssetsForPage(ctx.vault, ctx.config.paths, pageId);
  syncSearchAfterSecretChange(ctx, false, affectedPages);
};

const AddPhraseBodySchema = z.object({ phrase: z.string().catch(''), scope: z.unknown().optional() });

export const handleAddSecretPhrase = async (
  ctx: RouteContext,
  pageId: string,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> => {
  if (!ctx.vault.getPageSummary(pageId)) {
    sendApiError(ctx, res, 404, 'page_not_found');
    return;
  }
  const body = AddPhraseBodySchema.parse(await readBody(req));
  const phrase = body.phrase.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  if (phrase === '' || phrase.length > 500) {
    sendApiError(ctx, res, 400, 'invalid_finding_action');
    return;
  }
  const scope = parseScope(body.scope);
  if (!scope) {
    sendApiError(ctx, res, 400, 'invalid_finding_action');
    return;
  }
  const { record, created } = ctx.vault.runInTransaction(() => {
    const resAdd = ctx.vault.addSecretPhraseWithStatus(scope === 'global' ? null : pageId, phrase);
    if (resAdd.created) {
      const pageTitle = scope === 'global' ? 'Global' : (ctx.vault.getPageSummary(pageId)?.title ?? pageId);
      ctx.vault.appendPrivacyAudit({
        action: 'secret_phrase_add',
        targetLabel: pageTitle,
        detail: phrase.slice(0, 80),
        revertJson: JSON.stringify({
          kind: 'secret_phrase_add',
          pageId: resAdd.record.pageId,
          phraseId: resAdd.record.id,
        }),
      });
    }
    syncSearchAfterSecretChange(ctx, scope === 'global', [pageId]);
    return resAdd;
  });
  reconcileAssetsAfterSecretChange(ctx, scope === 'global', [pageId]);
  const undoId = created
    ? ctx.secretUndo.push(ctx.config.profileName, {
        prevFindings: [],
        prevRules: new Map(),
        createdPhraseIds: [record.id],
        affectedPages: [pageId],
        globalChanged: scope === 'global',
      })
    : null;
  sendJson(res, created ? 201 : 200, { ok: true, phrase: record, scope, undoId, duplicate: !created });
};

export const handleDeleteSecretPhrase = (ctx: RouteContext, id: string, res: http.ServerResponse): void => {
  const existing = ctx.vault.getSecretPhrase(id);
  if (!existing) {
    sendApiError(ctx, res, 404, 'finding_not_found');
    return;
  }
  const isGlobal = existing.pageId === null;
  const affected = existing.pageId ? [existing.pageId] : [];
  ctx.vault.runInTransaction(() => {
    const pageTitle = isGlobal
      ? 'Global'
      : (ctx.vault.getPageSummary(existing.pageId ?? '')?.title ?? existing.pageId ?? 'Page');
    ctx.vault.deleteSecretPhrase(id);
    ctx.vault.appendPrivacyAudit({
      action: 'secret_phrase_delete',
      targetLabel: pageTitle,
      detail: existing.phrase.slice(0, 80),
      revertJson: JSON.stringify({ kind: 'secret_phrase_delete', pageId: existing.pageId, phrase: existing }),
    });
    syncSearchAfterSecretChange(ctx, isGlobal, affected);
  });
  reconcileAssetsAfterSecretChange(ctx, isGlobal, affected);
  const undoId = ctx.secretUndo.push(ctx.config.profileName, {
    prevFindings: [],
    prevRules: new Map(),
    deletedPhrases: [existing],
    affectedPages: affected,
    globalChanged: isGlobal,
  });
  sendJson(res, 200, { ok: true, id, undoId });
};
