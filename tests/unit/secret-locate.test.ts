import { describe, expect, it } from 'vitest';
import type { SecretFindingRecord } from '../../src/storage/vaultTypes.js';
import { enrichFindingForHumanClient } from '../../src/ui/secretRoutes.js';

const makeFinding = (
  markdown: string,
  needle: string,
  overrides: Partial<SecretFindingRecord> & { fromOffset?: number } = {},
): SecretFindingRecord => {
  const norm = markdown.replace(/\r\n/g, '\n');
  const startOffset = norm.indexOf(needle, overrides.fromOffset ?? 0);
  return {
    id: overrides.id ?? 'f-1',
    pageId: overrides.pageId ?? 'p-1',
    kind: overrides.kind ?? 'kv_secret',
    fingerprint: overrides.fingerprint ?? 'fp-1',
    preview: overrides.preview ?? 'syn...99',
    startOffset,
    endOffset: startOffset + needle.length,
    status: overrides.status ?? 'pending',
    createdAt: '2026-01-01T00:00:00.000Z',
  };
};

describe('enrichFindingForHumanClient locate metadata', () => {
  it('strips bold and inline-code markers from visible line and match', () => {
    const md = '1. Service key: **SYNTHETIC_SECRET_99**';
    const enriched = enrichFindingForHumanClient(makeFinding(md, '**SYNTHETIC_SECRET_99**'), md, new Map(), new Set());
    expect(enriched.locate.line).toBe('Service key: SYNTHETIC_SECRET_99');
    expect(enriched.locate.match).toBe('SYNTHETIC_SECRET_99');
    expect(enriched.locate.matchOffsetInLine).toBe('Service key: '.length);
    expect(enriched.locate.lineOccurrence).toBe(0);
    expect(enriched.locate.matchOccurrence).toBe(0);
  });

  it('projects split markdown links into visible text for locate matching', () => {
    const md = 'Repo: [https://host.test](https://host.test/)[user@example.test](mailto:user@example.test)/org/app';
    const rawSpan = '//host.test/)[user@example.test](mailto:user';
    const enriched = enrichFindingForHumanClient(
      makeFinding(md, rawSpan, { kind: 'uri_credentials' }),
      md,
      new Map(),
      new Set(),
    );
    expect(enriched.locate.line).toBe('Repo: https://host.testuser@example.test/org/app');
    expect(enriched.locate.match).toBe('user@example.test');
    expect(enriched.locate.rawMatch).toBe(rawSpan);
  });

  it('tracks occurrence indices for duplicate lines and matches on the same page', () => {
    const token = ['SYNTHETIC', '_DUP_1'].join('');
    const line = ['api', '_key = ', token].join('');
    const md = [line, 'Middle line', line].join('\n\n');
    const first = enrichFindingForHumanClient(
      makeFinding(md, 'SYNTHETIC_DUP_1', { id: 'f-a', fromOffset: 0 }),
      md,
      new Map(),
      new Set(),
    );
    const second = enrichFindingForHumanClient(
      makeFinding(md, 'SYNTHETIC_DUP_1', { id: 'f-b', fromOffset: md.indexOf('Middle') }),
      md,
      new Map(),
      new Set(),
    );
    expect(first.locate.lineOccurrence).toBe(0);
    expect(first.locate.matchOccurrence).toBe(0);
    expect(second.locate.lineOccurrence).toBe(1);
    expect(second.locate.matchOccurrence).toBe(1);
  });

  it('excludes stripped duplicate leading H1 title from occurrence counts', () => {
    const title = 'api_key = SYNTHETIC_TITLE_1';
    const md = `# ${title}\n\n${title}`;
    const enriched = enrichFindingForHumanClient(
      makeFinding(md, 'SYNTHETIC_TITLE_1', { fromOffset: title.length + 2 }),
      md,
      new Map(),
      new Set(),
      { pageTitle: title },
    );
    expect(enriched.locate.lineOccurrence).toBe(0);
    expect(enriched.locate.matchOccurrence).toBe(0);
  });

  it('preserves rawMatch for href-only secrets hidden in link destinations', () => {
    const md = 'See [dashboard](https://admin:SYNTHETIC_PASS_42@example.test/app)';
    const rawSpan = 'admin:SYNTHETIC_PASS_42';
    const enriched = enrichFindingForHumanClient(
      makeFinding(md, rawSpan, { kind: 'uri_credentials' }),
      md,
      new Map(),
      new Set(),
    );
    expect(enriched.locate.line).toBe('See dashboard');
    expect(enriched.locate.rawMatch).toBe(rawSpan);
  });
});
