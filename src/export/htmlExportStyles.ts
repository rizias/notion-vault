import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const moduleDir = path.dirname(fileURLToPath(import.meta.url));

const findExistingFile = (candidates: readonly string[]): string | null => {
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
};

let cachedKatexCss: string | null = null;

const loadOfflineKatexCss = (): string => {
  if (cachedKatexCss !== null) return cachedKatexCss;
  const found = findExistingFile([
    path.resolve(moduleDir, '..', 'ui', 'web', 'vendor', 'katex.min.css'),
    path.resolve(moduleDir, '..', '..', 'dist', 'ui', 'web', 'vendor', 'katex.min.css'),
    path.resolve(moduleDir, '..', '..', 'node_modules', 'katex', 'dist', 'katex.min.css'),
  ]);
  if (!found) {
    cachedKatexCss = '';
    return '';
  }
  const raw = fs.readFileSync(found, 'utf8');
  cachedKatexCss = raw.replace(/@font-face\{[^}]*\}/g, '');
  return cachedKatexCss;
};

const THEME_VARIABLES_CSS = `
:root {
  color-scheme: light dark;
  --bg: #ffffff;
  --bg-side: #f7f7f5;
  --bg-elev: #fbfbfa;
  --bg-hover: rgba(55, 53, 47, 0.06);
  --bg-active: rgba(55, 53, 47, 0.1);
  --fg: #37352f;
  --fg-muted: #6f6e69;
  --fg-faint: #9b9a97;
  --border: #e9e9e7;
  --border-strong: #d9d9d6;
  --accent: #1360be;
  --radius: 6px;
  --c-gray-fg: #787774; --c-gray-bg: #f1f1ef;
  --c-brown-fg: #9f6b53; --c-brown-bg: #f4eeee;
  --c-orange-fg: #d9730d; --c-orange-bg: #fbecdd;
  --c-yellow-fg: #cb912f; --c-yellow-bg: #fbf3db;
  --c-green-fg: #448361; --c-green-bg: #edf3ec;
  --c-blue-fg: #337ea9; --c-blue-bg: #e7f3f8;
  --c-purple-fg: #9065b0; --c-purple-bg: #f4f0f7;
  --c-pink-fg: #c14c8a; --c-pink-bg: #faf1f5;
  --c-red-fg: #d44c47; --c-red-bg: #fdebec;
  --hl-fg: #383a42; --hl-comment: #a0a1a7; --hl-kw: #a626a4; --hl-str: #50a14f;
  --hl-num: #986801; --hl-fn: #4078f2; --hl-tag: #e45649; --hl-attr: #c18401;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #191919;
    --bg-side: #202020;
    --bg-elev: #252525;
    --bg-hover: rgba(255, 255, 255, 0.06);
    --bg-active: rgba(255, 255, 255, 0.11);
    --fg: #e2e2e0;
    --fg-muted: #9a9a95;
    --fg-faint: #6b6b67;
    --border: #2f2f2f;
    --border-strong: #3e3e3c;
    --accent: #529cca;
    --c-gray-fg: #9b9b9b; --c-gray-bg: #2f2f2f;
    --c-brown-fg: #ba856f; --c-brown-bg: #4a3228;
    --c-orange-fg: #c77d48; --c-orange-bg: #5c3b23;
    --c-yellow-fg: #ca9849; --c-yellow-bg: #564328;
    --c-green-fg: #529e72; --c-green-bg: #243d30;
    --c-blue-fg: #5e87c9; --c-blue-bg: #143a4e;
    --c-purple-fg: #9d68d3; --c-purple-bg: #3c2d49;
    --c-pink-fg: #d15796; --c-pink-bg: #4e2c3c;
    --c-red-fg: #df5452; --c-red-bg: #522e2a;
    --hl-fg: #abb2bf; --hl-comment: #7f848e; --hl-kw: #c678dd; --hl-str: #98c379;
    --hl-num: #d19a66; --hl-fn: #61afef; --hl-tag: #e06c75; --hl-attr: #e5c07b;
  }
}
`;

