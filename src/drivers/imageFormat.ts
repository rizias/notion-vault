const MIN_IMAGE_WIDTH = 16;
const MAX_IMAGE_WIDTH = 4096;

const VALID_ALIGNS = new Set(['left', 'center', 'right']);

const collectUnmatchedBracketIndices = (text: string): Set<number> => {
  const unmatched = new Set<number>();
  const stack: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '[') {
      stack.push(i);
      continue;
    }
    if (ch !== ']') continue;
    if (stack.length === 0) unmatched.add(i);
    else stack.pop();
  }
  for (const idx of stack) unmatched.add(idx);
  return unmatched;
};

export const escapeUnbalancedBrackets = (text: string): string => {
  const unmatched = collectUnmatchedBracketIndices(text);
  if (unmatched.size === 0) return text;
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? '';
    out += unmatched.has(i) ? `\\${ch}` : ch;
  }
  return out;
};

export const formatImageCaptionMarkdown = (richCaption: string): string => {
  const trimmed = richCaption.trim();
  if (trimmed === '') return '';
  return escapeUnbalancedBrackets(trimmed.replace(/\r\n?/g, '<br>').replace(/\n/g, '<br>'));
};

export const buildImageLayoutQuery = (format?: Record<string, unknown>): string => {
  if (format?.block_full_width === true || format?.block_page_width === true) return '?fullWidth=1';
  const rawAlign = typeof format?.block_alignment === 'string' ? format.block_alignment.toLowerCase() : '';
  const align = VALID_ALIGNS.has(rawAlign) ? rawAlign : 'center';
  const params = new URLSearchParams({ align });
  const rawWidth = format?.block_width;
  if (typeof rawWidth === 'number' && Number.isFinite(rawWidth) && rawWidth >= MIN_IMAGE_WIDTH) {
    params.set('width', String(Math.min(MAX_IMAGE_WIDTH, Math.round(rawWidth))));
  }
  return `?${params.toString()}`;
};
