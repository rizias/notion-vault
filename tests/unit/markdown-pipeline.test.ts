import { describe, expect, it } from 'vitest';
import {
  expandMatchedDelims,
  extractDatabaseMarkerIds,
  extractNotionPageLinkIds,
  highlightSecretPhrasesHtml,
  projectVisibleMarkdown,
  renderPageMarkdown,
  rewriteMarkdownOutsideCode,
  transformCleanExportHtmlFragment,
} from '../../src/markdown/index.js';

describe('src/markdown unified pipeline', () => {
  it.each([
    [':::database db-one\n\n:::database db-two', ['db-one', 'db-two']],
    ['```md\n:::database inside-fence\n```\n:::database outside-id', ['outside-id']],
    ['> ```md\n> :::database quoted-fence\n> ```\n:::database live-id', ['live-id']],
    ['Inline `:::database inline-code` and :::database real-id', ['real-id']],
  ])('extracts database markers outside code: %s', (markdown, expected) => {
    expect(extractDatabaseMarkerIds(markdown)).toEqual(expected);
  });

  it('rewrites inline text outside fenced and inline code spans only', () => {
    const src = ['Hello foo', '```ts', 'const x = "foo";', '```', 'Keep `foo` and change foo.'].join('\n');
    const out = rewriteMarkdownOutsideCode(src, (chunk) => chunk.replaceAll('foo', 'BAR'));
    expect(out).toBe(['Hello BAR', '```ts', 'const x = "foo";', '```', 'Keep `foo` and change BAR.'].join('\n'));
  });

  it('projects visible markdown offsets and expands wrapping delimiters', () => {
    const md = 'See **secret token** and `code`.';
    const proj = projectVisibleMarkdown(md);
    expect(proj.text).toBe('See secret token and code.');
    const start = proj.offsets[4] ?? 0;
    const end = proj.ends[15] ?? 0;
    expect(expandMatchedDelims(start, end, proj.pairs)).toEqual({ start: 4, end: 20 });
  });

  it('preserves unmatched backticks without dropping them or inverting delimiter pairs', () => {
    const lone = projectVisibleMarkdown('secret ` value');
    expect(lone.text).toBe('secret ` value');
    expect(lone.pairs).toEqual([]);
    const pair = projectVisibleMarkdown('a `` b secret');
    expect(pair.text).toBe('a `` b secret');
    expect(pair.pairs).toEqual([]);
    const rewritten = rewriteMarkdownOutsideCode('a ` b foo', (chunk) => chunk.replaceAll('foo', 'BAR'));
    expect(rewritten).toBe('a ` b BAR');
  });

  it('highlights secret phrases across formatted HTML and inside highlight.js code blocks via parse5', () => {
    const md = ['Meet **Ivanov** *Sergey*.', '', '```ts', 'const owner = "Ivanov Sergey";', '```'].join('\n');
    const rendered = renderPageMarkdown(md);
    const highlighted = highlightSecretPhrasesHtml(rendered.html, [
      { id: 'p-1', pageId: 'page-1', phrase: 'Ivanov Sergey' },
      { id: 'g-1', pageId: null, phrase: 'Sergey' },
    ]);
    expect(highlighted).toContain('class="nv-secret-phrase"');
    expect(highlighted).toContain('data-secret-phrase-id="p-1"');
    expect(highlighted).toContain('data-secret-scope="page"');
    expect(highlighted).toContain('hljs');
    expect(highlighted.match(/<mark class="nv-secret-phrase"/g)?.length).toBeGreaterThanOrEqual(3);
  });

  it('skips katex, svg, mark, and nv-secret containers during parse5 phrase highlighting', () => {
    const markup =
      '<p>Open TOKEN</p>' +
      '<div class="nv-secret-block"><pre>TOKEN</pre></div>' +
      '<span class="katex"><span>TOKEN</span></span>' +
      '<svg><text>TOKEN</text></svg>' +
      '<mark>TOKEN</mark>';
    const out = highlightSecretPhrasesHtml(markup, [{ id: 'g-1', pageId: null, phrase: 'TOKEN' }]);
    expect(out.match(/class="nv-secret-phrase"/g)).toHaveLength(1);
  });

  it('emits slot spans instead of raw interactive HTML controls', () => {
    const rendered = renderPageMarkdown('- [x] Done\n\n```ts\nconst a = 1;\n```\n\n{{secret:abc}}');
    expect(rendered.html).toContain('nv-slot-task-checkbox');
    expect(rendered.html).toContain('nv-slot-code-actions');
    expect(rendered.html).toContain('nv-slot-secret-inline');
    expect(rendered.html).not.toMatch(/<(?:button|svg|input|select|textarea|dialog)\b/i);
  });

  it.each([
    ['[secret label](https://example.com/a(1) "title")', 'secret label'],
    ['[sec](<https://example.com/a b>)', 'sec'],
    ['[a `]` b](https://x.io)', 'a ] b'],
    ['[empty]()', 'empty'],
    ['*em* **strong** ***bi*** _u_ foo_bar_baz', 'em strong bi u foo_bar_baz'],
    ['~~strike~~ ++under++ foo***bar', 'strike under foo***bar'],
    ['&amp; &#x27; &#65; \\*secret\\* \\[not-link\\](x)', "& ' A *secret* [not-link](x)"],
    ['{{color:red|secret}} {{color:nope|keep}}', 'secret {{color:nope|keep}}'],
    ['a `` b `c`', 'a `` b c'],
    ['{{color:red|a\n\nb}}', '{{color:red|a\n\nb}}'],
    ['[[inner](https://a.com)](https://b.com)', '[inner](https://b.com)'],
    ['[click](javascript:alert(1))', '[click](javascript:alert(1))'],
    ['First `a\n\nSecond `b', 'First `a\n\nSecond `b'],
    ['2*3*4 a**(b)**c', '234 a**(b)**c'],
    ['++ foo ++', ' foo '],
    ['{{color:red|a `}}` b}}', 'a }} b'],
    ['x ~~~~secret~~~~', 'x ~~~~secret~~~~'],
    ['x ~~~secret~~~', 'x ~~~secret~~~'],
    ['x ~~~secret~~', 'x ~~~secret~~'],
    ['x ~~secret~~~', 'x ~~secret~~~'],
    ['x ~~~~secret~~~', 'x ~~~~secret~~~'],
    ['a*bc\n\nx*y', 'a*bc\n\nx*y'],
    ['a**bc\n\nx**y', 'a**bc\n\nx**y'],
  ])('projects CommonMark and GFM inline syntax accurately: %s', (input, expected) => {
    expect(projectVisibleMarkdown(input).text).toBe(expected);
  });

  it('does not pair delimiters across block boundaries', () => {
    expect(projectVisibleMarkdown('a*bc\n\nx*y').pairs).toEqual([]);
  });

  it.each([
    ['a*b\r\n\r\nc*d', 'a*b\r\n\r\nc*d'],
    ['```js\r\nx\r\n```\r\n\r\na*b\r\n\r\nc*d', '```js\r\nx\r\n```\r\n\r\na*b\r\n\r\nc*d'],
    ['` a\r\n`', 'a'],
    ['[a](\r\nhttps://x.com\r\n)', 'a'],
    ['| *a | b* |\n| --- | --- |\n| c\\|d | *e |', '| *a | b* |\n| --- | --- |\n| c|d | *e |'],
    ['|  | *b* |\n| --- | --- |\n| c | d |', '|  | b |\n| --- | --- |\n| c | d |'],
    ['[foo ++bar](https://x.com)\n\n++baz++', 'foo ++bar\n\nbaz'],
    ['[foo {{color:red|bar](https://x.com)\n\nx}}', 'foo {{color:red|bar\n\nx}}'],
    ['[foo *bar](https://x.com) baz*', 'foo *bar baz*'],
    ['**a [b**](https://x.com)', '**a b**'],
    ['*a {{color:red|b* c}}', '*a b* c'],
    ['*a ++b* c++', '*a b* c'],
    ['*.ts foo*', '.ts foo'],
    ['**`/`**', '/'],
    ['a**\\(b\\)**c', 'a**(b)**c'],
    ['a**&lpar;b&rpar;**c', 'a**(b)**c'],
    ['>*(a)**', '>(a)*'],
    ['>**/foo**', '>/foo'],
    ['$$\na * b\n$$\n*c', '$$\na * b\n$$\n*c'],
    [':::secret\n*sec*\n:::', ':::secret\n*sec*\n:::'],
    ['$a*b*c$', '$a*b*c$'],
    ['{{secret:*a*}}', '{{secret:*a*}}'],
    ['[foo][bar]\n\n[bar]: https://x.com', 'foo\n\n[bar]: https://x.com'],
    ['<https://x.com>', 'https://x.com'],
    ['![alt](https://x.com/i.png)', 'alt'],
    ['\\![a [b](https://x.com)](https://y.com)', '![a b](https://y.com)'],
    ['++a\\++', 'a\\'],
    ['{{color:red|a\\}}}', 'a\\}'],
    ['++a `b++` c++', 'a `b` c++'],
    ['a\\\n  b', 'a\nb'],
    ['~~a ~~b~~~~~', '~~a ~~b~~~~~'],
  ])('projects CommonMark, GFM, and Notion inline syntax accurately: %s', (input, expected) => {
    expect(projectVisibleMarkdown(input).text).toBe(expected);
  });

  it.each([
    ['[{{color:red|**SE**CRET}}](https://x.com)', 'SECRET'],
    ['[++SE++CRET](https://x.com)', 'SECRET'],
    ['[![**SE**CRET](img)](url)', 'SECRET'],
    ['[{{secret:SE}}CRET](https://x.com)', '{{secret:SE}}CRET'],
    ['[a `code`](https://x.com)', 'a code'],
    ['[***a***](u)', 'a'],
    ['- | a | **SE**CRET |\n  | - | - |\n  | c | d |', '- | a | SECRET |\n  | - | - |\n  | c | d |'],
    [':::toggle **SE**CRET\nbody\n:::', ':::toggle SECRET\nbody\n:::'],
    [':::toggle color=red **SE**CRET\nbody\n:::', ':::toggle color=red SECRET\nbody\n:::'],
    ['{{color:red|a \\`}} b`', 'a ` b`'],
    ['{{color:red|}}', ''],
  ])('handles recursive links, list tables, toggles, and escaped backticks: %s', (input, expected) => {
    expect(projectVisibleMarkdown(input).text).toBe(expected);
  });

  it('keeps list-tab and repeated-marker offsets monotonic and omits empty wrapper pairs', () => {
    const tab = projectVisibleMarkdown('- a\n\t\tb\nc');
    expect(tab.offsets[tab.text.indexOf('b')]).toBe(6);
    expect(tab.ends[tab.text.indexOf('b')]).toBe(7);
    const listNum = projectVisibleMarkdown('1. 1');
    expect(listNum.offsets[listNum.text.indexOf('1', 2)]).toBe(3);
    const headingInList = projectVisibleMarkdown('1. # 1');
    expect(headingInList.offsets[headingInList.text.indexOf('1', 2)]).toBe(5);
    expect(projectVisibleMarkdown('{{color:red|}}').pairs).toEqual([]);
  });

  it('preserves list and quote prefixes on paragraph continuations and table body rows', () => {
    const cont = projectVisibleMarkdown('Hello\n2. **SE**CRET');
    expect(cont.text).toBe('Hello\n2. SECRET');
    expect(cont.offsets[cont.text.indexOf('SECRET')]).toBe(11);
    expect(cont.ends[cont.text.length - 1]).toBe(19);
    const dash = projectVisibleMarkdown('Hello\n    - **SECRET**');
    expect(dash.text).toBe('Hello\n- SECRET');
    expect(dash.offsets[dash.text.indexOf('SECRET')]).toBe(14);
    expect(dash.ends[dash.text.length - 1]).toBe(20);
    expect(expandMatchedDelims(14, 20, dash.pairs)).toEqual({ start: 12, end: 22 });
    const quote = projectVisibleMarkdown('Hello\n    > **SECRET**');
    expect(quote.text).toBe('Hello\n> SECRET');
    expect(quote.offsets[quote.text.indexOf('SECRET')]).toBe(14);
    expect(quote.ends[quote.text.length - 1]).toBe(20);
    expect(expandMatchedDelims(14, 20, quote.pairs)).toEqual({ start: 12, end: 22 });
    const bodyRow = projectVisibleMarkdown('| h1 | h2 |\n| -- | -- |\n2. **SE**CRET | ok');
    expect(bodyRow.text).toBe('| h1 | h2 |\n| -- | -- |\n2. SECRET | ok');
    expect(bodyRow.offsets[bodyRow.text.indexOf('SECRET')]).toBe(29);
  });

  it.each([
    ['**secret**', 0, 6, { start: 0, end: 10 }],
    ['***secret***', 0, 6, { start: 0, end: 12 }],
    ['~~secret~~', 0, 6, { start: 0, end: 10 }],
    ['++secret++', 0, 6, { start: 0, end: 10 }],
    ['`secret`', 0, 6, { start: 0, end: 8 }],
  ])('expands matched delimiters around %s', (md, visStart, visEnd, expected) => {
    const proj = projectVisibleMarkdown(md);
    const start = proj.offsets[visStart] ?? 0;
    const end = proj.ends[visEnd - 1] ?? 0;
    expect(expandMatchedDelims(start, end, proj.pairs)).toEqual(expected);
  });

  it('handles nested code fences inside secret blocks, multiline inline code, and mixed inline-code wrappers', () => {
    const fencedSecret = ':::secret\n```md\n:::\n```\nhidden-after-fence\n:::';
    const fencedHtml = renderPageMarkdown(fencedSecret).html;
    expect(fencedHtml).toContain('nv-secret-block');
    expect(fencedHtml).toMatch(/<pre class="nv-secret-value">[\s\S]*hidden-after-fence[\s\S]*<\/pre>/);

    const multilineCode = '`foo\nfoo` foo';
    const rewritten = rewriteMarkdownOutsideCode(multilineCode, (chunk) => chunk.replaceAll('foo', 'BAR'));
    expect(rewritten).toBe('`foo\nfoo` BAR');

    const mixed = projectVisibleMarkdown('`{{color:red|lit}}` and ++SECRET++');
    expect(mixed.text).toBe('{{color:red|lit}} and SECRET');
  });

  it('deduplicates matching H1, emits safe embed cards without iframes, and renders highlight.js and katex', () => {
    const md = [
      '# Architecture Overview',
      '',
      '```ts',
      'const count: number = 42;',
      '```',
      '',
      'Math $E=mc^2$ and embed:',
      '',
      ':::embed embed https://evil.example/frame',
      'Spec Link',
      ':::',
    ].join('\n');
    const rendered = renderPageMarkdown(md, { pageTitle: 'Architecture Overview' });
    expect(rendered.html).not.toContain('<h1 id="architecture-overview">Architecture Overview</h1>');
    expect(rendered.html).toContain('hljs');
    expect(rendered.html).toContain('katex');
    expect(rendered.html).toContain('class="nv-embed-card"');
    expect(rendered.html).not.toContain('<iframe');
  });

  it('renders breadcrumb widget, ignores entity-escaped backlinks, and preserves offsets around entities', () => {
    expect(renderPageMarkdown('[[BREADCRUMB]]').html).toContain('nv-breadcrumb');
    expect(extractNotionPageLinkIds('[x](notion-page&amp;colon;11111111-1111-4111-8111-111111111111)')).toEqual([]);
    const proj = projectVisibleMarkdown('left &amp; center Blue right');
    const idx = proj.text.indexOf('Blue');
    expect(proj.offsets[idx]).toBe('left &amp; center '.length);
    expect(proj.ends[idx + 3]).toBe('left &amp; center Blue'.length);
  });

  it('renders literal <br> tags in table cells as line breaks while escaping raw HTML scripts', () => {
    const html = renderPageMarkdown('| H |\n| --- |\n| one<br>two<script>x</script> |').html;
    expect(html).toMatch(/one<br>\s*two/);
    expect(html).not.toContain('one&lt;br&gt;two');
    expect(html).toContain('&lt;script&gt;x&lt;/script&gt;');
  });

  it('renders image alignment, clamped width, fullWidth, rich captions, and secret-phrase highlights', () => {
    const md = [
      '![**Bold** [doc](https://example.test)<br>Line 2](nvault-asset://img1?align=right&width=320)',
      '![](nvault-asset://img2?align=left&width=99999)',
      '![](nvault-asset://img3?fullWidth=1)',
      '![{{secret:tok}}](nvault-asset://img4?align=center)',
    ].join('\n\n');
    const html = renderPageMarkdown(md).html;
    expect(html).toContain(
      'class="nv-media-card nv-align-right nv-media-sized" data-asset-id="img1" style="width:320px"',
    );
    expect(html).toContain('alt="Bold doc Line 2"');
    expect(html).toContain('<figcaption class="nv-media-caption"><strong>Bold</strong>');
    expect(html).toMatch(/<a href="https:\/\/example\.test">doc<\/a><br>\s*Line 2<\/figcaption>/);
    expect(html).toContain(
      'class="nv-media-card nv-align-left nv-media-sized" data-asset-id="img2" style="width:4096px"',
    );
    expect(html).toContain('class="nv-media-card nv-media-full" data-asset-id="img3"');
    expect(html).toContain('data-asset-id="img4"');
    expect(html).toContain('alt=""');
    expect(html).toContain('<figcaption class="nv-media-caption"><span class="nv-secret-inline"');
    expect(html.match(/<figcaption/g)).toHaveLength(2);
    const highlighted = highlightSecretPhrasesHtml(html, [{ id: 'p-1', pageId: 'p1', phrase: 'Line 2' }]);
    expect(highlighted).toContain('<mark class="nv-secret-phrase"');
  });

  it('renders Notion teal and light_gray color tokens and strips them in visible projection', () => {
    const html = renderPageMarkdown('{{color:teal_background|ПРИМЕР}} and {{color:teal|ТЕКСТ}}').html;
    expect(html).toContain('<span class="nv-color-teal-background">ПРИМЕР</span>');
    expect(html).toContain('<span class="nv-color-teal">ТЕКСТ</span>');
    expect(projectVisibleMarkdown('{{color:teal_background|ПРИМЕР}}').text).toBe('ПРИМЕР');
    expect(projectVisibleMarkdown('{{color:light_gray_background|NOTE}}').text).toBe('NOTE');
  });
});

