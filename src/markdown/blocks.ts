import type { Env, MarkdownIt as MarkdownItInstance } from 'markdown-it';
import { renderInlineTocHtml, TOC_SENTINEL } from './toc.js';
import type { RenderBlockInput, RenderLabels, TocHeading } from './types.js';

const isStandaloneTocBlock = (mdText: string): boolean => /^\s*\[\[TOC\]\]\s*$/.test(mdText);

const isNumberedListBlock = (blockType: string): boolean =>
  blockType === 'numbered_list' || blockType === 'numbered_list_item';

const applyNumberedSequence = (markdown: string, seq: number): string => {
  const normalized = markdown.replace(/^ {4,}(\d+\.\s+)/, '   $1');
  return seq <= 1 ? normalized : normalized.replace(/^(\s*)1\.(\s+)/, `$1${seq}.$2`);
};

const sequenceBlock = (block: RenderBlockInput, seqByIndent: Map<number, number>): string => {
  if (!isNumberedListBlock(block.blockType)) {
    seqByIndent.clear();
    return block.markdown;
  }
  const indent = /^(\s*)/.exec(block.markdown)?.[1]?.length ?? 0;
  for (const depth of [...seqByIndent.keys()]) {
    if (depth > indent) seqByIndent.delete(depth);
  }
  const next = (seqByIndent.get(indent) ?? 0) + 1;
  seqByIndent.set(indent, next);
  return applyNumberedSequence(block.markdown, next);
};

export interface BlockRenderInput {
  md: MarkdownItInstance;
  blocks: readonly RenderBlockInput[];
  hiddenBlockIds: ReadonlySet<string>;
  env: Env & { toc: TocHeading[]; labels?: RenderLabels };
  esc: (s: string) => string;
  emptyTocLabel: string;
}

export function renderBlocksWithControls(input: BlockRenderInput): string {
  const seqByIndent = new Map<number, number>();
  const parts = input.blocks.map((block) => {
    const inner = input.md.render(sequenceBlock(block, seqByIndent), input.env);
    if (isStandaloneTocBlock(block.markdown)) return inner;
    const isHidden = input.hiddenBlockIds.has(block.blockId);
    const id = input.esc(block.blockId);
    const nestedAttr =
      block.nestedBlockIds && block.nestedBlockIds.length > 0
        ? ` data-nested-block-ids="${input.esc(block.nestedBlockIds.join(','))}"`
        : '';
    return (
      `<div class="nv-block-wrap${isHidden ? ' is-ai-hidden' : ''}" data-block-id="${id}"${nestedAttr}>` +
      `<span class="nv-slot-block-ai" data-slot-block-id="${id}" data-hidden="${isHidden ? '1' : '0'}"></span>` +
      `${inner}` +
      `<div class="nv-slot-block-comments not-prose" data-slot-comments-block-id="${id}"></div>` +
      `</div>\n`
    );
  });
  const joined = parts.join('');
  if (!joined.includes(TOC_SENTINEL)) return joined;
  const tocHtml = renderInlineTocHtml(input.env.toc, input.esc, input.emptyTocLabel, input.env.labels?.tocAriaLabel);
  return joined.replaceAll(TOC_SENTINEL, () => tocHtml);
}
