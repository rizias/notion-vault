import type { PhrasingContent } from 'mdast';
import { findClosingDoubleBrace } from './inlinePlugins.js';
import { NOTION_COLOR_SET } from './inlineRules.js';
import type { SourceSpan } from './visibleRules.js';

export type NotionHit = { kind: 'opaque' | 'wrap'; openEnd: number; closeStart: number; end: number };

export const hasInlineNotionSyntax = (slice: string): boolean =>
  slice.includes('{{color:') || slice.includes('{{secret:') || slice.includes('++') || slice.includes('$');

const hasUnclosedNotion = (slice: string): boolean => {
  const colorIdx = slice.indexOf('{{color:');
  if (colorIdx !== -1 && findClosingDoubleBrace(slice, colorIdx + 8, slice.length) === -1) return true;
  const secIdx = slice.indexOf('{{secret:');
  return secIdx !== -1 && findClosingDoubleBrace(slice, secIdx + 9, slice.length) === -1;
};

export const hasDirectNotionText = (children: readonly PhrasingContent[]): boolean =>
  children.some((c) => {
    if (c.type === 'text') return hasInlineNotionSyntax(c.value);
    if (c.type === 'emphasis' || c.type === 'strong' || c.type === 'delete') {
      return c.children.some((gc) => gc.type === 'text' && hasUnclosedNotion(gc.value));
    }
    return false;
  });

const matchColorWrapper = (markdown: string, pos: number, maxEnd: number): NotionHit | null => {
  if (!markdown.startsWith('{{color:', pos)) return null;
  const close = findClosingDoubleBrace(markdown, pos + 8, maxEnd);
  if (close === -1 || close + 2 > maxEnd || markdown.slice(pos, close).includes('\n\n')) return null;
  const pipe = markdown.indexOf('|', pos + 8);
  if (pipe === -1 || pipe >= close || !NOTION_COLOR_SET.has(markdown.slice(pos + 8, pipe).trim())) return null;
  return { kind: 'wrap', openEnd: pipe + 1, closeStart: close, end: close + 2 };
};

const matchInlineMath = (markdown: string, pos: number, maxEnd: number): NotionHit | null => {
  if (markdown[pos] !== '$' || markdown[pos + 1] === '$') return null;
  const close = markdown.indexOf('$', pos + 1);
  if (close <= pos + 1 || close >= maxEnd) return null;
  const inner = markdown.slice(pos + 1, close);
  return inner.includes('\n') || /^\s|\s$/.test(inner)
    ? null
    : { kind: 'opaque', openEnd: pos, closeStart: close + 1, end: close + 1 };
};

export const matchInlineNotionSpan = (markdown: string, pos: number, maxEnd: number): NotionHit | null => {
  if (markdown.startsWith('{{secret:', pos)) {
    const close = findClosingDoubleBrace(markdown, pos + 9, maxEnd);
    const end = close === -1 || close + 2 > maxEnd ? maxEnd : close + 2;
    return { kind: 'opaque', openEnd: pos, closeStart: end, end };
  }
  const color = matchColorWrapper(markdown, pos, maxEnd);
  if (color) return color;
  if (markdown.startsWith('++', pos)) {
    const close = markdown.indexOf('++', pos + 2);
    if (close > pos + 2 && close + 2 <= maxEnd) {
      return { kind: 'wrap', openEnd: pos + 2, closeStart: close, end: close + 2 };
    }
  }
  return matchInlineMath(markdown, pos, maxEnd);
};

const pushNodeRange = (node: PhrasingContent, out: SourceSpan[]): void => {
  const [start, end] = [node.position?.start.offset, node.position?.end.offset];
  if (typeof start === 'number' && typeof end === 'number') out.push({ start, end });
};

export const collectInlineCodeSpans = (children: readonly PhrasingContent[], out: SourceSpan[]): SourceSpan[] => {
  for (const child of children) {
    if (child.type === 'inlineCode') pushNodeRange(child, out);
    else if ('children' in child && Array.isArray(child.children)) collectInlineCodeSpans(child.children, out);
  }
  return out;
};
