import MarkdownIt, { type MarkdownIt as MarkdownItInstance, type Token } from 'markdown-it';
import type { Nodes } from 'mdast';
import { collectCodeLineRanges } from './codeRanges.js';
import { findClosingDoubleBrace, registerPunctEmphasisRule, registerTaskListRule } from './inlinePlugins.js';
import { plainTextFromTokens, registerRichBlockRules, registerRichInlineRules } from './rules.js';
import {
  collectMarkdownDefinitions,
  collectMarkdownLinkSpans,
  mapRawSpan,
  normalizeWithSourceMap,
  parseMdast,
} from './visibleRules.js';
import { getRenderEnv } from './widgets.js';

export { collectCodeLineRanges };

const slugify = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .trim()
    .replace(/\s+/g, '-') || 'section';

export const registerHeadingIdRule = (md: MarkdownItInstance): void => {
  md.core.ruler.after('inline', 'nv_heading_ids', (state) => {
    if (!state.tokens.some((t) => t.type === 'heading_open')) return;
    const env = getRenderEnv(state.env);
    for (let i = 0; i < state.tokens.length; i += 1) {
      const token = state.tokens[i];
      if (token?.type !== 'heading_open') continue;
      const text = plainTextFromTokens(state.tokens[i + 1]?.children ?? null, md);
      const base = slugify(text);
      let anchor = base;
      let suffix = 2;
      while (env.usedAnchors.has(anchor)) {
        anchor = `${base}-${suffix}`;
        suffix += 1;
      }
      env.usedAnchors.add(anchor);
      token.attrSet('id', anchor);
      env.toc.push({ level: Number(token.tag.slice(1)), text, anchor });
    }
  });
};

export const createMarkdownParser = (): MarkdownItInstance => {
  const md = new MarkdownIt({ html: false, linkify: true, typographer: false });
  registerRichBlockRules(md);
  registerRichInlineRules(md);
  registerPunctEmphasisRule(md);
  registerTaskListRule(md);
  return md;
};

const sharedParser = createMarkdownParser();

const collectAstCodeSpans = (node: Nodes, spans: { start: number; end: number }[], includeInline: boolean): void => {
  if (node.type === 'code' || (includeInline && node.type === 'inlineCode')) {
    const [start, end] = [node.position?.start.offset, node.position?.end.offset];
    if (typeof start === 'number' && typeof end === 'number') spans.push({ start, end });
    return;
  }
  if ('children' in node && Array.isArray(node.children)) {
    for (const child of node.children) collectAstCodeSpans(child, spans, includeInline);
  }
};

export const rewriteMarkdownOutsideCode = (
  markdown: string,
  transformInline: (chunk: string) => string,
  opts?: { blockOnly?: boolean },
): string => {
  const norm = normalizeWithSourceMap(markdown);
  const rawSpans: { start: number; end: number }[] = [];
  collectAstCodeSpans(parseMdast(norm.text), rawSpans, !opts?.blockOnly);
  const spans = rawSpans.map((r) => mapRawSpan(norm, r.start, r.end)).sort((a, b) => a.start - b.start);
  if (spans.length === 0) return transformInline(markdown);
  const parts: string[] = [];
  let cursor = 0;
  for (const span of spans) {
    if (span.start < cursor) continue;
    if (span.start > cursor) parts.push(transformInline(markdown.slice(cursor, span.start)));
    parts.push(markdown.slice(span.start, span.end));
    cursor = span.end;
  }
  if (cursor < markdown.length) parts.push(transformInline(markdown.slice(cursor)));
  return parts.join('');
};

const collectInlineDbMarkers = (children: readonly Token[], ids: Set<string>): void => {
  const matches = children
    .filter((child) => child.type === 'text')
    .flatMap((child) => [...child.content.matchAll(/(?:^|\s):::database\s+([a-z0-9_-]+)(?=\s|$)/gi)]);
  for (const match of matches) {
    if (match[1]) ids.add(match[1]);
  }
};

export const extractDatabaseMarkerIds = (markdown: string): string[] => {
  const ids = new Set<string>();
  for (const tok of sharedParser.parse(markdown, {})) {
    if (tok.type === 'nv_database' && tok.content) ids.add(tok.content);
    if (tok.type === 'inline' && tok.children) collectInlineDbMarkers(tok.children, ids);
  }
  return [...ids];
};

const entityOnlyParser = new MarkdownIt('zero', { html: false });
entityOnlyParser.inline.ruler.enableOnly(['escape', 'entity']);

export const findInlineSecretEnd = (text: string, start: number): number => {
  const close = findClosingDoubleBrace(text, start + 9);
  return close === -1 ? text.length : close + 2;
};

const buildLineStartsEnds = (text: string): { starts: number[]; ends: number[] } => {
  const starts = [0];
  const ends: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\n') {
      ends.push(i);
      starts.push(i + 1);
    }
  }
  return { starts, ends: [...ends, text.length] };
};

