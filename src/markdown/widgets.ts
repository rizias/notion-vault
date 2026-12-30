import type { Env, MarkdownIt as MarkdownItInstance, Token } from 'markdown-it';
import { parseAssetImageUrl, renderFileCardPrefix, renderImageCardHtml } from './media.js';
import {
  highlightCode,
  NOTION_COLOR_SET,
  parseCodeFenceInfo,
  plainTextFromTokens,
  renderKatexSafe,
  safeEmbedIframeUrl,
} from './rules.js';
import { annotateLinkToken, formatLinkCloseSuffix, renderLinkOpenPrefix, TOC_SENTINEL } from './toc.js';
import type { MarkdownLinkStatus, RenderAssetInfo, RenderLabels, TocHeading } from './types.js';

export interface RenderEnv extends Env {
  secretCounter: number;
  toc: TocHeading[];
  usedAnchors: Set<string>;
  currentPageId?: string;
  aiView?: boolean;
  profile?: string;
  labels: RenderLabels;
  linkStatuses?: Record<string, MarkdownLinkStatus>;
  assetsById?: Record<string, RenderAssetInfo>;
}

const hasRenderEnvFields = (raw: object): raw is RenderEnv =>
  'secretCounter' in raw &&
  typeof raw.secretCounter === 'number' &&
  'toc' in raw &&
  Array.isArray(raw.toc) &&
  'usedAnchors' in raw &&
  raw.usedAnchors instanceof Set &&
  'labels' in raw &&
  typeof raw.labels === 'object' &&
  raw.labels !== null;

export const getRenderEnv = (raw: Env | undefined): RenderEnv => {
  if (typeof raw !== 'object' || raw === null || !hasRenderEnvFields(raw)) {
    throw new Error('Markdown renderer requires a valid RenderEnv');
  }
  return raw;
};

const stepLinkDepth = (type: string, depth: number): number => {
  if (type === 'link_close') return depth + 1;
  return type === 'link_open' ? depth - 1 : depth;
};

const findMatchingLinkOpen = (tokens: readonly Token[], closeIdx: number): Token | undefined => {
  let depth = 0;
  for (let j = closeIdx - 1; j >= 0; j -= 1) {
    const t = tokens[j];
    if (!t) continue;
    if (t.type === 'link_open' && depth === 0) return t;
    depth = stepLinkDepth(t.type, depth);
  }
  return undefined;
};

const renderEmbedHtml = (info: string, rawContent: string, env: RenderEnv, esc: (s: string) => string): string => {
  const sp = info.indexOf(' ');
  const kind = sp === -1 ? 'embed' : info.slice(0, sp);
  const rawUrl = sp === -1 ? info : info.slice(sp + 1).trim();
  const safeUrl = /^https?:\/\//i.test(rawUrl) ? rawUrl : '';
  const caption = esc(rawContent.trim() || rawUrl);
  if (!safeUrl) return `<div class="nv-embed-card"><span>${caption}</span></div>\n`;
  const iframeSrc = safeEmbedIframeUrl(safeUrl);
  if (iframeSrc) {
    return (
      `<figure class="nv-embed-frame"><iframe src="${esc(iframeSrc)}" loading="lazy" ` +
      `sandbox="allow-scripts allow-same-origin allow-popups" allowfullscreen></iframe>` +
      `<figcaption><a href="${esc(safeUrl)}" target="_blank" rel="noopener noreferrer">${caption}</a>` +
      `</figcaption></figure>\n`
    );
  }
  const kindLabel = env.labels.embedKinds[kind] ?? kind;
  return (
    `<a class="nv-embed-card" href="${esc(safeUrl)}" target="_blank" rel="noopener noreferrer">` +
    `<span class="nv-embed-kind">${esc(kindLabel)}</span><span class="nv-embed-title">${caption}</span>` +
    `<span class="nv-embed-url">${esc(safeUrl)}</span></a>\n`
  );
};

const formatCalloutIcon = (rawIcon: string, esc: (s: string) => string): string => {
  if (rawIcon.startsWith('/icons/')) {
    return `<img class="nv-callout-icon-img" src="https://www.notion.so${esc(rawIcon)}" alt="" />`;
  }
  const isUrl = rawIcon.startsWith('/') || /^https?:\/\//i.test(rawIcon) || rawIcon.startsWith('attachment:');
  return isUrl ? '💡' : esc(rawIcon);
};

