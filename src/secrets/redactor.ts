import {
  collectSecretBlockRanges,
  findInlineSecretEnd,
  projectVisibleMarkdown,
  rewriteMarkdownOutsideCode,
  skipCodeSpan,
} from '../markdown/index.js';
import { buildDualLinks } from '../storage/links.js';
import { type ConfirmedLiteralSecret, detectLiteralSecrets, detectSecrets } from './detector.js';
import type { PersonReplacementTerm } from './personRedaction.js';
import {
  collectAssetLinkSpans,
  collectHiddenBlockSpans,
  collectInlineSecretSpans,
  collectLockedLinkTitleSpans,
  collectPhraseSpans,
  collectSecretBlockSpans,
  type RedactSpan,
} from './redactorSpans.js';

export interface RedactionItem {
  index: number;
  kind: 'inline' | 'block' | 'auto' | 'asset' | 'phrase';
  placeholder: string;
  localUrl: string;
  notionUrl: string;
  detail?: string;
}

export interface RedactionInput {
  pageId: string;
  markdown: string;
  uiHost: string;
  uiPort: number;
  origin: string;
  secretAssetIds: ReadonlySet<string>;
  blockedFindings: readonly { startOffset: number; endOffset: number; kind: string; status: string }[];
  confirmedValues?: readonly ConfirmedLiteralSecret[];
  allowedFingerprints?: ReadonlySet<string>;
  hiddenBlockSnippets?: readonly { blockId: string; markdown: string }[];
  manualPhrases?: readonly string[];
  hiddenUserTerms?: readonly string[];
  hiddenPersonTerms?: readonly PersonReplacementTerm[];
  lockedLinkTitles?: ReadonlyMap<string, string>;
}

export interface RedactionResult {
  redactedMarkdown: string;
  redactions: RedactionItem[];
}

const mergeTightOverlaps = (raw: RedactSpan[], maxLen: number): RedactSpan[] => {
  const valid = raw
    .filter((s) => s.start >= 0 && s.end > s.start && s.end <= maxLen)
    .sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: RedactSpan[] = [];
  for (const span of valid) {
    const prev = merged.at(-1);
    if (!prev || span.start >= prev.end) {
      merged.push({ ...span });
      continue;
    }
    prev.end = Math.max(prev.end, span.end);
    if (span.kind === 'block' && prev.kind !== 'block') {
      prev.kind = 'block';
      prev.detail = span.detail;
      prev.placeholderOverride = undefined;
    }
  }
  return merged;
};

const collectPersonReplacementSpans = (
  source: string,
  personTerms: readonly PersonReplacementTerm[] | undefined,
  plainUserTerms: readonly string[] | undefined,
  projected?: ReturnType<typeof projectVisibleMarkdown>,
): RedactSpan[] => {
  if (personTerms && personTerms.length > 0) {
    const out: RedactSpan[] = [];
    for (const item of personTerms) {
      out.push(
        ...collectPhraseSpans(source, [item.term], 'phrase', 'hidden_person', item.placeholder, true, projected),
      );
    }
    return out;
  }
  return collectPhraseSpans(source, plainUserTerms, 'phrase', 'hidden_person', '[REDACTED:person]', true, projected);
};

const collectAllRedactionSpans = (source: string, input: RedactionInput): RedactSpan[] => {
  const freshHits = detectSecrets(source).filter((hit) => !input.allowedFingerprints?.has(hit.fingerprint));
  const confirmedHits = input.confirmedValues ? detectLiteralSecrets(source, input.confirmedValues) : [];
  const confirmedValues = input.confirmedValues?.map((c) => c.value);
  const needsProjected =
    (confirmedValues && confirmedValues.length > 0) ||
    (input.manualPhrases && input.manualPhrases.length > 0) ||
    (input.hiddenPersonTerms && input.hiddenPersonTerms.length > 0) ||
    (input.hiddenUserTerms && input.hiddenUserTerms.length > 0);
  const projected = needsProjected ? projectVisibleMarkdown(source) : undefined;
  return [
    ...collectAssetLinkSpans(source, input.secretAssetIds),
    ...collectLockedLinkTitleSpans(source, input.lockedLinkTitles),
    ...collectSecretBlockSpans(source),
    ...collectInlineSecretSpans(source),
    ...collectHiddenBlockSpans(source, input.hiddenBlockSnippets),
    ...input.blockedFindings
      .filter((item) => item.status !== 'allowed')
      .map((item) => ({ start: item.startOffset, end: item.endOffset, kind: 'auto' as const, detail: item.kind })),
    ...freshHits.map((h) => ({ start: h.start, end: h.end, kind: 'auto' as const, detail: h.kind })),
    ...confirmedHits.map((h) => ({ start: h.start, end: h.end, kind: 'auto' as const, detail: h.kind })),
    ...collectPhraseSpans(source, confirmedValues, 'auto', 'confirmed_secret', undefined, undefined, projected),
    ...collectPhraseSpans(source, input.manualPhrases, 'phrase', 'manual_phrase', undefined, undefined, projected),
    ...collectPersonReplacementSpans(source, input.hiddenPersonTerms, input.hiddenUserTerms, projected),
  ];
};

