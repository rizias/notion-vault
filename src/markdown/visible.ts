import type { Nodes } from 'mdast';
import { collectMathBlockRanges, collectSecretBlockRanges } from './parser.js';
import type { VisibleProjection } from './types.js';
import {
  emitPhrasingChildren,
  type EmitOut,
  emitRawRange,
  expandMatchedDelims,
  nodeRange,
  shiftEmitOut,
} from './visibleEmit.js';
import { parseMdast, type SourceSpan } from './visibleRules.js';

export { expandMatchedDelims };

const findOverlapOpaque = (range: SourceSpan, opaque: readonly SourceSpan[]): SourceSpan | undefined =>
  opaque.find((o) => o.start < range.end && o.end > range.start);

const emitBlockChildren = (
  markdown: string,
  children: readonly Nodes[],
  range: SourceSpan,
  target: { emit: (child: Nodes, out: EmitOut) => void; out: EmitOut },
): void => {
  let cursor = range.start;
  for (const child of children) {
    const cr = nodeRange(child);
    if (!cr) continue;
    if (cr.start > cursor) emitRawRange(markdown, cursor, cr.start, target.out);
    target.emit(child, target.out);
    cursor = cr.end;
  }
  if (cursor < range.end) emitRawRange(markdown, cursor, range.end, target.out);
};

const emitWithOpaque = (markdown: string, range: SourceSpan, opaque: readonly SourceSpan[], out: EmitOut): void => {
  const hit = findOverlapOpaque(range, opaque);
  if (!hit) return emitRawRange(markdown, range.start, range.end, out);
  const [ovStart, ovEnd] = [Math.max(range.start, hit.start), Math.min(range.end, hit.end)];
  if (ovStart > range.start) emitSubSegment(markdown, { start: range.start, end: ovStart }, opaque, out);
  emitRawRange(markdown, ovStart, ovEnd, out);
  if (ovEnd < range.end) emitSubSegment(markdown, { start: ovEnd, end: range.end }, opaque, out);
};

const emitSubSegment = (markdown: string, range: SourceSpan, opaque: readonly SourceSpan[], out: EmitOut): void => {
  if (findOverlapOpaque(range, opaque)) return emitWithOpaque(markdown, range, opaque, out);
  const sub = markdown.slice(range.start, range.end);
  const local: EmitOut = { chars: [], offsets: [], ends: [], pairs: [] };
  const target = { emit: (c: Nodes, o: EmitOut) => emitBlockNode(sub, c, [], o), out: local };
  emitBlockChildren(sub, parseMdast(sub).children, { start: 0, end: sub.length }, target);
  shiftEmitOut(local, range.start, out);
};

const isRawBlockType = (type: Nodes['type']): boolean => type === 'code' || type === 'html' || type === 'definition';

const emitBlockNode = (markdown: string, node: Nodes, opaque: readonly SourceSpan[], out: EmitOut): void => {
  const range = nodeRange(node);
  if (!range) return;
  if (isRawBlockType(node.type)) return emitRawRange(markdown, range.start, range.end, out);
  if (findOverlapOpaque(range, opaque)) return emitWithOpaque(markdown, range, opaque, out);
  if (node.type === 'paragraph' || node.type === 'heading' || node.type === 'tableCell') {
    return emitPhrasingChildren(markdown, node.children, range, out);
  }
  if ('children' in node && Array.isArray(node.children)) {
    const target = { emit: (c: Nodes, o: EmitOut) => emitBlockNode(markdown, c, opaque, o), out };
    return emitBlockChildren(markdown, node.children, range, target);
  }
  emitRawRange(markdown, range.start, range.end, out);
};

export const projectVisibleMarkdown = (markdown: string): VisibleProjection => {
  const out: EmitOut = { chars: [], offsets: [], ends: [], pairs: [] };
  if (/^[\p{L}\p{N} .,-]+$/u.test(markdown)) {
    emitRawRange(markdown, 0, markdown.length, out);
    out.offsets.push(markdown.length);
    return { text: markdown, offsets: out.offsets, ends: out.ends, pairs: out.pairs };
  }
  const opaque = [...collectSecretBlockRanges(markdown), ...collectMathBlockRanges(markdown)].sort(
    (a, b) => a.start - b.start,
  );
  const range = { start: 0, end: markdown.length };
  const target = { emit: (c: Nodes, o: EmitOut) => emitBlockNode(markdown, c, opaque, o), out };
  emitBlockChildren(markdown, parseMdast(markdown).children, range, target);
  out.offsets.push(markdown.length);
  return { text: out.chars.join(''), offsets: out.offsets, ends: out.ends, pairs: out.pairs };
};