const registerContainerRenderers = (md: MarkdownItInstance): void => {
  const esc = md.utils.escapeHtml.bind(md.utils);
  md.renderer.rules.nv_columns_open = () => '<div class="nv-columns">\n';
  md.renderer.rules.nv_columns_close = () => '</div>\n';
  md.renderer.rules.nv_column_open = () => '<div class="nv-column">\n';
  md.renderer.rules.nv_column_close = () => '</div>\n';
  md.renderer.rules.nv_toggle_open = (tokens, idx, _opts, rawEnv) => {
    const rawInfo = (tokens[idx]?.info ?? '').trim();
    const colorMatch = /^color=([a-z_]+)(?:\s+([\s\S]*))?$/.exec(rawInfo);
    const color = colorMatch?.[1] && NOTION_COLOR_SET.has(colorMatch[1]) ? colorMatch[1] : '';
    const bgCls = color ? ` nv-color-${color.replaceAll('_', '-')}` : '';
    const summaryText = colorMatch ? (colorMatch[2] ?? '').trim() : rawInfo;
    const summaryHtml = md.renderInline(summaryText || getRenderEnv(rawEnv).labels.toggleFallback, rawEnv);
    return `<details class="nv-toggle${bgCls}"><summary>${summaryHtml}</summary><div class="nv-toggle-body">\n`;
  };
  md.renderer.rules.nv_toggle_close = () => '</div></details>\n';
  md.renderer.rules.nv_callout_open = (tokens, idx) => {
    const [rawIconRaw = '', colorRaw = ''] = (tokens[idx]?.info ?? '').split('|');
    const color = colorRaw.trim();
    const bgCls = NOTION_COLOR_SET.has(color) ? ` nv-color-${color.replaceAll('_', '-')}` : '';
    const icon = formatCalloutIcon(rawIconRaw.trim(), esc);
    const prefix = icon ? `<span class="nv-callout-icon">${icon}</span>` : '';
    return `<div class="nv-callout${bgCls}">${prefix}<div class="nv-callout-body">\n`;
  };
  md.renderer.rules.nv_callout_close = () => '</div></div>\n';
};

export const registerWidgetRenderers = (md: MarkdownItInstance): void => {
  const esc = md.utils.escapeHtml.bind(md.utils);
  md.renderer.rules.fence = (tokens, idx, _opts, rawEnv) => {
    const info = tokens[idx]?.info ? md.utils.unescapeAll(tokens[idx].info).trim() : '';
    const parsed = parseCodeFenceInfo(info);
    const raw = tokens[idx]?.content ?? '';
    const highlighted = highlightCode(raw, parsed.cssLang) || esc(raw);
    const langLabel = parsed.displayLang || getRenderEnv(rawEnv).labels.codePlaintext;
    const escapedLang = esc(parsed.cssLang);
    if (parsed.mermaidMode !== null) {
      const mode = parsed.mermaidMode;
      return (
        `<div class="nv-code-block nv-mermaid-block" data-mermaid-mode="${mode}"><div class="nv-code-head">` +
        `<span class="nv-code-lang">${esc(langLabel)}</span>` +
        `<span class="nv-slot-code-actions" data-mermaid-mode="${mode}"></span></div>` +
        `<div class="nv-mermaid-body">` +
        `<pre class="nv-mermaid-code"><code class="hljs language-${escapedLang}">${highlighted}</code></pre>` +
        `<div class="nv-slot-mermaid-diagram not-prose"></div></div></div>\n`
      );
    }
    return (
      `<div class="nv-code-block"><div class="nv-code-head">` +
      `<span class="nv-code-lang">${esc(langLabel)}</span><span class="nv-slot-code-actions"></span></div>` +
      `<pre><code class="hljs language-${escapedLang}">${highlighted}</code></pre></div>\n`
    );
  };
  md.renderer.rules.nv_task_checkbox = (tokens, idx) => {
    const meta: unknown = tokens[idx]?.meta;
    const checked = Boolean(typeof meta === 'object' && meta !== null && 'checked' in meta && meta.checked);
    return `<span class="nv-slot-task-checkbox" data-checked="${checked ? '1' : '0'}"></span>`;
  };
  md.renderer.rules.nv_toc = () => TOC_SENTINEL;
  md.renderer.rules.nv_breadcrumb = () => '<nav class="nv-breadcrumb" data-widget="breadcrumb"></nav>';
  md.renderer.rules.nv_math_block = (tokens, idx) =>
    `<div class="nv-math-block">${renderKatexSafe(tokens[idx]?.content ?? '', true)}</div>\n`;
  md.renderer.rules.nv_math_inline = (tokens, idx) =>
    `<span class="nv-math-inline">${renderKatexSafe(tokens[idx]?.content ?? '', false)}</span>`;
  md.renderer.rules.nv_color_inline = (tokens, idx, _opts, rawEnv) => {
    const color = tokens[idx]?.info ?? '';
    const cls = NOTION_COLOR_SET.has(color) ? `nv-color-${color.replaceAll('_', '-')}` : '';
    return `<span class="${cls}">${md.renderInline(tokens[idx]?.content ?? '', rawEnv)}</span>`;
  };
  md.renderer.rules.nv_underline = (tokens, idx, _opts, rawEnv) =>
    `<u>${md.renderInline(tokens[idx]?.content ?? '', rawEnv)}</u>`;
  md.renderer.rules.nv_database = (tokens, idx) => {
    const dbId = esc(tokens[idx]?.content ?? '');
    return `<div class="nv-db-embed not-prose" data-db-id="${dbId}"></div>\n`;
  };
  md.renderer.rules.nv_embed_block = (tokens, idx, _opts, rawEnv) =>
    renderEmbedHtml(tokens[idx]?.info ?? '', tokens[idx]?.content ?? '', getRenderEnv(rawEnv), esc);
  registerContainerRenderers(md);
};

