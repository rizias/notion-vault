import { z } from 'zod';
import { resolveBoundarySpan } from '../secrets/boundaries.js';
import { runSecretDetectionForPageDb } from '../secrets/searchIndex.js';
import { sendApiError } from './apiErrors.js';
import { readBody, type RouteContext, sendJson } from './httpUtils.js';
import {
  queryPagesAndBlocks,
  queryPrivacyFindings,
  queryPrivacyPeople,
  queryPrivacyPersonPages,
  queryTablesAndFiles,
} from './privacyQueries.js';
import { applyPrivacyRevert, extractPageIdFromRevertJson, runPostRevertSideEffects } from './privacyRevert.js';
import type { RouteRequest } from './routeRequest.js';
import { reconcileAssetsAfterSecretChange, syncSearchAfterSecretChange } from './secretPhraseRoutes.js';

const BoundaryBodySchema = z.object({
  fingerprint: z.string().min(1),
  boundary: z.enum(['secret_only', 'credentials', 'full_url', 'full_value']),
});

const NamesakeBodySchema = z.object({
  pageId: z.string().min(1),
  mentionText: z.string().min(1),
  userId: z.string().min(1),
  decision: z.enum(['hide', 'allow']),
});

const ImportDefaultsSchema = z.object({
  hideSecretsValueOnly: z.boolean(),
  hideNewPeople: z.boolean(),
  hideSecretTextAssets: z.boolean(),
  hideExtraContacts: z.boolean(),
});

const parseFindingsStatus = (raw: string | null): 'pending' | 'confirmed' | 'allowed' | 'all' =>
  raw === 'confirmed' || raw === 'allowed' || raw === 'all' ? raw : 'pending';

const parsePageInt = (raw: string | null, fallback: number): number => {
  const num = Number(raw ?? '');
  return Number.isFinite(num) && num >= 1 ? Math.floor(num) : fallback;
};

const parsePageSize = (raw: string | null): number => {
  const num = Number(raw ?? '25');
  return num === 50 || num === 100 ? num : 25;
};

const parsePersonPagesSize = (raw: string | null): number => {
  const num = Number(raw ?? '20');
  return num === 10 || num === 20 || num === 25 || num === 50 ? num : 20;
};

const handleBoundaryPost = async (ctx: RouteContext, route: RouteRequest): Promise<void> => {
  const parsed = BoundaryBodySchema.safeParse(await readBody(route.req));
  if (!parsed.success) {
    sendApiError(ctx, route.res, 400, 'invalid_json');
    return;
  }
  const { fingerprint, boundary } = parsed.data;
  ctx.vault.runInTransaction(() => {
    const prev = ctx.vault.getFindingBoundary(fingerprint)?.boundary ?? null;
    ctx.vault.setFindingBoundary(fingerprint, boundary, null);
    const rule = ctx.vault.getSecretRule(fingerprint);
    if (rule && rule.status === 'confirmed') {
      const sample = ctx.vault.listFindingsByFingerprint(fingerprint)[0];
      const page = sample ? ctx.vault.getPage(sample.pageId) : undefined;
      if (sample && page) {
        const span = resolveBoundarySpan(page.localMarkdown, sample, boundary);
        ctx.vault.upsertSecretRule({ ...rule, secretValue: span.value, updatedAt: new Date().toISOString() });
      }
    }
    ctx.vault.appendPrivacyAudit({
      action: 'finding_boundary',
      targetLabel: rule?.preview ?? fingerprint.slice(0, 8),
      detail: boundary,
      revertJson: JSON.stringify({ kind: 'finding_boundary', fingerprint, prevBoundary: prev }),
    });
    syncSearchAfterSecretChange(ctx, true, []);
  });
  reconcileAssetsAfterSecretChange(ctx, true, []);
  sendJson(route.res, 200, { ok: true, fingerprint, boundary });
};

const handleNamesakePost = async (ctx: RouteContext, route: RouteRequest): Promise<void> => {
  const parsed = NamesakeBodySchema.safeParse(await readBody(route.req));
  if (!parsed.success) {
    sendApiError(ctx, route.res, 400, 'invalid_json');
    return;
  }
  const { pageId, mentionText, userId, decision } = parsed.data;
  ctx.vault.runInTransaction(() => {
    const prev =
      ctx.vault
        .listNamesakeDecisions(pageId)
        .find((d) => d.userId === userId && d.mentionText === mentionText.trim().toLowerCase())?.decision ?? null;
    ctx.vault.setNamesakeDecision(pageId, mentionText, userId, decision);
    ctx.vault.appendPrivacyAudit({
      action: 'namesake_decision',
      targetLabel: mentionText,
      detail: decision,
      revertJson: JSON.stringify({ kind: 'namesake_decision', pageId, mentionText, userId, prevDecision: prev }),
    });
    syncSearchAfterSecretChange(ctx, false, [pageId]);
  });
  sendJson(route.res, 200, { ok: true });
};

