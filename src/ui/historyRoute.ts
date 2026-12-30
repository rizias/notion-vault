import type http from 'node:http';
import { z } from 'zod';
import { computeLineDiff } from '../diff/merge3.js';
import { collectHiddenBlockAffectedPages } from '../secrets/policy.js';
import { reconcileAssetsForPage } from '../secrets/reconcile.js';
import { syncSearchIndexForPage, syncSearchIndexForPages } from '../secrets/searchIndex.js';
import { createDriverForServer, resolveServerNameForPage } from '../sync/driverFactory.js';
import { sendApiError } from './apiErrors.js';
import { readBody, type RouteContext, sendJson } from './httpUtils.js';

const AgentHintBodySchema = z.object({ agentHint: z.string().catch('') });
const HiddenBlockBodySchema = z.object({ blockId: z.string().trim().min(1), hidden: z.boolean() });

export async function handleAgentHintPut(
  ctx: RouteContext,
  pageId: string,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  if (!ctx.vault.getPageSummary(pageId)) {
    sendApiError(ctx, res, 404, 'page_not_found');
    return;
  }
  const { agentHint: raw } = AgentHintBodySchema.parse(await readBody(req));
  const agentHint = raw.trim().slice(0, 1000);
  ctx.vault.runInTransaction(() => {
    ctx.vault.updatePageAgentHint(pageId, agentHint);
    syncSearchIndexForPage(ctx.vault.db, pageId, { uiHost: ctx.host, uiPort: ctx.getPort() });
  });
  sendJson(res, 200, { ok: true, agentHint });
}

export async function handleHiddenBlockPost(
  ctx: RouteContext,
  pageId: string,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  const rawBody = await readBody(req);
  const parsed = HiddenBlockBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    const hasBlockId = typeof rawBody.blockId === 'string' && rawBody.blockId.trim() !== '';
    sendApiError(ctx, res, 400, hasBlockId ? 'invalid_json' : 'block_id_required');
    return;
  }
  const { blockId, hidden } = parsed.data;
  const uiOpts = { uiHost: ctx.host, uiPort: ctx.getPort() };
  const affectedList = ctx.vault.runInTransaction(() => {
    const prevHidden = ctx.vault.listHiddenBlockIds(pageId).has(blockId);
    const pageTitle = ctx.vault.getPageSummary(pageId)?.title ?? pageId;
    ctx.vault.setBlockHidden(pageId, blockId, hidden);
    ctx.vault.appendPrivacyAudit({
      action: 'hidden_block',
      targetLabel: pageTitle,
      detail: `${hidden ? 'hide' : 'show'} ${blockId.slice(0, 8)}`,
      revertJson: JSON.stringify({ kind: 'hidden_block', pageId, blockId, prevHidden }),
    });
    const affected = collectHiddenBlockAffectedPages(ctx.vault.db, pageId, blockId);
    syncSearchIndexForPages(ctx.vault.db, [...affected], uiOpts);
    return [...affected];
  });
  for (const pid of affectedList) reconcileAssetsForPage(ctx.vault, ctx.config.paths, pid, true);
  sendJson(res, 200, { ok: true, blockId, hidden });
}

export async function handlePageHistoryRoute(
  ctx: RouteContext,
  pageId: string,
  res: http.ServerResponse,
): Promise<void> {
  const page = ctx.vault.getPage(pageId);
  if (!page) {
    sendApiError(ctx, res, 404, 'page_not_found');
    return;
  }
  const revisions = ctx.vault.listRevisions(pageId, 50);
  const sourceList =
    revisions.length > 0
      ? revisions
      : [
          {
            id: `initial-${page.id}`,
            pageId: page.id,
            source: 'sync' as const,
            remoteVersion: page.remoteVersion,
            author: page.lastEditedBy ?? null,
            markdown: page.remoteMarkdown,
            createdAt: page.remoteEditedAt ?? page.syncedAt ?? new Date().toISOString(),
          },
        ];
  const local = sourceList.map((rev, idx) => {
    const prev = sourceList[idx + 1];
    const diffVsPrev = computeLineDiff(prev?.markdown ?? '', rev.markdown);
    const diffVsCurrent = computeLineDiff(rev.markdown, page.localMarkdown);
    const added = diffVsPrev.filter((line) => line.kind === 'add').length;
    const removed = diffVsPrev.filter((line) => line.kind === 'remove').length;
    return {
      id: rev.id,
      source: rev.source,
      remoteVersion: rev.remoteVersion,
      author: rev.author,
      createdAt: rev.createdAt,
      summary: prev ? `+${added} / -${removed}` : 'initial',
      diffVsPrev,
      diffVsCurrent,
    };
  });

  let remoteSupported = false;
  let remote: unknown[] = [];
  let remoteError: string | null = null;
  try {
    const driver = ctx.driverOverride ?? createDriverForServer(ctx.config, resolveServerNameForPage(ctx.vault, pageId));
    if (typeof driver.fetchPageHistory === 'function') {
      remoteSupported = true;
      remote = await driver.fetchPageHistory(pageId, 25);
    }
  } catch (error) {
    remoteSupported = true;
    remoteError = error instanceof Error ? error.message : String(error);
  }

  sendJson(res, 200, { local, remoteSupported, remote, remoteError });
}
