import { diffLines } from 'diff';

export interface BlockSliceInput {
  blockId: string;
  blockType: string;
  markdown: string;
  nestedBlockIds?: string[];
}

interface BucketLine {
  text: string;
  added: boolean;
}

const countDiffLines = (value: string): string[] => {
  const parts = value.split('\n');
  if (parts.at(-1) === '') parts.pop();
  return parts;
};

const extractTokens = (text: string): Set<string> => new Set(text.toLowerCase().match(/[\p{L}\p{N}_]{2,}/gu) ?? []);

const hasPrefixMatch = (oldTokens: ReadonlySet<string>, tok: string): boolean => {
  if (oldTokens.has(tok)) return true;
  for (const prev of oldTokens) {
    if (tok.startsWith(prev) || prev.startsWith(tok)) return true;
  }
  return false;
};

const sharesSignificantToken = (oldText: string, newText: string): boolean => {
  const oldTokens = extractTokens(oldText);
  if (oldTokens.size === 0) return false;
  return [...extractTokens(newText)].some((tok) => hasPrefixMatch(oldTokens, tok));
};

const matchesBlockLines = (prevLines: readonly string[], cursor: number, bLines: readonly string[]): boolean =>
  bLines.every((line, j) => prevLines[cursor + j] === line);

const buildFlexibleBlockRanges = (
  prevBlocks: readonly BlockSliceInput[],
  normPrev: string,
): { start: number; end: number; block: BlockSliceInput }[] | null => {
  const prevLines = normPrev.split('\n');
  const ranges: { start: number; end: number; block: BlockSliceInput }[] = [];
  let cursor = 0;
  for (const rawBlock of prevBlocks) {
    const blockMd = rawBlock.markdown.replace(/\r\n/g, '\n');
    const bLines = blockMd.split('\n');
    while (cursor < prevLines.length && prevLines[cursor] === '' && bLines[0] !== '') cursor += 1;
    if (!matchesBlockLines(prevLines, cursor, bLines)) return null;
    ranges.push({ start: cursor, end: cursor + bLines.length, block: { ...rawBlock, markdown: blockMd } });
    cursor += bLines.length;
  }
  while (cursor < prevLines.length && prevLines[cursor] === '') cursor += 1;
  return cursor === prevLines.length ? ranges : null;
};

const pullMatchingAddedLines = (src: BucketLine[], target: BucketLine[], oldMarkdown: string): void => {
  for (let k = src.length - 1; k >= 0; k -= 1) {
    const entry = src[k];
    if (entry?.added && sharesSignificantToken(oldMarkdown, entry.text)) {
      src.splice(k, 1);
      target.unshift(entry);
    }
  }
};

const pullIntoEmptyHidden = (
  hBlock: BlockSliceInput,
  hIdx: number,
  ranges: readonly { block: BlockSliceInput }[],
  meta: { buckets: BucketLine[][]; hiddenBlockIds: ReadonlySet<string> },
): void => {
  const target = meta.buckets[hIdx];
  if (!target || target.length > 0) return;
  ranges.forEach((entry, sIdx) => {
    const src = meta.buckets[sIdx];
    if (!src || sIdx === hIdx || meta.hiddenBlockIds.has(entry.block.blockId)) return;
    pullMatchingAddedLines(src, target, hBlock.markdown);
  });
};

const reassignEmptiedHiddenBlocks = (
  ranges: readonly { block: BlockSliceInput }[],
  buckets: BucketLine[][],
  hiddenBlockIds: ReadonlySet<string> | undefined,
): void => {
  if (!hiddenBlockIds || hiddenBlockIds.size === 0) return;
  ranges.forEach((entry, hIdx) => {
    if (hiddenBlockIds.has(entry.block.blockId)) {
      pullIntoEmptyHidden(entry.block, hIdx, ranges, { buckets, hiddenBlockIds });
    }
  });
};

const applyDiffParts = (
  ranges: readonly { start: number; end: number; block: BlockSliceInput }[],
  changes: ReturnType<typeof diffLines>,
): BucketLine[][] => {
  const buckets: BucketLine[][] = ranges.map(() => []);
  let [prevLine, activeIdx] = [0, 0];
  let lastRemovedIdx: number | null = null;
  const advance = (pos: number): number => {
    while (activeIdx < ranges.length - 1 && pos >= (ranges[activeIdx]?.end ?? 0)) activeIdx += 1;
    return activeIdx;
  };
  for (const part of changes) {
    const lines = countDiffLines(part.value);
    if (part.removed) {
      lastRemovedIdx = advance(prevLine);
      prevLine += lines.length;
      continue;
    }
    if (part.added) {
      const idx = lastRemovedIdx ?? advance(prevLine);
      lines.forEach((text) => buckets[idx]?.push({ text, added: true }));
      lastRemovedIdx = null;
      continue;
    }
    lastRemovedIdx = null;
    lines.forEach((text) => {
      const r = ranges[advance(prevLine)];
      if (r && prevLine >= r.start && prevLine < r.end) buckets[activeIdx]?.push({ text, added: false });
      prevLine += 1;
    });
  }
  return buckets;
};

export function projectBlocksAcrossEdit(
  prevBlocks: readonly BlockSliceInput[],
  prevMarkdown: string,
  nextMarkdown: string,
  hiddenBlockIds?: ReadonlySet<string>,
): BlockSliceInput[] | null {
  if (prevBlocks.length === 0) return null;
  const normPrev = prevMarkdown.replace(/\r\n/g, '\n');
  const normNext = nextMarkdown.replace(/\r\n/g, '\n');
  const ranges = buildFlexibleBlockRanges(prevBlocks, normPrev);
  if (!ranges) return null;
  if (normPrev === normNext) return ranges.map((r) => ({ ...r.block }));
  const buckets = applyDiffParts(ranges, diffLines(normPrev, normNext, { ignoreNewlineAtEof: true }));
  reassignEmptiedHiddenBlocks(ranges, buckets, hiddenBlockIds);
  return ranges.map((range, idx) => ({
    blockId: range.block.blockId,
    blockType: range.block.blockType,
    markdown: (buckets[idx] ?? [])
      .map((item) => item.text)
      .join('\n')
      .replace(/^\n+|\n+$/g, ''),
    ...(range.block.nestedBlockIds && range.block.nestedBlockIds.length > 0
      ? { nestedBlockIds: range.block.nestedBlockIds }
      : {}),
  }));
}