const handleHistoryRevert = (ctx: RouteContext, id: string, route: RouteRequest): void => {
  const entry = ctx.vault.getPrivacyAudit(id);
  if (!entry || !entry.revertJson) {
    sendApiError(ctx, route.res, 404, 'not_found');
    return;
  }
  const effects = ctx.vault.runInTransaction(() => {
    const res = applyPrivacyRevert(ctx, entry.revertJson ?? '');
    if (!res) return null;
    ctx.vault.deletePrivacyAudit(id);
    syncSearchAfterSecretChange(ctx, res.globalAssets, res.pagesForAssets);
    return res;
  });
  if (!effects) {
    sendApiError(ctx, route.res, 409, 'corrupt_secret_metadata');
    return;
  }
  runPostRevertSideEffects(ctx, effects);
  sendJson(route.res, 200, { ok: true });
};

const handlePrivacyPeopleGet = (ctx: RouteContext, route: RouteRequest): boolean => {
  if (route.parts[3] && route.parts[4] === 'pages') {
    const userId = decodeURIComponent(route.parts[3]);
    if (!ctx.vault.getUser(userId)) {
      sendApiError(ctx, route.res, 404, 'not_found');
      return true;
    }
    sendJson(
      route.res,
      200,
      queryPrivacyPersonPages(ctx, userId, {
        q: route.url.searchParams.get('q') ?? '',
        role: route.url.searchParams.get('role') ?? 'all',
        page: parsePageInt(route.url.searchParams.get('page'), 1),
        pageSize: parsePersonPagesSize(route.url.searchParams.get('pageSize')),
      }),
    );
    return true;
  }
  sendJson(
    route.res,
    200,
    queryPrivacyPeople(ctx, {
      q: route.url.searchParams.get('q') ?? '',
      filter: route.url.searchParams.get('filter') ?? 'all',
      page: parsePageInt(route.url.searchParams.get('page'), 1),
      pageSize: parsePageSize(route.url.searchParams.get('pageSize')),
    }),
  );
  return true;
};

const handlePrivacyGet = (ctx: RouteContext, route: RouteRequest): boolean => {
  const sub = route.parts[2];
  if (sub === 'findings') {
    sendJson(
      route.res,
      200,
      queryPrivacyFindings(ctx, {
        q: route.url.searchParams.get('q') ?? '',
        type: route.url.searchParams.get('type') ?? 'all',
        status: parseFindingsStatus(route.url.searchParams.get('status')),
        groupDuplicates: route.url.searchParams.get('groupDuplicates') === '1',
        page: parsePageInt(route.url.searchParams.get('page'), 1),
        pageSize: parsePageSize(route.url.searchParams.get('pageSize')),
      }),
    );
    return true;
  }
  if (sub === 'people') return handlePrivacyPeopleGet(ctx, route);
  if (sub === 'pages-and-blocks') {
    sendJson(route.res, 200, queryPagesAndBlocks(ctx));
    return true;
  }
  if (sub === 'tables-and-files') {
    sendJson(route.res, 200, queryTablesAndFiles(ctx));
    return true;
  }
  if (sub === 'history') {
    const entries = ctx.vault.listPrivacyAudit(150).map((e) => ({
      ...e,
      pageId: extractPageIdFromRevertJson(e.revertJson),
    }));
    sendJson(route.res, 200, { entries });
    return true;
  }
  if (sub === 'import-defaults') {
    sendJson(route.res, 200, ctx.vault.getImportPrivacyDefaults());
    return true;
  }
  return false;
};

const handleImportDefaultsPut = async (ctx: RouteContext, route: RouteRequest): Promise<void> => {
  const parsed = ImportDefaultsSchema.safeParse(await readBody(route.req));
  if (!parsed.success) {
    sendApiError(ctx, route.res, 400, 'invalid_json');
    return;
  }
  const prev = ctx.vault.getImportPrivacyDefaults();
  const saved = ctx.vault.setImportPrivacyDefaults(parsed.data);
  if (prev.hideSecretsValueOnly !== saved.hideSecretsValueOnly || prev.hideExtraContacts !== saved.hideExtraContacts) {
    ctx.vault.runInTransaction(() => {
      for (const page of ctx.vault.listPageSummaries(true)) runSecretDetectionForPageDb(ctx.vault.db, page.id);
      syncSearchAfterSecretChange(ctx, true, []);
    });
  }
  if (prev.hideSecretTextAssets !== saved.hideSecretTextAssets) reconcileAssetsAfterSecretChange(ctx, true, []);
  sendJson(route.res, 200, saved);
};

export async function handlePrivacyRoutes(ctx: RouteContext, route: RouteRequest): Promise<boolean> {
  if (route.parts[1] !== 'privacy') return false;
  if (route.method === 'GET') return handlePrivacyGet(ctx, route);
  const sub = route.parts[2];
  if (route.method === 'POST' && sub === 'findings' && route.parts[3] === 'boundary') {
    await handleBoundaryPost(ctx, route);
    return true;
  }
  if (route.method === 'POST' && sub === 'namesakes') {
    await handleNamesakePost(ctx, route);
    return true;
  }
  if (route.method === 'POST' && sub === 'history' && route.parts[3] && route.parts[4] === 'revert') {
    handleHistoryRevert(ctx, decodeURIComponent(route.parts[3]), route);
    return true;
  }
  if (route.method === 'PUT' && sub === 'import-defaults') {
    await handleImportDefaultsPut(ctx, route);
    return true;
  }
  return false;
}
