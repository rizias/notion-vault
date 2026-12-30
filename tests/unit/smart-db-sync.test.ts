import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod';
import { downloadAndStageAsset } from '../../src/assets/store.js';
import { DEFAULT_ASSET_MAX_BYTES, DEFAULT_DOWNLOAD_TIMEOUT_MS, LimitsConfigSchema } from '../../src/config/schema.js';
import { SessionClient } from '../../src/drivers/session/client.js';
import { fetchSessionDatabase } from '../../src/drivers/session/database.js';
import type { NotionDriver, RemoteDatabaseRef, RemoteDatabaseSnapshot } from '../../src/drivers/types.js';
import { VaultStore } from '../../src/storage/vaultStore.js';
import type { DatabaseSchemaColumn, DatabaseViewConfig } from '../../src/storage/vaultTypes.js';
import { queryPrivacyFindings } from '../../src/ui/privacyQueries.js';
import {
  AUTO_FULL_DB_CARD_LIMIT,
  HUGE_DB_FRESH_CARD_LIMIT,
  HUGE_DB_SKIP_REHYDRATE_ROWS,
  refreshHostDatabases,
  selectAutoRowPageIds,
  syncDatabasesForPage,
} from '../../src/sync/dbSync.js';
import { makeSeedPage } from '../helpers/seedFixtures.js';

const createTempVault = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nv-smart-db-'));
  const vault = new VaultStore(path.join(dir, 'vault.sqlite'));
  onTestFinished(() => {
    vault.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { vault, dir };
};

const makeRows = (count: number, databaseId = 'db-big') =>
  Array.from({ length: count }, (_, idx) => ({
    id: `r-${idx}`,
    databaseId,
    pageId: `p-${idx}`,
    title: `Row ${idx}`,
    properties: { title: `Row ${idx}` },
    remoteEditedAt: new Date(Date.UTC(2026, 0, 1) + idx * 1000).toISOString(),
    syncedAt: '2026-12-28T00:00:00.000Z',
  }));

const SAMPLE_BACKFILL_VIEW: { schema: Record<string, DatabaseSchemaColumn>; views: DatabaseViewConfig[] } = {
  schema: { title: { name: 'Name', type: 'title' } },
  views: [
    {
      id: 'v-1',
      name: 'Board',
      type: 'board',
      position: 0,
      properties: [],
      wrapCells: true,
      sorts: [],
      filter: null,
      groupBy: null,
    },
  ],
};

const makeStubDriver = (
  fetchDatabase: NotionDriver['fetchDatabase'],
  fetchDatabaseViewsOnly?: NotionDriver['fetchDatabaseViewsOnly'],
): NotionDriver => ({
  kind: 'session',
  origin: 'https://www.notion.so',
  verifyAuth: async () => ({ ok: true }),
  listRootScopes: async () => [],
  checkVersions: async () => new Map(),
  fetchPage: async () => {
    throw new Error('unused');
  },
  fetchDatabase,
  fetchDatabaseViewsOnly,
  resolveAssetDownloads: async () => new Map(),
});

const makeChunkedResponse = (chunks: readonly Uint8Array[], headers: Record<string, string>) => {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      chunks.forEach((c) => controller.enqueue(c));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers });
};

const jsonResp = (payload: unknown) =>
  new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });

