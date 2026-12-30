import type { DatabaseSync } from 'node:sqlite';
import type { Language } from '../i18n/index.js';
import {
  collectSecretBlockRanges,
  projectVisibleMarkdown,
  rewriteMarkdownOutsideCode,
  skipCodeSpan,
  stripDuplicateLeadingTitle,
} from '../markdown/index.js';
import { extractConfirmedLiterals } from '../secrets/assetScanner.js';
import { resolveBoundarySpan } from '../secrets/boundaries.js';
import { type ConfirmedLiteralSecret, detectLiteralSecrets, detectSecrets } from '../secrets/detector.js';
import { buildPersonReplacementTerms, type PersonReplacementTerm } from '../secrets/personRedaction.js';
import { computeEffectivelyLockedState, listRowDatabaseIds, type LockedStateSnapshot } from '../secrets/policy.js';
import { collectSecretAssetIdsForText } from '../secrets/redactionAssets.js';
import {
  applyPageFindingOverrides,
  filterActivePageFindings,
  isDatabaseTitleColumnSecret,
} from '../secrets/redactionCore.js';
import {
  collectAssetLinkSpans,
  collectHiddenBlockSpans,
  collectInlineSecretSpans,
  collectPhraseSpans,
  type RedactSpan,
} from '../secrets/redactorSpans.js';
import { listHiddenBlockIdSet, listPageBlockRecords, listRemotePageBlockRecords } from '../storage/vaultBlocks.js';
import {
  listFindingBoundaryRecords,
  listNamesakeDecisionRecords,
  listPageUserOverrideRecords,
} from '../storage/vaultPrivacy.js';
import {
  listPageFindingRecords,
  listSecretPhrasesForPageRecords,
  listSecretRuleRecords,
} from '../storage/vaultSecrets.js';
import type { FindingBoundaryMode, PageRecord, UserRecord } from '../storage/vaultTypes.js';
import { listUserRecords } from '../storage/vaultUsers.js';
import {
  hasUnresolvedCleanHiddenBlocks,
  type PrecomputedCleanRestrictions,
  precomputeCleanRestrictions,
} from './htmlCleanRestrictions.js';
import {
  BRACKET_SECRET_CLOSE,
  BRACKET_SECRET_OPEN,
  isMarkdownLinkAfterBracket,
  unwrapOriginalMarkdown,
} from './htmlExportShared.js';

export { unwrapOriginalMarkdown };

export type HtmlExportMode = 'original' | 'clean';

export const MASK_BULLETS = '••••••••';

export interface CleanExportContext extends PrecomputedCleanRestrictions {
  language: Language;
  confirmedValues: ConfirmedLiteralSecret[];
  allowedFingerprints: Set<string>;
  findingBoundaries: Map<string, FindingBoundaryMode>;
  cleanUsers: UserRecord[];
  cleanUsersById: Map<string, UserRecord>;
  lockedState: LockedStateSnapshot;
}

const formatNeutralPersonLabel = (index: number, language: Language): string =>
  language === 'ru' ? `Участник ${index}` : `Member ${index}`;

const parsePseudonymIndex = (raw: string | null | undefined): number | null => {
  const match = /^(?:PERSON|MEMBER)_0*(\d+)$/i.exec((raw ?? '').trim());
  if (!match?.[1]) return null;
  const num = Number(match[1]);
  return Number.isInteger(num) && num > 0 ? num : null;
};

const assignNeutralUserPseudonyms = (allUsers: readonly UserRecord[], language: Language): UserRecord[] => {
  let maxIndex = 0;
  const parsedById = new Map<string, number>();
  for (const user of allUsers) {
    const idx = parsePseudonymIndex(user.pseudonym);
    if (idx !== null) {
      parsedById.set(user.id, idx);
      if (idx > maxIndex) maxIndex = idx;
    }
  }
  const unassigned = [...allUsers].filter((u) => !parsedById.has(u.id)).sort((a, b) => a.id.localeCompare(b.id));
  for (const user of unassigned) {
    maxIndex += 1;
    parsedById.set(user.id, maxIndex);
  }
  return allUsers.map((user) => ({
    ...user,
    pseudonym: formatNeutralPersonLabel(parsedById.get(user.id) ?? 1, language),
  }));
};

