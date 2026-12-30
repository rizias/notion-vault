import MarkdownIt, { type Delimiter, type MarkdownIt as MarkdownItInstance, type Token } from 'markdown-it';

const backtickSkipMd = new MarkdownIt('zero', { html: false });
backtickSkipMd.inline.ruler.enableOnly(['backticks']);

export const skipCodeSpan = (input: string, pos: number, maxPos: number): number => {
  if (input[pos] !== '`') return pos;
  const state = new backtickSkipMd.inline.State(input, backtickSkipMd, {}, []);
  state.pos = pos;
  state.posMax = maxPos;
  backtickSkipMd.inline.skipToken(state);
  return state.pos > pos ? state.pos : pos;
};

const OPEN_PUNCT_RE = /[«“"'([{]/;
const CLOSE_PUNCT_RE = /[»”"')\]}.,:;!?]/;
const WORD_CHAR_RE = /[\p{L}\p{N}]/u;
const WORD_OR_PATH_PREV_RE = /[\p{L}\p{N}_/\\]/u;
const WORD_OR_PATH_NEXT_RE = /[\p{L}\p{N}_./\\]/u;

export const isEmbeddedGlobOrMathChars = (prev: string, next: string): boolean => {
  if (/\d/.test(prev) && /\d/.test(next)) return true;
  if (!WORD_OR_PATH_PREV_RE.test(prev) || !WORD_OR_PATH_NEXT_RE.test(next)) return false;
  return /[_/\\]/.test(prev) || /[_/\\]/.test(next);
};

const stepDoubleBrace = (pair: string, depth: number): number => {
  if (pair === '{{') return depth + 1;
  return pair === '}}' ? depth - 1 : depth;
};

export const findClosingDoubleBrace = (input: string, startAfterOpen: number, maxPos = input.length): number => {
  let depth = 1;
  let i = startAfterOpen;
  while (i < maxPos - 1) {
    if (input[i] === '\\' && (input[i + 1] === '`' || input[i + 1] === '\\') && i + 1 < maxPos) {
      i += 2;
      continue;
    }
    const afterCode = skipCodeSpan(input, i, maxPos);
    if (afterCode > i) {
      i = afterCode;
      continue;
    }
    const nextDepth = stepDoubleBrace(input.slice(i, i + 2), depth);
    if (nextDepth === 0) return i;
    i += nextDepth === depth ? 1 : 2;
    depth = nextDepth;
  }
  return -1;
};

const isStarTok = (tok: Token | undefined): boolean => tok?.type === 'text' && tok.content === '*';

interface StarIndex {
  runStart: number[];
  runEnd: number[];
  priorSingleCount: number[];
}

const buildStarIndex = (tokens: readonly Token[]): StarIndex => {
  const len = tokens.length;
  const runStart = new Array<number>(len).fill(0);
  const runEnd = new Array<number>(len).fill(0);
  const priorSingleCount = new Array<number>(len).fill(0);
  let i = 0;
  let singles = 0;
  while (i < len) {
    priorSingleCount[i] = singles;
    if (!isStarTok(tokens[i])) {
      i += 1;
      continue;
    }
    let end = i;
    while (end + 1 < len && isStarTok(tokens[end + 1])) end += 1;
    for (let k = i; k <= end; k += 1) {
      runStart[k] = i;
      runEnd[k] = end;
      priorSingleCount[k] = singles;
    }
    if (end === i) singles += 1;
    i = end + 1;
  }
  return { runStart, runEnd, priorSingleCount };
};

const textOf = (tok: Token | undefined): string => (tok?.type === 'text' ? tok.content : '');

const readNeighborChars = (tokens: readonly Token[], tokenIdx: number, index: StarIndex) => {
  const start = index.runStart[tokenIdx] ?? tokenIdx;
  const end = index.runEnd[tokenIdx] ?? tokenIdx;
  const prevText = textOf(start > 0 ? tokens[start - 1] : undefined);
  const nextText = textOf(end + 1 < tokens.length ? tokens[end + 1] : undefined);
  return {
    start,
    end,
    prev: prevText.slice(-1),
    next: nextText.slice(0, 1),
    nextText,
    runLen: end - start + 1,
    oddPriorSingle: ((index.priorSingleCount[start] ?? 0) & 1) === 1,
  };
};

const isDoubleStarGlob = (prevCh: string, nextText: string, runLen: number): boolean =>
  runLen === 2 && nextText.startsWith('/') && (prevCh === '' || /[\s([{'".\\/]/.test(prevCh));

const isDotExtGlob = (tokens: readonly Token[], info: ReturnType<typeof readNeighborChars>): boolean => {
  if (!/^\.[\p{L}\p{N}_]+/u.test(info.nextText)) return false;
  if (info.prev !== '' && !/[\s([{'".]/.test(info.prev)) return false;
  if (info.oddPriorSingle) return true;
  const afterDot = tokens[info.end + 2];
  const afterNext = tokens[info.end + 3];
  const singleClose = isStarTok(afterDot) && afterNext?.content !== '*';
  return !(singleClose && /^\.[\p{L}\p{N}_]+$/u.test(info.nextText));
};

const isStandaloneGlobToken = (tokens: readonly Token[], info: ReturnType<typeof readNeighborChars>): boolean =>
  isDoubleStarGlob(info.prev, info.nextText, info.runLen) || (info.runLen === 1 && isDotExtGlob(tokens, info));

const disableDelim = (d: Delimiter): void => {
  d.open = false;
  d.close = false;
};

const applyMultiStarFlanking = (d: Delimiter, info: ReturnType<typeof readNeighborChars>): void => {
  d.close = d.close || (CLOSE_PUNCT_RE.test(info.prev) && WORD_CHAR_RE.test(info.next));
  d.open = d.open || (WORD_CHAR_RE.test(info.prev) && OPEN_PUNCT_RE.test(info.next));
};

const adjustPunctDelim = (d: Delimiter, tokens: readonly Token[], index: StarIndex): void => {
  if (d.marker !== 42) return;
  const info = readNeighborChars(tokens, d.token, index);
  const singleEmbedded = (d.length ?? 0) === 1 && isEmbeddedGlobOrMathChars(info.prev, info.next);
  if (isStandaloneGlobToken(tokens, info) || singleEmbedded) {
    disableDelim(d);
    return;
  }
  if ((d.length ?? 0) !== 1) applyMultiStarFlanking(d, info);
};

export const registerPunctEmphasisRule = (md: MarkdownItInstance): void => {
  md.inline.ruler2.before('balance_pairs', 'nv_punct_emphasis', (state) => {
    const index = buildStarIndex(state.tokens);
    for (const d of state.delimiters) adjustPunctDelim(d, state.tokens, index);
    for (const meta of state.tokens_meta) {
      for (const d of meta?.delimiters ?? []) adjustPunctDelim(d, state.tokens, index);
    }
  });
};

const TASK_PREFIX_RE = /^\[([ xX])\](?:\s+|$)/;

const isListBoundary = (tok: Token, close: boolean): boolean =>
  close
    ? tok.type === 'bullet_list_close' || tok.type === 'ordered_list_close'
    : tok.type === 'bullet_list_open' || tok.type === 'ordered_list_open';

const findParentList = (tokens: readonly Token[], itemOpenIdx: number): Token | undefined => {
  let depth = 0;
  for (let j = itemOpenIdx - 1; j >= 0; j -= 1) {
    const tok = tokens[j];
    if (!tok) continue;
    if (isListBoundary(tok, true)) {
      depth += 1;
      continue;
    }
    if (!isListBoundary(tok, false)) continue;
    if (depth === 0) return tok;
    depth -= 1;
  }
  return undefined;
};

const markTaskListContainer = (tokens: readonly Token[], itemOpenIdx: number): void => {
  const listTok = findParentList(tokens, itemOpenIdx);
  if (!listTok) return;
  const clsAttr = listTok.attrGet('class');
  if (typeof clsAttr === 'string' && clsAttr.includes('nv-task-list')) return;
  listTok.attrJoin('class', 'nv-task-list');
};

const extractTaskState = (inline: Token): boolean | null => {
  const first = inline.children?.[0];
  if (first?.type !== 'text') return null;
  const match = TASK_PREFIX_RE.exec(first.content);
  if (!match) return null;
  first.content = first.content.slice(match[0].length);
  return (match[1] ?? '').toLowerCase() === 'x';
};

const isTaskTriplet = (li: Token | undefined, para: Token | undefined, inline: Token | undefined): boolean =>
  li?.type === 'list_item_open' && para?.type === 'paragraph_open' && inline?.type === 'inline';

const convertTaskItem = (
  tokens: Token[],
  i: number,
  TokenCtor: new (type: string, tag: string, nesting: -1 | 0 | 1) => Token,
): void => {
  const [li, para, inline] = [tokens[i], tokens[i + 1], tokens[i + 2]];
  if (!li || !inline || !isTaskTriplet(li, para, inline)) return;
  const checked = extractTaskState(inline);
  if (checked === null || !inline.children) return;
  const checkbox = new TokenCtor('nv_task_checkbox', 'span', 0);
  checkbox.meta = { checked };
  const textOpen = new TokenCtor('nv_task_text_open', 'span', 1);
  textOpen.attrSet('class', 'nv-task-text');
  inline.children.unshift(checkbox, textOpen);
  inline.children.push(new TokenCtor('nv_task_text_close', 'span', -1));
  li.attrJoin('class', checked ? 'nv-task-item is-checked' : 'nv-task-item');
  li.attrSet('data-checked', checked ? '1' : '0');
  markTaskListContainer(tokens, i);
};

export const registerTaskListRule = (md: MarkdownItInstance): void => {
  md.core.ruler.after('inline', 'nv_task_lists', (state) => {
    for (let i = 0; i < state.tokens.length - 2; i += 1) {
      convertTaskItem(state.tokens, i, state.Token);
    }
  });
};
