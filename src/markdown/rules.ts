import hljs from 'highlight.js';
import katex from 'katex';
import type { MarkdownIt as MarkdownItInstance } from 'markdown-it';
import { collectCodeLineRanges } from './codeRanges.js';
import { NOTION_COLOR_SET, plainTextFromTokens, registerRichInlineRules } from './inlineRules.js';
import { highlightMermaidCode } from './mermaidHighlight.js';

export { NOTION_COLOR_SET, plainTextFromTokens, registerRichInlineRules };

const CONTAINER_RE = /^:::(secret|toggle|callout|columns|column|embed)(?:\s+(.*))?$/;

interface FenceScanState {
  src: string;
  bMarks: number[];
  tShift: number[];
  eMarks: number[];
  sCount: number[];
  blkIndent: number;
  getLines(begin: number, end: number, indent: number, keepLastLF: boolean): string;
}

const stepContainerDepth = (trimmed: string, depth: number): number => {
  if (CONTAINER_RE.test(trimmed)) return depth + 1;
  return trimmed === ':::' ? depth - 1 : depth;
};

const isLineInRanges = (lineIdx: number, ranges: readonly { start: number; end: number }[]): boolean =>
  ranges.some((r) => lineIdx >= r.start && lineIdx < r.end);

const findClosingFence = (scan: FenceScanState, start: number, end: number): number => {
  const codeRanges = collectCodeLineRanges(scan.getLines(start + 1, end, scan.blkIndent, false));
  let depth = 1;
  for (let line = start + 1; line < end; line += 1) {
    if (isLineInRanges(line - (start + 1), codeRanges)) continue;
    if ((scan.sCount[line] ?? 0) - scan.blkIndent >= 4) continue;
    const pos = (scan.bMarks[line] ?? 0) + (scan.tShift[line] ?? 0);
    depth = stepContainerDepth(scan.src.slice(pos, scan.eMarks[line] ?? 0).trim(), depth);
    if (depth === 0) return line;
  }
  return -1;
};

const NOTION_LANG_ALIASES: Record<string, string> = {
  'plain text': 'plaintext',
  text: 'plaintext',
  'c++': 'cpp',
  'c#': 'csharp',
  'f#': 'fsharp',
  'objective c': 'objectivec',
  'visual basic': 'vbnet',
  shell: 'bash',
  properties: 'properties',
  'java properties': 'properties',
  mmd: 'mermaid',
};

export type MermaidViewMode = 'code' | 'split' | 'preview';

export interface ParsedCodeFenceInfo {
  displayLang: string;
  cssLang: string;
  mermaidMode: MermaidViewMode | null;
}

const MERMAID_MODE_RE = /^mode=(code|split|preview)$/i;

const escapeHtmlBasic = (raw: string): string =>
  raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');

const parseMermaidModeToken = (raw: string): MermaidViewMode | null => {
  const lower = raw.toLowerCase();
  if (lower === 'code' || lower === 'split' || lower === 'preview') return lower;
  return null;
};

export const parseCodeFenceInfo = (info: string): ParsedCodeFenceInfo => {
  const trimmed = info.trim();
  const parts = trimmed.split(/\s+/).filter(Boolean);
  const firstToken = parts[0] ?? '';
  if (normalizeCodeLanguage(firstToken) !== 'mermaid') {
    const cssLang = normalizeCodeLanguage(trimmed).replace(/[^a-z0-9_-]/g, '') || 'plaintext';
    return { displayLang: trimmed, cssLang, mermaidMode: null };
  }
  let parsedMode: MermaidViewMode | null = null;
  const langParts: string[] = [firstToken];
  for (const part of parts.slice(1)) {
    const modeMatch = MERMAID_MODE_RE.exec(part);
    if (modeMatch?.[1] && parsedMode === null) {
      parsedMode = parseMermaidModeToken(modeMatch[1]);
      continue;
    }
    langParts.push(part);
  }
  return { displayLang: langParts.join(' '), cssLang: 'mermaid', mermaidMode: parsedMode ?? 'split' };
};