const LAYOUT_AND_PROSE_CSS = `
*, *::before, *::after { box-sizing: border-box; }
html, body { margin: 0; padding: 0; background: var(--bg); color: var(--fg); }
body {
  font-family: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif;
  font-size: 16px;
  line-height: 1.55;
  -webkit-font-smoothing: antialiased;
}
.nv-export-layout { display: flex; min-height: 100vh; align-items: stretch; }
.nv-export-sidebar-wrap {
  width: 280px;
  flex-shrink: 0;
  border-right: 1px solid var(--border);
  background: var(--bg-side);
}
.nv-export-sidebar { position: sticky; top: 0; max-height: 100vh; overflow-y: auto; padding: 14px 12px; }
.nv-export-sidebar > summary {
  cursor: pointer;
  font-size: 12px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--fg-muted);
  padding: 4px 6px;
  border-radius: 4px;
  user-select: none;
}
.nv-export-sidebar > summary:hover { background: var(--bg-hover); color: var(--fg); }
.nv-export-sidebar:not([open]) { padding-bottom: 10px; }
.nv-export-nav { margin-top: 8px; display: flex; flex-direction: column; gap: 2px; font-size: 13.5px; }
.nv-toc-branch { margin: 1px 0; }
.nv-toc-branch > summary {
  cursor: pointer;
  list-style: disclosure-closed inside;
  padding: 3px 6px;
  border-radius: 4px;
  color: var(--fg);
}
.nv-toc-branch[open] > summary { list-style: disclosure-open inside; }
.nv-toc-branch > summary:hover, .nv-toc-leaf:hover { background: var(--bg-hover); }
.nv-toc-children { padding-left: 14px; border-left: 1px solid var(--border); margin-left: 9px; }
.nv-toc-link {
  color: var(--fg);
  text-decoration: none;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 4px;
  border-radius: 4px;
  word-break: break-word;
}
.nv-toc-leaf { display: block; padding: 2px 6px; border-radius: 4px; }
.nv-toc-link.is-active { background: var(--bg-active); font-weight: 600; color: var(--accent); }
.nv-export-main { flex: 1; min-width: 0; }
.nv-export-cover { width: 100%; height: 210px; overflow: hidden; background: var(--bg-side); }
.nv-export-cover img { width: 100%; height: 100%; object-fit: cover; display: block; }
.nv-export-article { max-width: 900px; margin: 0 auto; padding: 36px 48px 80px; }
.nv-export-article.is-wide { max-width: 1240px; }
.nv-export-header { margin-bottom: 22px; }
.nv-export-icon { margin-bottom: 10px; line-height: 1; }
.nv-export-icon-emoji { font-size: 42px; display: inline-block; }
.nv-export-icon-img { width: 44px; height: 44px; object-fit: contain; border-radius: 6px; display: block; }
.nv-export-title { margin: 0; font-size: 32px; font-weight: 700; line-height: 1.2; letter-spacing: -0.015em; }
.nv-export-meta { margin-top: 8px; font-size: 12.5px; color: var(--fg-muted); }
`;

