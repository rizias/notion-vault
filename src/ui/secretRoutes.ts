import { createHash } from 'node:crypto';
import type http from 'node:http';
import { z } from 'zod';
import { projectVisibleMarkdown, stripDuplicateLeadingTitle, type VisibleProjection } from '../markdown/index.js';
import { computeFindingBoundaries, extractLineContext, resolveBoundarySpan } from '../secrets/boundaries.js';
import type { FindingBoundaryMode, SecretFindingRecord, SecretRuleRecord } from '../storage/vaultStore.js';
import { sendApiError } from './apiErrors.js';
import { readBody, type RouteContext, type SecretUndoSnapshot, sendJson } from './httpUtils.js';
import type { RouteRequest } from './routeRequest.js';
import {
  type FindingScope,
  handleAddSecretPhrase,
  handleDeleteSecretPhrase,
  parseScope,
  reconcileAssetsAfterSecretChange,
  syncSearchAfterSecretChange,
} from './secretPhraseRoutes.js';

export { createSecretUndoStore } from './secretUndo.js';

type FindingAction = 'confirm' | 'allow' | 'reset';

export const sanitizeFindingForClient = (
  finding: SecretFindingRecord,
  globalRuleFingerprints: ReadonlySet<string>,
) => ({
  id: finding.id,
  pageId: finding.pageId,
  kind: finding.kind,
  fingerprint: finding.fingerprint,
  preview: finding.preview,
  startOffset: finding.startOffset,
  endOffset: finding.endOffset,
  status: finding.status,
  createdAt: finding.createdAt,
  isGlobal: globalRuleFingerprints.has(finding.fingerprint),
});