export function loadCleanExportContext(db: DatabaseSync, language: Language): CleanExportContext {
  const rules = listSecretRuleRecords(db);
  const allUsers = listUserRecords(db);
  const cleanUsers = assignNeutralUserPseudonyms(allUsers, language);
  const findingBoundaries = new Map<string, FindingBoundaryMode>();
  for (const b of listFindingBoundaryRecords(db)) findingBoundaries.set(b.fingerprint, b.boundary);
  const lockedState = computeEffectivelyLockedState(db);
  return {
    language,
    confirmedValues: extractConfirmedLiterals(rules),
    allowedFingerprints: new Set(rules.filter((r) => r.status === 'allowed').map((r) => r.fingerprint)),
    findingBoundaries,
    cleanUsers,
    cleanUsersById: new Map(cleanUsers.map((u) => [u.id, u])),
    lockedState,
    ...precomputeCleanRestrictions(db, lockedState),
  };
}

const collectBracketSecretSpans = (source: string): RedactSpan[] => {
  const spans: RedactSpan[] = [];
  const lower = source.toLowerCase();
  let cursor = 0;
  while (cursor < source.length) {
    const afterCode = skipCodeSpan(source, cursor, source.length);
    if (afterCode > cursor) {
      cursor = afterCode;
      continue;
    }
    if (!lower.startsWith(BRACKET_SECRET_OPEN, cursor)) {
      cursor += 1;
      continue;
    }
    const afterOpen = cursor + BRACKET_SECRET_OPEN.length;
    if (isMarkdownLinkAfterBracket(source, afterOpen)) {
      cursor = afterOpen;
      continue;
    }
    const closeIdx = lower.indexOf(BRACKET_SECRET_CLOSE, afterOpen);
    if (closeIdx === -1) break;
    const end = closeIdx + BRACKET_SECRET_CLOSE.length;
    spans.push({ start: cursor, end, kind: 'inline', placeholderOverride: MASK_BULLETS });
    cursor = end;
  }
  return spans;
};

const isNumberedListBlock = (blockType: string): boolean =>
  blockType === 'numbered_list' || blockType === 'numbered_list_item';

const sequenceBlocks = (
  blocks: readonly { blockId: string; blockType: string; markdown: string }[],
  omitIds?: ReadonlySet<string>,
): string => {
  const seqByIndent = new Map<number, number>();
  const out: string[] = [];
  for (const block of blocks) {
    if (omitIds?.has(block.blockId)) {
      seqByIndent.clear();
      continue;
    }
    if (!isNumberedListBlock(block.blockType)) {
      seqByIndent.clear();
      out.push(block.markdown);
      continue;
    }
    const indent = /^(\s*)/.exec(block.markdown)?.[1]?.length ?? 0;
    for (const depth of [...seqByIndent.keys()]) {
      if (depth > indent) seqByIndent.delete(depth);
    }
    const next = (seqByIndent.get(indent) ?? 0) + 1;
    seqByIndent.set(indent, next);
    const norm = block.markdown.replace(/^ {4,}(\d+\.\s+)/, '   $1');
    out.push(next <= 1 ? norm : norm.replace(/^(\s*)1\.(\s+)/, `$1${next}.$2`));
  }
  return out.join('\n\n');
};

export const isPageBlockedInCleanMode = (db: DatabaseSync, page: PageRecord, ctx: CleanExportContext): boolean =>
  ctx.restrictedPageIds.has(page.id) ||
  hasUnresolvedCleanHiddenBlocks(db, page.id, page.localMarkdown.replace(/\r\n/g, '\n'));

