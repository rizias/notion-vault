import { z } from 'zod';
import {
  collectAssetAffectedPages,
  collectDatabaseAffectedPages,
  collectHiddenBlockAffectedPages,
  collectLockAffectedPages,
} from '../secrets/policy.js';
import { reconcileAssetsForPage, reconcileBlobTier } from '../secrets/reconcile.js';
import { syncSearchIndexForPages } from '../secrets/searchIndex.js';
import type { SecretRuleRecord } from '../storage/vaultTypes.js';
import type { RouteContext } from './httpUtils.js';
import { reconcileAssetsAfterSecretChange, syncSearchAfterSecretChange } from './secretPhraseRoutes.js';

const FindingStatusSchema = z.enum(['pending', 'confirmed', 'allowed']);
const BoundaryModeSchema = z.enum(['secret_only', 'credentials', 'full_url', 'full_value']);

const SecretRuleSnapshotSchema = z.object({
  fingerprint: z.string(),
  kind: z.string(),
  preview: z.string(),
  secretValue: z.string().nullable(),
  status: z.enum(['confirmed', 'allowed']),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const SecretPhraseSnapshotSchema = z.object({
  id: z.string(),
  pageId: z.string().nullable(),
  phrase: z.string(),
  createdAt: z.string(),
});

export const RevertPayloadSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('user_secret'), userId: z.string(), prevIsSecret: z.boolean() }),
  z.object({ kind: z.literal('user_aliases'), userId: z.string(), prevAliases: z.array(z.string()) }),
  z.object({
    kind: z.literal('page_user_override'),
    pageId: z.string(),
    userId: z.string(),
    prevMode: z.enum(['show', 'hide']).nullable(),
  }),
  z.object({
    kind: z.literal('finding_boundary'),
    fingerprint: z.string(),
    prevBoundary: BoundaryModeSchema.nullable(),
  }),
  z.object({
    kind: z.literal('namesake_decision'),
    pageId: z.string(),
    mentionText: z.string(),
    userId: z.string(),
    prevDecision: z.enum(['hide', 'allow']).nullable(),
  }),
  z.object({
    kind: z.literal('finding_decision'),
    pageId: z.string().nullable().optional(),
    scope: z.enum(['page', 'global']),
    prevFindings: z.array(
      z.object({
        id: z.string(),
        pageId: z.string(),
        fingerprint: z.string(),
        status: FindingStatusSchema,
      }),
    ),
    prevRules: z.array(z.tuple([z.string(), SecretRuleSnapshotSchema.nullable()])),
  }),
  z.object({
    kind: z.literal('secret_phrase_add'),
    pageId: z.string().nullable(),
    phraseId: z.string(),
  }),
  z.object({
    kind: z.literal('secret_phrase_delete'),
    pageId: z.string().nullable(),
    phrase: SecretPhraseSnapshotSchema,
  }),
  z.object({
    kind: z.literal('page_secret_lock'),
    pageId: z.string(),
    prevLock: z.enum(['none', 'page', 'branch']),
  }),
  z.object({
    kind: z.literal('hidden_block'),
    pageId: z.string(),
    blockId: z.string(),
    prevHidden: z.boolean(),
  }),
  z.object({
    kind: z.literal('db_secret_columns'),
    dbId: z.string(),
    pageId: z.string().nullable(),
    prevColumns: z.array(z.string()),
  }),
  z.object({
    kind: z.literal('asset_secret'),
    assetId: z.string(),
    pageId: z.string(),
    prevIsSecret: z.boolean(),
    prevOverride: z.enum(['show', 'hide']).nullable(),
    prevAutoReason: z.string().nullable(),
  }),
]);

export type RevertPayload = z.infer<typeof RevertPayloadSchema>;