const JAVA_STRUCTURE_RE =
  /\b(?:public|private|protected|class|interface|enum|package|import|void|return|static|final)\b|[{};]\s*$/m;
const PROP_LINE_RE = /^[A-Za-z0-9_.-]+\s*=\s*.*$/;

export const looksLikePropertiesFile = (code: string): boolean => {
  if (JAVA_STRUCTURE_RE.test(code)) return false;
  const nonComment = code
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#') && !line.startsWith('!'));
  if (nonComment.length === 0) return false;
  const propCount = nonComment.filter((line) => PROP_LINE_RE.test(line)).length;
  return propCount >= 2 || propCount / nonComment.length >= 0.5;
};

export const normalizeCodeLanguage = (lang: string): string => {
  const full = lang.trim().toLowerCase().replace(/\s+/g, ' ');
  if (full === '') return '';
  if (NOTION_LANG_ALIASES[full]) return NOTION_LANG_ALIASES[full];
  const firstToken = full.split(' ')[0] ?? '';
  return NOTION_LANG_ALIASES[firstToken] ?? firstToken;
};

export const highlightCode = (code: string, lang: string): string => {
  const resolved = normalizeCodeLanguage(lang);
  if (resolved === '') return '';
  if (resolved === 'mermaid') return highlightMermaidCode(code, escapeHtmlBasic);
  const target = resolved === 'java' && looksLikePropertiesFile(code) ? 'properties' : resolved;
  if (!hljs.getLanguage(target)) return '';
  try {
    return hljs.highlight(code, { language: target, ignoreIllegals: true }).value;
  } catch {
    return '';
  }
};

const matchVideoEmbed = (u: URL): string | null => {
  if (/^(www\.)?(youtube\.com|youtu\.be)$/i.test(u.hostname)) {
    const id = u.hostname.toLowerCase() === 'youtu.be' ? u.pathname.slice(1) : u.searchParams.get('v');
    return id && /^[a-zA-Z0-9_-]{6,20}$/.test(id) ? `https://www.youtube.com/embed/${id}` : null;
  }
  if (/(^|\.)vimeo\.com$/i.test(u.hostname)) {
    const id = u.pathname.match(/\/(\d{6,12})/)?.[1];
    return id ? `https://player.vimeo.com/video/${id}` : null;
  }
  return null;
};

const matchAppEmbed = (u: URL): string | null => {
  if (/(^|\.)figma\.com$/i.test(u.hostname)) {
    return `https://www.figma.com/embed?embed_host=notionvault&url=${encodeURIComponent(u.href)}`;
  }
  if (/(^|\.)loom\.com$/i.test(u.hostname) && u.pathname.includes('/share/')) {
    const id = u.pathname.split('/share/')[1]?.split('/')[0] ?? '';
    return /^[a-zA-Z0-9_-]{6,64}$/.test(id) ? `https://www.loom.com/embed/${id}` : null;
  }
  if (/(^|\.)codepen\.io$/i.test(u.hostname) && u.pathname.includes('/pen/')) {
    return u.href.replace('/pen/', '/embed/');
  }
  return null;
};

export const safeEmbedIframeUrl = (rawUrl: string): string | null => {
  try {
    const u = new URL(rawUrl);
    return u.protocol === 'https:' ? (matchVideoEmbed(u) ?? matchAppEmbed(u)) : null;
  } catch {
    return null;
  }
};

export const renderKatexSafe = (expr: string, displayMode: boolean): string =>
  katex.renderToString(expr.trim(), { displayMode, throwOnError: false, strict: 'ignore' });

const lineText = (state: FenceScanState, line: number): string =>
  state.src.slice((state.bMarks[line] ?? 0) + (state.tShift[line] ?? 0), state.eMarks[line] ?? 0);

const findMathCloseLine = (state: FenceScanState, startLine: number, endLine: number): number => {
  for (let line = startLine + 1; line < endLine; line += 1) {
    if (lineText(state, line).trim() === '$$') return line;
  }
  return -1;
};

