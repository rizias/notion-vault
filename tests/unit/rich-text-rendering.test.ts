import { describe, expect, it } from 'vitest';
import { type OfficialRenderTarget, renderOfficialBlocks } from '../../src/drivers/official/blocks.js';
import { joinRichText } from '../../src/drivers/official/properties.js';
import { type BlockRenderContext, renderDatabaseBlock } from '../../src/drivers/session/blockMedia.js';
import { renderNotionBlocksToMarkdown } from '../../src/drivers/session/blocks.js';
import { renderRichText } from '../../src/drivers/session/richText.js';
import { renderPageMarkdown } from '../../src/markdown/index.js';

const origin = 'https://example.test';
const id = '00000000-0000-4000-8000-000000000abc';

describe('session rich text', () => {
  it('joins consecutive bold fragments without a Markdown seam', () => {
    const text = renderRichText(
      [
        ['4. Блок информации об оплате', [['b']]],
        ['COM-1. PAIN', [['b']]],
      ],
      origin,
      new Set(),
    );
    expect(text).toBe('**4. Блок информации об оплатеCOM-1. PAIN**');
    expect(text).not.toContain('****');
  });

  it('compares stylistic marks independent of order and preserves whitespace and color boundaries', () => {
    const parts = [
      ['A ', [['i']]],
      ['B', [['i']]],
      [' and'],
      [' '],
      ['C', [['b'], ['h', 'red']]],
      ['D', [['h', 'red'], ['b']]],
      ['E', [['h', 'blue']]],
      ['F', [['h', 'blue']]],
      ['G', [['h', 'red']]],
    ];
    expect(renderRichText(parts, origin, new Set())).toBe(
      '*A B* and {{color:red|**CD**}}{{color:blue|EF}}{{color:red|G}}',
    );
    expect(parts[0]?.[0]).toBe('A ');
  });

  it('preserves repeated links, mentions, equations and unknown marks as separate runs', () => {
    const links = new Set<string>();
    const parts = [
      ['A', [['a', origin]]],
      ['B', [['a', origin]]],
      ['‣', [['p', id]]],
      ['‣', [['p', id]]],
      ['‣', [['u', 'alice']]],
      ['‣', [['u', 'alice']]],
      ['‣', [['‣', ['u', 'bob']]]],
      ['‣', [['‣', ['u', 'bob']]]],
      ['x', [['e', 'x']]],
      ['x', [['e', 'x']]],
      ['C ', [['b'], ['future']]],
      ['D', [['b'], ['future']]],
    ];
    const pageLink = `[${id}](notion-page:${id})`;
    expect(renderRichText(parts, origin, links)).toBe(
      `[A](${origin})[B](${origin})${pageLink}${pageLink}@alice@alice@bob@bob$x$$x$**C** **D**`,
    );
    expect([...links]).toEqual([id]);
  });
});

describe('official rich text', () => {
  it('coalesces plain text with normalized matching annotations and keeps different colors separate', () => {
    const annotations = { bold: true, underline: true, italic: true, code: true, strikethrough: true, color: 'red' };
    const parts = [
      { type: 'text', plain_text: 'A', annotations: { bold: true } },
      { plain_text: ' B', href: null, annotations: { italic: false, color: 'default', bold: true } },
      { plain_text: 'C', annotations },
      { plain_text: 'D', annotations },
      { plain_text: 'E', annotations: { ...annotations, color: 'blue' } },
      { plain_text: 42, annotations: { bold: true } },
    ];
    expect(joinRichText(parts)).toBe('**A B**{{color:red|++~~***`CD`***~~++}}{{color:blue|++~~***`E`***~~++}}');
    expect(parts[0]?.plain_text).toBe('A');
  });

  it('keeps links, page mentions and equations between identically annotated runs', () => {
    const links = new Set<string>();
    const annotations = { bold: true };
    const text = { type: 'text', plain_text: 'A', annotations };
    const parts = [
      text,
      { ...text, href: origin },
      text,
      { type: 'mention', mention: { type: 'page', page: { id } }, plain_text: 'Page', annotations },
      text,
      { type: 'equation', equation: { expression: 'x' }, annotations },
      text,
    ];
    expect(joinRichText(parts, links)).toBe(`**A**[**A**](${origin})**A**[Page](notion-page:${id})**A**$x$**A**`);
    expect([...links]).toEqual([id]);
  });
});

