export type MermaidPreviewMode = 'code' | 'split' | 'preview';

const BULLET_OR_HEADING_RE = /^[ \t]{0,3}(?:[-+*](?=[ \t]|$)|#{1,6}(?=[ \t]|$)|>|```|~~~|:::|\$\$)/;
const RULE_OR_SETEXT_RE = /^[ \t]{0,3}(?:(?:[-*_][ \t]*){3,}|--+[ \t]*|=+[ \t]*)$/;
const ORDERED_LIST_RE = /^([ \t]{0,3}\d{1,9})([.)])(?=[ \t]|$)/;

const escapeParagraphLine = (line: string): string => {
  if (BULLET_OR_HEADING_RE.test(line) || RULE_OR_SETEXT_RE.test(line)) {
    return line.replace(/^([ \t]{0,3})(.)/, '$1\\$2');
  }
  if (ORDERED_LIST_RE.test(line)) {
    return line.replace(ORDERED_LIST_RE, '$1\\$2');
  }
  return line;
};

export const escapeParagraphMarkdown = (text: string): string => text.split('\n').map(escapeParagraphLine).join('\n');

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
