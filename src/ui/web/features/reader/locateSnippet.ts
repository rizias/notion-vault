export interface LocateRequest {
  line?: string;
  match?: string;
  rawMatch?: string;
  preview?: string;
  lineOccurrence?: number;
  matchOccurrence?: number;
  matchOffsetInLine?: number;
}

interface TextSegment {
  node: Text;
  start: number;
  end: number;
}

interface LeafBlock {
  el: HTMLElement;
  text: string;
  segments: TextSegment[];
}

interface TextHit {
  block: LeafBlock;
  start: number;
  end: number;
}

const SKIP_SELECTOR =
  '.nv-slot-code-actions, .nv-slot-secret-actions, .nv-slot-secret-inline, ' +
  '.nv-slot-task-checkbox, .nv-slot-asset-controls, .nv-slot-block-ai, .nv-db-embed, script, style';

const LEAF_SELECTOR = 'p, li, pre, td, th, blockquote, h1, h2, h3, h4, h5, h6, figcaption, summary, div.nv-callout';

let activeMarks: HTMLElement[] = [];
let activeFlashEl: HTMLElement | null = null;
let clearTimer: number | null = null;

const clearLocateHighlight = (): void => {
  if (clearTimer !== null) {
    window.clearTimeout(clearTimer);
    clearTimer = null;
  }
  if (activeFlashEl) {
    activeFlashEl.classList.remove('nv-locate-flash');
    activeFlashEl = null;
  }
  for (const mark of activeMarks) {
    const parent = mark.parentNode;
    if (!parent) continue;
    mark.replaceWith(...mark.childNodes);
    parent.normalize();
  }
  activeMarks = [];
};

const readLeafText = (el: HTMLElement): LeafBlock => {
  const segments: TextSegment[] = [];
  let text = '';
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode();
  while (node !== null) {
    if (node instanceof Text && !node.parentElement?.closest(SKIP_SELECTOR)) {
      const value = node.nodeValue ?? '';
      if (value.length > 0) {
        segments.push({ node, start: text.length, end: text.length + value.length });
        text += value;
      }
    }
    node = walker.nextNode();
  }
  return { el, text, segments };
};

const collectLeafBlocks = (root: HTMLElement): LeafBlock[] => {
  const blocks: LeafBlock[] = [];
  for (const el of root.querySelectorAll<HTMLElement>(LEAF_SELECTOR)) {
    if (el.closest(SKIP_SELECTOR)) continue;
    if (el.querySelector(LEAF_SELECTOR) !== null) continue;
    blocks.push(readLeafText(el));
  }
  return blocks;
};

const findNthMatch = (blocks: readonly LeafBlock[], needle: string, occurrence: number): TextHit | null => {
  if (!needle) return null;
  const targetIdx = Math.max(0, occurrence);
  let count = 0;
  let lastHit: TextHit | null = null;
  for (const block of blocks) {
    let pos = 0;
    while (pos <= block.text.length - needle.length) {
      const idx = block.text.indexOf(needle, pos);
      if (idx === -1) break;
      const hit: TextHit = { block, start: idx, end: idx + needle.length };
      if (count === targetIdx) return hit;
      lastHit = hit;
      count += 1;
      pos = idx + needle.length;
    }
  }
  return lastHit;
};

const narrowRangeToMatch = (
  lineText: string,
  lineStart: number,
  match: string,
  hintOffset: number,
): { start: number; end: number } => {
  if (match.length >= 2) {
    if (hintOffset >= 0 && lineText.startsWith(match, hintOffset)) {
      return { start: lineStart + hintOffset, end: lineStart + hintOffset + match.length };
    }
    const idx = lineText.indexOf(match);
    if (idx !== -1) return { start: lineStart + idx, end: lineStart + idx + match.length };
  }
  return { start: lineStart, end: lineStart + lineText.length };
};

const openAncestorDetails = (el: HTMLElement, root: HTMLElement): void => {
  let cur: HTMLElement | null = el;
  while (cur && cur !== root) {
    const parent: HTMLElement | null = cur.parentElement;
    if (parent instanceof HTMLDetailsElement && cur.tagName !== 'SUMMARY') parent.open = true;
    cur = parent;
  }
};

const wrapSegmentSlice = (seg: TextSegment, rangeStart: number, rangeEnd: number): HTMLElement | null => {
  const localStart = Math.max(0, rangeStart - seg.start);
  const localEnd = Math.min(seg.end - seg.start, rangeEnd - seg.start);
  if (localEnd <= localStart || !seg.node.parentNode) return null;
  let target = seg.node;
  if (localStart > 0) target = target.splitText(localStart);
  const sliceLen = localEnd - localStart;
  if (sliceLen < target.length) target.splitText(sliceLen);
  const mark = document.createElement('mark');
  mark.className = 'nv-locate-mark';
  target.parentNode?.insertBefore(mark, target);
  mark.appendChild(target);
  return mark;
};

