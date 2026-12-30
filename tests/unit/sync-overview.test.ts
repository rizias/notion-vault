import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { AgentReadView } from '../../src/secrets/agentReadView.js';
import * as core from '../../src/secrets/redactionCore.js';
import { loadBulkRedaction } from '../../src/secrets/redactionMetadata.js';
import type { AssetRecord } from '../../src/storage/vaultTypes.js';
import { handleSyncItemError } from '../../src/sync/failure.js';
import { SyncProgressTracker } from '../../src/sync/progress.js';
import { BadRequestError } from '../../src/ui/httpUtils.js';
import { queryAiDiagnostics, querySyncMap, readSyncOverview, safeSyncError } from '../../src/ui/syncOverview.js';
import {
  makeSeedPage,
  makeTempHome,
  openTestVault,
  seedAssetFixture,
  seedDatabaseFixture,
} from '../helpers/seedFixtures.js';

function setup() {
  makeTempHome('nv-sync-overview-');
  const ctx = { ...openTestVault(), progress: new SyncProgressTracker() };
  const query = (params = '') => querySyncMap(ctx, new URLSearchParams(params));
  const fail = (itemId: string, message: string) =>
    handleSyncItemError({
      vault: ctx.vault,
      itemId,
      isRow: false,
      dbId: null,
      existing: ctx.vault.getPage(itemId),
      origin: 'https://example.test',
      error: new Error(message),
      projection: { uiHost: '127.0.0.1', uiPort: 0 },
      summary: { errors: 0, details: [] },
      onOutcome: (status, detail, metadata) => ctx.progress.markOutcome(status, detail, metadata),
    });
  return { ...ctx, query, fail };
}

const asset: AssetRecord = {
  id: 'file',
  pageId: 'root',
  sourceUrl: 'https://example.test/file',
  originalName: 'vault-notes.pdf',
  mime: 'application/pdf',
  sizeBytes: 31,
  sha256: null,
  ext: '.pdf',
  status: 'error',
  isSecret: true,
  autoSecretReason: 'private',
  lastError: 'HTTP 403 https://example.test/?signature=hidden',
  updatedAt: '2026-01-01T10:00:00Z',
};

function setupTitlePolicies() {
  const { vault, query, config } = setup();
  const now = new Date().toISOString();
  seedDatabaseFixture(vault, {
    id: 'db',
    pageId: null,
    title: 'Cards',
    schema: { name: { name: 'Title', type: 'title' } },
    secretColumns: ['name'],
    syncedAt: now,
  });
  vault.upsertPage(makeSeedPage({ id: 'a', title: 'Sensitive', isDatabaseRow: true, databaseId: 'db' }));
  vault.upsertPage(makeSeedPage({ id: 'b', title: 'Sensitive', secretLock: 'page' }));
  vault.upsertPage(makeSeedPage({ id: 'c', title: 'Sensitive Cedar Amber Robin' }));
  vault.upsertPage(makeSeedPage({ id: 'd', title: 'Cedar Amber Robin' }));
  vault.addSecretPhrase(null, 'Sensitive');
  vault.addSecretPhrase('c', 'Cedar');
  vault.upsertUsers([{ id: 'author', name: 'Robin', email: null, avatarUrl: null, updatedAt: now }]);
  vault.setPageUserOverride('c', 'author', 'hide');
  vault.replaceFindingsForPage('c', [
    {
      id: 'f',
      pageId: 'c',
      kind: 'manual',
      fingerprint: 'fp',
      preview: 'A',
      secretValue: 'Amber',
      startOffset: 0,
      endOffset: 5,
      createdAt: now,
    },
  ]);
  vault.updateFindingStatus('f', 'confirmed');
  return { query, config };
}