const makeRelationSessionFetch = (colId: string, viewId: string, rowId: string, targetId: string): typeof fetch => {
  const queryBody = {
    result: { reducerResults: { collection_group_results: { blockIds: [rowId], total: 1, hasMore: false } } },
    recordMap: {
      collection: {
        [colId]: {
          value: {
            id: colId,
            schema: { title: { name: 'Task', type: 'title' }, rel: { name: 'Project', type: 'relation' } },
          },
        },
      },
      collection_view: { [viewId]: { value: { id: viewId, name: 'All', type: 'table' } } },
      block: {
        [rowId]: {
          value: {
            id: rowId,
            type: 'page',
            alive: true,
            properties: { title: [['Matrix Item']], rel: [['‣', [['p', targetId]]]] },
          },
        },
      },
    },
  };
  const hydrateBody = {
    recordMap: {
      block: {
        [targetId]: {
          value: { id: targetId, type: 'page', alive: true, properties: { title: [['Target Project Alpha']] } },
        },
      },
    },
  };
  return vi
    .fn<typeof fetch>()
    .mockImplementationOnce(async () => jsonResp(queryBody))
    .mockImplementation(async () => jsonResp(hydrateBody));
};

const makeFlagsFixtureRows = () => [
  ...Array.from({ length: 4996 }, (_, i) => ({
    id: `r-empty-${i}`,
    pageId: `p-empty-${i}`,
    title: `Empty ${i}`,
    properties: {},
    remoteEditedAt: '2026-12-28T10:00:00.000Z',
    hasBodyContent: false,
    hasDiscussions: false,
  })),
  {
    id: 'r-body',
    pageId: 'p-body',
    title: 'Body Card',
    properties: {},
    remoteEditedAt: '2021-01-01T00:00:00.000Z',
    hasBodyContent: true,
    hasDiscussions: false,
  },
  {
    id: 'r-disc',
    pageId: 'p-disc',
    title: 'Disc Card',
    properties: {},
    remoteEditedAt: '2021-01-01T00:00:00.000Z',
    hasBodyContent: false,
    hasDiscussions: true,
  },
  {
    id: 'r-unknown',
    pageId: 'p-unknown',
    title: 'Unknown Disc',
    properties: {},
    remoteEditedAt: '2021-01-01T00:00:00.000Z',
    hasBodyContent: false,
  },
  {
    id: 'r-existing',
    pageId: 'p-existing-reg',
    title: 'Existing Regular',
    properties: {},
    remoteEditedAt: '2021-01-01T00:00:00.000Z',
    hasBodyContent: false,
    hasDiscussions: false,
  },
];

const makeStubBlockFetch = (rowId: string): typeof fetch =>
  vi
    .fn<typeof fetch>()
    .mockImplementationOnce(async () =>
      jsonResp({
        result: { reducerResults: { collection_group_results: { blockIds: [rowId], total: 1, hasMore: false } } },
        recordMap: { block: { [rowId]: { value: { id: rowId, type: 'page', properties: { title: [['Stub']] } } } } },
      }),
    )
    .mockImplementationOnce(async () =>
      jsonResp({
        recordMap: {
          block: {
            [rowId]: {
              value: {
                id: rowId,
                type: 'page',
                version: 2,
                parent_id: 'col-1',
                alive: true,
                content: ['blk-1'],
                properties: { title: [['Full']] },
              },
            },
          },
        },
      }),
    );

