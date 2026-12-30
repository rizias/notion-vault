import { describe, expect, it } from 'vitest';
import { AgentReadView } from '../../src/secrets/agentReadView.js';
import {
  buildSearchSnippet,
  normalizeSearchText,
  sanitizeFtsQuery,
  syncSearchIndexForAll,
  tokenizeSearchTerms,
} from '../../src/secrets/searchIndex.js';
import { makeSeedPage, makeTempHome, openTestVault } from '../helpers/seedFixtures.js';

const UI_OPTS = { uiHost: '127.0.0.1', uiPort: 0 };

describe('FTS5 unicode61 search, diacritics, and offset-mapped snippets', () => {
  it('keeps Russian й/ё distinct from и/е and folds Latin diacritics', () => {
    expect(normalizeSearchText('Ёлка')).toBe('ёлка');
    expect(normalizeSearchText('Елка')).toBe('елка');
    expect(normalizeSearchText('Май')).toBe('май');
    expect(normalizeSearchText('Маи')).toBe('маи');
    expect(normalizeSearchText('Café')).toBe('cafe');
    expect(normalizeSearchText('Cafe\u0301')).toBe('cafe');
  });

  it('splits hyphenated and underscored tokens consistently', () => {
    expect(tokenizeSearchTerms('sync-engine_v2 / café-latte')).toEqual(['sync', 'engine', 'v2', 'cafe', 'latte']);
    expect(sanitizeFtsQuery('foo-bar_baz')).toBe('"foo"* "bar"* "baz"*');
    expect(sanitizeFtsQuery('   ---   ')).toBe('');
  });

  it('matches Russian ё/й strictly and Latin diacritics interchangeably in FTS5', () => {
    makeTempHome('nv-fts-');
    const { config, vault } = openTestVault();
    vault.upsertPage(makeSeedPage({ id: 'p-yo', title: 'Ёлка', localMarkdown: 'Новогодняя ёлка и май' }));
    vault.upsertPage(makeSeedPage({ id: 'p-ye', title: 'Елка', localMarkdown: 'Обычная елка и маи' }));
    vault.upsertPage(makeSeedPage({ id: 'p-cafe', title: 'Menù', localMarkdown: 'Espresso café-latte foo_bar' }));
    syncSearchIndexForAll(vault.db, UI_OPTS);
    const view = AgentReadView.open(config);
    expect(view.search('ёлка').map((h) => h.page.id)).toEqual(['p-yo']);
    expect(view.search('елка').map((h) => h.page.id)).toEqual(['p-ye']);
    expect(view.search('май').map((h) => h.page.id)).toEqual(['p-yo']);
    expect(view.search('cafe').map((h) => h.page.id)).toEqual(['p-cafe']);
    expect(view.search('café').map((h) => h.page.id)).toEqual(['p-cafe']);
    expect(view.search('foo-bar').map((h) => h.page.id)).toEqual(['p-cafe']);
    view.close();
  });

  it('builds snippets with accurate raw offsets across combining marks and Cyrillic NFD', () => {
    const cafeView = {
      isSecretLocked: false,
      agentHint: '',
      redactedMarkdown: 'Visit our e\u0301clair and cafe\u0301 corner downtown.',
      title: 'Guide',
    };
    expect(buildSearchSnippet(cafeView, 'cafe')).toContain('[cafe\u0301]');
    const cyrView = {
      isSecretLocked: false,
      agentHint: '',
      redactedMarkdown: 'Зимой красивая е\u0308лка стоит на площади.',
      title: 'Праздник',
    };
    expect(buildSearchSnippet(cyrView, 'ёлка')).toContain('[е\u0308лка]');
  });

  it('excludes secret-locked body from FTS5 while keeping agentHint searchable', () => {
    makeTempHome('nv-fts-sec-');
    const { config, vault } = openTestVault();
    vault.upsertPage(
      makeSeedPage({
        id: 'p-secret',
        title: 'Secret Payroll',
        secretLock: 'page',
        agentHint: 'Payroll overview asks human review',
        localMarkdown: 'TOP_CLASSIFIED_SALARY_TOKEN',
      }),
    );
    syncSearchIndexForAll(vault.db, UI_OPTS);
    const view = AgentReadView.open(config);
    expect(view.search('TOP_CLASSIFIED_SALARY_TOKEN')).toEqual([]);
    expect(view.search('Payroll overview').map((h) => h.page.id)).toEqual(['p-secret']);
    expect(view.search('Payroll overview')[0]?.snippet).toContain('[Payroll]');
    view.close();
  });

  it('indexes NFD Cyrillic ё/й as NFC and prefers token-boundary snippet matches', () => {
    makeTempHome('nv-fts-nfd-');
    const { config, vault } = openTestVault();
    vault.upsertPage(makeSeedPage({ id: 'p-nfd', title: 'Зима', localMarkdown: 'Красивая е\u0308лка в лесу' }));
    syncSearchIndexForAll(vault.db, UI_OPTS);
    const view = AgentReadView.open(config);
    expect(view.search('ёлка').map((h) => h.page.id)).toEqual(['p-nfd']);
    view.close();
    const snippet = buildSearchSnippet(
      { isSecretLocked: false, agentHint: '', redactedMarkdown: 'concatenate cat here', title: 'T' },
      'cat',
    );
    expect(snippet).toBe('concatenate [cat] here');
  });

  it('requires contiguous matches for PERSON_NN and underscored identifiers', () => {
    makeTempHome('nv-fts-compound-');
    const { config, vault } = openTestVault();
    vault.upsertPage(
      makeSeedPage({
        id: 'p-false-person',
        title: 'Bitrix Payload',
        localMarkdown: 'Field PERSONAL_GENDER is M on 2026-01-18.',
      }),
    );
    vault.upsertPage(
      makeSeedPage({
        id: 'p-true-person',
        title: 'Duty Roster',
        localMarkdown: 'On-call owner is PERSON_01 for January.',
      }),
    );
    vault.upsertPage(
      makeSeedPage({
        id: 'p-false-token',
        title: 'Gateway Migration',
        localMarkdown: 'Service ta-auth-api validates refresh and access token headers.',
      }),
    );
    vault.upsertPage(
      makeSeedPage({
        id: 'p-false-suffix',
        title: 'Tokenization Rollout',
        localMarkdown: 'Gateway rollout completes auth tokenization phase.',
      }),
    );
    vault.upsertPage(
      makeSeedPage({
        id: 'p-true-token',
        title: 'Query Auth',
        localMarkdown: 'Service ta-auth-api deprecates legacy auth_token query param.',
      }),
    );
    syncSearchIndexForAll(vault.db, UI_OPTS);
    const view = AgentReadView.open(config);
    const personHits = view.search('PERSON_01');
    expect(personHits.map((h) => h.page.id)).toEqual(['p-true-person']);
    expect(personHits[0]?.snippet).toContain('[PERSON_01]');
    const tokenHits = view.search('auth_token');
    expect(tokenHits.map((h) => h.page.id)).toEqual(['p-true-token']);
    expect(tokenHits[0]?.snippet).toContain('[auth_token]');
    view.close();
  });
});
