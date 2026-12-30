import type { Nodes, PhrasingContent } from 'mdast';
import { decodeMarkdownDestination } from './parser.js';
import type { DelimPair } from './types.js';
import {
  collectInlineCodeSpans,
  hasDirectNotionText,
  hasInlineNotionSyntax,
  matchInlineNotionSpan,
} from './visibleNotion.js';
import { findImageLabelBounds, findLinkLabelBounds, isUnsafeUrl, parseMdast, type SourceSpan } from './visibleRules.js';

export type EmitOut = { chars: string[]; offsets: number[]; ends: number[]; pairs: DelimPair[] };

export const nodeRange = (node: Nodes): SourceSpan | null => {
  const [start, end] = [node.position?.start.offset, node.position?.end.offset];
  return typeof start === 'number' && typeof end === 'number' ? { start, end } : null;
};

const pushChar = (ch: string, start: number, end: number, out: EmitOut): void => {
  out.chars.push(ch);
  out.offsets.push(start);
  out.ends.push(end);
};

export const emitRawRange = (markdown: string, start: number, end: number, out: EmitOut): void => {
  for (let k = start; k < end; k += 1) pushChar(markdown[k] ?? '', k, k + 1, out);
};

export const shiftEmitOut = (src: EmitOut, offset: number, target: EmitOut): void => {
  for (let k = 0; k < src.chars.length; k += 1) {
    pushChar(src.chars[k] ?? '', (src.offsets[k] ?? 0) + offset, (src.ends[k] ?? 0) + offset, target);
  }
  for (const p of src.pairs) {
    target.pairs.push({
      openStart: p.openStart + offset,
      openEnd: p.openEnd + offset,
      closeStart: p.closeStart + offset,
      closeEnd: p.closeEnd + offset,
    });
  }
};

const normalizeRawCr = (raw: string): string => raw.replace(/\r\n?/g, '\n');

const safeDecodeUri = (value: string): string => {
  try {
    return decodeURI(value);
  } catch {
    return value;
  }
};

const emitMultilineNormalized = (markdown: string, range: SourceSpan, value: string, out: EmitOut): boolean => {
  const raw = markdown.slice(range.start, range.end);
  if (!raw.includes('\n') || !value.includes('\n')) return false;
  const rawLines = raw.split('\n');
  const valLines = value.split('\n');
  if (rawLines.length !== valLines.length) return false;
  let pos = range.start;
  for (let i = 0; i < rawLines.length; i += 1) {
    const rawLine = (rawLines[i] ?? '').replace(/\r$/, '');
    const valLine = valLines[i] ?? '';
    const col = rawLine.indexOf(valLine);
    if (col === -1) return false;
    emitRawRange(markdown, pos + col, pos + col + valLine.length, out);
    pos += (rawLines[i] ?? '').length + 1;
    if (i + 1 < rawLines.length) pushChar('\n', pos - 1, pos, out);
  }
  return true;
};

const emitCrNormalized = (markdown: string, range: SourceSpan, out: EmitOut): void => {
  let pos = range.start;
  while (pos < range.end) {
    const len = markdown[pos] === '\r' && markdown[pos + 1] === '\n' ? 2 : 1;
    pushChar(markdown[pos] === '\r' ? '\n' : (markdown[pos] ?? ''), pos, pos + len, out);
    pos += len;
  }
};

const matchEntityToken = (
  rest: string,
  value: string,
  valIdx: number,
): { rawLen: number; valLen: number; text: string } | null => {
  if (!rest.startsWith('&')) return null;
  const semi = rest.indexOf(';', 1);
  if (semi === -1 || semi > 34) return null;
  const token = rest.slice(0, semi + 1);
  if (token.indexOf('&', 1) !== -1 || token.includes('\\') || /\s/.test(token)) return null;
  const decoded = decodeMarkdownDestination(token);
  if (decoded === token || !value.startsWith(decoded, valIdx)) return null;
  return { rawLen: token.length, valLen: decoded.length, text: decoded };
};

const matchRawToken = (
  raw: string,
  rawIdx: number,
  value: string,
  valIdx: number,
): { rawLen: number; valLen: number; text: string } | null => {
  const rest = raw.slice(rawIdx);
  const cp = value.codePointAt(valIdx);
  if (cp === undefined) return null;
  const ch = String.fromCodePoint(cp);
  if (ch === '\n' && rest.startsWith('\r\n')) return { rawLen: 2, valLen: 1, text: '\n' };
  if (ch === '\n' && rest.startsWith('\r')) return { rawLen: 1, valLen: 1, text: '\n' };
  const ent = matchEntityToken(rest, value, valIdx);
  if (ent) return ent;
  if (rest.startsWith('\\') && rest.length >= 2) {
    const token = rest.slice(0, 2);
    const decoded = decodeMarkdownDestination(token);
    if (decoded !== token && value.startsWith(decoded, valIdx)) {
      return { rawLen: 2, valLen: decoded.length, text: decoded };
    }
  }
  return rest.startsWith(ch) ? { rawLen: ch.length, valLen: ch.length, text: ch } : null;
};