const collectHiddenSnippets = (db: DatabaseSync, pageId: string): { blockId: string; markdown: string }[] => {
  const hiddenIds = listHiddenBlockIdSet(db, pageId);
  if (hiddenIds.size === 0) return [];
  const snippets: { blockId: string; markdown: string }[] = [];
  const seen = new Set<string>();
  for (const list of [listPageBlockRecords(db, pageId), listRemotePageBlockRecords(db, pageId)]) {
    for (const b of list) {
      const key = `${b.blockId}:${b.markdown}`;
      if (!hiddenIds.has(b.blockId) || b.markdown.trim() === '' || seen.has(key)) continue;
      seen.add(key);
      snippets.push({ blockId: b.blockId, markdown: b.markdown });
    }
  }
  return snippets;
};

export const sequencePageBlocksForExport = (db: DatabaseSync, page: PageRecord, omitHidden: boolean): string => {
  const norm = page.localMarkdown.replace(/\r\n/g, '\n');
  const local = listPageBlockRecords(db, page.id);
  const remote = local.length === 0 ? listRemotePageBlockRecords(db, page.id) : [];
  const candidate = local.length > 0 ? local : remote;
  if (candidate.length === 0) return norm;
  const joined = candidate.map((b) => b.markdown.replace(/\r\n/g, '\n')).join('\n\n');
  if (joined !== norm) return norm;
  const hiddenIds = omitHidden ? listHiddenBlockIdSet(db, page.id) : undefined;
  return sequenceBlocks(candidate, hiddenIds);
};

interface CleanSpanEntry {
  start: number;
  end: number;
  replacement: string;
  omitted: boolean;
}

const mergeCleanSpans = (raw: readonly CleanSpanEntry[], maxLen: number): CleanSpanEntry[] => {
  const valid = raw
    .filter((s) => s.start >= 0 && s.end > s.start && s.end <= maxLen)
    .sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: CleanSpanEntry[] = [];
  for (const span of valid) {
    const prev = merged.at(-1);
    if (!prev || span.start >= prev.end) {
      merged.push({ ...span });
      continue;
    }
    prev.end = Math.max(prev.end, span.end);
    if (span.omitted && !prev.omitted) {
      prev.omitted = true;
      prev.replacement = '';
    }
  }
  return merged;
};

const applyCleanSpansInRange = (
  source: string,
  mergedSpans: readonly CleanSpanEntry[],
  rangeStart: number,
  rangeEnd: number,
): string => {
  const parts: string[] = [];
  let cursor = rangeStart;
  for (const span of mergedSpans) {
    if (span.end <= rangeStart) continue;
    if (span.start >= rangeEnd) break;
    const s = Math.max(rangeStart, span.start);
    const e = Math.min(rangeEnd, span.end);
    if (s > cursor) parts.push(source.slice(cursor, s));
    if (span.start >= rangeStart) parts.push(span.replacement);
    cursor = Math.max(cursor, e);
  }
  if (cursor < rangeEnd) parts.push(source.slice(cursor, rangeEnd));
  return parts.join('');
};

const renderCleanedBlocksIfExact = (
  db: DatabaseSync,
  page: PageRecord,
  fullNorm: string,
  mergedSpans: readonly CleanSpanEntry[],
): string | null => {
  const local = listPageBlockRecords(db, page.id);
  const candidate = local.length > 0 ? local : listRemotePageBlockRecords(db, page.id);
  if (candidate.length === 0) return null;
  const normalizedBlocks = candidate.map((b) => ({ ...b, markdown: b.markdown.replace(/\r\n/g, '\n') }));
  if (normalizedBlocks.map((b) => b.markdown).join('\n\n') !== fullNorm) return null;
  const hiddenIds = listHiddenBlockIdSet(db, page.id);
  let pos = 0;
  const cleanedBlocks = normalizedBlocks.map((b) => {
    const start = pos;
    const end = start + b.markdown.length;
    pos = end + 2;
    return { ...b, markdown: applyCleanSpansInRange(fullNorm, mergedSpans, start, end) };
  });
  return sequenceBlocks(cleanedBlocks, hiddenIds);
};