const WIDGETS_AND_PRINT_CSS = `
.nv-props-table, .nv-db-table, .nv-prose table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13.5px;
  margin: 14px 0 20px;
}
.nv-props-table th, .nv-props-table td {
  border-bottom: 1px solid var(--border);
  padding: 6px 10px;
  text-align: left;
  vertical-align: top;
}
.nv-props-table th { width: 180px; color: var(--fg-muted); font-weight: 500; }
.nv-export-db { margin: 18px 0 24px; overflow-x: auto; }
.nv-export-db-title { margin: 0 0 8px; font-size: 16px; font-weight: 600; }
.nv-db-table th, .nv-db-table td, .nv-prose th, .nv-prose td {
  border: 1px solid var(--border);
  padding: 7px 10px;
  text-align: left;
  vertical-align: top;
}
.nv-db-table th, .nv-prose th { background: var(--bg-side); font-weight: 600; }
.nv-db-pill {
  display: inline-block;
  padding: 1px 8px;
  border-radius: 999px;
  font-size: 12px;
  line-height: 1.45;
  margin: 1px 4px 1px 0;
  background: var(--c-gray-bg);
  color: var(--fg);
}
.nv-prose h1, .nv-prose h2, .nv-prose h3, .nv-prose h4, .nv-prose h5, .nv-prose h6 {
  line-height: 1.3;
  margin: 1.25em 0 0.35em;
}
.nv-prose h1 { font-size: 1.75em; }
.nv-prose h2 { font-size: 1.42em; }
.nv-prose h3 { font-size: 1.18em; }
.nv-prose p { margin: 6px 0; }
.nv-prose ul, .nv-prose ol { margin: 6px 0; padding-left: 24px; }
.nv-prose li { margin: 3px 0; }
.nv-prose blockquote {
  margin: 10px 0;
  padding: 2px 14px;
  border-left: 3px solid var(--fg);
}
.nv-prose hr { border: 0; border-top: 1px solid var(--border); margin: 7px 0; }
.nv-prose a { color: var(--accent); text-decoration: underline; text-underline-offset: 2px; }
.nv-prose a.nv-page-link-ref {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  color: var(--fg);
  font-weight: 500;
  text-decoration: none;
  padding: 1px 4px;
  border-radius: 4px;
}
.nv-prose a.nv-page-link-ref:hover { background: var(--bg-hover); }
.nv-page-link-title { border-bottom: 1px solid var(--border-strong); }
.nv-page-link-plain { font-weight: 500; color: var(--fg); }
.nv-page-link-icon { display: inline-flex; align-items: center; justify-content: center; width: 18px; height: 18px; }
.nv-page-link-img { width: 18px; height: 18px; object-fit: contain; border-radius: 3px; }
.nv-task-list { list-style: none; padding-left: 0 !important; }
.nv-task-item { position: relative; padding-left: 24px; }
.nv-task-item.is-checked > .nv-task-text, .nv-task-item.is-checked > p > .nv-task-text {
  color: var(--fg-muted);
  text-decoration: line-through;
}
.nv-export-checkbox {
  position: absolute;
  left: 0;
  top: 3px;
  width: 16px;
  height: 16px;
  border: 1.5px solid var(--border-strong);
  border-radius: 3px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 11px;
  font-weight: 700;
}
.nv-export-checkbox.is-checked { background: var(--accent); border-color: var(--accent); color: #ffffff; }
.nv-prose code:not(.hljs) {
  background: var(--bg-hover);
  padding: 1px 5px;
  border-radius: 4px;
  font-size: 0.88em;
  color: var(--c-red-fg);
}
.nv-code-block { border: 1px solid var(--border); border-radius: var(--radius); overflow: hidden; margin: 14px 0; }
.nv-code-head {
  padding: 4px 12px;
  background: var(--bg-side);
  border-bottom: 1px solid var(--border);
  font-size: 11px;
  color: var(--fg-muted);
}
.nv-code-block pre { margin: 0; overflow-x: auto; }
.nv-code-block code.hljs {
  display: block;
  padding: 12px 14px;
  background: var(--bg-side);
  color: var(--hl-fg);
  font-size: 13px;
  line-height: 1.5;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.hljs-comment, .hljs-quote { color: var(--hl-comment); font-style: italic; }
.hljs-keyword, .hljs-selector-tag, .hljs-doctag, .hljs-formula { color: var(--hl-kw); }
.hljs-string, .hljs-regexp, .hljs-addition, .hljs-meta .hljs-string { color: var(--hl-str); }
.hljs-number, .hljs-literal, .hljs-type, .hljs-params, .hljs-built_in { color: var(--hl-num); }
.hljs-title, .hljs-section, .hljs-symbol, .hljs-bullet { color: var(--hl-fn); }
.hljs-name, .hljs-variable, .hljs-template-variable, .hljs-deletion { color: var(--hl-tag); }
.hljs-attr, .hljs-attribute, .hljs-selector-class, .hljs-selector-id { color: var(--hl-attr); }
.nv-columns { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 32px; margin: 8px 0; }
.nv-column { min-width: 0; }
.nv-callout {
  border-radius: 4px;
  padding: 12px 16px;
  margin: 8px 0;
  display: flex;
  align-items: flex-start;
  gap: 10px;
  background: var(--bg-side);
}
.nv-callout-icon { font-size: 18px; line-height: 1.45; flex-shrink: 0; }
.nv-callout-icon-img { width: 18px; height: 18px; object-fit: contain; }
.nv-callout-body > :first-child { margin-top: 0; }
.nv-callout-body > :last-child { margin-bottom: 0; }
.nv-toggle { border-radius: 4px; padding: 4px 8px; margin: 4px 0; }
.nv-toggle > summary { cursor: pointer; font-weight: 500; }
.nv-toggle-body { margin-top: 4px; padding-left: 16px; }
.nv-media-card { width: fit-content; max-width: 100%; margin: 12px 0; }
.nv-media-card.nv-align-left { margin-left: 0; margin-right: auto; }
.nv-media-card.nv-align-center { margin-left: auto; margin-right: auto; }
.nv-media-card.nv-align-right { margin-left: auto; margin-right: 0; }
.nv-media-card.nv-media-full { width: 100%; }
.nv-media-card img { display: block; max-width: 100%; height: auto; border-radius: 4px; }
.nv-media-card.nv-media-full img, .nv-media-card.nv-media-sized img { width: 100%; }
.nv-media-caption { margin-top: 6px; font-size: 13px; color: var(--fg-muted); }
.nv-file-card {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 5px 10px;
  margin: 4px 0;
  font-size: 14px;
}
.nv-file-icon.is-pdf {
  font-size: 10px;
  font-weight: 700;
  padding: 1px 5px;
  border-radius: 3px;
  background: var(--c-red-bg);
  color: var(--c-red-fg);
}
.nv-file-link { color: var(--fg); font-weight: 500; text-decoration: none; }
.nv-file-size { font-size: 11.5px; color: var(--fg-muted); }
.nv-inline-toc { display: flex; flex-direction: column; gap: 2px; margin: 12px 0; }
.nv-inline-toc-link { color: var(--fg-muted); font-size: 14px; padding: 2px 6px; text-decoration: none; }
.nv-inline-toc-link:hover { color: var(--fg); background: var(--bg-hover); border-radius: 4px; }
.nv-embed-card {
  display: flex;
  flex-direction: column;
  gap: 3px;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 12px 14px;
  background: var(--bg-elev);
  text-decoration: none;
  margin: 12px 0;
}
.nv-embed-kind { font-size: 10px; text-transform: uppercase; letter-spacing: 0.05em; color: var(--fg-faint); }
.nv-embed-title { font-weight: 600; color: var(--fg); }
.nv-embed-url { font-size: 12px; color: var(--fg-muted); word-break: break-all; }
.nv-embed-frame iframe { width: 100%; height: 360px; border: 0; display: block; }
.nv-math-block { overflow-x: auto; padding: 12px 0; text-align: center; }
.nv-color-gray { color: var(--c-gray-fg); } .nv-color-light-gray { color: var(--c-gray-fg); }
.nv-color-brown { color: var(--c-brown-fg); } .nv-color-orange { color: var(--c-orange-fg); }
.nv-color-yellow { color: var(--c-yellow-fg); } .nv-color-green, .nv-color-teal { color: var(--c-green-fg); }
.nv-color-blue { color: var(--c-blue-fg); } .nv-color-purple { color: var(--c-purple-fg); }
.nv-color-pink { color: var(--c-pink-fg); } .nv-color-red { color: var(--c-red-fg); }
.nv-color-gray-background, .nv-color-light-gray-background { background: var(--c-gray-bg); }
.nv-color-brown-background { background: var(--c-brown-bg); }
.nv-color-orange-background { background: var(--c-orange-bg); }
.nv-color-yellow-background { background: var(--c-yellow-bg); }
.nv-color-green-background, .nv-color-teal-background { background: var(--c-green-bg); }
.nv-color-blue-background { background: var(--c-blue-bg); }
.nv-color-purple-background { background: var(--c-purple-bg); }
.nv-color-pink-background { background: var(--c-pink-bg); }
.nv-color-red-background { background: var(--c-red-bg); }
@media (max-width: 820px) {
  .nv-export-layout { flex-direction: column; }
  .nv-export-sidebar-wrap { width: 100%; border-right: 0; border-bottom: 1px solid var(--border); }
  .nv-export-sidebar { position: static; max-height: none; }
  .nv-export-article { padding: 24px 20px 56px; }
}
@media print {
  :root { --bg: #ffffff; --bg-side: #f7f7f5; --fg: #111111; --fg-muted: #555555; --border: #dddddd; }
  .nv-export-sidebar-wrap { display: none !important; }
  .nv-export-article { max-width: none; padding: 0; }
  .nv-code-block, .nv-media-card, .nv-callout, table, tr { break-inside: avoid; }
  h1, h2, h3, h4 { break-after: avoid; }
}
`;

export const buildExportStylesheet = (): string =>
  `${THEME_VARIABLES_CSS}\n${LAYOUT_AND_PROSE_CSS}\n${WIDGETS_AND_PRINT_CSS}\n${loadOfflineKatexCss()}\n`;
