import {
  collectMarkdownDefinitions,
  collectMarkdownLinkSpans,
  collectSecretBlockRanges,
  decodeMarkdownDestination,
  expandMatchedDelims,
  findInlineSecretEnd,
  type MarkdownLinkSpan,
  projectVisibleMarkdown,
} from '../markdown/index.js';
import { normalizeNotionId } from '../storage/links.js';

export interface RedactSpan {
  start: number;
  end: number;
  kind: 'inline' | 'block' | 'auto' | 'asset' | 'phrase';
  detail?: string;
  placeholderOverride?: string;
}

const decodeSafe = (rawId: string): string => {
  try {
    return decodeURIComponent(rawId);
  } catch {
    return rawId;
  }
};

const extractAssetIdFromUrl = (url: string): string | null => {
  const match = /^nvault-asset:\/\/([^?#]+)/i.exec(url);
  return match?.[1] ? decodeSafe(match[1]) : null;
};

const isCovered = (start: number, end: number, spans: readonly RedactSpan[]): boolean =>
  spans.some((s) => start >= s.start && end <= s.end);

const collectBareAssetSpans = (
  markdown: string,
  lowerIds: ReadonlyMap<string, string>,
  existing: RedactSpan[],
): void => {
  const urlRe = /nvault-asset(?::|&#0*58;|&#x0*3a;|&colon;)\/\/([^)\s?#"'<>]+)(?:[?#][^)\s"'<>]*)?/gi;
  let match = urlRe.exec(markdown);
  while (match !== null) {
    const start = match.index;
    const end = start + match[0].length;
    const matchedId = lowerIds.get(decodeSafe(decodeMarkdownDestination(match[1] ?? '')).toLowerCase());
    if (matchedId && !isCovered(start, end, existing)) {
      existing.push({ start, end, kind: 'asset', placeholderOverride: `[REDACTED:asset#${matchedId}]` });
    }
    match = urlRe.exec(markdown);
  }
};

export const collectAssetLinkSpans = (markdown: string, secretAssetIds: ReadonlySet<string>): RedactSpan[] => {
  if (secretAssetIds.size === 0) return [];
  const lowerIds = new Map<string, string>();
  for (const id of secretAssetIds) lowerIds.set(id.toLowerCase(), id);
  const spans: RedactSpan[] = [];
  for (const link of collectMarkdownLinkSpans(markdown)) {
    const assetId = extractAssetIdFromUrl(link.url);
    const matchedId = assetId ? lowerIds.get(assetId.toLowerCase()) : undefined;
    if (!matchedId) continue;
    const placeholder = `[REDACTED:asset#${matchedId}]`;
    spans.push({ start: link.start, end: link.end, kind: 'asset', placeholderOverride: placeholder });
    if (link.isReference && link.defSpan) {
      spans.push({ start: link.defSpan.start, end: link.defSpan.end, kind: 'asset', placeholderOverride: placeholder });
    }
  }
  for (const def of collectMarkdownDefinitions(markdown)) {
    const assetId = extractAssetIdFromUrl(def.url);
    const matchedId = assetId ? lowerIds.get(assetId.toLowerCase()) : undefined;
    if (!matchedId) continue;
    spans.push({
      start: def.span.start,
      end: def.span.end,
      kind: 'asset',
      placeholderOverride: `[REDACTED:asset#${matchedId}]`,
    });
  }
  collectBareAssetSpans(markdown, lowerIds, spans);
  return spans;
};

export const collectSecretBlockSpans = (markdown: string): RedactSpan[] =>
  collectSecretBlockRanges(markdown).map((r) => ({ start: r.start, end: r.end, kind: 'block' as const }));

export const collectInlineSecretSpans = (markdown: string): RedactSpan[] => {
  const spans: RedactSpan[] = [];
  let i = 0;
  while (i < markdown.length) {
    const idx = markdown.indexOf('{{secret:', i);
    if (idx === -1) break;
    const end = findInlineSecretEnd(markdown, idx);
    spans.push({ start: idx, end, kind: 'inline' });
    i = end;
  }
  return spans;
};

const pushSnippetSpans = (markdown: string, needle: string, blockId: string, spans: RedactSpan[]): void => {
  let from = 0;
  while (from < markdown.length) {
    const idx = markdown.indexOf(needle, from);
    if (idx === -1) break;
    spans.push({ start: idx, end: idx + needle.length, kind: 'block', detail: blockId });
    from = idx + needle.length;
  }
};

export const collectHiddenBlockSpans = (
  markdown: string,
  snippets: readonly { blockId: string; markdown: string }[] | undefined,
): RedactSpan[] => {
  if (!snippets || snippets.length === 0) return [];
  const spans: RedactSpan[] = [];
  for (const snippet of snippets) {
    const needle = snippet.markdown.replace(/\r\n/g, '\n').trim();
    if (needle !== '') pushSnippetSpans(markdown, needle, snippet.blockId, spans);
  }
  return spans;
};

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const collectMatches = (
  text: string,
  value: string,
  caseInsensitive: boolean | undefined,
): { start: number; end: number }[] => {
  const out: { start: number; end: number }[] = [];
  if (!caseInsensitive) {
    let from = 0;
    while (from < text.length) {
      const idx = text.indexOf(value, from);
      if (idx === -1) break;
      out.push({ start: idx, end: idx + value.length });
      from = idx + 1;
    }
    return out;
  }
  const re = new RegExp(escapeRegExp(value), 'giu');
  let match = re.exec(text);
  while (match !== null) {
    const len = match[0].length;
    if (len > 0) out.push({ start: match.index, end: match.index + len });
    const step = Array.from(match[0])[0]?.length ?? 1;
    re.lastIndex = match.index + step;
    match = re.exec(text);
  }
  return out;
};

const pushDirectPhraseSpans = (
  markdown: string,
  value: string,
  meta: { kind: 'auto' | 'phrase'; detail?: string; placeholderOverride?: string; caseInsensitive?: boolean },
  spans: RedactSpan[],
): void => {
  for (const hit of collectMatches(markdown, value, meta.caseInsensitive)) {
    spans.push({
      start: hit.start,
      end: hit.end,
      kind: meta.kind,
      detail: meta.detail,
      ...(meta.placeholderOverride !== undefined ? { placeholderOverride: meta.placeholderOverride } : {}),
    });
  }
};

const pushOrphanPairSpans = (
  expanded: { start: number; end: number },
  pairs: ReturnType<typeof projectVisibleMarkdown>['pairs'],
  meta: { kind: 'auto' | 'phrase'; detail?: string },
  spans: RedactSpan[],
): void => {
  const base = { kind: meta.kind, detail: meta.detail, placeholderOverride: '' };
  for (const p of pairs) {
    if (expanded.start <= p.openStart && expanded.end > p.openEnd && expanded.end < p.closeStart) {
      spans.push({ start: p.closeStart, end: p.closeEnd, ...base });
    } else if (expanded.start > p.openEnd && expanded.start < p.closeStart && expanded.end >= p.closeEnd) {
      spans.push({ start: p.openStart, end: p.openEnd, ...base });
    }
  }
};

const pushProjectedPhraseSpans = (
  projected: ReturnType<typeof projectVisibleMarkdown>,
  value: string,
  meta: { kind: 'auto' | 'phrase'; detail?: string; placeholderOverride?: string; caseInsensitive?: boolean },
  spans: RedactSpan[],
): void => {
  for (const hit of collectMatches(projected.text, value, meta.caseInsensitive)) {
    const rawStart = projected.offsets[hit.start] ?? 0;
    const lastCharEnd = projected.ends[hit.end - 1] ?? rawStart + 1;
    const expanded = expandMatchedDelims(rawStart, lastCharEnd, projected.pairs);
    spans.push({
      start: expanded.start,
      end: expanded.end,
      kind: meta.kind,
      detail: meta.detail,
      ...(meta.placeholderOverride !== undefined ? { placeholderOverride: meta.placeholderOverride } : {}),
    });
    pushOrphanPairSpans(expanded, projected.pairs, meta, spans);
  }
};

export const collectPhraseSpans = (
  markdown: string,
  values: readonly string[] | undefined,
  kind: 'auto' | 'phrase',
  detail?: string,
  placeholderOverride?: string,
  caseInsensitive?: boolean,
  preProjected?: ReturnType<typeof projectVisibleMarkdown>,
): RedactSpan[] => {
  if (!values || values.length === 0) return [];
  const usable = values
    .map((v) => v.replace(/\r\n/g, '\n').replace(/\r/g, '\n'))
    .filter((v) => v.length > 0)
    .sort((a, b) => b.length - a.length);
  const spans: RedactSpan[] = [];
  const projected = preProjected ?? projectVisibleMarkdown(markdown);
  for (const value of usable) {
    pushDirectPhraseSpans(markdown, value, { kind, detail, placeholderOverride, caseInsensitive }, spans);
    pushProjectedPhraseSpans(projected, value, { kind, detail, placeholderOverride, caseInsensitive }, spans);
  }
  return spans;
};

const isFullRefLink = (markdown: string, link: MarkdownLinkSpan): boolean =>
  link.end > link.labelEnd + 3 && markdown[link.labelEnd + 1] === '[' && markdown[link.end - 1] === ']';

const pushLockedSpan = (
  markdown: string,
  link: MarkdownLinkSpan,
  replacement: string,
  refAlias: string | undefined,
  spans: RedactSpan[],
): void => {
  if (link.isReference && refAlias && !isFullRefLink(markdown, link)) {
    const prefix = link.kind === 'image' ? '!' : '';
    spans.push({
      start: link.start,
      end: link.end,
      kind: 'auto',
      placeholderOverride: `${prefix}[${replacement}][${refAlias}]`,
    });
    if (link.defTitleSpan) {
      spans.push({ start: link.defTitleSpan.start, end: link.defTitleSpan.end, kind: 'auto', placeholderOverride: '' });
    }
    return;
  }
  if (link.labelEnd > link.labelStart && markdown.slice(link.labelStart, link.labelEnd) !== replacement) {
    spans.push({ start: link.labelStart, end: link.labelEnd, kind: 'auto', placeholderOverride: replacement });
  }
  if (link.isReference && refAlias && isFullRefLink(markdown, link)) {
    spans.push({ start: link.labelEnd + 2, end: link.end - 1, kind: 'auto', placeholderOverride: refAlias });
  }
  if (link.titleSpan) {
    spans.push({ start: link.titleSpan.start, end: link.titleSpan.end, kind: 'auto', placeholderOverride: '' });
  }
  if (link.defTitleSpan) {
    spans.push({ start: link.defTitleSpan.start, end: link.defTitleSpan.end, kind: 'auto', placeholderOverride: '' });
  }
};

const findMalformedLabelOpen = (markdown: string, closeIdx: number): number => {
  const lineStart = markdown.lastIndexOf('\n', closeIdx) + 1;
  const prevLinkEnd = markdown.lastIndexOf('](', closeIdx - 1);
  const searchFrom = prevLinkEnd >= lineStart ? prevLinkEnd + 2 : lineStart;
  return markdown.indexOf('[', searchFrom);
};

const lookupLockedReplacement = (
  rawCapture: string,
  lockedLinkTitles: ReadonlyMap<string, string>,
): string | undefined => {
  const decoded = decodeSafe(decodeMarkdownDestination(rawCapture)).toLowerCase();
  return (
    lockedLinkTitles.get(rawCapture.toLowerCase()) ??
    lockedLinkTitles.get(decoded) ??
    lockedLinkTitles.get((normalizeNotionId(decoded) ?? decoded).toLowerCase())
  );
};

const collectMalformedLockedSpans = (
  markdown: string,
  lockedLinkTitles: ReadonlyMap<string, string>,
  covered: readonly RedactSpan[],
  out: RedactSpan[],
): void => {
  const re = /\]\([ \t]*<?notion-page(?::|&#0*58;|&#x0*3a;|&colon;)([^)\s?#"'<>]+)(?:[?#][^)>\s]*)?>?[^)\n]*\)/gi;
  let match = re.exec(markdown);
  while (match !== null) {
    const replacement = lookupLockedReplacement(match[1] ?? '', lockedLinkTitles);
    const openIdx =
      replacement && !isCovered(match.index, match.index + 2, covered)
        ? findMalformedLabelOpen(markdown, match.index)
        : -1;
    if (replacement && openIdx !== -1 && openIdx < match.index) {
      out.push({ start: openIdx + 1, end: match.index, kind: 'auto', placeholderOverride: replacement });
    }
    match = re.exec(markdown);
  }
};

const allocateRefAlias = (key: string, aliases: Map<string, string>, usedIds: Set<string>): string => {
  const existing = aliases.get(key);
  if (existing) return existing;
  let counter = aliases.size + 1;
  while (usedIds.has(`secret-ref-${counter}`)) counter += 1;
  const next = `secret-ref-${counter}`;
  aliases.set(key, next);
  usedIds.add(next);
  return next;
};

const pushLockedDefinitionSpans = (
  markdown: string,
  lockedLinkTitles: ReadonlyMap<string, string>,
  aliases: Map<string, string>,
  usedIds: Set<string>,
  spans: RedactSpan[],
): void => {
  for (const def of collectMarkdownDefinitions(markdown)) {
    const match = /^notion-page:([^?#]+)/i.exec(def.url);
    if (!match?.[1]) continue;
    if (!lookupLockedReplacement(match[1], lockedLinkTitles)) continue;
    const alias = allocateRefAlias(def.identifier.toLowerCase(), aliases, usedIds);
    if (def.labelSpan.end > def.labelSpan.start) {
      spans.push({
        start: def.labelSpan.start,
        end: def.labelSpan.end,
        kind: 'auto',
        placeholderOverride: alias,
      });
    }
    if (def.titleSpan) {
      spans.push({ start: def.titleSpan.start, end: def.titleSpan.end, kind: 'auto', placeholderOverride: '' });
    }
  }
};

const shiftSpan = (span: { start: number; end: number }, offset: number) => ({
  start: span.start + offset,
  end: span.end + offset,
});

const shiftLinkSpan = (link: MarkdownLinkSpan, offset: number): MarkdownLinkSpan => ({
  ...link,
  start: link.start + offset,
  end: link.end + offset,
  labelStart: link.labelStart + offset,
  labelEnd: link.labelEnd + offset,
  ...(link.destSpan ? { destSpan: shiftSpan(link.destSpan, offset) } : {}),
  ...(link.titleSpan ? { titleSpan: shiftSpan(link.titleSpan, offset) } : {}),
  ...(link.defSpan ? { defSpan: shiftSpan(link.defSpan, offset) } : {}),
  ...(link.defTitleSpan ? { defTitleSpan: shiftSpan(link.defTitleSpan, offset) } : {}),
});

const collectLockedLinksInCaption = (
  markdown: string,
  link: MarkdownLinkSpan,
  lockedLinkTitles: ReadonlyMap<string, string>,
  coveredLinks: RedactSpan[],
  spans: RedactSpan[],
): void => {
  if (link.labelEnd <= link.labelStart) return;
  const inner = markdown.slice(link.labelStart, link.labelEnd);
  for (const child of collectMarkdownLinkSpans(inner)) {
    if (child.kind !== 'link') continue;
    const match = /^notion-page:([^?#]+)/i.exec(child.url);
    const replacement = match?.[1] ? lookupLockedReplacement(match[1], lockedLinkTitles) : undefined;
    if (!replacement) continue;
    const shifted = shiftLinkSpan(child, link.labelStart);
    coveredLinks.push({ start: shifted.start, end: shifted.end, kind: 'auto' });
    pushLockedSpan(markdown, shifted, replacement, undefined, spans);
  }
};

export const collectLockedLinkTitleSpans = (
  markdown: string,
  lockedLinkTitles: ReadonlyMap<string, string> | undefined,
): RedactSpan[] => {
  if (!lockedLinkTitles || lockedLinkTitles.size === 0) return [];
  const spans: RedactSpan[] = [];
  const coveredLinks: RedactSpan[] = [];
  const defs = collectMarkdownDefinitions(markdown);
  const usedIds = new Set(defs.map((d) => d.identifier.toLowerCase()));
  const aliases = new Map<string, string>();
  pushLockedDefinitionSpans(markdown, lockedLinkTitles, aliases, usedIds, spans);
  for (const link of collectMarkdownLinkSpans(markdown)) {
    if (link.kind === 'image') {
      collectLockedLinksInCaption(markdown, link, lockedLinkTitles, coveredLinks, spans);
      continue;
    }
    const match = /^notion-page:([^?#]+)/i.exec(link.url);
    if (!match?.[1]) continue;
    const replacement = lookupLockedReplacement(match[1], lockedLinkTitles);
    if (!replacement) continue;
    coveredLinks.push({ start: link.start, end: link.end, kind: 'auto' });
    const def = link.isReference
      ? defs.find((d) => link.defSpan && d.span.start === link.defSpan.start && d.span.end === link.defSpan.end)
      : undefined;
    const refAlias = def ? allocateRefAlias(def.identifier.toLowerCase(), aliases, usedIds) : undefined;
    pushLockedSpan(markdown, link, replacement, refAlias, spans);
  }
  collectMalformedLockedSpans(markdown, lockedLinkTitles, coveredLinks, spans);
  return spans;
};
