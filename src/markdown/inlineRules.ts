import type { MarkdownIt as MarkdownItInstance, Token } from 'markdown-it';
import { findClosingDoubleBrace } from './inlinePlugins.js';

export const NOTION_COLOR_SET = new Set([
  'default',
  'default_background',
  'gray',
  'light_gray',
  'brown',
  'orange',
  'yellow',
  'green',
  'teal',
  'blue',
  'purple',
  'pink',
  'red',
  'gray_background',
  'light_gray_background',
  'brown_background',
  'orange_background',
  'yellow_background',
  'green_background',
  'teal_background',
  'blue_background',
  'purple_background',
  'pink_background',
  'red_background',
]);

const registerBraceInlineRule = (md: MarkdownItInstance, prefix: string, isColor: boolean): void => {
  const ruleName = isColor ? 'nv_color_inline' : 'nv_secret_inline';
  md.inline.ruler.before('escape', ruleName, (state, silent) => {
    if (!state.src.startsWith(prefix, state.pos)) return false;
    const close = findClosingDoubleBrace(state.src, state.pos + prefix.length, state.posMax);
    if (close === -1 || close + 2 > state.posMax) return false;
    const inner = state.src.slice(state.pos + prefix.length, close);
    if (!isColor) {
      if (!silent) state.push('nv_secret_inline', 'span', 0).content = inner;
      state.pos = close + 2;
      return true;
    }
    const sep = inner.indexOf('|');
    const color = sep === -1 ? '' : inner.slice(0, sep).trim();
    if (!NOTION_COLOR_SET.has(color)) return false;
    if (!silent) {
      const token = state.push('nv_color_inline', 'span', 0);
      token.info = color;
      token.content = inner.slice(sep + 1);
    }
    state.pos = close + 2;
    return true;
  });
};

export const registerRichInlineRules = (md: MarkdownItInstance): void => {
  registerBraceInlineRule(md, '{{secret:', false);
  registerBraceInlineRule(md, '{{color:', true);
  md.inline.ruler.before('text', 'nv_br_tag', (state, silent) => {
    const match = /^<br\s*\/?>/i.exec(state.src.slice(state.pos, state.posMax));
    if (!match) return false;
    if (!silent) state.push('hardbreak', 'br', 0);
    state.pos += match[0].length;
    return true;
  });
  md.inline.ruler.before('escape', 'nv_underline', (state, silent) => {
    if (!state.src.startsWith('++', state.pos)) return false;
    const close = state.src.indexOf('++', state.pos + 2);
    if (close <= state.pos + 2 || close + 2 > state.posMax) return false;
    if (!silent) state.push('nv_underline', 'u', 0).content = state.src.slice(state.pos + 2, close);
    state.pos = close + 2;
    return true;
  });
  md.inline.ruler.after('backticks', 'nv_math_inline', (state, silent) => {
    if (state.src[state.pos] !== '$' || state.src[state.pos + 1] === '$') return false;
    const rest = state.src.slice(state.pos + 1, state.posMax);
    const closeRel = rest.indexOf('$');
    if (closeRel <= 0 || /^\s|\s$/.test(rest.slice(0, closeRel))) return false;
    const expr = rest.slice(0, closeRel);
    if (expr.includes('\n')) return false;
    if (!silent) state.push('nv_math_inline', 'span', 0).content = expr;
    state.pos += closeRel + 2;
    return true;
  });
};

const SIMPLE_TEXT_TOKENS = new Set(['text', 'code_inline', 'nv_math_inline']);
const NESTED_TEXT_TOKENS = new Set(['nv_color_inline', 'nv_underline']);

const tokenPlainText = (child: Token, md?: MarkdownItInstance): string => {
  if (child.type === 'softbreak' || child.type === 'hardbreak') return ' ';
  if (SIMPLE_TEXT_TOKENS.has(child.type)) return child.content;
  if (!NESTED_TEXT_TOKENS.has(child.type)) return '';
  const inner = md ? (md.parseInline(child.content, {})[0]?.children ?? null) : null;
  return inner ? plainTextFromTokens(inner, md) : child.content;
};

export const plainTextFromTokens = (children: readonly Token[] | null, md?: MarkdownItInstance): string =>
  children ? children.map((child) => tokenPlainText(child, md)).join('') : '';