const emitAlignedNormalized = (markdown: string, range: SourceSpan, value: string, out: EmitOut): boolean => {
  const raw = markdown.slice(range.start, range.end);
  const snap: EmitOut = { chars: [], offsets: [], ends: [], pairs: [] };
  let rawIdx = 0;
  let valIdx = 0;
  while (valIdx < value.length && rawIdx < raw.length) {
    const hit = matchRawToken(raw, rawIdx, value, valIdx);
    if (!hit) return false;
    for (let k = 0; k < hit.text.length; k += 1) {
      pushChar(hit.text[k] ?? '', range.start + rawIdx, range.start + rawIdx + hit.rawLen, snap);
    }
    rawIdx += hit.rawLen;
    valIdx += hit.valLen;
  }
  if (valIdx !== value.length || rawIdx !== raw.length) return false;
  shiftEmitOut(snap, 0, out);
  return true;
};

const emitNormalizedText = (markdown: string, range: SourceSpan, value: string, out: EmitOut): void => {
  const raw = markdown.slice(range.start, range.end);
  if (raw === value) return emitRawRange(markdown, range.start, range.end, out);
  if (normalizeRawCr(raw) === value) return emitCrNormalized(markdown, range, out);
  const snap: EmitOut = { chars: [], offsets: [], ends: [], pairs: [] };
  if (emitMultilineNormalized(markdown, range, value, snap)) return shiftEmitOut(snap, 0, out);
  if (emitAlignedNormalized(markdown, range, value, out)) return;
  for (let k = 0; k < value.length; k += 1) pushChar(value[k] ?? '', range.start, range.end, out);
};

const emitInlineCode = (markdown: string, range: SourceSpan, value: string, out: EmitOut): void => {
  let tickLen = 0;
  while (range.start + tickLen < range.end && markdown[range.start + tickLen] === '`') tickLen += 1;
  const rawInner = normalizeRawCr(markdown.slice(range.start + tickLen, range.end - tickLen));
  const pad = rawInner.length - value.length === 2 ? 1 : 0;
  const [innerStart, innerEnd] = [range.start + tickLen + pad, range.end - tickLen - pad];
  out.pairs.push({ openStart: range.start, openEnd: innerStart, closeStart: innerEnd, closeEnd: range.end });
  emitNormalizedText(markdown, { start: innerStart, end: innerEnd }, value, out);
};

const emitDelimNode = (
  ctx: { md: string; out: EmitOut },
  range: SourceSpan,
  children: readonly PhrasingContent[],
  width: number,
): void => {
  const [openEnd, closeStart] = [range.start + width, range.end - width];
  emitPhrasingChildren(ctx.md, children, { start: openEnd, end: closeStart }, ctx.out);
  ctx.out.pairs.push({ openStart: range.start, openEnd, closeStart, closeEnd: range.end });
};

const emitLinkNode = (
  markdown: string,
  range: SourceSpan,
  node: Extract<PhrasingContent, { type: 'link' | 'linkReference' }>,
  out: EmitOut,
): void => {
  if (node.type === 'link' && isUnsafeUrl(node.url)) return emitRawRange(markdown, range.start, range.end, out);
  const raw = markdown.slice(range.start, range.end);
  if (node.type === 'link' && !raw.startsWith('[')) {
    return emitNormalizedText(markdown, range, safeDecodeUri(raw.startsWith('<') ? raw.slice(1, -1) : raw), out);
  }
  const labelEnd = findLinkLabelBounds(markdown, range).end;
  emitPhrasingChildren(markdown, node.children, { start: range.start + 1, end: labelEnd }, out);
  out.pairs.push({ openStart: range.start, openEnd: range.start + 1, closeStart: labelEnd, closeEnd: range.end });
};

const emitImageNode = (markdown: string, range: SourceSpan, out: EmitOut): void => {
  const label = findImageLabelBounds(markdown, range);
  if (label.end > label.start) projectInlineFragment(markdown, label, out);
};

const emitFormattedPhrasing = (md: string, range: SourceSpan, node: PhrasingContent, out: EmitOut): boolean => {
  if (node.type === 'emphasis') return (emitDelimNode({ md, out }, range, node.children, 1), true);
  if (node.type === 'strong') return (emitDelimNode({ md, out }, range, node.children, 2), true);
  if (node.type === 'delete') {
    return (emitDelimNode({ md, out }, range, node.children, md.startsWith('~~', range.start) ? 2 : 1), true);
  }
  return false;
};

const emitPhrasingNode = (markdown: string, node: PhrasingContent, out: EmitOut): void => {
  const range = nodeRange(node);
  if (!range) return;
  if (emitFormattedPhrasing(markdown, range, node, out)) return;
  if (node.type === 'text') return emitNormalizedText(markdown, range, node.value, out);
  if (node.type === 'inlineCode') return emitInlineCode(markdown, range, node.value, out);
  if (node.type === 'break') return pushChar('\n', range.start, range.end, out);
  if (node.type === 'link' || node.type === 'linkReference') return emitLinkNode(markdown, range, node, out);
  if (node.type === 'image' || node.type === 'imageReference') return emitImageNode(markdown, range, out);
  emitRawRange(markdown, range.start, range.end, out);
};

