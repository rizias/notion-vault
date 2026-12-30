import { describe, expect, it } from 'vitest';
import {
  collectMarkdownDefinitions,
  collectMarkdownLinkSpans,
  projectVisibleMarkdown,
  renderPageMarkdown,
} from '../../src/markdown/index.js';
import { redactMarkdown, stripSecretMarkersForHumanExport } from '../../src/secrets/redactor.js';

const redactBasic = (markdown: string, extra?: Partial<Parameters<typeof redactMarkdown>[0]>) =>
  redactMarkdown({
    pageId: 'p-parity',
    markdown,
    uiHost: '127.0.0.1',
    uiPort: 4321,
    origin: 'https://www.notion.so',
    secretAssetIds: new Set(['sec']),
    blockedFindings: [],
    ...extra,
  }).redactedMarkdown;

describe('render and redact parity for secret markers and links', () => {
  it.each([
    ['{{secret:before `}}` after}}', 'nv-secret-inline', 'after}}'],
    ['- > :::secret\n  > private-nested\n  > :::', 'nv-secret-block', 'private-nested'],
    ['- - :::secret\n    private-double\n    :::', 'nv-secret-block', 'private-double'],
    [':::secret note :::\nprivate-multi\n:::', 'nv-secret-block', 'private-multi'],
    ['> :::secret\n>     :::\n> private-quoted\n> :::', 'nv-secret-block', 'private-quoted'],
  ])('masks secret markers whenever render recognizes them: %s', (md, renderMarker, leaked) => {
    expect(renderPageMarkdown(md).html).toContain(renderMarker);
    expect(redactBasic(md)).not.toContain(leaked);
  });

  it('redacts parenthesized asset titles, HTML-entity schemes, and trailing-space locked titles', () => {
    const assetOut = redactBasic('[private](nvault-asset://sec (title))');
    expect(assetOut).not.toContain('private');
    expect(assetOut).not.toContain('(title)');

    const encAsset = redactBasic('[hidden](nvault-asset&#58;//sec)');
    expect(encAsset).not.toContain('hidden');

    const encPage = redactBasic('[hidden](notion-page&#58;aa)', {
      lockedLinkTitles: new Map([['aa', '[SECRET PAGE]']]),
    });
    expect(encPage).not.toContain('hidden');

    const spacedTitle = redactBasic('[a](notion-page:aa "long title"    )', {
      lockedLinkTitles: new Map([['aa', '[SECRET PAGE]']]),
    });
    expect(spacedTitle).toBe('[[SECRET PAGE]](notion-page:aa    )');
  });

  it('does not exhaust referenceBudget when projecting image alt text before a later phrase', () => {
    const longDest = `https://example.test/${'x'.repeat(42_000)}`;
    const md = `[r]: ${longDest}\n\n![a [SE][r]](https://example.test/i.png)\n\n[SE][r]CRET`;
    const rendered = renderPageMarkdown(md).html;
    expect(rendered).toContain('CRET');
    const proj = projectVisibleMarkdown(md);
    expect(proj.text).toContain('https://example.test/');
    expect(proj.text).toContain('SECRET'.slice(2));
  });

  it('redacts reference links, multiline titles, reference images, and percent-encoded autolinks', () => {
    const refLocked = redactBasic('[private][r]\n\n[r]: notion-page:aa "secret-title"', {
      lockedLinkTitles: new Map([['aa', '[SECRET PAGE]']]),
    });
    expect(refLocked).not.toContain('private');
    expect(refLocked).not.toContain('secret-title');

    const multilineTitle = redactBasic('[private](notion-page:aa\n"secret-title")', {
      lockedLinkTitles: new Map([['aa', '[SECRET PAGE]']]),
    });
    expect(multilineTitle).not.toContain('private');
    expect(multilineTitle).not.toContain('secret-title');

    const refImage = redactBasic('![private-alt][img]\n\n[img]: nvault-asset://sec');
    expect(refImage).not.toContain('private-alt');
    expect(refImage).not.toContain('nvault-asset://sec');

    const encodedAutolink = redactBasic('https://example.test/%53ECRET', { manualPhrases: ['SECRET'] });
    expect(encodedAutolink).not.toContain('%53ECRET');
    expect(encodedAutolink).not.toContain('SECRET');
  });

  it('keeps formatting balanced when a secret phrase intersects emphasis or link wrappers', () => {
    expect(redactBasic('S**ECRET MORE**', { manualPhrases: ['SECRET'] })).toBe('[REDACTED:secret#1] MORE');
    expect(redactBasic('**MORE SE**CRET', { manualPhrases: ['SECRET'] })).toBe('MORE [REDACTED:secret#1]');
    expect(redactBasic('[SE](a)**CRET**', { manualPhrases: ['SECRET'] })).toBe('[REDACTED:secret#1]');
    expect(redactBasic('**SE**[CRET](url)', { manualPhrases: ['SECRET'] })).toBe('[REDACTED:secret#1]');
  });

  it('enforces CommonMark first-definition precedence and redacts unused/shortcut locked definitions', () => {
    const dup = redactBasic('[Secret Plan][r]\n\n[r]: notion-page:aa "Secret Title"\n[r]: https://example.com', {
      lockedLinkTitles: new Map([['aa', '[SECRET PAGE]']]),
    });
    expect(dup).not.toContain('Secret Plan');
    expect(dup).not.toContain('Secret Title');
    const unused = redactBasic('[Unused]: notion-page:aa "Secret Unused Title"', {
      lockedLinkTitles: new Map([['aa', '[SECRET PAGE]']]),
    });
    expect(unused).not.toContain('Unused');
    expect(unused).not.toContain('Secret Unused Title');
  });

  it('redacts phrases inside emphasis+color, percent-encoded links, and unclosed indented secrets', () => {
    expect(redactBasic('**{{color:red|Se}}c**ret', { manualPhrases: ['Secret'] })).toBe('[REDACTED:secret#1]');
    expect(redactBasic('**++Se++c**ret', { manualPhrases: ['Secret'] })).toBe('[REDACTED:secret#1]');
    expect(redactBasic('  :::secret\nTOP_SECRET_IND')).not.toContain('TOP_SECRET_IND');
    const encLink = redactBasic('[Secret Title](notion-page:%311111111-1111-1111-1111-111111111111)', {
      lockedLinkTitles: new Map([['11111111-1111-1111-1111-111111111111', '[SECRET PAGE]']]),
    });
    expect(encLink).not.toContain('Secret Title');
  });

  it('produces valid non-colliding opaque ref IDs for collapsed, shortcut, and full locked ref-links', () => {
    const md = [
      'Full [Secret One][ref1], collapsed [Secret Two][], shortcut [Secret Three].',
      '',
      '[ref1]: notion-page:11111111-1111-4111-8111-111111111111',
      '[Secret Two]: notion-page:11111111-1111-4111-8111-111111111111',
      '[Secret Three]: notion-page:11111111-1111-4111-8111-111111111111',
      '[secret-ref-1]: https://example.test/existing',
    ].join('\n');
    const out = redactBasic(md, {
      lockedLinkTitles: new Map([['11111111-1111-4111-8111-111111111111', '[SECRET PAGE]']]),
    });
    expect(out).not.toContain('Secret One');
    expect(out).not.toContain('Secret Two');
    expect(out).not.toContain('Secret Three');
    expect(out).toContain('[secret-ref-1]: https://example.test/existing');
    expect(collectMarkdownDefinitions(out).length).toBe(4);
    expect(collectMarkdownLinkSpans(out).length).toBe(3);
  });

  it('recursively strips nested :::secret blocks for human export', () => {
    const md = ':::secret\nouter\n:::secret\ninner {{secret:inline}}\n:::\n:::\n';
    const stripped = stripSecretMarkersForHumanExport(md);
    expect(stripped).not.toContain(':::secret');
    expect(stripped).not.toContain('{{secret:');
    expect(stripped).toContain('inner inline');
  });

  it('redacts secret images with layout queries and secrets or locked links inside public image captions', () => {
    const secretImg = redactBasic('![Sensitive diagram](nvault-asset://sec?align=right&width=400)');
    expect(secretImg).toBe('[REDACTED:asset#sec]');

    const secretCaption = redactBasic('![**Code** CLASSIFIED_WORD](nvault-asset://pub?align=center&width=320)', {
      manualPhrases: ['CLASSIFIED_WORD'],
    });
    expect(secretCaption).toContain('nvault-asset://pub?align=center&width=320');
    expect(secretCaption).not.toContain('CLASSIFIED_WORD');
    expect(secretCaption).toContain('[REDACTED:secret#1]');

    const lockedCaptionLink = redactBasic(
      '![See [Secret Plan](notion-page:11111111-1111-4111-8111-111111111111)](nvault-asset://pub?align=left)',
      { lockedLinkTitles: new Map([['11111111-1111-4111-8111-111111111111', '[SECRET PAGE]']]) },
    );
    expect(lockedCaptionLink).not.toContain('Secret Plan');
    expect(lockedCaptionLink).toContain('[[SECRET PAGE]](notion-page:11111111-1111-4111-8111-111111111111)');
    expect(lockedCaptionLink).toContain('nvault-asset://pub?align=left');
  });
});