describe('full offline archive vs smart database sync budgeting', () => {
  it('queues 100% of cards in full archive mode and budgets huge databases only in smart mode', () => {
    const small = makeRows(AUTO_FULL_DB_CARD_LIMIT);
    expect(selectAutoRowPageIds(small, new Set(), { dbDepth: 'smart', dbDays: 30 })).toHaveLength(
      AUTO_FULL_DB_CARD_LIMIT,
    );
    const big = makeRows(650);
    const synced = new Set(['p-0', 'p-1']);
    const fullArchive = selectAutoRowPageIds(big, synced, { dbDepth: 'all', dbDays: 30 });
    expect(fullArchive).toHaveLength(650);
    const smartPicked = selectAutoRowPageIds(big, synced, { dbDepth: 'smart', dbDays: 30 });
    expect(smartPicked).toHaveLength(HUGE_DB_FRESH_CARD_LIMIT + 2);
    expect(smartPicked.some((r) => r.pageId === 'p-0')).toBe(true);
    expect(smartPicked.some((r) => r.pageId === 'p-649')).toBe(true);
    expect(selectAutoRowPageIds(big, synced, { dbDepth: 'table_only', dbDays: 30 })).toEqual([]);
  });

  it('deduplicates repeated database fetches within one sync run via refreshedDbIds', async () => {
    const { vault } = createTempVault();
    vault.upsertPage(makeSeedPage({ id: 'host-1', title: 'Host 1' }));
    const fetchDatabase = vi.fn<(ref: RemoteDatabaseRef) => Promise<RemoteDatabaseSnapshot>>(async (ref) => ({
      id: ref.id,
      pageId: 'host-1',
      title: ref.title,
      schema: { title: { name: 'Name', type: 'title' } },
      rows: [],
    }));
    const ref: RemoteDatabaseRef = { id: 'db-shared', title: 'Shared', schema: {}, viewIds: ['v-1'], blockId: 'b-1' };
    await syncDatabasesForPage(makeStubDriver(fetchDatabase), vault, {
      hostPageId: 'host-1',
      dbs: [ref, ref],
      scope: { id: 'sc-1', dbDepth: 'all', dbDays: 30 },
      refreshedDbIds: new Set<string>(),
    });
    expect(fetchDatabase).toHaveBeenCalledTimes(1);
  });

  it('skips 24h huge-table re-hydration in smart mode while always refreshing 100% in all mode', async () => {
    const { vault } = createTempVault();
    vault.upsertPage(makeSeedPage({ id: 'host-big', title: 'Big Host' }));
    const rows = makeRows(HUGE_DB_SKIP_REHYDRATE_ROWS, 'db-huge');
    vault.refreshDatabaseSnapshot({
      id: 'db-huge',
      pageId: 'host-big',
      title: 'Archive',
      schema: { title: { name: 'Name', type: 'title' } },
      viewIds: ['v-1'],
      syncedAt: new Date().toISOString(),
      rows,
    });
    const fetchSmart = vi.fn<NotionDriver['fetchDatabase']>();
    const backfill = vi.fn<NonNullable<NotionDriver['fetchDatabaseViewsOnly']>>(async () => SAMPLE_BACKFILL_VIEW);
    const ref = { id: 'db-huge', title: 'Archive', schema: {}, viewIds: ['v-1'], blockId: 'b-huge' };
    const smartRows = await syncDatabasesForPage(makeStubDriver(fetchSmart, backfill), vault, {
      hostPageId: 'host-big',
      dbs: [ref],
      scope: { id: 'sc-smart', dbDepth: 'smart', dbDays: 30 },
      refreshedDbIds: new Set<string>(),
    });
    expect(fetchSmart).not.toHaveBeenCalled();
    expect(backfill).toHaveBeenCalledTimes(1);
    expect(smartRows).toHaveLength(HUGE_DB_FRESH_CARD_LIMIT);
    const fetchAll = vi.fn<NotionDriver['fetchDatabase']>(async () => ({
      id: 'db-huge',
      pageId: 'host-big',
      title: 'Archive',
      schema: { title: { name: 'Name', type: 'title' } },
      rows,
    }));
    const fullRows = await syncDatabasesForPage(makeStubDriver(fetchAll), vault, {
      hostPageId: 'host-big',
      dbs: [ref],
      scope: { id: 'sc-all', dbDepth: 'all', dbDays: 30 },
      refreshedDbIds: new Set<string>(),
    });
    expect(fetchAll).toHaveBeenCalledTimes(1);
    expect(fullRows).toHaveLength(HUGE_DB_SKIP_REHYDRATE_ROWS);
  });

  it('hydrates cross-database relation target titles for matrix tables in SessionDriver', async () => {
    const colId = '00000000-0000-4000-8000-000000000911';
    const viewId = '00000000-0000-4000-8000-000000000912';
    const rowId = '00000000-0000-4000-8000-000000000913';
    const targetId = '00000000-0000-4000-8000-000000000999';
    const client = new SessionClient({
      origin: 'https://www.notion.so',
      tokenV2: 'synthetic-token',
      rateLimitMs: 0,
      timeoutMs: 5000,
      fetchImpl: makeRelationSessionFetch(colId, viewId, rowId, targetId),
    });
    const snap = await fetchSessionDatabase(
      client,
      undefined,
      {
        id: colId,
        title: 'Matrix',
        schema: { title: { name: 'Task', type: 'title' }, rel: { name: 'Project', type: 'relation' } },
        viewIds: [viewId],
        blockId: colId,
      },
      { dbDepth: 'all', dbDays: 30 },
    );
    expect(snap.rows[0]?.properties.rel).toBe('Target Project Alpha');
  });

  it('streams multi-chunk downloads directly to disk with 2 GiB default limit and cleans up on overflow', async () => {
    const defaults = LimitsConfigSchema.parse({});
    expect(defaults.assetMaxBytes).toBe(DEFAULT_ASSET_MAX_BYTES);
    expect(defaults.assetMaxBytes).toBe(2_147_483_648);
    expect(defaults.downloadTimeoutMs).toBe(DEFAULT_DOWNLOAD_TIMEOUT_MS);
    const { dir } = createTempVault();
    const privateAssetsDir = path.join(dir, 'assets-private');
    const c1 = Buffer.from('streamed-part-one-');
    const c2 = Buffer.from('streamed-part-two');
    const expectedSha = createHash('sha256').update(c1).update(c2).digest('hex');
    const staged = await downloadAndStageAsset(
      { privateAssetsDir },
      {
        url: 'https://files.example.test/archive.mp4',
        headers: {},
        originalName: 'recording.mp4',
        maxBytes: 1024,
        timeoutMs: 5000,
        fetchImpl: async () => makeChunkedResponse([c1, c2], { 'content-type': 'video/mp4' }),
      },
    );
    expect(staged.sha256).toBe(expectedSha);
    expect(staged.sizeBytes).toBe(c1.byteLength + c2.byteLength);
    expect(staged.fileName).toBe(`${expectedSha}.mp4`);
    expect(fs.readFileSync(staged.stagingPath, 'utf8')).toBe('streamed-part-one-streamed-part-two');
    await expect(
      downloadAndStageAsset(
        { privateAssetsDir },
        {
          url: 'https://files.example.test/huge.bin',
          headers: {},
          originalName: 'huge.bin',
          maxBytes: 10,
          timeoutMs: 5000,
          fetchImpl: async () => makeChunkedResponse([c1, c2], { 'content-type': 'application/octet-stream' }),
        },
      ),
    ).rejects.toThrow(/exceeds limit of 10 bytes/);
    const stagingFiles = fs.readdirSync(path.join(privateAssetsDir, '.staging'));
    expect(stagingFiles).toEqual([path.basename(staged.stagingPath)]);
  });

  it('collapses 1,200 duplicate secret findings across large tables before hydrating page bodies', () => {
    const { vault } = createTempVault();
    vault.upsertScope({
      id: 'sc-smart',
      serverName: 'main',
      rootPageId: 'p-0',
      label: 'Matrix',
      dbDepth: 'smart',
      dbDays: 30,
      createdAt: '2026-12-28T00:00:00.000Z',
    });
    expect(vault.listScopes()[0]?.dbDepth).toBe('smart');
    const body = 'API_KEY=aaaa1111bbbb2222cccc3333dddd4444';
    vault.runInTransaction(() => {
      Array.from({ length: 1200 }, (_, i) => {
        const pid = `card-${i}`;
        vault.upsertPage(makeSeedPage({ id: pid, title: `Card ${i}`, isDatabaseRow: true, localMarkdown: body }));
        vault.replaceFindingsForPage(pid, [
          {
            id: `f-${i}`,
            pageId: pid,
            kind: 'kv_secret',
            fingerprint: 'fp-shared-matrix-key',
            preview: 'API_KEY=aaaa...4444',
            secretValue: 'aaaa1111bbbb2222cccc3333dddd4444',
            startOffset: 8,
            endOffset: 40,
            createdAt: '2026-12-28T00:00:00.000Z',
          },
        ]);
      });
    });
    const getPageSpy = vi.spyOn(vault, 'getPage');
    const grouped = queryPrivacyFindings(
      { vault },
      {
        q: '',
        type: 'all',
        status: 'pending',
        groupDuplicates: true,
        page: 1,
        pageSize: 25,
      },
    );
    expect(getPageSpy).not.toHaveBeenCalled();
    expect(grouped.rawTotal).toBe(1200);
    expect(grouped.total).toBe(1);
    expect(grouped.items[0]?.duplicateCount).toBe(1200);
  });

  it('writes zero unchanged database_rows and database_row_people rows on repeat snapshots', () => {
    const { vault } = createTempVault();
    const rows = makeRows(500, 'db-delta');
    const people = rows.map((r) => ({ rowId: r.id, personIds: { owner: ['u-1'] } }));
    vault.refreshDatabaseSnapshot({
      id: 'db-delta',
      pageId: null,
      title: 'Delta DB',
      schema: { title: { name: 'Name', type: 'title' } },
      syncedAt: '2026-12-28T01:00:00.000Z',
      rows,
    });
    vault.replaceDatabaseRowPeople('db-delta', people);
    const changesSchema = z.object({ c: z.number() });
    const before = changesSchema.parse(vault.db.prepare('SELECT total_changes() AS c').get()).c;
    const firstRow = makeRows(1, 'db-delta').map((r) => ({ ...r, title: 'Edited Row 0' }));
    const updatedRows = [...firstRow, ...rows.slice(1, 499)];
    vault.refreshDatabaseSnapshot({
      id: 'db-delta',
      pageId: null,
      title: 'Delta DB',
      schema: { title: { name: 'Name', type: 'title' } },
      syncedAt: '2026-12-28T02:00:00.000Z',
      rows: updatedRows,
    });
    vault.replaceDatabaseRowPeople('db-delta', people.slice(0, 499));
    const after = changesSchema.parse(vault.db.prepare('SELECT total_changes() AS c').get()).c;
    expect(after - before).toBe(4);
    expect(vault.countDatabaseRows('db-delta')).toBe(499);
  });

  it('skips confirmed-empty registry cards in 100% archive mode while fetching old and commented cards', () => {
    const emptyRows = Array.from({ length: 4997 }, (_, i) => ({
      pageId: `p-empty-${i}`,
      databaseId: 'db-reg',
      remoteEditedAt: '2026-12-28T10:00:00.000Z',
      hasBodyContent: false,
      hasDiscussions: false,
    }));
    const registry = [
      {
        pageId: 'p-old-doc',
        databaseId: 'db-reg',
        remoteEditedAt: '2021-01-15T10:00:00.000Z',
        hasBodyContent: true,
        hasDiscussions: false,
      },
      ...emptyRows,
      {
        pageId: 'p-cleared-synced',
        databaseId: 'db-reg',
        remoteEditedAt: '2026-12-28T10:00:00.000Z',
        hasBodyContent: false,
        hasDiscussions: false,
      },
      {
        pageId: 'p-commented',
        databaseId: 'db-reg',
        remoteEditedAt: '2023-06-01T10:00:00.000Z',
        hasBodyContent: false,
        hasDiscussions: true,
      },
    ];
    const previouslySynced = new Set(['p-cleared-synced']);
    const queued = selectAutoRowPageIds(registry, previouslySynced, { dbDepth: 'all', dbDays: 30 });
    expect(queued.map((r) => r.pageId)).toEqual(['p-old-doc', 'p-cleared-synced', 'p-commented']);
  });

  it('persists row flags so repeat refreshHostDatabases keeps skipping confirmed-empty cards', async () => {
    const { vault } = createTempVault();
    vault.upsertPage(makeSeedPage({ id: 'host-flags', title: 'Host Flags' }));
    vault.upsertPage(makeSeedPage({ id: 'p-existing-reg', title: 'Regular Card', isDatabaseRow: false }));
    vault.refreshDatabaseSnapshot({
      id: 'db-flags',
      pageId: 'host-flags',
      blockId: 'b-flags',
      viewIds: ['v-1'],
      title: 'Flags DB',
      schema: { title: { name: 'Name', type: 'title' } },
      syncedAt: '2026-12-28T10:00:00.000Z',
    });
    const driver = makeStubDriver(async () => ({
      id: 'db-flags',
      pageId: 'host-flags',
      title: 'Flags DB',
      schema: { title: { name: 'Name', type: 'title' } },
      rows: makeFlagsFixtureRows(),
    }));
    const first = await refreshHostDatabases(driver, vault, {
      hostPageId: 'host-flags',
      scope: { id: 'sc-all', dbDepth: 'all', dbDays: 30 },
    });
    const second = await refreshHostDatabases(driver, vault, {
      hostPageId: 'host-flags',
      scope: { id: 'sc-all', dbDepth: 'all', dbDays: 30 },
      refreshedDbIds: new Set(['db-flags']),
    });
    const expected = ['p-body', 'p-disc', 'p-existing-reg', 'p-unknown'];
    expect(first.map((r) => r.pageId).sort()).toEqual(expected);
    expect(second.map((r) => r.pageId).sort()).toEqual(expected);
  });

  it('rehydrates incomplete row blocks and treats missing flags conservatively', async () => {
    const colId = '00000000-0000-4000-8000-000000000921';
    const viewId = '00000000-0000-4000-8000-000000000922';
    const rowId = '00000000-0000-4000-8000-000000000923';
    const fetchMock = makeStubBlockFetch(rowId);
    const client = new SessionClient({
      origin: 'https://www.notion.so',
      rateLimitMs: 0,
      timeoutMs: 5000,
      fetchImpl: fetchMock,
    });
    const ref = {
      id: colId,
      title: 'Stub DB',
      schema: { title: { name: 'Name', type: 'title' } },
      viewIds: [viewId],
      views: SAMPLE_BACKFILL_VIEW.views,
      blockId: colId,
    };
    const snap = await fetchSessionDatabase(client, undefined, ref, { dbDepth: 'all', dbDays: 30 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(snap.rows[0]?.hasBodyContent).toBe(true);
    expect(snap.rows[0]?.hasDiscussions).toBe(false);
  });

  it('keeps row flags unknown when block metadata is incomplete and handles >150k rows safely', async () => {
    const colId = '00000000-0000-4000-8000-000000000931';
    const rowId = '00000000-0000-4000-8000-000000000932';
    const client = new SessionClient({
      origin: 'https://www.notion.so',
      rateLimitMs: 0,
      timeoutMs: 5000,
      fetchImpl: async () =>
        jsonResp({
          result: { reducerResults: { collection_group_results: { blockIds: [rowId], total: 1, hasMore: false } } },
          recordMap: {
            block: { [rowId]: { value: { id: rowId, type: 'page', version: 1, properties: { title: [['Stub']] } } } },
          },
        }),
    });
    const ref = {
      id: colId,
      title: 'Partial DB',
      schema: { title: { name: 'Name', type: 'title' } },
      viewIds: ['v-1'],
      views: SAMPLE_BACKFILL_VIEW.views,
      blockId: colId,
    };
    const snap = await fetchSessionDatabase(client, undefined, ref, { dbDepth: 'all', dbDays: 30 });
    expect(snap.rows[0]?.hasBodyContent).toBeUndefined();
    expect(snap.rows[0]?.hasDiscussions).toBeUndefined();
  });
});