const flushPlainGap = (markdown: string, start: number, end: number, out: EmitOut): void => {
  if (end > start) projectInlinePlain(markdown, { start, end }, out);
};

const emitWithNotionWrappers = (
  markdown: string,
  range: SourceSpan,
  out: EmitOut,
  codeSpans: readonly SourceSpan[] = [],
): void => {
  let pos = range.start;
  let plainStart = pos;
  while (pos < range.end) {
    const code = codeSpans.find((s) => s.start === pos && s.end <= range.end);
    if (code) {
      flushPlainGap(markdown, plainStart, code.start, out);
      projectInlinePlain(markdown, code, out);
      pos = code.end;
      plainStart = pos;
      continue;
    }
    const hit = matchInlineNotionSpan(markdown, pos, range.end);
    if (!hit) {
      pos += 1;
      continue;
    }
    flushPlainGap(markdown, plainStart, pos, out);
    if (hit.kind === 'opaque') {
      emitRawRange(markdown, pos, hit.end, out);
    } else {
      emitWithNotionWrappers(markdown, { start: hit.openEnd, end: hit.closeStart }, out, codeSpans);
      if (hit.closeStart > hit.openEnd) {
        out.pairs.push({ openStart: pos, openEnd: hit.openEnd, closeStart: hit.closeStart, closeEnd: hit.end });
      }
    }
    pos = hit.end;
    plainStart = pos;
  }
  flushPlainGap(markdown, plainStart, range.end, out);
};

const projectInlinePlain = (markdown: string, range: SourceSpan, out: EmitOut): void => {
  const sub = markdown.slice(range.start, range.end);
  const para = sub.length > 0 ? parseMdast(sub).children[0] : undefined;
  if (para?.type !== 'paragraph') return emitRawRange(markdown, range.start, range.end, out);
  const local: EmitOut = { chars: [], offsets: [], ends: [], pairs: [] };
  emitPhrasingPlain(sub, para.children, { start: 0, end: sub.length }, local);
  shiftEmitOut(local, range.start, out);
};

const emitPhrasingPlain = (md: string, children: readonly PhrasingContent[], range: SourceSpan, out: EmitOut): void => {
  let [cursor, afterBreak] = [range.start, false];
  for (const child of children) {
    const cr = nodeRange(child);
    if (!cr) continue;
    const gapStart = afterBreak ? cursor + (/^[ \t]*/.exec(md.slice(cursor, cr.start))?.[0].length ?? 0) : cursor;
    if (cr.start > gapStart) emitRawRange(md, gapStart, cr.start, out);
    emitPhrasingNode(md, child, out);
    [cursor, afterBreak] = [cr.end, child.type === 'break'];
  }
  if (cursor < range.end) emitRawRange(md, cursor, range.end, out);
};

export const projectInlineFragment = (markdown: string, range: SourceSpan, out: EmitOut): void => {
  const sub = markdown.slice(range.start, range.end);
  if (!hasInlineNotionSyntax(sub)) return projectInlinePlain(markdown, range, out);
  const para = parseMdast(sub).children[0];
  const codeSpans =
    para?.type === 'paragraph'
      ? collectInlineCodeSpans(para.children, []).map((s) => ({
          start: range.start + s.start,
          end: range.start + s.end,
        }))
      : [];
  emitWithNotionWrappers(markdown, range, out, codeSpans);
};

export const emitPhrasingChildren = (
  markdown: string,
  children: readonly PhrasingContent[],
  range: SourceSpan,
  out: EmitOut,
): void =>
  hasDirectNotionText(children)
    ? emitWithNotionWrappers(markdown, range, out, collectInlineCodeSpans(children, []))
    : emitPhrasingPlain(markdown, children, range, out);

const stepExpand = (bounds: { start: number; end: number }, p: DelimPair): boolean => {
  if (p.openEnd === bounds.start && p.closeStart === bounds.end) {
    [bounds.start, bounds.end] = [p.openStart, p.closeEnd];
    return true;
  }
  if (p.openStart >= bounds.start && p.openEnd < bounds.end && p.closeStart === bounds.end) {
    bounds.end = p.closeEnd;
    return true;
  }
  if (p.openEnd === bounds.start && p.closeStart > bounds.start && p.closeEnd <= bounds.end) {
    bounds.start = p.openStart;
    return true;
  }
  return false;
};

export const expandMatchedDelims = (rawStart: number, rawEnd: number, pairs: readonly DelimPair[]) => {
  const bounds = { start: rawStart, end: rawEnd };
  while (pairs.some((p) => stepExpand(bounds, p))) void 0;
  return bounds;
};