export const parseRevertPayload = (raw: string | null | undefined): RevertPayload | null => {
  if (!raw) return null;
  try {
    const decoded: unknown = JSON.parse(raw);
    const parsed = RevertPayloadSchema.safeParse(decoded);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
};

export const extractPageIdFromRevertJson = (raw: string | null | undefined): string | null => {
  const payload = parseRevertPayload(raw);
  if (!payload || !('pageId' in payload)) return null;
  return payload.pageId ?? null;
};

export interface RevertEffects {
  globalAssets: boolean;
  pagesForAssets: string[];
  assetBlobId?: string;
}

const emptyEffects = (): RevertEffects => ({ globalAssets: false, pagesForAssets: [] });

const restoreRuleEntry = (ctx: RouteContext, fp: string, rule: SecretRuleRecord | null): void => {
  if (rule) ctx.vault.upsertSecretRule(rule);
  else ctx.vault.deleteSecretRule(fp);
};

const revertFindingDecision = (
  ctx: RouteContext,
  p: Extract<RevertPayload, { kind: 'finding_decision' }>,
): RevertEffects => {
  for (const [fp, rule] of p.prevRules) restoreRuleEntry(ctx, fp, rule);
  const pages = new Set<string>();
  for (const prev of p.prevFindings) {
    ctx.vault.updateFindingStatusOnPage(prev.pageId, prev.fingerprint, prev.status);
    pages.add(prev.pageId);
  }
  return { globalAssets: p.scope === 'global', pagesForAssets: [...pages] };
};

const revertPageOrBlockLock = (
  ctx: RouteContext,
  p: Extract<RevertPayload, { kind: 'page_secret_lock' | 'hidden_block' }>,
): RevertEffects => {
  const uiOpts = { uiHost: ctx.host, uiPort: ctx.getPort() };
  if (p.kind === 'page_secret_lock') {
    const { affected, refs } = collectLockAffectedPages(ctx.vault.db, p.pageId);
    ctx.vault.updatePageSecretLock(p.pageId, p.prevLock);
    const toIndex = new Set<string>([...affected, ...refs]);
    syncSearchIndexForPages(ctx.vault.db, [...toIndex], uiOpts);
    return { globalAssets: false, pagesForAssets: [...affected] };
  }
  ctx.vault.setBlockHidden(p.pageId, p.blockId, p.prevHidden);
  const affected = collectHiddenBlockAffectedPages(ctx.vault.db, p.pageId, p.blockId);
  syncSearchIndexForPages(ctx.vault.db, [...affected], uiOpts);
  return { globalAssets: false, pagesForAssets: [...affected] };
};

const revertUserOrBoundary = (
  ctx: RouteContext,
  p: Extract<
    RevertPayload,
    { kind: 'user_secret' | 'user_aliases' | 'page_user_override' | 'finding_boundary' | 'namesake_decision' }
  >,
): RevertEffects => {
  if (p.kind === 'user_secret') {
    ctx.vault.setUserSecret(p.userId, p.prevIsSecret);
    return { globalAssets: true, pagesForAssets: [] };
  }
  if (p.kind === 'user_aliases') {
    ctx.vault.setUserAliases(p.userId, p.prevAliases);
    return { globalAssets: true, pagesForAssets: [] };
  }
  if (p.kind === 'page_user_override') {
    if (p.prevMode) ctx.vault.setPageUserOverride(p.pageId, p.userId, p.prevMode);
    else ctx.vault.deletePageUserOverride(p.pageId, p.userId);
    return emptyEffects();
  }
  if (p.kind === 'finding_boundary') {
    if (p.prevBoundary) ctx.vault.setFindingBoundary(p.fingerprint, p.prevBoundary);
    else ctx.vault.deleteFindingBoundary(p.fingerprint);
    return { globalAssets: true, pagesForAssets: [] };
  }
  if (p.prevDecision) ctx.vault.setNamesakeDecision(p.pageId, p.mentionText, p.userId, p.prevDecision);
  else ctx.vault.deleteNamesakeDecision(p.pageId, p.mentionText, p.userId);
  return emptyEffects();
};

const revertPhraseOrResource = (
  ctx: RouteContext,
  p: Extract<
    RevertPayload,
    { kind: 'secret_phrase_add' | 'secret_phrase_delete' | 'db_secret_columns' | 'asset_secret' }
  >,
): RevertEffects => {
  if (p.kind === 'secret_phrase_add') {
    ctx.vault.deleteSecretPhrase(p.phraseId);
    return { globalAssets: p.pageId === null, pagesForAssets: p.pageId ? [p.pageId] : [] };
  }
  if (p.kind === 'secret_phrase_delete') {
    ctx.vault.addSecretPhrase(p.phrase.pageId, p.phrase.phrase, p.phrase.id);
    return { globalAssets: p.pageId === null, pagesForAssets: p.pageId ? [p.pageId] : [] };
  }
  if (p.kind === 'db_secret_columns') {
    ctx.vault.setDatabaseSecretColumns(p.dbId, p.prevColumns);
    const affected = collectDatabaseAffectedPages(ctx.vault.db, p.dbId);
    if (affected.size > 0) {
      syncSearchIndexForPages(ctx.vault.db, [...affected], { uiHost: ctx.host, uiPort: ctx.getPort() });
    }
    return emptyEffects();
  }
  ctx.vault.setAssetSecretDecision({
    assetId: p.assetId,
    isSecret: p.prevIsSecret,
    secretOverride: p.prevOverride,
    autoSecretReason: p.prevAutoReason,
  });
  const affected = collectAssetAffectedPages(ctx.vault.db, p.assetId);
  syncSearchIndexForPages(ctx.vault.db, [...affected], { uiHost: ctx.host, uiPort: ctx.getPort() });
  return { globalAssets: false, pagesForAssets: [], assetBlobId: p.assetId };
};

export const applyPrivacyRevert = (ctx: RouteContext, raw: string): RevertEffects | null => {
  const payload = parseRevertPayload(raw);
  if (!payload) return null;
  if (payload.kind === 'finding_decision') return revertFindingDecision(ctx, payload);
  if (payload.kind === 'page_secret_lock' || payload.kind === 'hidden_block') {
    return revertPageOrBlockLock(ctx, payload);
  }
  if (
    payload.kind === 'user_secret' ||
    payload.kind === 'user_aliases' ||
    payload.kind === 'page_user_override' ||
    payload.kind === 'finding_boundary' ||
    payload.kind === 'namesake_decision'
  ) {
    return revertUserOrBoundary(ctx, payload);
  }
  return revertPhraseOrResource(ctx, payload);
};

export const runPostRevertSideEffects = (ctx: RouteContext, effects: RevertEffects): void => {
  if (effects.globalAssets) {
    reconcileAssetsAfterSecretChange(ctx, true, []);
    return;
  }
  for (const pid of effects.pagesForAssets) reconcileAssetsForPage(ctx.vault, ctx.config.paths, pid, true);
  if (effects.assetBlobId) {
    const asset = ctx.vault.getAsset(effects.assetBlobId);
    if (asset?.sha256) reconcileBlobTier(ctx.vault, ctx.config.paths, asset.sha256, asset.ext);
  }
  syncSearchAfterSecretChange(ctx, false, effects.pagesForAssets);
};