const SECRET_OPEN_RE = /^(?:[ \t]*>[ \t]?|[ \t]*(?:[-*+]|\d{1,9}[.)])(?:[ \t]+|$))*[ \t]*:::secret(?:(?=\s|$)|:::)/;

const findUnclosedSecretStart = (
  normText: string,
  lineInfo: { starts: readonly number[]; ends: readonly number[] },
  covered: readonly { start: number; end: number }[],
  codeLines: readonly { start: number; end: number }[],
): number => {
  for (let line = 0; line < lineInfo.ends.length; line += 1) {
    if (codeLines.some((r) => line >= r.start && line < r.end)) continue;
    const start = lineInfo.starts[line] ?? normText.length;
    const end = lineInfo.ends[line] ?? normText.length;
    if (covered.some((r) => start >= r.start && start < r.end)) continue;
    if (SECRET_OPEN_RE.test(normText.slice(start, end))) return start;
  }
  return -1;
};

export const collectSecretBlockRanges = (markdown: string): { start: number; end: number }[] => {
  if (!markdown.includes(':::secret')) return [];
  const norm = normalizeWithSourceMap(markdown);
  const tokens = sharedParser.parse(norm.text, {});
  const lineInfo = buildLineStartsEnds(norm.text);
  const normRanges: { start: number; end: number }[] = [];
  for (const tok of tokens) {
    if (tok.type !== 'nv_secret_block' || !tok.map) continue;
    const start = lineInfo.starts[tok.map[0]] ?? norm.text.length;
    const end = lineInfo.ends[tok.map[1] - 1] ?? norm.text.length;
    if (end > start) normRanges.push({ start, end });
  }
  const codeLines = collectCodeLineRanges(norm.text);
  const unclosedStart = findUnclosedSecretStart(norm.text, lineInfo, normRanges, codeLines);
  if (unclosedStart !== -1 && unclosedStart < norm.text.length) {
    normRanges.push({ start: unclosedStart, end: norm.text.length });
  }
  return normRanges.map((r) => mapRawSpan(norm, r.start, r.end));
};

export const replaceDatabaseMarkers = (markdown: string, replacer: (dbId: string) => string): string => {
  const norm = normalizeWithSourceMap(markdown);
  const tokens = sharedParser.parse(norm.text, {});
  const lineInfo = buildLineStartsEnds(norm.text);
  const spans: { start: number; end: number; dbId: string }[] = [];
  for (const tok of tokens) {
    if (tok.type !== 'nv_database' || !tok.map || !tok.content) continue;
    const start = lineInfo.starts[tok.map[0]] ?? norm.text.length;
    const end = lineInfo.ends[tok.map[1] - 1] ?? norm.text.length;
    const raw = mapRawSpan(norm, start, end);
    if (raw.end > raw.start) spans.push({ ...raw, dbId: tok.content });
  }
  if (spans.length === 0) return markdown;
  const parts: string[] = [];
  let cursor = 0;
  for (const span of spans) {
    parts.push(markdown.slice(cursor, span.start), replacer(span.dbId));
    cursor = span.end;
  }
  parts.push(markdown.slice(cursor));
  return parts.join('');
};

export const collectMathBlockRanges = (markdown: string): { start: number; end: number }[] => {
  const norm = normalizeWithSourceMap(markdown);
  const tokens = sharedParser.parse(norm.text, {});
  const lineInfo = buildLineStartsEnds(norm.text);
  const normRanges: { start: number; end: number }[] = [];
  for (const tok of tokens) {
    if (tok.type !== 'nv_math_block' || !tok.map) continue;
    const start = lineInfo.starts[tok.map[0]] ?? norm.text.length;
    const end = lineInfo.ends[tok.map[1] - 1] ?? norm.text.length;
    if (end > start) normRanges.push({ start, end });
  }
  return normRanges.map((r) => mapRawSpan(norm, r.start, r.end));
};

export const decodeMarkdownDestination = (raw: string): string => {
  if (!raw.includes('&') && !raw.includes('\\')) return raw;
  const tokens = entityOnlyParser.parseInline(raw, {});
  const inline = tokens[0];
  return inline?.children ? inline.children.map((tok) => tok.content).join('') : raw;
};

const safeDecodePct = (raw: string): string => {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
};

export const extractNotionPageLinkIds = (markdown: string): string[] => {
  const ids = new Set<string>();
  const addUrl = (url: string) => {
    const match = /^notion-page:([^?#]+)/i.exec(url);
    if (match?.[1]) ids.add(safeDecodePct(match[1]));
  };
  for (const link of collectMarkdownLinkSpans(markdown)) addUrl(link.url);
  for (const def of collectMarkdownDefinitions(markdown)) addUrl(def.url);
  return [...ids];
};