export function redactMarkdown(input: RedactionInput): RedactionResult {
  const source = input.markdown.replace(/\r\n/g, '\n');
  const merged = mergeTightOverlaps(collectAllRedactionSpans(source, input), source.length);
  if (merged.length === 0) return { redactedMarkdown: source, redactions: [] };
  const redactions: RedactionItem[] = [];
  const parts: string[] = [];
  let cursor = 0;
  for (const span of merged) {
    parts.push(source.slice(cursor, span.start));
    if (span.placeholderOverride === '') {
      cursor = span.end;
      continue;
    }
    const index = redactions.length + 1;
    const fallback = span.kind === 'block' ? `[REDACTED:block#${index}]` : `[REDACTED:secret#${index}]`;
    const placeholder = span.placeholderOverride ?? fallback;
    const links = buildDualLinks(input.pageId, input.uiHost, input.uiPort, input.origin, `secret-${index}`);
    redactions.push({ index, kind: span.kind, placeholder, ...links, detail: span.detail });
    parts.push(placeholder);
    cursor = span.end;
  }
  parts.push(source.slice(cursor));
  return { redactedMarkdown: parts.join(''), redactions };
}

const collectPlainSpans = (
  source: string,
  confirmedValues: readonly ConfirmedLiteralSecret[],
  allowedFingerprints?: ReadonlySet<string>,
  manualPhrases?: readonly string[],
  projected?: ReturnType<typeof projectVisibleMarkdown>,
): RedactSpan[] => [
  ...collectSecretBlockSpans(source),
  ...collectInlineSecretSpans(source),
  ...detectSecrets(source)
    .filter((item) => !allowedFingerprints?.has(item.fingerprint))
    .map((item) => ({ start: item.start, end: item.end, kind: 'auto' as const })),
  ...collectPhraseSpans(
    source,
    confirmedValues.map((c) => c.value),
    'auto',
    undefined,
    undefined,
    undefined,
    projected,
  ),
  ...collectPhraseSpans(source, manualPhrases, 'phrase', undefined, undefined, undefined, projected),
];

const applyPlainSpans = (source: string, spans: RedactSpan[]): string => {
  const merged = mergeTightOverlaps(spans, source.length);
  if (merged.length === 0) return source;
  const parts: string[] = [];
  let cursor = 0;
  for (const span of merged) {
    parts.push(source.slice(cursor, span.start), span.placeholderOverride ?? '[REDACTED:secret]');
    cursor = span.end;
  }
  parts.push(source.slice(cursor));
  return parts.join('');
};

const buildPersonPlaceholderMap = (
  hiddenUserTerms: readonly string[] | undefined,
  hiddenPersonTerms?: readonly PersonReplacementTerm[],
): Map<string, string> => {
  const placeholderByTerm = new Map<string, string>();
  const pairs =
    hiddenPersonTerms && hiddenPersonTerms.length > 0
      ? hiddenPersonTerms.map((item) => [item.term, item.placeholder] as const)
      : (hiddenUserTerms ?? []).map((t) => [t, '[REDACTED:person]'] as const);
  for (const [term, placeholder] of pairs) {
    const k = term.trim().toLowerCase();
    if (k && !placeholderByTerm.has(k)) placeholderByTerm.set(k, placeholder);
  }
  return placeholderByTerm;
};

const collectExactPersonEntrySpans = (
  source: string,
  hiddenUserTerms: readonly string[] | undefined,
  hiddenPersonTerms?: readonly PersonReplacementTerm[],
): RedactSpan[] => {
  const placeholderByTerm = buildPersonPlaceholderMap(hiddenUserTerms, hiddenPersonTerms);
  if (placeholderByTerm.size === 0) return [];
  const spans: RedactSpan[] = [];
  let pos = 0;
  while (pos <= source.length) {
    const comma = source.indexOf(',', pos);
    const segEnd = comma === -1 ? source.length : comma;
    const segment = source.slice(pos, segEnd);
    const leading = segment.length - segment.trimStart().length;
    const trimmed = segment.trim();
    const hit = trimmed !== '' ? placeholderByTerm.get(trimmed.toLowerCase()) : undefined;
    if (hit) {
      spans.push({
        start: pos + leading,
        end: pos + leading + trimmed.length,
        kind: 'phrase',
        detail: 'hidden_person',
        placeholderOverride: hit,
      });
    }
    if (comma === -1) break;
    pos = comma + 1;
  }
  return spans;
};