describe('attachment availability in page markdown', () => {
  const attachment = (status: string) => ({
    assetsById: {
      sample: {
        id: 'sample',
        originalName: 'doc.pdf',
        mime: 'application/pdf',
        status,
        sizeBytes: 120,
        isSecret: false,
      },
    },
  });

  it.each(['error', 'pending'])('renders %s image controls without requesting a thumbnail', (status) => {
    const { html } = renderPageMarkdown('![Caption](nvault-asset://sample)', attachment(status));
    expect(html).toContain(`<figure class="nv-media-card is-${status}" data-asset-id="sample"`);
    expect(html).toContain(`data-asset-status="${status}"`);
    expect(html).toContain('nv-slot-asset-controls');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('thumb=1');
  });

  it.each(['error', 'pending'])('keeps %s file markup balanced without a download', (status) => {
    const { html } = renderPageMarkdown('[File](nvault-asset://sample)', attachment(status));
    expect(html).toContain(`class="nv-file-card is-${status}"`);
    expect(html).toContain(`data-asset-status="${status}"`);
    expect(html).toContain('nv-file-link is-unavailable');
    expect(html).toContain('nv-slot-asset-controls');
    expect(html).not.toMatch(/href=|target=|\/api\/assets/);
    expect(html.match(/<a\b/g)).toHaveLength(1);
    expect(html.match(/<\/a>/g)).toHaveLength(1);
    expect(html.match(/<span\b/g)?.length).toBe(html.match(/<\/span>/g)?.length);
  });

  it('keeps saved thumbnails lazy and preserves layout, caption and full image source', () => {
    const { html } = renderPageMarkdown('![Caption](nvault-asset://sample?width=240)', attachment('saved'));
    expect(html).toContain('class="nv-media-card nv-media-sized" data-asset-id="sample" style="width:240px"');
    expect(html).toContain('<img src="/api/assets/sample?thumb=1" alt="Caption" loading="lazy"');
    expect(html).toContain('data-full-src="/api/assets/sample"');
    expect(html).toContain('<figcaption class="nv-media-caption">Caption</figcaption>');
  });
});

