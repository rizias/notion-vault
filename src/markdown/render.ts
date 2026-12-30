import { renderBlocksWithControls } from './blocks.js';
import { stripDuplicateLeadingTitle } from './media.js';
import { createMarkdownParser, registerHeadingIdRule } from './parser.js';
import { getMarkdownLabels, renderInlineTocHtml, TOC_SENTINEL } from './toc.js';
import type { RenderBlockInput, RenderedMarkdown, RenderOptions } from './types.js';
import { type RenderEnv, registerSecretAndMediaRenderers, registerWidgetRenderers } from './widgets.js';

const createMarkdownRenderer = () => {
  const md = createMarkdownParser();
  registerHeadingIdRule(md);
  registerWidgetRenderers(md);
  registerSecretAndMediaRenderers(md);
  return md;
};

const md = createMarkdownRenderer();

const stripLeadingTitleFromBlocks = (blocks: readonly RenderBlockInput[], pageTitle?: string): RenderBlockInput[] => {
  if (!pageTitle || blocks.length === 0) return [...blocks];
  const first = blocks[0];
  if (!first) return [...blocks];
  const stripped = stripDuplicateLeadingTitle(first.markdown, pageTitle);
  if (stripped === first.markdown) return [...blocks];
  if (stripped.trim() === '') return blocks.slice(1);
  return [{ ...first, markdown: stripped }, ...blocks.slice(1)];
};

export function renderPageMarkdown(markdown: string, options: RenderOptions = {}): RenderedMarkdown {
  const source = stripDuplicateLeadingTitle(markdown, options.pageTitle);
  const labels = { ...getMarkdownLabels(options.language), ...options.labels };
  const env: RenderEnv = {
    secretCounter: 0,
    toc: [],
    usedAnchors: new Set(),
    currentPageId: options.currentPageId,
    aiView: options.aiView,
    profile: options.profile,
    labels,
    linkStatuses: options.linkStatuses,
    assetsById: options.assetsById,
  };
  const esc = md.utils.escapeHtml.bind(md.utils);
  const emptyLabel = options.tocEmptyLabel ?? labels.tocEmpty;
  if (options.blocks && options.blocks.length > 0) {
    const html = renderBlocksWithControls({
      md,
      blocks: stripLeadingTitleFromBlocks(options.blocks, options.pageTitle),
      hiddenBlockIds: options.hiddenBlockIds ?? new Set(),
      env,
      esc,
      emptyTocLabel: emptyLabel,
    });
    return { html, toc: env.toc };
  }
  const rawHtml = md.render(source, env);
  const html = rawHtml.includes(TOC_SENTINEL)
    ? rawHtml.replaceAll(TOC_SENTINEL, () => renderInlineTocHtml(env.toc, esc, emptyLabel, labels.tocAriaLabel))
    : rawHtml;
  return { html, toc: env.toc };
}