export function redactPlainValue(
  value: string,
  confirmedValues: readonly ConfirmedLiteralSecret[],
  allowedFingerprints?: ReadonlySet<string>,
  manualPhrases?: readonly string[],
  hiddenUserTerms?: readonly string[],
  hiddenPersonTerms?: readonly PersonReplacementTerm[],
): string {
  if (value === '') return value;
  const source = value.replace(/\r\n/g, '\n');
  const needsProjected =
    confirmedValues.length > 0 ||
    (manualPhrases && manualPhrases.length > 0) ||
    (hiddenPersonTerms && hiddenPersonTerms.length > 0) ||
    (hiddenUserTerms && hiddenUserTerms.length > 0);
  const projected = needsProjected ? projectVisibleMarkdown(source) : undefined;
  const spans = [
    ...collectPlainSpans(source, confirmedValues, allowedFingerprints, manualPhrases, projected),
    ...collectPersonReplacementSpans(source, hiddenPersonTerms, hiddenUserTerms, projected),
  ];
  return applyPlainSpans(source, spans);
}

export function redactPersonListValue(
  value: string,
  confirmedValues: readonly ConfirmedLiteralSecret[],
  allowedFingerprints?: ReadonlySet<string>,
  manualPhrases?: readonly string[],
  hiddenUserTerms?: readonly string[],
  hiddenPersonTerms?: readonly PersonReplacementTerm[],
): string {
  if (value === '') return value;
  const source = value.replace(/\r\n/g, '\n');
  const spans = [
    ...collectPlainSpans(source, confirmedValues, allowedFingerprints, manualPhrases),
    ...collectExactPersonEntrySpans(source, hiddenUserTerms, hiddenPersonTerms),
  ];
  return applyPlainSpans(source, spans);
}

const unwrapInlineSecrets = (chunk: string): string => {
  const parts: string[] = [];
  let cursor = 0;
  while (cursor < chunk.length) {
    if (chunk.startsWith('{{secret:', cursor)) {
      const end = findInlineSecretEnd(chunk, cursor);
      const hasClose = chunk.endsWith('}}', end) && end >= cursor + 11;
      parts.push(chunk.slice(cursor + 9, hasClose ? end - 2 : end));
      cursor = end;
      continue;
    }
    const afterCode = skipCodeSpan(chunk, cursor, chunk.length);
    if (afterCode > cursor) {
      parts.push(chunk.slice(cursor, afterCode));
      cursor = afterCode;
      continue;
    }
    parts.push(chunk[cursor] ?? '');
    cursor += 1;
  }
  return parts.join('');
};

const stripSecretMarkersOnce = (source: string): string => {
  const ranges = collectSecretBlockRanges(source);
  const out: string[] = [];
  let cursor = 0;
  for (const range of ranges) {
    if (range.start < cursor) continue;
    out.push(rewriteMarkdownOutsideCode(source.slice(cursor, range.start), unwrapInlineSecrets, { blockOnly: true }));
    const rawBlock = source.slice(range.start, range.end);
    const prefixMatch = /^((?:[ \t]*>[ \t]?|[ \t]*(?:[-*+]|\d{1,9}[.)])(?:[ \t]+|$))*[ \t]*):::secret/.exec(rawBlock);
    const prefix = prefixMatch?.[1] ?? '';
    const stripped = rawBlock
      .slice(prefix.length + 9)
      .replace(/:::[ \t]*$/, '')
      .replace(/^[ \t]+/, '')
      .replace(/^\n/, '')
      .trimEnd();
    const unwrapped = stripSecretMarkersForHumanExport(
      rewriteMarkdownOutsideCode(stripped, unwrapInlineSecrets, { blockOnly: true }),
    );
    out.push(prefix ? `${prefix}${unwrapped}` : unwrapped);
    cursor = range.end;
  }
  out.push(rewriteMarkdownOutsideCode(source.slice(cursor), unwrapInlineSecrets, { blockOnly: true }));
  return out.join('');
};

export function stripSecretMarkersForHumanExport(markdown: string): string {
  let current = markdown.replace(/\r\n/g, '\n');
  for (let depth = 0; depth < 16; depth += 1) {
    const next = stripSecretMarkersOnce(current);
    if (next === current) return current;
    current = next;
  }
  return current;
}
