import MarkdownIt from 'markdown-it';
import type { Definition, Image, ImageReference, Link, LinkReference, Nodes, Parent, Root } from 'mdast';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';

export type SourceSpan = { start: number; end: number };
export type NormalizedSource = { text: string; rawStarts: number[]; rawEnds: number[] };

export interface MarkdownLinkSpan {
  kind: 'link' | 'image';
  url: string;
  title: string | null;
  start: number;
  end: number;
  labelStart: number;
  labelEnd: number;
  destSpan?: SourceSpan;
  titleSpan?: SourceSpan;
  defSpan?: SourceSpan;
  defTitleSpan?: SourceSpan;
  isReference: boolean;
}

const UNSAFE_URL_RE = /^\s*(?:javascript|vbscript|data):/i;

export const isUnsafeUrl = (url: string): boolean => UNSAFE_URL_RE.test(url);

export const parseMdast = (markdown: string): Root =>
  fromMarkdown(markdown, {
    extensions: [gfm({ singleTilde: false })],
    mdastExtensions: [gfmFromMarkdown()],
  });

export const normalizeWithSourceMap = (raw: string): NormalizedSource => {
  const chars: string[] = [];
  const rawStarts: number[] = [];
  const rawEnds: number[] = [];
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i] ?? '';
    const isCr = ch === '\r';
    const len = isCr && raw[i + 1] === '\n' ? 2 : 1;
    chars.push(isCr ? '\n' : ch === '\0' ? '\uFFFD' : ch);
    rawStarts.push(i);
    rawEnds.push(i + len);
    i += len;
  }
  rawStarts.push(raw.length);
  rawEnds.push(raw.length);
  return { text: chars.join(''), rawStarts, rawEnds };
};

export const mapRawSpan = (norm: NormalizedSource, start: number, end: number): SourceSpan => {
  const fallback = norm.rawStarts[norm.rawStarts.length - 1] ?? 0;
  const rawStart = norm.rawStarts[start] ?? fallback;
  return { start: rawStart, end: end > start ? (norm.rawEnds[end - 1] ?? fallback) : rawStart };
};

const hasChildren = (node: Nodes): node is Extract<Nodes, Parent> => 'children' in node && Array.isArray(node.children);

const nodeOffsets = (node: Nodes): SourceSpan | null => {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  return typeof start === 'number' && typeof end === 'number' ? { start, end } : null;
};

const helperMd = new MarkdownIt('commonmark', { html: false });

const skipLineSpaces = (text: string, pos: number, max: number): number => {
  let cursor = pos;
  while (cursor < max) {
    const code = text.charCodeAt(cursor);
    if (!helperMd.utils.isSpace(code) && code !== 0x0a && code !== 0x0d) break;
    cursor += 1;
  }
  return cursor;
};

const advancePastLinkLabel = (markdown: string, start: number, end: number): number => {
  const cursor = markdown[start] === '!' ? start + 1 : start;
  if (markdown[cursor] !== '[') return cursor;
  const st = new helperMd.inline.State(markdown, helperMd, {}, []);
  st.posMax = end;
  const closeLabel = helperMd.helpers.parseLinkLabel(st, cursor);
  if (closeLabel < 0) return -1;
  const delim = markdown[closeLabel + 1];
  return delim === '(' || delim === ':' ? skipLineSpaces(markdown, closeLabel + 2, end) : -1;
};

const findLinkDestinationSpan = (markdown: string, range: SourceSpan): SourceSpan | undefined => {
  const destStart = advancePastLinkLabel(markdown, range.start, range.end);
  if (destStart < 0) return undefined;
  const dest = helperMd.helpers.parseLinkDestination(markdown, destStart, range.end);
  return dest.ok ? { start: destStart, end: dest.pos } : undefined;
};

const findTitleSpan = (markdown: string, range: SourceSpan, title: string | null): SourceSpan | undefined => {
  if (!title) return undefined;
  const destStart = advancePastLinkLabel(markdown, range.start, range.end);
  if (destStart < 0) return undefined;
  const dest = helperMd.helpers.parseLinkDestination(markdown, destStart, range.end);
  if (!dest.ok) return undefined;
  const titleStart = skipLineSpaces(markdown, dest.pos, range.end);
  if (titleStart <= dest.pos) return undefined;
  const parsedTitle = helperMd.helpers.parseLinkTitle(markdown, titleStart, range.end);
  return parsedTitle.ok ? { start: dest.pos, end: parsedTitle.pos } : undefined;
};

const findLabelEndWithMd = (markdown: string, openIdx: number, rangeEnd: number): number => {
  const st = new helperMd.inline.State(markdown, helperMd, {}, []);
  st.posMax = rangeEnd;
  return helperMd.helpers.parseLinkLabel(st, openIdx);
};

