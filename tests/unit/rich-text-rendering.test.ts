import { describe, expect, it } from 'vitest';
import { type OfficialRenderTarget, renderOfficialBlocks } from '../../src/drivers/official/blocks.js';
import { joinRichText } from '../../src/drivers/official/properties.js';
import { type BlockRenderContext, renderDatabaseBlock } from '../../src/drivers/session/blockMedia.js';
import { renderRichText } from '../../src/drivers/session/richText.js';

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