describe('untitled inline database blocks', () => {
  it('keeps the session collection ID only in the reference and marker', () => {
    const ctx: BlockRenderContext = {
      rootId: 'host',
      map: { block: {}, collection: { [id]: { name: [] } } },
      origin,
      visited: new Set(),
      lines: [],
      children: new Set(),
      links: new Set(),
      assets: [],
      databases: [],
    };
    renderDatabaseBlock({ id: 'block', type: 'collection_view', collection_id: id, properties: { title: [] } }, ctx);
    expect(ctx.databases[0]).toMatchObject({ id, title: '' });
    expect(ctx.lines).toEqual([`:::database ${id}`]);
  });

  it('keeps the official child database ID separate from its missing title', () => {
    const target: OfficialRenderTarget = {
      lines: [],
      children: [],
      links: new Set(),
      assets: [],
      databases: [],
      blocks: [],
    };
    renderOfficialBlocks([{ id, type: 'child_database', child_database: {} }], target);
    expect(target.databases[0]).toMatchObject({ id, title: '' });
    expect(target.lines).toEqual([`:::database ${id}`]);
  });
});

describe('Mermaid preview formats and literal plain-text markers', () => {
  it.each([
    ['preview', '```Mermaid mode=preview\ngraph TD\nA-->B\n```'],
    ['split_view', '```Mermaid mode=split\ngraph TD\nA-->B\n```'],
    ['code', '```Mermaid mode=code\ngraph TD\nA-->B\n```'],
    [undefined, '```Mermaid\ngraph TD\nA-->B\n```'],
  ])('preserves Notion code_preview_format=%s on Mermaid code blocks', (previewFormat, expected) => {
    const rendered = renderNotionBlocksToMarkdown(
      'root-1',
      {
        block: {
          'root-1': { id: 'root-1', type: 'page', content: ['code-1'] },
          'code-1': {
            id: 'code-1',
            type: 'code',
            properties: { language: [['Mermaid']], title: [['graph TD\nA-->B']] },
            format: { code_preview_format: previewFormat },
          },
        },
        collection: {},
      },
      origin,
    );
    expect(rendered.markdown).toBe(expected);
  });

  it.each([
    ['-', '\\-', '<p>-</p>'],
    ['- note', '\\- note', '<p>- note</p>'],
    ['1. step', '1\\. step', '<p>1. step</p>'],
    ['---', '\\---', '<p>---</p>'],
    ['# tag', '\\# tag', '<p># tag</p>'],
    ['> quote', '\\> quote', '<p>&gt; quote</p>'],
    ['**bold** *em* ~~del~~ ++ins++', '**bold** *em* ~~del~~ ++ins++', '<p><strong>bold</strong>'],
  ])('escapes plain-text session block %s without breaking inline formatting', (raw, expectedMd, expectedHtml) => {
    const rendered = renderNotionBlocksToMarkdown(
      'root-2',
      {
        block: {
          'root-2': { id: 'root-2', type: 'page', content: ['toggle-1'] },
          'toggle-1': {
            id: 'toggle-1',
            type: 'sub_header',
            format: { toggleable: true },
            properties: { title: [['Flowchart']] },
            content: ['txt-1'],
          },
          'txt-1': { id: 'txt-1', type: 'text', properties: { title: [[raw]] } },
        },
        collection: {},
      },
      origin,
    );
    expect(rendered.markdown).toContain(`\n\n${expectedMd}\n\n:::`);
    const html = renderPageMarkdown(rendered.markdown).html;
    expect(html).toContain(expectedHtml);
    expect(html).not.toContain('<ul>');
    expect(html).not.toContain('<ol>');
  });

  it('escapes literal dash paragraph blocks in the official driver', () => {
    const target: OfficialRenderTarget = {
      lines: [],
      children: [],
      links: new Set(),
      assets: [],
      databases: [],
      blocks: [],
    };
    renderOfficialBlocks(
      [
        {
          id: 'p-dash',
          type: 'paragraph',
          paragraph: { rich_text: [{ type: 'text', plain_text: '-' }] },
        },
      ],
      target,
    );
    expect(target.lines).toEqual(['\\-']);
    const html = renderPageMarkdown(target.lines.join('\n\n')).html;
    expect(html.trim()).toBe('<p>-</p>');
  });

  it.each([
    [['-', [['b']]], '<strong>-</strong>'],
    [['-', [['i']]], '<em>-</em>'],
    [['---', [['b']]], '<strong>---</strong>'],
    [['    -'], '-'],
    [['\t-'], '-'],
    [['[task]: complete'], '[task]: complete'],
    [['[12:30]: Lunch'], '[12:30]: Lunch'],
    [['-\r\nnext'], '<p>-'],
    [['1.\r\nstep'], '<p>1.'],
    [['---\r\nbody'], '<p>---'],
    [['#\r\nhello'], '<p>#'],
    [['x\n2. next', [['c']]], '<code>x 2. next</code>'],
    [['x\n1. next', [['c']]], '<code>x 1. next</code>'],
    [['x\n- item', [['c']]], '<code>x - item</code>'],
  ])('preserves formatting and escapes tricky session plain-text blocks: %j', (part, expectedHtml) => {
    const rendered = renderNotionBlocksToMarkdown(
      'root-edge',
      {
        block: {
          'root-edge': { id: 'root-edge', type: 'page', content: ['txt-e'] },
          'txt-e': { id: 'txt-e', type: 'text', properties: { title: [part] } },
        },
        collection: {},
      },
      origin,
    );
    const html = renderPageMarkdown(rendered.markdown).html;
    expect(html).toContain(expectedHtml);
    expect(html).not.toContain('<ul>');
    expect(html).not.toContain('<ol>');
    expect(html).not.toContain('<pre>');
    expect(html).not.toContain('<hr>');
    expect(html).not.toContain('<h1>');
    expect(html).not.toContain('2\\. next');
    expect(html).not.toContain('1\\. next');
  });

  it('preserves bold dashes, CRLF markers, multiline inline code, and reference lines in official driver', () => {
    const target: OfficialRenderTarget = {
      lines: [],
      children: [],
      links: new Set(),
      assets: [],
      databases: [],
      blocks: [],
    };
    renderOfficialBlocks(
      [
        {
          id: 'p-1',
          type: 'paragraph',
          paragraph: { rich_text: [{ type: 'text', plain_text: '-', annotations: { bold: true } }] },
        },
        {
          id: 'p-2',
          type: 'paragraph',
          paragraph: { rich_text: [{ type: 'text', plain_text: '-\r\nnext' }] },
        },
        {
          id: 'p-3',
          type: 'paragraph',
          paragraph: { rich_text: [{ type: 'text', plain_text: 'x\n2. next', annotations: { code: true } }] },
        },
        {
          id: 'p-4',
          type: 'paragraph',
          paragraph: { rich_text: [{ type: 'text', plain_text: '[task]: complete' }] },
        },
      ],
      target,
    );
    const html = renderPageMarkdown(target.lines.join('\n\n')).html;
    expect(html).toContain('<strong>-</strong>');
    expect(html).toContain('<p>-\nnext</p>');
    expect(html).toContain('<code>x 2. next</code>');
    expect(html).toContain('<p>[task]: complete</p>');
    expect(html).not.toContain('<ul>');
    expect(html).not.toContain('2\\. next');
    expect(html).not.toContain('1\\. next');
  });
});