export const findLinkLabelBounds = (markdown: string, range: SourceSpan): SourceSpan => {
  if (markdown[range.start] !== '[') return range;
  const labelStart = range.start + 1;
  const closeIdx = findLabelEndWithMd(markdown, range.start, range.end);
  const fallback = range.end > range.start ? range.end - 1 : labelStart;
  return { start: labelStart, end: closeIdx !== -1 && closeIdx < range.end ? closeIdx : fallback };
};

export const findImageLabelBounds = (markdown: string, range: SourceSpan): SourceSpan => {
  const labelStart = range.start + 2;
  const closeIdx = findLabelEndWithMd(markdown, range.start + 1, range.end);
  const fallback = range.end > range.start ? range.end - 1 : labelStart;
  return { start: labelStart, end: closeIdx >= labelStart && closeIdx < range.end ? closeIdx : fallback };
};

const collectDefinitions = (root: Root): Map<string, Definition> => {
  const defs = new Map<string, Definition>();
  const visit = (node: Nodes): void => {
    if (node.type === 'definition') {
      const key = node.identifier.toLowerCase();
      if (!defs.has(key)) defs.set(key, node);
    }
    if (hasChildren(node)) node.children.forEach(visit);
  };
  visit(root);
  return defs;
};

export interface MarkdownDefinitionSpan {
  identifier: string;
  url: string;
  title: string | null;
  span: SourceSpan;
  labelSpan: SourceSpan;
  destSpan?: SourceSpan;
  titleSpan?: SourceSpan;
}

export const collectMarkdownDefinitions = (markdown: string): MarkdownDefinitionSpan[] => {
  const root = parseMdast(markdown);
  const defs: MarkdownDefinitionSpan[] = [];
  const visit = (node: Nodes): void => {
    if (node.type === 'definition') {
      const range = nodeOffsets(node);
      if (range && markdown[range.start] === '[') {
        const closeIdx = findLabelEndWithMd(markdown, range.start, range.end);
        const labelEnd = closeIdx !== -1 && closeIdx < range.end ? closeIdx : range.start + 1;
        defs.push({
          identifier: node.identifier.toLowerCase(),
          url: node.url,
          title: node.title ?? null,
          span: range,
          labelSpan: { start: range.start + 1, end: labelEnd },
          destSpan: findLinkDestinationSpan(markdown, range),
          titleSpan: findTitleSpan(markdown, range, node.title ?? null),
        });
      }
    }
    if (hasChildren(node)) node.children.forEach(visit);
  };
  visit(root);
  return defs;
};

const toInlineLinkSpan = (markdown: string, node: Link | Image, range: SourceSpan): MarkdownLinkSpan => {
  const label = node.type === 'link' ? findLinkLabelBounds(markdown, range) : findImageLabelBounds(markdown, range);
  return {
    kind: node.type,
    url: node.url,
    title: node.title ?? null,
    start: range.start,
    end: range.end,
    labelStart: label.start,
    labelEnd: label.end,
    destSpan: findLinkDestinationSpan(markdown, range),
    titleSpan: findTitleSpan(markdown, range, node.title ?? null),
    isReference: false,
  };
};

const toRefLinkSpan = (
  markdown: string,
  node: LinkReference | ImageReference,
  range: SourceSpan,
  defs: ReadonlyMap<string, Definition>,
): MarkdownLinkSpan | null => {
  const def = defs.get(node.identifier.toLowerCase());
  if (!def) return null;
  const defSpan = nodeOffsets(def) ?? undefined;
  const label =
    node.type === 'linkReference' ? findLinkLabelBounds(markdown, range) : findImageLabelBounds(markdown, range);
  return {
    kind: node.type === 'linkReference' ? 'link' : 'image',
    url: def.url,
    title: def.title ?? null,
    start: range.start,
    end: range.end,
    labelStart: label.start,
    labelEnd: label.end,
    defSpan,
    defTitleSpan: defSpan ? findTitleSpan(markdown, defSpan, def.title ?? null) : undefined,
    isReference: true,
  };
};

const resolveLinkNode = (
  markdown: string,
  node: Nodes,
  defs: ReadonlyMap<string, Definition>,
): MarkdownLinkSpan | null => {
  const range = nodeOffsets(node);
  if (!range) return null;
  if (node.type === 'link' || node.type === 'image') return toInlineLinkSpan(markdown, node, range);
  if (node.type === 'linkReference' || node.type === 'imageReference')
    return toRefLinkSpan(markdown, node, range, defs);
  return null;
};

export const collectMarkdownLinkSpans = (markdown: string): MarkdownLinkSpan[] => {
  const root = parseMdast(markdown);
  const defs = collectDefinitions(root);
  const spans: MarkdownLinkSpan[] = [];
  const visit = (node: Nodes): void => {
    const hit = resolveLinkNode(markdown, node, defs);
    if (hit) spans.push(hit);
    if (hasChildren(node)) node.children.forEach(visit);
  };
  visit(root);
  return spans;
};