const BLOCK_PREFIX_RE =
  /^\s*(?:>{1,3}\s*|#{1,6}\s+|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+\.\s+|:::toggle(?:\s+color=[a-z_]+)?\s+)/;

const stripBlockPrefix = (line: string): string => line.replace(BLOCK_PREFIX_RE, '').trim();

const sliceVisibleRange = (
  proj: VisibleProjection,
  rawStart: number,
  rawEnd: number,
): { text: string; visStart: number } => {
  let text = '';
  let visStart = -1;
  for (let i = 0; i < proj.text.length; i += 1) {
    const start = proj.offsets[i] ?? 0;
    const end = proj.ends[i] ?? start;
    if (end > rawStart && start < rawEnd) {
      if (visStart === -1) visStart = i;
      text += proj.text[i] ?? '';
    }
  }
  return { text, visStart };
};

const countOccurrencesBefore = (haystack: string, needle: string, limit: number): number => {
  if (!needle || limit <= 0) return 0;
  const scope = haystack.slice(0, limit);
  let count = 0;
  let pos = 0;
  while (pos <= scope.length - needle.length) {
    const hit = scope.indexOf(needle, pos);
    if (hit === -1) break;
    count += 1;
    pos = hit + needle.length;
  }
  return count;
};

const findVisSkipIndex = (proj: VisibleProjection, strippedPrefixLen: number): number => {
  if (strippedPrefixLen <= 0) return 0;
  for (let i = 0; i < proj.text.length; i += 1) {
    if ((proj.ends[i] ?? 0) > strippedPrefixLen) return i;
  }
  return proj.text.length;
};

const findLineSpan = (normMd: string, start: number, end: number): { lineStart: number; lineEnd: number } => {
  const lineStart = normMd.lastIndexOf('\n', Math.max(0, start - 1)) + 1;
  const nextNl = normMd.indexOf('\n', end);
  return { lineStart, lineEnd: nextNl === -1 ? normMd.length : nextNl };
};

const computeMatchOffsetInLine = (
  line: string,
  match: string,
  visLineSlice: { text: string; visStart: number },
  visMatchStart: number,
): number => {
  if (!line || !match) return -1;
  const trimmedLead = visLineSlice.text.indexOf(line);
  const rel =
    visMatchStart >= 0 && visLineSlice.visStart >= 0 && trimmedLead >= 0
      ? visMatchStart - visLineSlice.visStart - trimmedLead
      : -1;
  return rel >= 0 && line.startsWith(match, rel) ? rel : line.indexOf(match);
};

export interface LocateMeta {
  line: string;
  match: string;
  rawMatch: string;
  lineOccurrence: number;
  matchOccurrence: number;
  matchOffsetInLine: number;
}

const computeLocateMeta = (
  markdown: string,
  active: { start: number; end: number; value: string },
  opts?: { pageTitle?: string; projection?: VisibleProjection },
): LocateMeta => {
  const normMd = markdown.replace(/\r\n/g, '\n');
  const strippedPrefixLen = normMd.length - stripDuplicateLeadingTitle(normMd, opts?.pageTitle).length;
  const proj = opts?.projection ?? projectVisibleMarkdown(normMd);
  const { lineStart, lineEnd } = findLineSpan(normMd, active.start, active.end);
  const visLineSlice = sliceVisibleRange(proj, lineStart, lineEnd);
  const line = stripBlockPrefix(visLineSlice.text);
  const visMatchSlice = sliceVisibleRange(proj, active.start, active.end);
  const match = visMatchSlice.text.trim();
  const visSkip = findVisSkipIndex(proj, strippedPrefixLen);
  const visibleBody = proj.text.slice(visSkip);
  const lineOccurrence =
    visLineSlice.visStart >= visSkip ? countOccurrencesBefore(visibleBody, line, visLineSlice.visStart - visSkip) : 0;
  const matchOccurrence =
    visMatchSlice.visStart >= visSkip
      ? countOccurrencesBefore(visibleBody, match, visMatchSlice.visStart - visSkip)
      : 0;
  const matchOffsetInLine = computeMatchOffsetInLine(line, match, visLineSlice, visMatchSlice.visStart);
  return { line, match, rawMatch: active.value.trim(), lineOccurrence, matchOccurrence, matchOffsetInLine };
};

export const enrichFindingForHumanClient = (
  finding: SecretFindingRecord,
  pageMarkdown: string,
  boundaryMap: ReadonlyMap<string, FindingBoundaryMode>,
  globalRuleFingerprints: ReadonlySet<string>,
  opts?: { pageTitle?: string; projection?: VisibleProjection },
) => {
  const mode = boundaryMap.get(finding.fingerprint) ?? 'secret_only';
  const options = computeFindingBoundaries(pageMarkdown, finding);
  const active = resolveBoundarySpan(pageMarkdown, finding, mode);
  const ctx = extractLineContext(pageMarkdown, active.start, active.end);
  return {
    ...sanitizeFindingForClient(finding, globalRuleFingerprints),
    lineContext: ctx.lineContext,
    lineMatchStart: ctx.lineMatchStart,
    lineMatchEnd: ctx.lineMatchEnd,
    lineNumber: ctx.lineNumber,
    boundary: active.mode,
    boundaryOptions: options.map((o) => ({ mode: o.mode, value: o.value })),
    locate: computeLocateMeta(pageMarkdown, active, opts),
  };
};

const parseAction = (raw: unknown): FindingAction | null =>
  raw === 'confirm' || raw === 'allow' || raw === 'reset' ? raw : null;

const actionToStatus = (action: FindingAction): 'pending' | 'confirmed' | 'allowed' => {
  if (action === 'confirm') return 'confirmed';
  return action === 'allow' ? 'allowed' : 'pending';
};

const resolveConfirmedRuleValue = (ctx: RouteContext, sample: SecretFindingRecord): string | null => {
  const boundary = ctx.vault.getFindingBoundary(sample.fingerprint)?.boundary;
  if (boundary && boundary !== 'secret_only') {
    const page = ctx.vault.getPage(sample.pageId);
    if (page) return resolveBoundarySpan(page.localMarkdown, sample, boundary).value;
  }
  return sample.secretValue ?? null;
};

const applyRuleChange = (ctx: RouteContext, sample: SecretFindingRecord, action: FindingAction, now: string): void => {
  if (action === 'reset') {
    ctx.vault.deleteSecretRule(sample.fingerprint);
    return;
  }
  ctx.vault.upsertSecretRule({
    fingerprint: sample.fingerprint,
    kind: sample.kind,
    preview: sample.preview,
    secretValue: action === 'confirm' ? resolveConfirmedRuleValue(ctx, sample) : null,
    status: action === 'confirm' ? 'confirmed' : 'allowed',
    createdAt: ctx.vault.getSecretRule(sample.fingerprint)?.createdAt ?? now,
    updatedAt: now,
  });
};

const recordUndoStateForTargets = (
  ctx: RouteContext,
  targets: readonly SecretFindingRecord[],
  scope: FindingScope,
): Omit<SecretUndoSnapshot, 'profileName'> => {
  const prevFindingsMap = new Map<string, SecretUndoSnapshot['prevFindings'][number]>();
  const prevRules = new Map<string, SecretRuleRecord | null>();
  const affected = new Set<string>();
  for (const item of targets) {
    affected.add(item.pageId);
    const list = scope === 'global' ? ctx.vault.listFindingsByFingerprint(item.fingerprint) : [item];
    for (const f of list) {
      affected.add(f.pageId);
      prevFindingsMap.set(f.id, { id: f.id, pageId: f.pageId, fingerprint: f.fingerprint, status: f.status });
    }
    if (scope === 'global' && !prevRules.has(item.fingerprint)) {
      prevRules.set(item.fingerprint, ctx.vault.getSecretRule(item.fingerprint) ?? null);
    }
  }
  return {
    prevFindings: [...prevFindingsMap.values()],
    prevRules,
    affectedPages: [...affected],
    globalChanged: scope === 'global',
  };
};

const applyGlobalTarget = (
  ctx: RouteContext,
  item: SecretFindingRecord,
  seenFp: Set<string>,
  meta: { action: FindingAction; status: 'pending' | 'confirmed' | 'allowed'; now: string },
): void => {
  if (seenFp.has(item.fingerprint)) return;
  seenFp.add(item.fingerprint);
  applyRuleChange(ctx, item, meta.action, meta.now);
  ctx.vault.updateFindingsStatusGlobal(item.fingerprint, meta.status);
};

const computeUndoStateStamp = (
  ctx: RouteContext,
  snapshot: Pick<
    SecretUndoSnapshot,
    'prevFindings' | 'prevRules' | 'createdPhraseIds' | 'deletedPhrases' | 'globalChanged'
  >,
): string => {
  const findings = snapshot.globalChanged
    ? [...snapshot.prevRules.keys()].sort().flatMap((fp) =>
        ctx.vault
          .listFindingsByFingerprint(fp)
          .map((f) => [f.pageId, f.id, f.status])
          .sort((a, b) => String(a[1]).localeCompare(String(b[1]))),
      )
    : snapshot.prevFindings
        .map((f) => [f.id, ctx.vault.getFinding(f.id)?.status ?? null])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  const rules = [...snapshot.prevRules.keys()].sort().map((fp) => {
    const r = ctx.vault.getSecretRule(fp);
    return [fp, r?.status ?? null, r?.updatedAt ?? null];
  });
  const phrases = [
    ...(snapshot.createdPhraseIds ?? []).map((id) => [id, ctx.vault.getSecretPhrase(id) !== undefined]),
    ...(snapshot.deletedPhrases ?? []).map((p) => [p.id, ctx.vault.getSecretPhrase(p.id) !== undefined]),
  ];
  return createHash('sha256').update(JSON.stringify({ findings, rules, phrases })).digest('hex');
};

const formatFindingAuditDetail = (ctx: RouteContext, targets: readonly SecretFindingRecord[]): string => {
  if (targets.length > 1) return `${targets.length} findings`;
  const first = targets[0];
  if (!first) return '';
  const page = ctx.vault.getPage(first.pageId);
  if (!page) return first.preview;
  const line = extractLineContext(page.localMarkdown, first.startOffset, first.endOffset);
  return line.lineContext.trim().slice(0, 80) || first.preview;
};

const applyTargetsDecision = (
  ctx: RouteContext,
  targets: readonly SecretFindingRecord[],
  action: FindingAction,
  scope: FindingScope,
) => {
  const status = actionToStatus(action);
  const now = new Date().toISOString();
  const seenFp = new Set<string>();
  const snapshot = ctx.vault.runInTransaction(() => {
    const freshTargets = targets
      .map((t) => ctx.vault.getFinding(t.id))
      .filter((t): t is SecretFindingRecord => t !== undefined);
    const captured = recordUndoStateForTargets(ctx, freshTargets, scope);
    for (const item of freshTargets) {
      if (scope === 'global') applyGlobalTarget(ctx, item, seenFp, { action, status, now });
      else ctx.vault.updateFindingStatusOnPage(item.pageId, item.fingerprint, status);
    }
    const firstPageId = captured.affectedPages[0] ?? null;
    const firstTitle = firstPageId ? (ctx.vault.getPageSummary(firstPageId)?.title ?? firstPageId) : 'Global';
    const extraCount = Math.max(0, captured.affectedPages.length - 1);
    const targetLabel = extraCount > 0 ? `${firstTitle} (+${extraCount})` : firstTitle;
    ctx.vault.appendPrivacyAudit({
      action: `finding_${action}`,
      targetLabel,
      detail: formatFindingAuditDetail(ctx, freshTargets),
      revertJson: JSON.stringify({
        kind: 'finding_decision',
        pageId: firstPageId,
        scope,
        prevFindings: captured.prevFindings,
        prevRules: [...captured.prevRules.entries()],
      }),
    });
    syncSearchAfterSecretChange(ctx, scope === 'global', captured.affectedPages);
    return { ...captured, afterStamp: computeUndoStateStamp(ctx, captured) };
  });
  reconcileAssetsAfterSecretChange(ctx, scope === 'global', snapshot.affectedPages);
  const undoId = ctx.secretUndo.push(ctx.config.profileName, snapshot);
  return { undoId, affectedPages: snapshot.affectedPages, status };
};

const restoreUndoSnapshot = (ctx: RouteContext, snapshot: SecretUndoSnapshot): void => {
  for (const [fp, rule] of snapshot.prevRules.entries()) {
    if (rule) ctx.vault.upsertSecretRule(rule);
    else ctx.vault.deleteSecretRule(fp);
  }
  for (const prev of snapshot.prevFindings) {
    ctx.vault.updateFindingStatusOnPage(prev.pageId, prev.fingerprint, prev.status);
  }
  for (const pid of snapshot.createdPhraseIds ?? []) ctx.vault.deleteSecretPhrase(pid);
  for (const p of snapshot.deletedPhrases ?? []) ctx.vault.addSecretPhrase(p.pageId, p.phrase, p.id);
};

const UndoFindingBodySchema = z.object({ undoId: z.string().catch('') });

const handleUndoFinding = async (ctx: RouteContext, req: http.IncomingMessage, res: http.ServerResponse) => {
  const { undoId } = UndoFindingBodySchema.parse(await readBody(req));
  const snapshot = ctx.secretUndo.peek(undoId, ctx.config.profileName);
  if (!snapshot) {
    sendApiError(ctx, res, 404, 'undo_not_found');
    return;
  }
  const conflict = ctx.vault.runInTransaction(() => {
    if (snapshot.afterStamp && computeUndoStateStamp(ctx, snapshot) !== snapshot.afterStamp) return true;
    restoreUndoSnapshot(ctx, snapshot);
    syncSearchAfterSecretChange(ctx, snapshot.globalChanged, snapshot.affectedPages);
    return false;
  });
  if (conflict) {
    sendJson(res, 409, { error: 'Undo action conflicts with newer policy changes', code: 'undo_conflict' });
    return;
  }
  reconcileAssetsAfterSecretChange(ctx, snapshot.globalChanged, snapshot.affectedPages);
  ctx.secretUndo.delete(undoId);
  sendJson(res, 200, { ok: true, restored: true, affectedPages: snapshot.affectedPages.length });
};

const handleSingleFinding = async (ctx: RouteContext, findingId: string, route: RouteRequest): Promise<void> => {
  const body = await readBody(route.req);
  const action = parseAction(body.action);
  if (!action) {
    sendApiError(ctx, route.res, 400, 'invalid_finding_action');
    return;
  }
  const finding = ctx.vault.getFinding(findingId);
  if (!finding) {
    sendApiError(ctx, route.res, 404, 'finding_not_found');
    return;
  }
  const scope = parseScope(body.scope);
  if (!scope) {
    sendApiError(ctx, route.res, 400, 'invalid_finding_action');
    return;
  }
  const result = applyTargetsDecision(ctx, [finding], action, scope);
  sendJson(route.res, 200, {
    ok: true,
    status: result.status,
    scope,
    pageId: finding.pageId,
    affectedPages: result.affectedPages.length,
    undoId: result.undoId,
  });
};

const handleBulkFindings = async (ctx: RouteContext, pageId: string, route: RouteRequest): Promise<void> => {
  const body = await readBody(route.req);
  const action = parseAction(body.action);
  if (!action) {
    sendApiError(ctx, route.res, 400, 'invalid_finding_action');
    return;
  }
  if (!ctx.vault.getPageSummary(pageId)) {
    sendApiError(ctx, route.res, 404, 'page_not_found');
    return;
  }
  const scope = parseScope(body.scope);
  if (!scope) {
    sendApiError(ctx, route.res, 400, 'invalid_finding_action');
    return;
  }
  const all = ctx.vault.listFindingsForPage(pageId);
  const targets =
    action === 'reset' ? all.filter((f) => f.status !== 'pending') : all.filter((f) => f.status === 'pending');
  if (targets.length === 0) {
    sendJson(route.res, 200, { ok: true, count: 0, affectedPages: 0, undoId: null });
    return;
  }
  const result = applyTargetsDecision(ctx, targets, action, scope);
  sendJson(route.res, 200, {
    ok: true,
    count: targets.length,
    scope,
    affectedPages: result.affectedPages.length,
    undoId: result.undoId,
  });
};

const matchPageSecretPost = (parts: readonly string[]): { kind: 'phrase' | 'bulk'; pageId: string } | null => {
  if (parts[1] !== 'pages' || !parts[2]) return null;
  if (parts[3] === 'secret-phrases' && !parts[4]) return { kind: 'phrase', pageId: decodeURIComponent(parts[2]) };
  if (parts[3] === 'findings' && parts[4] === 'bulk') return { kind: 'bulk', pageId: decodeURIComponent(parts[2]) };
  return null;
};

const BulkIdsBodySchema = z.object({
  ids: z.array(z.string().min(1)).min(1),
  action: z.enum(['confirm', 'allow', 'reset']),
  scope: z.enum(['page', 'global']).optional(),
});

const handleBulkFindingIds = async (ctx: RouteContext, route: RouteRequest): Promise<void> => {
  const parsed = BulkIdsBodySchema.safeParse(await readBody(route.req));
  if (!parsed.success) {
    sendApiError(ctx, route.res, 400, 'invalid_finding_action');
    return;
  }
  const scope: FindingScope = parsed.data.scope ?? 'global';
  const targets = parsed.data.ids
    .map((id) => ctx.vault.getFinding(id))
    .filter((f): f is SecretFindingRecord => f !== undefined);
  if (targets.length === 0) {
    sendJson(route.res, 200, { ok: true, count: 0, affectedPages: 0, undoId: null });
    return;
  }
  const result = applyTargetsDecision(ctx, targets, parsed.data.action, scope);
  sendJson(route.res, 200, {
    ok: true,
    count: targets.length,
    scope,
    affectedPages: result.affectedPages.length,
    undoId: result.undoId,
  });
};

const handleSecretPostRoute = async (ctx: RouteContext, route: RouteRequest): Promise<boolean> => {
  const pageHit = matchPageSecretPost(route.parts);
  if (pageHit?.kind === 'phrase') {
    await handleAddSecretPhrase(ctx, pageHit.pageId, route.req, route.res);
    return true;
  }
  if (pageHit?.kind === 'bulk') {
    await handleBulkFindings(ctx, pageHit.pageId, route);
    return true;
  }
  if (route.parts[1] === 'secret-findings' && route.parts[2] === 'bulk' && !route.parts[3]) {
    await handleBulkFindingIds(ctx, route);
    return true;
  }
  if (route.parts[1] !== 'findings' || !route.parts[2] || route.parts[3]) return false;
  if (route.parts[2] === 'undo') await handleUndoFinding(ctx, route.req, route.res);
  else await handleSingleFinding(ctx, decodeURIComponent(route.parts[2]), route);
  return true;
};

export async function handleSecretRoutes(ctx: RouteContext, route: RouteRequest): Promise<boolean> {
  if (route.method === 'DELETE' && route.parts[1] === 'secret-phrases' && route.parts[2] && !route.parts[3]) {
    handleDeleteSecretPhrase(ctx, decodeURIComponent(route.parts[2]), route.res);
    return true;
  }
  return route.method === 'POST' ? handleSecretPostRoute(ctx, route) : false;
}