const registerDatabaseBlockRule = (md: MarkdownItInstance): void => {
  md.block.ruler.before(
    'fence',
    'nv_database',
    (state, startLine, _endLine, silent) => {
      const match = /^:::database\s+([a-z0-9_-]+)\s*$/i.exec(lineText(state, startLine));
      if (!match?.[1]) return false;
      if (silent) return true;
      const tok = state.push('nv_database', 'div', 0);
      tok.content = match[1];
      tok.map = [startLine, startLine + 1];
      state.line = startLine + 1;
      return true;
    },
    { alt: ['paragraph', 'reference', 'blockquote', 'list'] },
  );
};

const registerMathBlockRule = (md: MarkdownItInstance): void => {
  md.block.ruler.before('fence', 'nv_math_block', (state, startLine, endLine, silent) => {
    const first = lineText(state, startLine).trim();
    if (!first.startsWith('$$')) return false;
    if (first.length > 2 && first.endsWith('$$')) {
      if (!silent) {
        const tok = state.push('nv_math_block', 'div', 0);
        tok.content = first.slice(2, -2);
        tok.map = [startLine, startLine + 1];
      }
      state.line = startLine + 1;
      return true;
    }
    const closeLine = findMathCloseLine(state, startLine, endLine);
    if (closeLine === -1) return false;
    if (!silent) {
      const tok = state.push('nv_math_block', 'div', 0);
      tok.content = state.getLines(startLine + 1, closeLine, state.blkIndent, false);
      tok.map = [startLine, closeLine + 1];
    }
    state.line = closeLine + 1;
    return true;
  });
};

const registerContainerBlockRule = (md: MarkdownItInstance): void => {
  md.block.ruler.before(
    'fence',
    'nv_container',
    (state, startLine, endLine, silent) => {
      const match = CONTAINER_RE.exec(lineText(state, startLine));
      if (!match?.[1]) return false;
      const closeLine = findClosingFence(state, startLine, endLine);
      if (closeLine === -1) return false;
      if (silent) return true;
      const [kind, info] = [match[1], (match[2] ?? '').trim()];
      if (kind === 'secret' || kind === 'embed') {
        const token = state.push(`nv_${kind}_block`, 'div', 0);
        token.info = info;
        token.content = state.getLines(startLine + 1, closeLine, state.blkIndent, false);
        token.map = [startLine, closeLine + 1];
        state.line = closeLine + 1;
        return true;
      }
      const tag = kind === 'toggle' ? 'details' : 'div';
      const openTok = state.push(`nv_${kind}_open`, tag, 1);
      openTok.info = info;
      openTok.map = [startLine, startLine + 1];
      const [oldParent, oldLineMax] = [state.parentType, state.lineMax];
      state.parentType = 'container';
      state.lineMax = closeLine;
      state.md.block.tokenize(state, startLine + 1, closeLine);
      state.parentType = oldParent;
      state.lineMax = oldLineMax;
      state.push(`nv_${kind}_close`, tag, -1);
      state.line = closeLine + 1;
      return true;
    },
    { alt: ['paragraph', 'reference', 'blockquote', 'list'] },
  );
};

export const registerRichBlockRules = (md: MarkdownItInstance): void => {
  registerDatabaseBlockRule(md);
  registerMathBlockRule(md);
  registerContainerBlockRule(md);
  md.block.ruler.before('paragraph', 'nv_toc', (state, startLine, _endLine, silent) => {
    if (!/^\[\[TOC\]\]\s*$/.test(lineText(state, startLine))) return false;
    if (!silent) state.push('nv_toc', 'nav', 0);
    state.line = startLine + 1;
    return true;
  });
  md.block.ruler.before('paragraph', 'nv_breadcrumb', (state, startLine, _endLine, silent) => {
    if (!/^\[\[BREADCRUMB\]\]\s*$/.test(lineText(state, startLine))) return false;
    if (!silent) state.push('nv_breadcrumb', 'nav', 0);
    state.line = startLine + 1;
    return true;
  });
};