describe('Mermaid fences and escaped dash projection', () => {
  it.each([
    ['```Mermaid\nflowchart TD\nA-->B\n```', 'split'],
    ['```Mermaid mode=preview\nflowchart TD\nA-->B\n```', 'preview'],
    ['```Mermaid mode=split\nflowchart TD\nA-->B\n```', 'split'],
    ['```Mermaid mode=code\nflowchart TD\nA-->B\n```', 'code'],
  ])('renders Mermaid fence mode cleanly without raw interactive HTML: %s', (md, expectedMode) => {
    const { html } = renderPageMarkdown(md);
    expect(html).toContain(`class="nv-code-block nv-mermaid-block" data-mermaid-mode="${expectedMode}"`);
    expect(html).toContain('<span class="nv-code-lang">Mermaid</span>');
    expect(html).toContain(`data-mermaid-mode="${expectedMode}"`);
    expect(html).toContain('nv-slot-mermaid-diagram');
    expect(html).toContain('hljs-keyword');
    expect(html).not.toMatch(/<(?:button|svg|input|select|textarea|dialog)\b/i);
  });

  it('highlights Mermaid sequence syntax and cleans diagram slot on HTML export', () => {
    const src = 'sequenceDiagram\nactor user as Пользователь\nparticipant api as Сервис\nuser ->> api: Запрос';
    const { html } = renderPageMarkdown(`\`\`\`Mermaid mode=preview\n${src}\n\`\`\``);
    expect(html).toContain('hljs-keyword');
    expect(html).toContain('hljs-variable');
    expect(html).toContain('hljs-string');
    const highlighted = highlightSecretPhrasesHtml(html, [{ id: 'p-1', pageId: 'p1', phrase: 'Запрос' }]);
    expect(highlighted).toContain('class="nv-secret-phrase"');
    const exported = transformCleanExportHtmlFragment(html, {
      resolvePageLink: () => ({ kind: 'plain' }),
      resolveAsset: () => null,
    });
    expect(exported).not.toContain('nv-slot-mermaid-diagram');
    expect(exported).not.toContain('data-mermaid-mode');
    expect(exported).toContain('hljs-keyword');
  });

  it('projects escaped literal dash paragraph back to dash', () => {
    expect(projectVisibleMarkdown('\\-').text).toBe('-');
  });

  it.each([
    ['```js mode=code\nconst x = 1;\n```', 'js mode=code'],
    ['```mode=preview\nhello\n```', 'mode=preview'],
  ])('keeps mode= token untouched on non-Mermaid fences: %s', (md, expectedLabel) => {
    const { html } = renderPageMarkdown(md);
    expect(html).toContain(`<span class="nv-code-lang">${expectedLabel}</span>`);
    expect(html).not.toContain('nv-mermaid-block');
  });
});
