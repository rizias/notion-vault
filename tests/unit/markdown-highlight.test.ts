import { describe, expect, it } from 'vitest';
import { highlightCode, looksLikePropertiesFile, normalizeCodeLanguage } from '../../src/markdown/rules.js';
import { extractLineContext } from '../../src/secrets/boundaries.js';

describe('markdown syntax highlighting and line context', () => {
  it('normalizes multi-word Notion fence labels and aliases', () => {
    expect(normalizeCodeLanguage('Plain Text')).toBe('plaintext');
    expect(normalizeCodeLanguage('C++')).toBe('cpp');
    expect(normalizeCodeLanguage('C#')).toBe('csharp');
    expect(normalizeCodeLanguage('Objective C')).toBe('objectivec');
    expect(normalizeCodeLanguage('Visual Basic')).toBe('vbnet');
    expect(normalizeCodeLanguage('Java')).toBe('java');
  });

  it('detects properties snippets tagged as Java without misclassifying Java code', () => {
    const propsSnippet = ['# local config', 'db.host=localhost', 'db.port=5432', 'api.token=demo-value'].join('\n');
    const javaSnippet = 'public class App {\n  private final String name = "demo";\n}';
    expect(looksLikePropertiesFile(propsSnippet)).toBe(true);
    expect(looksLikePropertiesFile(javaSnippet)).toBe(false);
    const propsHtml = highlightCode(propsSnippet, 'Java');
    expect(propsHtml).toContain('hljs-comment');
    expect(propsHtml).toContain('hljs-attr');
    expect(propsHtml).toContain('hljs-string');
    const javaHtml = highlightCode(javaSnippet, 'Java');
    expect(javaHtml).toContain('hljs-keyword');
  });

  it('extracts unmasked line context with 1-based line number', () => {
    const val = ['synth', 'value', '001'].join('-');
    const md = `first line\nsecond line\napi.key=${val}\nfourth line`;
    const start = md.indexOf(val);
    const end = start + val.length;
    const ctx = extractLineContext(md, start, end);
    expect(ctx.lineNumber).toBe(3);
    expect(ctx.lineContext).toBe(`api.key=${val}`);
    expect(ctx.lineContext.slice(ctx.lineMatchStart, ctx.lineMatchEnd)).toBe(val);
  });
});