const wrapTextRange = (block: LeafBlock, start: number, end: number): HTMLElement[] => {
  const marks: HTMLElement[] = [];
  for (const seg of block.segments) {
    if (seg.end <= start || seg.start >= end) continue;
    const mark = wrapSegmentSlice(seg, start, end);
    if (mark) marks.push(mark);
  }
  return marks;
};

const safeDecode = (value: string): string => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

const findLinkOrEmbedByAttr = (root: HTMLElement, needles: readonly (string | undefined)[]): HTMLElement | null => {
  const terms = needles.map((n) => (n ?? '').trim()).filter((n) => n.length >= 4);
  if (terms.length === 0) return null;
  for (const el of root.querySelectorAll<HTMLElement>('a[href], iframe[src]')) {
    if (el.closest(SKIP_SELECTOR)) continue;
    const rawAttr = el.getAttribute(el.tagName === 'IFRAME' ? 'src' : 'href') ?? '';
    const decoded = safeDecode(rawAttr);
    if (terms.some((term) => rawAttr.includes(term) || decoded.includes(term))) {
      const fig = el.tagName === 'IFRAME' ? el.closest<HTMLElement>('figure') : null;
      return fig ?? el;
    }
  }
  return null;
};

const flashElement = (el: HTMLElement): void => {
  el.classList.remove('nv-locate-flash');
  el.getBoundingClientRect();
  el.classList.add('nv-locate-flash');
  activeFlashEl = el;
};

const scheduleCleanup = (): void => {
  clearTimer = window.setTimeout(() => {
    clearLocateHighlight();
  }, 2600);
};

const matchSingleCandidate = (
  blocks: readonly LeafBlock[],
  text: string | undefined,
  occurrence: number,
): { hit: TextHit; hlStart: number; hlEnd: number } | null => {
  const trimmed = (text ?? '').trim();
  const hit = trimmed ? findNthMatch(blocks, trimmed, occurrence) : null;
  return hit ? { hit, hlStart: hit.start, hlEnd: hit.end } : null;
};

const resolveTextHit = (
  blocks: readonly LeafBlock[],
  request: LocateRequest,
): { hit: TextHit; hlStart: number; hlEnd: number } | null => {
  const lineHit = matchSingleCandidate(blocks, request.line, request.lineOccurrence ?? 0);
  if (lineHit) {
    const lineText = lineHit.hit.block.text.slice(lineHit.hit.start, lineHit.hit.end);
    const narrowed = narrowRangeToMatch(
      lineText,
      lineHit.hit.start,
      (request.match ?? '').trim(),
      request.matchOffsetInLine ?? -1,
    );
    return { hit: lineHit.hit, hlStart: narrowed.start, hlEnd: narrowed.end };
  }
  const occ = request.matchOccurrence ?? 0;
  return (
    matchSingleCandidate(blocks, request.match, occ) ??
    matchSingleCandidate(blocks, request.rawMatch, occ) ??
    matchSingleCandidate(blocks, request.preview, 0)
  );
};

const revealAndHighlightElement = (el: HTMLElement, root: HTMLElement): true => {
  openAncestorDetails(el, root);
  flashElement(el);
  el.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
  scheduleCleanup();
  return true;
};

export const locateSnippetInContent = (request: LocateRequest): boolean => {
  clearLocateHighlight();
  const root = document.getElementById('page-content');
  if (!root) return false;
  const blocks = collectLeafBlocks(root);
  const resolved = resolveTextHit(blocks, request);
  if (!resolved) {
    const attrEl = findLinkOrEmbedByAttr(root, [request.rawMatch, request.match, request.line]);
    return attrEl ? revealAndHighlightElement(attrEl, root) : false;
  }
  openAncestorDetails(resolved.hit.block.el, root);
  const marks = wrapTextRange(resolved.hit.block, resolved.hlStart, resolved.hlEnd);
  activeMarks = marks;
  const scrollTarget = marks[0] ?? resolved.hit.block.el;
  if (marks.length === 0 || resolved.hit.block.el.tagName !== 'PRE') flashElement(resolved.hit.block.el);
  scrollTarget.getBoundingClientRect();
  scrollTarget.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
  scheduleCleanup();
  return true;
};