const toCleanEntries = (spans: readonly RedactSpan[], defaultReplacement: string, omitted = false): CleanSpanEntry[] =>
  spans.map((s) => ({
    start: s.start,
    end: s.end,
    replacement: omitted ? '' : (s.placeholderOverride ?? defaultReplacement),
    omitted: omitted || s.placeholderOverride === '',
  }));

export const loadCleanPersonTermsForPage = (
  db: DatabaseSync,
  pageId: string,
  ctx: CleanExportContext,
  extraOverrides: ReturnType<typeof listPageUserOverrideRecords> = [],
): PersonReplacementTerm[] =>
  buildPersonReplacementTerms(ctx.cleanUsers, {
    pageOverrides: [...extraOverrides, ...listPageUserOverrideRecords(db, pageId)],
    namesakeDecisions: listNamesakeDecisionRecords(db, pageId),
  });

const collectCleanInlineSpans = (
  source: string,
  params: {
    confirmedValues: readonly ConfirmedLiteralSecret[];
    allowedFingerprints: ReadonlySet<string>;
    findingBoundaries: ReadonlyMap<string, FindingBoundaryMode>;
    phrases: readonly string[];
    personTerms: readonly PersonReplacementTerm[];
    blockedFindings?: readonly { startOffset: number; endOffset: number; kind: string }[];
  },
): CleanSpanEntry[] => {
  const needsProj = params.confirmedValues.length > 0 || params.phrases.length > 0 || params.personTerms.length > 0;
  const projected = needsProj ? projectVisibleMarkdown(source) : undefined;
  const fresh = detectSecrets(source)
    .filter((h) => !params.allowedFingerprints.has(h.fingerprint))
    .map((h) => {
      const mode = params.findingBoundaries.get(h.fingerprint);
      const b =
        mode && mode !== 'secret_only'
          ? resolveBoundarySpan(source, { kind: h.kind, startOffset: h.start, endOffset: h.end }, mode)
          : null;
      return { start: b ? b.start : h.start, end: b ? b.end : h.end, replacement: MASK_BULLETS, omitted: false };
    });
  const confirmedHits = detectLiteralSecrets(source, params.confirmedValues).map((h) => ({
    start: h.start,
    end: h.end,
    replacement: MASK_BULLETS,
    omitted: false,
  }));
  const personSpans = params.personTerms.flatMap((item) =>
    toCleanEntries(
      collectPhraseSpans(source, [item.term], 'phrase', 'person', item.placeholder, true, projected),
      item.placeholder,
    ),
  );
  return [
    ...toCleanEntries(collectInlineSecretSpans(source), MASK_BULLETS),
    ...toCleanEntries(collectBracketSecretSpans(source), MASK_BULLETS),
    ...(params.blockedFindings ?? []).map((f) => ({
      start: f.startOffset,
      end: f.endOffset,
      replacement: MASK_BULLETS,
      omitted: false,
    })),
    ...fresh,
    ...confirmedHits,
    ...toCleanEntries(
      collectPhraseSpans(
        source,
        params.confirmedValues.map((c) => c.value),
        'auto',
        undefined,
        MASK_BULLETS,
        undefined,
        projected,
      ),
      MASK_BULLETS,
    ),
    ...toCleanEntries(
      collectPhraseSpans(source, params.phrases, 'phrase', undefined, MASK_BULLETS, undefined, projected),
      MASK_BULLETS,
    ),
    ...personSpans,
  ];
};

export function cleanPlainTextForHtml(
  value: string,
  params: {
    confirmedValues: readonly ConfirmedLiteralSecret[];
    allowedFingerprints: ReadonlySet<string>;
    findingBoundaries: ReadonlyMap<string, FindingBoundaryMode>;
    phrases: readonly string[];
    personTerms: readonly PersonReplacementTerm[];
  },
): string {
  if (value === '') return '';
  const source = value.replace(/\r\n/g, '\n');
  const omitted = toCleanEntries(
    collectSecretBlockRanges(source).map((r) => ({ ...r, kind: 'block' as const })),
    '',
    true,
  );
  const merged = mergeCleanSpans([...omitted, ...collectCleanInlineSpans(source, params)], source.length);
  return merged.length === 0 ? source : applyCleanSpansInRange(source, merged, 0, source.length);
}

