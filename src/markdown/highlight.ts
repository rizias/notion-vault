import { defaultTreeAdapter, type DefaultTreeAdapterTypes, html, parseFragment, serialize } from 'parse5';
import type { SecretPhraseInput } from './types.js';

type ChildNode = DefaultTreeAdapterTypes.ChildNode;
type Element = DefaultTreeAdapterTypes.Element;
type ParentNode = DefaultTreeAdapterTypes.ParentNode;
type TextNode = DefaultTreeAdapterTypes.TextNode;

const SKIP_TAGS = new Set(['script', 'style', 'mark', 'math', 'svg', 'annotation']);
const BLOCK_TAGS = new Set([
  'p',
  'li',
  'td',
  'th',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'blockquote',
  'pre',
  'summary',
  'figcaption',
]);
const SKIP_CLASS_RE = /\b(?:nv-secret-|katex\b)/;

interface TextRange {
  start: number;
  end: number;
  phrases: SecretPhraseInput[];
}

const comparePhrases = (a: SecretPhraseInput, b: SecretPhraseInput): number => {
  const aPage = a.pageId !== null ? 0 : 1;
  const bPage = b.pageId !== null ? 0 : 1;
  if (aPage !== bPage) return aPage - bPage;
  if (b.phrase.length !== a.phrase.length) return b.phrase.length - a.phrase.length;
  return a.id.localeCompare(b.id);
};

const collectPhraseHits = (
  combined: string,
  phrase: SecretPhraseInput,
  events: { starts: Map<number, SecretPhraseInput[]>; ends: Map<number, SecretPhraseInput[]> },
  points: Set<number>,
): void => {
  let from = 0;
  let idx = combined.indexOf(phrase.phrase, from);
  while (idx !== -1) {
    const end = idx + phrase.phrase.length;
    const startList = events.starts.get(idx) ?? [];
    startList.push(phrase);
    events.starts.set(idx, startList);
    const endList = events.ends.get(end) ?? [];
    endList.push(phrase);
    events.ends.set(end, endList);
    points.add(idx);
    points.add(end);
    from = idx + 1;
    idx = combined.indexOf(phrase.phrase, from);
  }
};

const collectHits = (combined: string, phrases: readonly SecretPhraseInput[]) => {
  const starts = new Map<number, SecretPhraseInput[]>();
  const ends = new Map<number, SecretPhraseInput[]>();
  const points = new Set<number>();
  for (const phrase of phrases) collectPhraseHits(combined, phrase, { starts, ends }, points);
  return { starts, ends, sortedPts: [...points].sort((a, b) => a - b) };
};

const updateActivePhrases = (
  active: Map<string, { phrase: SecretPhraseInput; count: number }>,
  adding: readonly SecretPhraseInput[],
  removing: readonly SecretPhraseInput[],
): void => {
  for (const phrase of removing) {
    const entry = active.get(phrase.id);
    if (!entry) continue;
    if (entry.count <= 1) active.delete(phrase.id);
    else entry.count -= 1;
  }
  for (const phrase of adding) {
    const entry = active.get(phrase.id);
    if (entry) entry.count += 1;
    else active.set(phrase.id, { phrase, count: 1 });
  }
};

const phraseKey = (phrases: readonly SecretPhraseInput[]): string => phrases.map((p) => p.id).join(',');

const pushActiveRange = (
  chosen: TextRange[],
  span: { start: number; end: number },
  covering: SecretPhraseInput[],
): void => {
  const prev = chosen.at(-1);
  if (prev && prev.end === span.start && phraseKey(prev.phrases) === phraseKey(covering)) prev.end = span.end;
  else chosen.push({ start: span.start, end: span.end, phrases: covering });
};

const findBlockMatches = (combined: string, phrases: readonly SecretPhraseInput[]): TextRange[] => {
  const { starts, ends, sortedPts } = collectHits(combined, phrases);
  if (sortedPts.length < 2) return [];
  const active = new Map<string, { phrase: SecretPhraseInput; count: number }>();
  const chosen: TextRange[] = [];
  for (let i = 0; i < sortedPts.length - 1; i += 1) {
    const start = sortedPts[i] ?? 0;
    const end = sortedPts[i + 1] ?? 0;
    updateActivePhrases(active, starts.get(start) ?? [], ends.get(start) ?? []);
    if (end <= start || active.size === 0) continue;
    pushActiveRange(chosen, { start, end }, [...active.values()].map((e) => e.phrase).sort(comparePhrases));
  }
  return chosen;
};

const createMarkNode = (
  text: string,
  phrases: readonly SecretPhraseInput[],
  className = 'nv-secret-phrase',
): Element => {
  const primary = phrases[0];
  const scope = primary && primary.pageId === null ? 'global' : 'page';
  const attrs =
    className === 'nv-secret-phrase'
      ? [
          { name: 'class', value: className },
          { name: 'data-secret-phrase-id', value: primary?.id ?? '' },
          { name: 'data-secret-scope', value: scope },
        ]
      : [{ name: 'class', value: className }];
  if (className === 'nv-secret-phrase' && phrases.length > 1) {
    attrs.push(
      { name: 'data-secret-phrase-ids', value: phrases.map((p) => p.id).join(',') },
      { name: 'data-secret-scopes', value: phrases.map((p) => (p.pageId === null ? 'global' : 'page')).join(',') },
    );
  }
  const mark = defaultTreeAdapter.createElement('mark', html.NS.HTML, attrs);
  defaultTreeAdapter.appendChild(mark, defaultTreeAdapter.createTextNode(text));
  return mark;
};