describe('sync overview', () => {
  it('matches agent titles for locks, hidden columns, phrases, page findings and people without reading bodies', () => {
    const { query, config } = setupTitlePolicies();
    const agent = AgentReadView.open(config);
    onTestFinished(() => agent.close());
    const titles = agent
      .listPages(true)
      .map(({ id, title }) => ({ id, title }))
      .sort((a, b) => a.id.localeCompare(b.id));
    expect(titles.map((p) => p.title)).toEqual([
      '[REDACTED:column]',
      '[SECRET PAGE]',
      '[REDACTED:secret] [REDACTED:secret] [REDACTED:secret] [REDACTED:person]',
      'Cedar Amber Robin',
    ]);
    expect(titles.map((p) => agent.getPage(p.id)?.title)).toEqual(titles.map((p) => p.title));
    const fullPage = vi.spyOn(core, 'redactPageForAgentDb');
    onTestFinished(() => fullPage.mockRestore());
    expect(query('view=ai').result.items).toMatchObject(titles);
    expect(query('view=ai&q=Sensitive').result.total).toBe(0);
    expect(query('view=ai&q=Robin').result.items).toMatchObject([{ id: 'd' }]);
    expect(fullPage).not.toHaveBeenCalled();
  });

  it('redacts 5,000 card titles via bulk metadata helper and searches across all windows', () => {
    const { vault, query } = setup();
    const cards = Array.from({ length: 5000 }, (_, i) => ({ id: 'card-' + i, title: 'Cedar card ' + i }));
    const insert = vault.db.prepare("INSERT INTO pages(id, title, database_id, is_database_row) VALUES(?, ?, 'db', 1)");
    vault.runInTransaction(() => cards.forEach((card) => insert.run(card.id, card.title)));
    vault.addSecretPhrase(null, 'Cedar');
    const fullPage = vi.spyOn(core, 'redactPageForAgentDb');
    onTestFinished(() => fullPage.mockRestore());
    const start = performance.now();
    const redaction = loadBulkRedaction(vault.db, new Set());
    const titles = cards.map(({ id, title }) => redaction.title(id, title));
    const elapsed = performance.now() - start;
    expect(titles.at(-1)).toBe('[REDACTED:secret] card 4999');
    expect(fullPage).not.toHaveBeenCalled();
    expect(elapsed).toBeLessThan(1000);
    expect(query('view=ai&row=card&q=redacted').result.total).toBe(5000);
    expect(query('view=ai&row=card&q=cedar').result.total).toBe(0);
    expect(fullPage).not.toHaveBeenCalled();
  });

  it('counts each stored outcome once while preserving independent errors on the same host', () => {
    const ctx = setup();
    const { vault, progress, fail, query } = ctx;
    vault.upsertPage(makeSeedPage({ id: 'root', title: 'Root' }));
    progress.start('r1', 'scope', 3);
    fail('root', 'HTTP 500');
    fail('absent', 'HTTP 403');
    fail('transient', 'HTTP 503');
    progress.recordDiagnosticError('HTTP 429', {
      source: 'database',
      pageId: 'root',
      databaseId: 'db',
      storedOutcome: null,
    });
    progress.fail('Request timed out');
    seedAssetFixture(vault, asset);
    const overview = readSyncOverview(ctx, false);
    expect(overview.tabCounts).toEqual({ all: 6, errors: 6, changed: 0, excluded: 0, assets: 1 });
    expect(overview.independentIssues.map((i) => i.sequence)).toEqual([3, 4, 5]);
    expect(query('tab=errors').result.items.map((i) => i.kind)).toEqual([
      'page',
      'page',
      'asset',
      'event',
      'event',
      'event',
    ]);
    expect(query('tab=errors&kind=page').result.total).toBe(2);
    expect(query('tab=errors&kind=event').result.total).toBe(3);
    expect(query('q=429').result.items[0]).toMatchObject({ kind: 'event', source: 'database', databaseId: 'db' });
    expect(query('tab=changed').result.items).toEqual([]);
  });

  it('records inaccessible virtual rows as cards without duplicating them as runtime events', () => {
    const { vault, fail, progress, query } = setup();
    seedDatabaseFixture(vault, {
      id: 'db',
      pageId: null,
      title: 'Cards',
      schema: {},
      secretColumns: [],
      syncedAt: null,
    });
    vault.replaceDatabaseRows('db', [
      {
        id: 'row',
        databaseId: 'db',
        pageId: 'card',
        title: 'Card',
        properties: {},
        remoteEditedAt: null,
        syncedAt: null,
      },
    ]);
    progress.start('r1', 'branch', 1);
    fail('card', 'HTTP 404');
    expect(progress.getIssues()[0]).toMatchObject({ databaseId: 'db', storedOutcome: 'inaccessible' });
    expect(query('row=card').result.items[0]).toMatchObject({
      id: 'card',
      databaseId: 'db',
      syncStatus: 'inaccessible',
    });
    expect(query('kind=event').result.total).toBe(0);
  });

  it('supports intersections of inherited exclusions, card type and individual page statuses', () => {
    const { query, vault } = setup();
    vault.upsertPage(makeSeedPage({ id: 'root', title: 'Root', syncStatus: 'edited' }));
    vault.upsertPage(
      makeSeedPage({
        id: 'a',
        title: 'План_100%',
        isDatabaseRow: true,
        parentId: 'root',
        syncStatus: 'diverged',
      }),
    );
    vault.upsertPage(makeSeedPage({ id: 'b', title: 'Removed', isDatabaseRow: true, syncStatus: 'deleted' }));
    vault.addExclusion('root');
    vault.addExclusion('missing');
    const all = query();
    expect(all.pageCounts).toMatchObject({ regularPages: 1, dbRowPages: 2, deleted: 1, changed: 2, excluded: 2 });
    expect(all.result).toMatchObject({ page: 1, pageSize: 50, total: 3 });
    expect(query('tab=excluded&row=card&status=diverged').result.items).toMatchObject([
      { id: 'a', syncStatus: 'diverged', isExcluded: true },
    ]);
    expect(query('tab=changed&row=regular').result.total).toBe(1);
    expect(query('kind=page&status=deleted').result.total).toBe(1);
    expect(query('q=план_100%25').result.total).toBe(1);
    expect(query('q=план_200%25').result.total).toBe(0);
  });

  it('searches and paginates only projected values including inherited asset locks', () => {
    const { vault, query } = setup();
    vault.upsertPage(makeSeedPage({ id: 'root', title: 'Classified title', secretLock: 'branch' }));
    seedAssetFixture(vault, { ...asset, isSecret: false, autoSecretReason: null });
    expect(query('q=vault-notes').result.items[0]).toMatchObject({ lastError: 'HTTP 403', sizeBytes: 31 });
    expect(query('view=ai&q=vault-notes').result.total).toBe(0);
    expect(query('view=ai&q=classified').result.total).toBe(0);
    expect(query('view=ai&q=403').result.total).toBe(0);
    expect(query('view=ai&q=pdf').result.total).toBe(0);
    expect(query('view=ai&q=redacted').result.items).toMatchObject([
      {
        originalName: '[REDACTED FILE]',
        pageTitle: '[SECRET PAGE]',
        isSecret: true,
        mime: null,
        lastError: null,
        sizeBytes: null,
        autoSecretReason: null,
      },
    ]);
    expect(JSON.stringify(query())).not.toContain('signature');
  });

  it('paginates across source boundaries and searches past the first storage window in stable order', () => {
    const { vault, query, progress } = setup();
    vault.upsertPage(makeSeedPage({ id: 'root', title: 'Root' }));
    vault.runInTransaction(() =>
      Array.from({ length: 251 }, (_, i) =>
        seedAssetFixture(vault, {
          ...asset,
          id: 'a' + String(i).padStart(3, '0'),
          originalName: 'file-' + i,
        }),
      ),
    );
    progress.start('r1', 'scope', 1);
    progress.recordDiagnosticError('HTTP 502');
    expect(query('pageSize=25').result.items.at(-1)?.id).toBe('a023');
    expect(query('pageSize=25&page=2').result.items[0]?.id).toBe('a024');
    expect(query('pageSize=100&page=3').result.items.at(-1)).toMatchObject({ kind: 'event', sequence: 1 });
    expect(query('tab=assets&q=file-250').result.items[0]?.id).toBe('a250');
    expect(query('tab=assets&view=ai&q=redacted&pageSize=50&page=6').result).toMatchObject({
      total: 251,
      items: [{ id: 'a250', lastError: null, autoSecretReason: null }],
    });
  });

  it('searches AI page diagnostics past the 200-row storage cap', () => {
    const { vault, progress, config } = setup();
    const ctx = { vault, progress, config };
    vault.runInTransaction(() => {
      Array.from({ length: 249 }, (_, i) =>
        vault.upsertPage(
          makeSeedPage({
            id: 'err-' + String(i).padStart(3, '0'),
            title: 'Error Page ' + i,
            syncStatus: 'error',
            lastError: 'HTTP 500',
            syncedAt: '2026-01-01T00:00:00.000Z',
          }),
        ),
      );
      vault.upsertPage(
        makeSeedPage({
          id: 'err-249',
          title: 'Needle Tail Failure',
          syncStatus: 'error',
          lastError: 'HTTP 500',
          syncedAt: '2026-01-01T00:00:00.000Z',
        }),
      );
    });
    expect(queryAiDiagnostics(ctx, { statuses: ['error'] }, { offset: 0, limit: 50, q: '' }).total).toBe(250);
    expect(queryAiDiagnostics(ctx, { statuses: ['error'] }, { offset: 0, limit: 50, q: 'needle tail' })).toMatchObject({
      total: 1,
      items: [{ id: 'err-249' }],
    });
  });

  it('uses completion order for scope runs and only substitutes active scope or branch progress', () => {
    const { vault, query, progress } = setup();
    expect(query().skippedMetric).toBeNull();
    const run = {
      id: 'full',
      mode: 'scope',
      syncedCount: 1,
      errorCount: 0,
      divergedCount: 0,
      skippedCount: 9,
      startedAt: '2026-01-01T05:00:00Z',
      finishedAt: '2026-01-01T10:00:00Z',
    };
    vault.recordSyncRun(run);
    vault.recordSyncRun({ ...run, id: 'short', startedAt: '2026-01-01T06:00:00Z', finishedAt: '2026-01-01T07:00:00Z' });
    vault.recordSyncRun({ ...run, id: 'stop', mode: 'scope:cancelled', finishedAt: '2026-01-01T11:00:00Z' });
    progress.start('branch', 'branch', 1);
    progress.markOutcome('skipped');
    expect(query().skippedMetric).toEqual({ source: 'live', runId: 'branch', mode: 'branch', count: 1 });
    progress.finish();
    progress.start('single', 'page', 1);
    expect(query().skippedMetric).toEqual({ source: 'last-scope', mode: 'scope', runId: 'full', count: 9 });
    progress.finish();
    expect(query().skippedMetric?.count).toBe(9);
  });

  it.each([
    'kind=event&row=regular',
    'kind=page&status=pending',
    'kind=asset&status=edited',
    'tab=errors&status=saved',
    'tab=excluded&kind=event',
    'tab=changed&status=synced',
    'tab=assets&row=card',
    'page=0',
    'page=1.5',
    'pageSize=26',
    'view=ai&view=human',
    'tab=unknown',
  ])('rejects invalid filters %s', (params) => {
    const { query } = setup();
    expect(() => query(params)).toThrow(BadRequestError);
  });

  it.each([
    ['Asset download returned HTTP 429 https://example.test/?x=secret', 'HTTP 429'],
    ['Asset exceeds limit of 128 bytes', 'File exceeds size limit'],
    ['No signed URL returned', 'Missing URL'],
    ['ETIMEDOUT /local/downloads/temporary', 'Request timed out'],
    ['Asset download returned HTML instead of a file', 'Invalid content'],
    ['ENOENT C:\\temporary\\example.txt', 'Sync failed'],
    [null, null],
  ])('limits public errors to safe categories for %s', (raw, expected) => {
    expect(safeSyncError(raw)).toBe(expected);
  });
});
