export type MermaidPreviewMode = 'code' | 'split' | 'preview';

const SECRET_OPEN_RE = /^ {0,3}:::secret(?=\s|$|:::)/;
const SECRET_CLOSE_RE = /^ {0,3}:::[ \t]*$/;
const INDENTED_CODE_RE = /^(?: {4,}| {0,3}\t)/;
const BULLET_OR_HEADING_RE = /^ {0,3}(?:[-+*](?=[ \t]|$)|#{1,6}(?=[ \t]|$)|>|```|~~~|:::|\$\$)/;
const THEMATIC_BREAK_RE = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const SETEXT_UNDERLINE_RE = /^ {0,3}(?:--+|=+)[ \t]*$/;
const ORDERED_LIST_RE = /^( {0,3}\d{1,9})([.)])(?=[ \t]|$)/;
const REF_DEF_RE = /^( {0,3})\[([^[\]]+)\]:(?=[ \t]*\S)/;

const countBacktickRun = (line: string, start: number): number => {
  let end = start;
  while (line[end] === '`') end += 1;
  return end - start;
};

const advanceBacktickState = (line: string, initialOpenLen: number): number => {
  if (line.trim() === '') return 0;
  let openLen = initialOpenLen;
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (openLen === 0 && ch === '\\') {
      i += 2;
      continue;
    }
    if (ch !== '`') {
      i += 1;
      continue;
    }
    const runLen = countBacktickRun(line, i);
    if (openLen === 0) openLen = runLen;
    else if (runLen === openLen) openLen = 0;
    i += runLen;
  }
  return openLen;
};

const escapePlainLine = (rawLine: string): string => {
  const line = INDENTED_CODE_RE.test(rawLine) ? rawLine.replace(/^[ \t]+/, '') : rawLine;
  if (BULLET_OR_HEADING_RE.test(line) || THEMATIC_BREAK_RE.test(line) || SETEXT_UNDERLINE_RE.test(line)) {
    return line.replace(/^( {0,3})(.)/, '$1\\$2');
  }
  if (ORDERED_LIST_RE.test(line)) {
    return line.replace(ORDERED_LIST_RE, '$1\\$2');
  }
  if (REF_DEF_RE.test(line)) {
    return line.replace(REF_DEF_RE, '$1\\[$2]:');
  }
  return line;
};

const stepSecretDepth = (line: string, depth: number): { nextDepth: number; insideSecret: boolean } => {
  if (SECRET_OPEN_RE.test(line)) return { nextDepth: depth + 1, insideSecret: true };
  if (depth > 0 && SECRET_CLOSE_RE.test(line)) return { nextDepth: depth - 1, insideSecret: true };
  return { nextDepth: depth, insideSecret: depth > 0 };
};

export const escapeParagraphMarkdown = (text: string): string => {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  let secretDepth = 0;
  let openBacktickLen = 0;
  for (const line of lines) {
    const secret = stepSecretDepth(line, secretDepth);
    secretDepth = secret.nextDepth;
    if (secret.insideSecret) {
      out.push(line);
      continue;
    }
    if (openBacktickLen > 0) {
      const prev = out.at(-1);
      if (prev !== undefined && line.trim() !== '') out[out.length - 1] = `${prev} ${line}`;
      else out.push(line);
      openBacktickLen = advanceBacktickState(line, openBacktickLen);
      continue;
    }
    const escaped = escapePlainLine(line);
    out.push(escaped);
    openBacktickLen = advanceBacktickState(escaped, 0);
  }
  return out.join('\n');
};

export const normalizeMermaidPreviewMode = (raw: unknown): MermaidPreviewMode | null => {
  if (raw === 'preview') return 'preview';
  if (raw === 'split_view' || raw === 'split') return 'split';
  if (raw === 'code') return 'code';
  return null;
};

export const formatCodeBlockMarkdown = (lang: string, code: string, previewFormat?: unknown): string => {
  const normalizedLang = lang.trim().toLowerCase();
  const mode =
    normalizedLang === 'mermaid' || normalizedLang === 'mmd' ? normalizeMermaidPreviewMode(previewFormat) : null;
  const info = mode ? `${lang} mode=${mode}` : lang;
  return `\`\`\`${info}\n${code}\n\`\`\``;
};