const buildReplacementNodes = (
  value: string,
  baseOffset: number,
  matches: readonly TextRange[],
  className: string,
): ChildNode[] => {
  const nodes: ChildNode[] = [];
  let cursor = 0;
  const endOffset = baseOffset + value.length;
  for (const m of matches) {
    if (m.end <= baseOffset || m.start >= endOffset) continue;
    const localStart = Math.max(0, m.start - baseOffset);
    const localEnd = Math.min(value.length, m.end - baseOffset);
    if (localStart > cursor) nodes.push(defaultTreeAdapter.createTextNode(value.slice(cursor, localStart)));
    nodes.push(createMarkNode(value.slice(localStart, localEnd), m.phrases, className));
    cursor = localEnd;
  }
  if (cursor < value.length) nodes.push(defaultTreeAdapter.createTextNode(value.slice(cursor)));
  return nodes;
};

const applyGroupHighlights = (group: TextNode[], phrases: readonly SecretPhraseInput[], className: string): void => {
  if (group.length === 0) return;
  const offsets: number[] = [];
  let combined = '';
  for (const node of group) {
    offsets.push(combined.length);
    combined += node.value;
  }
  const matches = combined.trim() === '' ? [] : findBlockMatches(combined, phrases);
  if (matches.length === 0) return;
  group.forEach((node, idx) => {
    const parent = node.parentNode;
    if (!parent) return;
    const replacements = buildReplacementNodes(node.value, offsets[idx] ?? 0, matches, className);
    for (const replacement of replacements) defaultTreeAdapter.insertBefore(parent, replacement, node);
    defaultTreeAdapter.detachNode(node);
  });
};

const isSkippedElement = (el: Element): boolean => {
  if (SKIP_TAGS.has(el.tagName)) return true;
  const classAttr = el.attrs.find((attr) => attr.name === 'class')?.value ?? '';
  return SKIP_CLASS_RE.test(classAttr);
};

const walkContainer = (parent: ParentNode, phrases: readonly SecretPhraseInput[], className: string): void => {
  let group: TextNode[] = [];
  const flush = () => {
    applyGroupHighlights(group, phrases, className);
    group = [];
  };
  for (const child of [...parent.childNodes]) {
    if (defaultTreeAdapter.isTextNode(child)) {
      group.push(child);
      continue;
    }
    if (!defaultTreeAdapter.isElementNode(child)) continue;
    if (isSkippedElement(child)) {
      flush();
      continue;
    }
    if (BLOCK_TAGS.has(child.tagName) || child.tagName === 'br') {
      flush();
      walkContainer(child, phrases, className);
      continue;
    }
    collectInlineTextNodes(child, group, phrases, className);
  }
  flush();
};

const flushAndDescend = (
  child: Element,
  group: TextNode[],
  phrases: readonly SecretPhraseInput[],
  className: string,
): void => {
  applyGroupHighlights(group, phrases, className);
  group.length = 0;
  if (!isSkippedElement(child)) walkContainer(child, phrases, className);
};

const collectInlineTextNodes = (
  el: Element,
  group: TextNode[],
  phrases: readonly SecretPhraseInput[],
  className: string,
): void => {
  for (const child of [...el.childNodes]) {
    if (defaultTreeAdapter.isTextNode(child)) {
      group.push(child);
      continue;
    }
    if (!defaultTreeAdapter.isElementNode(child)) continue;
    if (isSkippedElement(child) || BLOCK_TAGS.has(child.tagName) || child.tagName === 'br') {
      flushAndDescend(child, group, phrases, className);
      continue;
    }
    collectInlineTextNodes(child, group, phrases, className);
  }
};

export function highlightSecretPhrasesHtml(markup: string, phrases: readonly SecretPhraseInput[]): string {
  if (phrases.length === 0 || markup === '') return markup;
  const sorted = phrases
    .map((p) => ({ ...p, phrase: p.phrase.replace(/\r\n/g, '\n').replace(/\r/g, '\n') }))
    .filter((p) => p.phrase.length > 0)
    .sort((a, b) => b.phrase.length - a.phrase.length);
  if (sorted.length === 0) return markup;
  const fragment = parseFragment(markup);
  walkContainer(fragment, sorted, 'nv-secret-phrase');
  return serialize(fragment);
}

export function highlightSecretPeopleHtml(markup: string, terms: readonly string[]): string {
  if (terms.length === 0 || markup === '') return markup;
  const inputs: SecretPhraseInput[] = [...new Set(terms.map((t) => t.trim()).filter(Boolean))]
    .sort((a, b) => b.length - a.length)
    .map((phrase) => ({ id: 'person', pageId: null, phrase }));
  if (inputs.length === 0) return markup;
  const fragment = parseFragment(markup);
  walkContainer(fragment, inputs, 'nv-secret-person');
  return serialize(fragment);
}