const registerSecretRenderers = (md: MarkdownItInstance, esc: (s: string) => string): void => {
  md.renderer.rules.nv_secret_block = (tokens, idx, _opts, rawEnv) => {
    const env = getRenderEnv(rawEnv);
    env.secretCounter += 1;
    return (
      `<div class="nv-secret-block" id="secret-${env.secretCounter}" data-secret-masked="1">` +
      `<div class="nv-secret-head"><strong>🔒 ${esc(env.labels.secretBlockTitle)} #${env.secretCounter} · ` +
      `${esc(env.labels.hiddenFromAi)}</strong><span class="nv-slot-secret-actions"></span></div>` +
      `<pre class="nv-secret-value">${esc(tokens[idx]?.content ?? '')}</pre></div>\n`
    );
  };
  md.renderer.rules.nv_secret_inline = (tokens, idx, _opts, rawEnv) => {
    const env = getRenderEnv(rawEnv);
    env.secretCounter += 1;
    const value = esc(tokens[idx]?.content ?? '');
    return (
      `<span class="nv-secret-inline" id="secret-${env.secretCounter}" data-secret-masked="1" ` +
      `title="${esc(env.labels.secretInlineTitle)}"><span class="nv-secret-value">${value}</span>` +
      `<span class="nv-slot-secret-inline"></span></span>`
    );
  };
};

export const registerSecretAndMediaRenderers = (md: MarkdownItInstance): void => {
  const esc = md.utils.escapeHtml.bind(md.utils);
  registerSecretRenderers(md, esc);
  const defaultImage = md.renderer.rules.image?.bind(md.renderer.rules);
  md.renderer.rules.image = (...args) => {
    const [tokens, idx, options, rawEnv, self] = args;
    const token = tokens[idx];
    const src = token?.attrGet('src');
    if (token && typeof src === 'string' && src.startsWith('nvault-asset://')) {
      const { assetId, layout } = parseAssetImageUrl(src.slice('nvault-asset://'.length));
      const children = token.children ?? null;
      const plainAlt = esc(plainTextFromTokens(children, md));
      const captionHtml = children && children.length > 0 ? self.renderInline(children, options, rawEnv) : '';
      const env = getRenderEnv(rawEnv);
      return renderImageCardHtml({
        asset: env.assetsById?.[assetId],
        assetId,
        plainAlt,
        captionHtml,
        layout,
        esc,
        profile: env.profile,
        aiView: env.aiView,
      });
    }
    return defaultImage ? defaultImage(...args) : self.renderToken(tokens, idx, options);
  };
  const defaultLinkOpen = md.renderer.rules.link_open?.bind(md.renderer.rules);
  const defaultLinkClose = md.renderer.rules.link_close?.bind(md.renderer.rules);
  md.renderer.rules.link_open = (...args) => {
    const [tokens, idx, options, rawEnv, self] = args;
    const token = tokens[idx];
    const href = token?.attrGet('href');
    const env = getRenderEnv(rawEnv);
    const assetId = token && typeof href === 'string' ? annotateLinkToken(token, href, env) : null;
    const openHtml = defaultLinkOpen ? defaultLinkOpen(...args) : self.renderToken(tokens, idx, options);
    if (assetId) return renderFileCardPrefix(env.assetsById?.[assetId], assetId, openHtml, esc);
    return token ? renderLinkOpenPrefix(token, env, openHtml, esc) : openHtml;
  };
  md.renderer.rules.link_close = (...args) => {
    const [tokens, idx, options, rawEnv, self] = args;
    const closeHtml = defaultLinkClose ? defaultLinkClose(...args) : self.renderToken(tokens, idx, options);
    const openTok = findMatchingLinkOpen(tokens, idx);
    if (!openTok) return closeHtml;
    const suffix = formatLinkCloseSuffix(openTok, getRenderEnv(rawEnv), esc);
    return typeof openTok.attrGet('data-page-id') === 'string'
      ? `</span>${closeHtml}${suffix}`
      : `${closeHtml}${suffix}`;
  };
};
