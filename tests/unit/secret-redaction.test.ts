import { describe, expect, it } from 'vitest';
import { highlightSecretPeopleHtml, highlightSecretPhrasesHtml } from '../../src/markdown/index.js';
import { buildHiddenUserTerms } from '../../src/secrets/redactionCore.js';
import {
  redactMarkdown,
  redactPersonListValue,
  redactPlainValue,
  stripSecretMarkersForHumanExport,
} from '../../src/secrets/redactor.js';

describe('secret redaction', () => {
  it('redacts inline secrets, secret blocks, manual phrases, and secret assets', () => {
    const md = [
      'User {{secret:pw-1}} works with Acme Hidden.',
      ':::secret',
      'TOP_SECRET_BLOCK',
      ':::',
      '![img](nvault-asset://sec-img)',
    ].join('\n');
    const out = redactMarkdown({
      pageId: 'p-1',
      markdown: md,
      uiHost: '127.0.0.1',
      uiPort: 4321,
      origin: 'https://www.notion.so',
      secretAssetIds: new Set(['sec-img']),
      blockedFindings: [],
      manualPhrases: ['Acme Hidden'],
    });
    expect(out.redactedMarkdown).not.toContain('pw-1');
    expect(out.redactedMarkdown).not.toContain('Acme Hidden');
    expect(out.redactedMarkdown).not.toContain('TOP_SECRET_BLOCK');
    expect(out.redactedMarkdown).not.toContain('nvault-asset://sec-img');
    expect(out.redactions.length).toBeGreaterThanOrEqual(4);
  });

  it('redacts manual phrases wrapped in markdown emphasis delimiters', () => {
    const out = redactMarkdown({
      pageId: 'p-2',
      markdown: 'Contact **Ivanov Sergey** today.',
      uiHost: '127.0.0.1',
      uiPort: 4321,
      origin: 'https://www.notion.so',
      secretAssetIds: new Set(),
      blockedFindings: [],
      manualPhrases: ['Ivanov Sergey'],
    });
    expect(out.redactedMarkdown).not.toContain('Ivanov');
    expect(out.redactedMarkdown).not.toContain('**');
  });

  it('redacts plain values and strips human export markers without losing content', () => {
    expect(redactPlainValue('Secret: AlphaCorp', [], new Set(), ['AlphaCorp'])).toBe('Secret: [REDACTED:secret]');
    const human = stripSecretMarkersForHumanExport('Key {{secret:abc}}\n:::secret\nblock-val\n:::\n');
    expect(human).toContain('abc');
    expect(human).toContain('block-val');
    expect(human).not.toContain('{{secret:');
    expect(human).not.toContain(':::secret');
  });

  it('unwraps nested, backtick, and indented secrets in human export without touching code fences', () => {
    expect(stripSecretMarkersForHumanExport('{{secret:a {{b}} c}}')).toBe('a {{b}} c');
    expect(stripSecretMarkersForHumanExport('{{secret:run `}}` now}}')).toBe('run `}}` now');
    expect(stripSecretMarkersForHumanExport('  :::secret\nMY_VAL\n  :::')).toBe('  MY_VAL');
    expect(stripSecretMarkersForHumanExport(':::secret\n{{secret:nested}}\n:::')).toBe('nested');
    expect(stripSecretMarkersForHumanExport('```\n{{secret:docs-example}}\n```')).toBe(
      '```\n{{secret:docs-example}}\n```',
    );
  });

  it.each([
    ['{{secret:first\nsecond}}', 'second'],
    [':::secret\n    :::\nsecond\n:::', 'second'],
    ['- :::secret\n  hidden-item\n  :::', 'hidden-item'],
    ['[filename](<nvault-asset://sec-img> "test")', 'filename'],
  ])('redacts multiline, indented, list-item, and angle-bracket secrets: %s', (md, leaked) => {
    const out = redactMarkdown({
      pageId: 'p-edge',
      markdown: md,
      uiHost: '127.0.0.1',
      uiPort: 4321,
      origin: 'https://www.notion.so',
      secretAssetIds: new Set(['sec-img']),
      blockedFindings: [],
    });
    expect(out.redactedMarkdown).not.toContain(leaked);
  });

  it('redacts locked page links with valid CommonMark spacing and angle brackets', () => {
    const out = redactMarkdown({
      pageId: 'p-link',
      markdown: '[private]( <notion-page:aa> )',
      uiHost: '127.0.0.1',
      uiPort: 4321,
      origin: 'https://www.notion.so',
      secretAssetIds: new Set(),
      blockedFindings: [],
      lockedLinkTitles: new Map([['aa', '[SECRET PAGE]']]),
    });
    expect(out.redactedMarkdown).toBe('[[SECRET PAGE]]( <notion-page:aa> )');
  });

  it('redacts hidden people as [REDACTED:person] and highlights them separately in HTML', () => {
    const terms = buildHiddenUserTerms([
      {
        id: '00000000-0000-4000-8000-000000000777',
        name: 'Alice Smith',
        email: 'alice@example.test',
        avatarUrl: null,
        isSecret: true,
        updatedAt: '2026-12-26T00:00:00.000Z',
      },
      {
        id: '00000000-0000-4000-8000-000000000778',
        name: 'Bob Jones',
        email: 'bob@example.test',
        avatarUrl: null,
        isSecret: false,
        updatedAt: '2026-12-26T00:00:00.000Z',
      },
    ]);
    const out = redactMarkdown({
      pageId: 'p-users',
      markdown: 'Ping @Alice Smith, **Alice** Smith, alice@example.test, and @Bob Jones.',
      uiHost: '127.0.0.1',
      uiPort: 4321,
      origin: 'https://www.notion.so',
      secretAssetIds: new Set(),
      blockedFindings: [],
      hiddenUserTerms: terms,
    });
    expect(out.redactedMarkdown).toBe('Ping [REDACTED:person], [REDACTED:person], [REDACTED:person], and @Bob Jones.');
    expect(redactPlainValue('Alice Smith, Bob Jones', [], new Set(), [], terms)).toBe('[REDACTED:person], Bob Jones');
    const html = highlightSecretPeopleHtml('<p>Owner: @Alice Smith and @Bob Jones</p>', terms);
    expect(html).toContain('<mark class="nv-secret-person">@Alice Smith</mark>');
    expect(html).not.toContain('data-secret-phrase-id');
    expect(highlightSecretPhrasesHtml(html, [{ id: 'p1', pageId: null, phrase: 'Bob Jones' }])).toContain(
      'class="nv-secret-phrase"',
    );
  });

  it('matches compact UUIDs and case-insensitive emails for hidden users', () => {
    const terms = buildHiddenUserTerms([
      {
        id: '00000000-0000-4000-8000-000000000aaa',
        name: 'Ann',
        email: 'ann@example.test',
        avatarUrl: null,
        isSecret: true,
        updatedAt: '2026-12-26T00:00:00.000Z',
      },
    ]);
    const out = redactMarkdown({
      pageId: 'p-case',
      markdown: 'Ref 00000000000040008000000000000AAA and ANN@EXAMPLE.TEST.',
      uiHost: '127.0.0.1',
      uiPort: 4321,
      origin: 'https://www.notion.so',
      secretAssetIds: new Set(),
      blockedFindings: [],
      hiddenUserTerms: terms,
    });
    expect(out.redactedMarkdown).toBe('Ref [REDACTED:person] and [REDACTED:person].');
  });

  it('preserves Unicode offsets and spans classified phrases across people lists', () => {
    const ipekTerms = buildHiddenUserTerms([
      {
        id: '00000000-0000-4000-8000-000000000bbb',
        name: 'İpek Kaya',
        email: null,
        avatarUrl: null,
        isSecret: true,
        updatedAt: '2026-12-26T00:00:00.000Z',
      },
    ]);
    const out = redactMarkdown({
      pageId: 'p-unicode',
      markdown: 'Owner: İpek Kaya',
      uiHost: '127.0.0.1',
      uiPort: 4321,
      origin: 'https://www.notion.so',
      secretAssetIds: new Set(),
      blockedFindings: [],
      hiddenUserTerms: ipekTerms,
    });
    expect(out.redactedMarkdown).toBe('Owner: [REDACTED:person]');
    expect(redactPersonListValue('Ann, Anna', [], new Set(), [], ['Ann'])).toBe('[REDACTED:person], Anna');
    expect(redactPersonListValue('Alice Smith, Dan Wu', [], new Set(), ['Alice Smith, Dan Wu'], ['Alice Smith'])).toBe(
      '[REDACTED:secret]',
    );
  });
});