export function cleanTextForPageContext(
  db: DatabaseSync,
  page: PageRecord,
  rawText: string,
  ctx: CleanExportContext,
): string {
  if (rawText === '') return '';
  const pageFindings = listPageFindingRecords(db, page.id);
  const { allowedFingerprints, confirmedValues } = applyPageFindingOverrides(
    ctx.allowedFingerprints,
    ctx.confirmedValues,
    pageFindings,
  );
  return cleanPlainTextForHtml(rawText, {
    confirmedValues,
    allowedFingerprints,
    findingBoundaries: ctx.findingBoundaries,
    phrases: listSecretPhrasesForPageRecords(db, page.id).map((p) => p.phrase),
    personTerms: loadCleanPersonTermsForPage(db, page.id, ctx),
  });
}

export function cleanPageTitleForHtml(db: DatabaseSync, page: PageRecord, ctx: CleanExportContext): string {
  const secretTitle = listRowDatabaseIds(db, page.id, page.databaseId).some((dbId) =>
    isDatabaseTitleColumnSecret(db, dbId),
  );
  return secretTitle ? MASK_BULLETS : cleanTextForPageContext(db, page, page.title, ctx);
}

export function cleanPageBodyMarkdownForHtml(
  db: DatabaseSync,
  page: PageRecord,
  ctx: CleanExportContext,
): { markdown: string; secretAssetIds: Set<string> } {
  const fullNorm = page.localMarkdown.replace(/\r\n/g, '\n');
  const secretAssetIds = collectSecretAssetIdsForText(db, page.id, false, fullNorm);
  const pageFindings = listPageFindingRecords(db, page.id);
  const { allowedFingerprints, confirmedValues } = applyPageFindingOverrides(
    ctx.allowedFingerprints,
    ctx.confirmedValues,
    pageFindings,
  );
  const blockedFindings = filterActivePageFindings(fullNorm, pageFindings, ctx.findingBoundaries);
  const omittedSpans: CleanSpanEntry[] = [
    ...toCleanEntries(
      collectSecretBlockRanges(fullNorm).map((r) => ({ ...r, kind: 'block' as const })),
      '',
      true,
    ),
    ...toCleanEntries(collectHiddenBlockSpans(fullNorm, collectHiddenSnippets(db, page.id)), '', true),
    ...toCleanEntries(collectAssetLinkSpans(fullNorm, secretAssetIds), '', true),
  ];
  const inlineSpans = collectCleanInlineSpans(fullNorm, {
    confirmedValues,
    allowedFingerprints,
    findingBoundaries: ctx.findingBoundaries,
    phrases: listSecretPhrasesForPageRecords(db, page.id).map((p) => p.phrase),
    personTerms: loadCleanPersonTermsForPage(db, page.id, ctx),
    blockedFindings,
  });
  const merged = mergeCleanSpans([...omittedSpans, ...inlineSpans], fullNorm.length);
  const cleanedRaw =
    renderCleanedBlocksIfExact(db, page, fullNorm, merged) ??
    applyCleanSpansInRange(fullNorm, merged, 0, fullNorm.length);
  const cleanTitle = cleanPageTitleForHtml(db, page, ctx);
  const deduped = stripDuplicateLeadingTitle(stripDuplicateLeadingTitle(cleanedRaw, cleanTitle), page.title);
  const collapsed = rewriteMarkdownOutsideCode(deduped, (chunk) => chunk.replace(/\n{3,}/g, '\n\n'), {
    blockOnly: true,
  }).trim();
  return { markdown: collapsed, secretAssetIds };
}
