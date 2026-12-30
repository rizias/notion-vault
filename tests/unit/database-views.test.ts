import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { parseCollectionViewsForBlock } from '../../src/drivers/session/collectionViews.js';
import { SessionClient } from '../../src/drivers/session/client.js';
import { fetchSessionDatabase } from '../../src/drivers/session/database.js';
import { fetchSessionDatabaseViewsBatch } from '../../src/drivers/session/databaseViewsBatch.js';
import type { NotionDriver } from '../../src/drivers/types.js';
import { VaultStore } from '../../src/storage/vaultStore.js';
import { backfillMissingDatabaseViews } from '../../src/sync/backfill.js';
import { AUTO_FULL_DB_CARD_LIMIT, selectAutoRowPageIds } from '../../src/sync/dbSync.js';
import { isUntitledDatabaseTitle, resolveColumnWidth } from '../../src/ui/web/features/database/columnSizing.js';
import {
  applyViewFilter,
  applyViewSorts,
  buildBoardGroups,
  isSupportedDbViewType,
  resolveOrderedColumns,
  UNASSIGNED_BUCKET_KEY,
  viewTypeLabelKey,
} from '../../src/ui/web/features/database/viewEngine.js';
import { makeSeedPage } from '../helpers/seedFixtures.js';

const SCHEMA = {
  title: { name: 'Task', type: 'title' },
  status: {
    name: 'Status',
    type: 'status',
    options: [
      { name: 'Backlog', color: 'gray' },
      { name: 'Active', color: 'blue' },
      { name: 'Done', color: 'green' },
    ],
  },
  score: { name: 'Score', type: 'number' },
  notes: { name: 'Notes', type: 'text' },
};

const ROWS = [
  { id: 'r1', pageId: 'p1', hasPage: true, title: 'Alpha', properties: { status: 'Done', score: '10', notes: 'hi' } },
  { id: 'r2', pageId: 'p2', hasPage: true, title: 'Beta', properties: { status: 'Active', score: '3', notes: 'yo' } },
  { id: 'r3', pageId: 'p3', hasPage: true, title: 'Gamma', properties: { status: 'Active', score: '20', notes: '' } },
];

describe('inline database presentation', () => {
  const notes = { key: 'notes', isTitle: false, wrap: true };
  const title = { key: 'title', isTitle: true, wrap: true };
  const row = { id: 'r', pageId: null, hasPage: false, title: 'Short', properties: { notes: '' } };

  it('recognizes blank and legacy database titles without hiding actual names', () => {
    const id = '00000000-0000-4000-8000-000000000abc';
    expect(isUntitledDatabaseTitle('', id)).toBe(true);
    expect(isUntitledDatabaseTitle('  \t', id)).toBe(true);
    expect(isUntitledDatabaseTitle(id, id)).toBe(true);
    expect(isUntitledDatabaseTitle(' 00000000000040008000000000000ABC ', ` ${id} `)).toBe(true);
    expect(isUntitledDatabaseTitle('Payments', id)).toBe(false);
    expect(isUntitledDatabaseTitle('00000000-0000-4000-8000-000000000def', id)).toBe(false);
  });

  it('preserves explicit widths within bounds and falls back for invalid values', () => {
    const checkbox = { notes: { name: 'Paid', type: 'checkbox' } };
    expect(resolveColumnWidth({ ...notes, width: 312.5 }, SCHEMA, ROWS)).toBe(312.5);
    expect(resolveColumnWidth({ ...title, width: 5 }, SCHEMA, ROWS)).toBe(80);
    expect(resolveColumnWidth({ ...notes, width: 81 }, checkbox, ROWS)).toBe(88);
    expect(resolveColumnWidth({ ...notes, width: 1500 }, SCHEMA, ROWS)).toBe(1200);
    expect(resolveColumnWidth({ ...notes, width: Infinity }, SCHEMA, ROWS)).toBe(104);
    expect(resolveColumnWidth({ ...notes, width: 0 }, SCHEMA, ROWS)).toBe(104);
  });

  it('uses compact type bounds, header length and extra space for pills', () => {
    expect(resolveColumnWidth(title, SCHEMA, ROWS)).toBe(130);
    expect(resolveColumnWidth(notes, SCHEMA, [])).toBe(104);
    expect(resolveColumnWidth({ ...notes, key: 'score' }, SCHEMA, ROWS)).toBe(84);
    expect(resolveColumnWidth({ ...notes, key: 'status' }, SCHEMA, ROWS)).toBe(96);
    expect(resolveColumnWidth({ ...notes, key: 'Long header' }, {}, [])).toBe(127);
    const rows = [{ ...row, properties: { status: 'In progress' } }];
    expect(resolveColumnWidth({ ...notes, key: 'status' }, SCHEMA, rows)).toBe(127);
  });

  it('measures only link labels and the longest line within the first 50 rows', () => {
    const linked = { ...row, properties: { notes: 'short\n[Payment info](https://example.test/very/long/address)' } };
    const wide = { ...row, title: 'x'.repeat(100), properties: { notes: 'y'.repeat(100) } };
    const sample = Array.from({ length: 49 }, () => row);
    expect(resolveColumnWidth(notes, SCHEMA, [...sample, linked, wide])).toBe(118);
    expect(resolveColumnWidth(title, SCHEMA, [wide])).toBe(240);
    expect(resolveColumnWidth(notes, SCHEMA, [wide])).toBe(220);
  });
});

describe('database collection views and tree descendant helpers', () => {
  it('parses ordered Notion collection_view records with widths, wrapping, filters, sorts, and grouping', () => {
    const views = parseCollectionViewsForBlock(
      { id: 'blk-1', type: 'collection_view_page', view_ids: ['v-board', 'v-table'] },
      {
        block: {},
        collection: {},
        collection_view: {
          'v-table': {
            name: 'Grid',
            type: 'table',
            format: {
              table_wrap: false,
              table_properties: [
                { property: 'status', visible: true, width: 140 },
                { property: 'title', visible: true, width: 260 },
                { property: 'notes', visible: false },
              ],
            },
            query2: {
              sort: [{ property: 'score', direction: 'descending' }],
              filter: {
                operator: 'and',
                filters: [{ property: 'status', filter: { operator: 'status_is', value: { value: 'Active' } } }],
              },
            },
          },
          'v-board': {
            name: 'Board',
            type: 'board',
            format: {
              board_columns_by: { property: 'status' },
              board_groups2: [
                { property: 'status', value: { type: 'exact', value: 'Active' } },
                { property: 'status', value: { type: 'exact', value: 'Done' }, hidden: true },
              ],
            },
          },
        },
      },
    );
    expect(views.map((v) => v.id)).toEqual(['v-board', 'v-table']);
    expect(views[0]?.groupBy?.manualOrder).toEqual(['Active', 'Done']);
    expect(views[0]?.groupBy?.hiddenValues).toEqual(['Done']);
    expect(views[1]?.wrapCells).toBe(false);
    expect(views[1]?.properties[0]).toEqual({ property: 'status', visible: true, width: 140 });
    expect(views[1]?.sorts).toEqual([{ property: 'score', direction: 'descending' }]);
    expect(views[1]?.filter).toEqual({ and: [{ property: 'status', operator: 'status_is', value: 'Active' }] });
  });

  it('orders visible columns, filters, sorts, and groups board cards from view config', () => {
    const tableView = {
      id: 'v-table',
      name: 'Grid',
      type: 'table',
      position: 0,
      wrapCells: false,
      properties: [
        { property: 'status', visible: true, width: 140 },
        { property: 'title', visible: true, width: 260 },
        { property: 'notes', visible: false },
      ],
      sorts: [{ property: 'score', direction: 'descending' as const }],
      filter: { and: [{ property: 'status', operator: 'status_is', value: 'Active' }] },
      groupBy: null,
    };
    const cols = resolveOrderedColumns(SCHEMA, tableView);
    expect(cols.map((c) => c.key)).toEqual(['status', 'title']);
    expect(cols[0]?.wrap).toBe(false);
    const filtered = applyViewFilter(ROWS, tableView.filter, SCHEMA);
    const sorted = applyViewSorts(filtered, tableView.sorts, SCHEMA);
    expect(sorted.map((r) => r.id)).toEqual(['r3', 'r2']);
    const board = buildBoardGroups(
      ROWS,
      SCHEMA,
      {
        ...tableView,
        type: 'board',
        groupBy: {
          property: 'status',
          manualOrder: ['Active', 'Backlog', 'Done'],
          hiddenValues: ['Done'],
          hideEmptyGroups: true,
        },
      },
      'Unassigned',
    );
    expect(board.buckets.map((b) => b.label)).toEqual(['Active']);
    expect(board.buckets[0]?.items.map((r) => r.id)).toEqual(['r2', 'r3']);
  });

  it('terminates safely on cyclic parent chains when computing DB-row descendants', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nv-views-unit-'));
    const vault = new VaultStore(path.join(dir, 'vault.sqlite'));
    onTestFinished(() => {
      vault.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    vault.upsertPage(makeSeedPage({ id: 'row', title: 'Row', isDatabaseRow: true, parentId: 'sub' }));
    vault.upsertPage(makeSeedPage({ id: 'sub', title: 'Sub', parentId: 'row' }));
    vault.upsertPage(makeSeedPage({ id: 'root', title: 'Root', parentId: null }));
    const excluded = vault.listDbRowDescendantIds();
    expect(excluded.has('row')).toBe(true);
    expect(excluded.has('sub')).toBe(true);
    expect(excluded.has('root')).toBe(false);
  });

  it('persists and reads back database_views and page_layouts ordered by position', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nv-views-store-'));
    const vault = new VaultStore(path.join(dir, 'vault.sqlite'));
    onTestFinished(() => {
      vault.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    vault.upsertPage(makeSeedPage({ id: 'pg-1', title: 'Roadmap' }));
    vault.upsertPageLayout('pg-1', { pageType: 'collection_view_page', isFullWidth: true });
    vault.refreshDatabaseSnapshot({ id: 'db-1', pageId: 'pg-1', title: 'Roadmap', schema: SCHEMA, syncedAt: null });
    vault.replaceDatabaseViews('db-1', [
      {
        id: 'v2',
        name: 'Grid',
        type: 'table',
        position: 1,
        wrapCells: false,
        properties: [],
        sorts: [],
        filter: null,
        groupBy: null,
      },
      {
        id: 'v1',
        name: 'Kanban',
        type: 'board',
        position: 0,
        wrapCells: true,
        properties: [],
        sorts: [],
        filter: null,
        groupBy: null,
      },
    ]);
    expect(vault.getPageLayout('pg-1')).toEqual({ pageType: 'collection_view_page', isFullWidth: true });
    expect(vault.getDatabase('db-1')?.database.views?.map((v) => v.id)).toEqual(['v1', 'v2']);
  });
});

const STATUS_BOARD_FIXTURE = {
  schema: {
    status: {
      name: 'Status',
      type: 'status',
      options: [
        { id: 'opt-1', name: 'Backlog', color: 'gray' },
        { id: 'opt-2', name: 'Active', color: 'blue' },
        { id: 'opt-3', name: 'Done', color: 'green' },
      ],
      groups: [{ id: 'grp-1', name: 'In Progress', color: 'blue', optionIds: ['opt-2'] }],
    },
  },
  view: {
    name: 'Status Board',
    type: 'board',
    page_sort: ['11111111-1111-1111-1111-111111111111', '22222222-2222-2222-2222-222222222222'],
    format: {
      board_cover_size: 'large',
      board_columns_by: { property: 'status', groupBy: 'group', hideEmptyGroups: true, disableBoardColorColumns: true },
      board_columns: [
        { property: 'status', value: { type: 'status', value: { type: 'group', group: 'grp-1' } } },
        { property: 'status', value: { type: 'status', value: { type: 'option', option: 'Done' } }, hidden: true },
        { property: 'status', value: { type: 'status' }, hidden: true },
      ],
    },
  },
};

const BACKFILL_QUERY_BODY = {
  result: { reducerResults: { collection_group_results: { blockIds: ['r1'], total: 1, hasMore: false } } },
  recordMap: {
    block: {
      r1: { value: { id: 'r1', type: 'page', version: 1, parent_id: 'col-1', properties: { title: [['Card']] } } },
    },
  },
};

const BACKFILL_SYNC_BODY = {
  recordMap: {
    collection: {
      'col-1': {
        value: {
          id: 'col-1',
          schema: {
            title: { name: 'Name', type: 'title' },
            st: {
              name: 'State',
              type: 'status',
              options: [{ id: 'o1', value: 'Todo', color: 'gray' }],
              groups: [{ id: 'g1', name: 'To-do', color: 'gray', optionIds: ['o1'] }],
            },
          },
        },
      },
    },
    collection_view: {
      'v-1': {
        value: {
          id: 'v-1',
          name: 'Kanban',
          type: 'board',
          format: {
            board_columns_by: { property: 'st', groupBy: 'option' },
            board_columns: [{ property: 'st', value: { type: 'status', value: { type: 'option', option: 'Todo' } } }],
          },
        },
      },
    },
  },
};

const jsonOk = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });

const makeBackfillFetch = () => {
  const queue = [BACKFILL_QUERY_BODY, BACKFILL_SYNC_BODY];
  return async () => jsonOk(queue.shift());
};

describe('extended board view parsing and backfill', () => {
  it('parses format.board_columns with status objects, empty sentinel, color/size flags, and page_sort', () => {
    const views = parseCollectionViewsForBlock(
      { id: 'blk-2', type: 'collection_view_page', view_ids: ['v-s'] },
      { block: {}, collection: {}, collection_view: { 'v-s': STATUS_BOARD_FIXTURE.view } },
      STATUS_BOARD_FIXTURE.schema,
    );
    expect(views[0]?.cardSize).toBe('large');
    expect(views[0]?.pageSort).toEqual([
      '11111111-1111-1111-1111-111111111111',
      '22222222-2222-2222-2222-222222222222',
    ]);
    expect(views[0]?.groupBy).toEqual({
      property: 'status',
      hideEmptyGroups: true,
      manualOrder: ['In Progress', 'Done', UNASSIGNED_BUCKET_KEY],
      hiddenValues: ['Done', UNASSIGNED_BUCKET_KEY],
      statusGroupBy: 'group',
      colorColumns: false,
    });
  });

  it('splits multi_select cards across buckets, separates hiddenBuckets, and honors pageSort', () => {
    const msSchema = {
      title: { name: 'Item', type: 'title' },
      tags: {
        name: 'Tags',
        type: 'multi_select',
        options: [
          { name: 'API', color: 'blue' },
          { name: 'UI', color: 'purple' },
          { name: 'Ops', color: 'orange' },
        ],
      },
    };
    const msRows = [
      { id: 'r1', pageId: 'p1', hasPage: true, title: 'First', properties: { tags: 'API, UI' } },
      { id: 'r2', pageId: 'p2', hasPage: true, title: 'Second', properties: { tags: 'UI' } },
      { id: 'r3', pageId: 'p3', hasPage: true, title: 'Hidden', properties: { tags: 'Ops' } },
    ];
    const result = buildBoardGroups(
      msRows,
      msSchema,
      {
        id: 'v-ms',
        name: 'Tags Board',
        type: 'board',
        position: 0,
        wrapCells: true,
        properties: [],
        sorts: [],
        filter: null,
        pageSort: ['p2', 'p1'],
        groupBy: {
          property: 'tags',
          manualOrder: ['UI', 'API', 'Ops'],
          hiddenValues: ['Ops'],
          hideEmptyGroups: true,
        },
      },
      'Unassigned',
    );
    expect(result.buckets.map((b) => b.label)).toEqual(['UI', 'API']);
    expect(result.buckets[0]?.items.map((r) => r.pageId)).toEqual(['p2', 'p1']);
    expect(result.buckets[0]?.color).toBe('purple');
    expect(result.buckets[1]?.items.map((r) => r.pageId)).toEqual(['p1']);
    expect(result.hiddenBuckets.map((b) => b.label)).toEqual(['Ops']);
    expect(result.hiddenBuckets[0]?.items.map((r) => r.pageId)).toEqual(['p3']);
  });

  it('backfills missing collection_view records in fetchSessionDatabase', async () => {
    const client = new SessionClient({
      origin: 'https://www.notion.so',
      tokenV2: 'tok',
      rateLimitMs: 0,
      timeoutMs: 5000,
      fetchImpl: makeBackfillFetch(),
    });
    const snap = await fetchSessionDatabase(
      client,
      'ws-1',
      { id: 'col-1', blockId: 'b-1', title: 'Tasks', schema: {}, viewIds: ['v-1'] },
      { dbDepth: 'all', dbDays: 30 },
    );
    expect(snap.views?.map((v) => v.id)).toEqual(['v-1']);
    expect(snap.views?.[0]?.groupBy?.manualOrder).toEqual(['Todo']);
    expect(snap.schema.st?.groups?.[0]?.name).toBe('To-do');
  });

  it('parses format.property_filters, relation board columns, and inclusive date filter ops', () => {
    const views = parseCollectionViewsForBlock(
      { id: 'blk-rel', type: 'collection_view_page', view_ids: ['v-rel'] },
      {
        block: { 'rel-1': { id: 'rel-1', type: 'page', properties: { title: [['Team Alpha']] } } },
        collection: {},
        collection_view: {
          'v-rel': {
            name: 'By Team',
            type: 'board',
            format: {
              board_columns_by: { property: 'team' },
              board_columns: [
                {
                  property: 'team',
                  value: { type: 'relation', value: { id: 'rel-1', table: 'block', spaceId: 'sp-1' } },
                },
                { property: 'team', value: { type: 'relation' }, hidden: true },
              ],
              property_filters: [
                {
                  id: 'f1',
                  filter: { property: 'due', filter: { operator: 'date_is_on_or_after', value: '2026-12-01' } },
                },
              ],
            },
          },
        },
      },
    );
    expect(views[0]?.groupBy?.manualOrder).toEqual(['Team Alpha', UNASSIGNED_BUCKET_KEY]);
    expect(views[0]?.groupBy?.hiddenValues).toEqual([UNASSIGNED_BUCKET_KEY]);
    expect(views[0]?.filter).toEqual({ property: 'due', operator: 'date_is_on_or_after', value: '2026-12-01' });
    const dueSchema = { due: { name: 'Due', type: 'date' } };
    const dateRows = [
      { id: 'd1', pageId: 'p1', hasPage: true, title: 'Old', properties: { due: '2026-11-30' } },
      { id: 'd2', pageId: 'p2', hasPage: true, title: 'Edge', properties: { due: '2026-12-01' } },
      { id: 'd3', pageId: 'p3', hasPage: true, title: 'New', properties: { due: '2026-12-05' } },
    ];
    const after = applyViewFilter(dateRows, views[0]?.filter, dueSchema);
    expect(after.map((r) => r.id)).toEqual(['d2', 'd3']);
    const before = applyViewFilter(
      dateRows,
      { property: 'due', operator: 'date_is_on_or_before', value: '2026-12-01' },
      dueSchema,
    );
    expect(before.map((r) => r.id)).toEqual(['d1', 'd2']);
  });

  it('does not match empty or non-numeric cells for number_equals and date_is filters', () => {
    const schema = { amt: { name: 'Amt', type: 'number' }, due: { name: 'Due', type: 'date' } };
    const rows = [
      { id: 'empty', pageId: 'p1', hasPage: true, title: 'Empty', properties: { amt: '', due: '' } },
      { id: 'bad', pageId: 'p2', hasPage: true, title: 'Bad', properties: { amt: 'N/A', due: '' } },
      { id: 'ok', pageId: 'p3', hasPage: true, title: 'Ok', properties: { amt: '42', due: '2026-12-01' } },
    ];
    expect(applyViewFilter(rows, { property: 'amt', operator: 'number_equals', value: 'abc' }, schema)).toEqual([]);
    expect(
      applyViewFilter(rows, { property: 'amt', operator: 'number_equals', value: '42' }, schema).map((r) => r.id),
    ).toEqual(['ok']);
    expect(applyViewFilter(rows, { property: 'due', operator: 'date_is', value: '' }, schema)).toEqual([]);
    expect(
      applyViewFilter(rows, { property: 'due', operator: 'date_is', value: '2026-12-01' }, schema).map((r) => r.id),
    ).toEqual(['ok']);
  });

  it('classifies supported vs unsupported view types honestly without defaulting to table', () => {
    expect(isSupportedDbViewType('table')).toBe(true);
    expect(isSupportedDbViewType('board')).toBe(true);
    expect(isSupportedDbViewType('list')).toBe(true);
    expect(isSupportedDbViewType('calendar')).toBe(true);
    expect(isSupportedDbViewType('gallery')).toBe(true);
    expect(isSupportedDbViewType('chart')).toBe(false);
    expect(isSupportedDbViewType('form_editor')).toBe(false);
    expect(isSupportedDbViewType('timeline')).toBe(false);
    expect(isSupportedDbViewType('feed')).toBe(false);
    expect(isSupportedDbViewType('map')).toBe(false);
    expect(isSupportedDbViewType('future_widget')).toBe(false);
    expect(viewTypeLabelKey('chart')).toBe('viewChart');
    expect(viewTypeLabelKey('form_editor')).toBe('viewForm');
    expect(viewTypeLabelKey('future_widget')).toBe('');
  });
});

const makeViewsBackfillDriver = (client: SessionClient): NotionDriver => ({
  kind: 'session',
  origin: 'https://www.notion.so',
  verifyAuth: async () => ({ ok: true }),
  listRootScopes: async () => [],
  checkVersions: async () => new Map(),
  fetchPage: async () => {
    throw new Error('unused');
  },
  fetchDatabase: async () => {
    throw new Error('unused');
  },
  fetchDatabaseViewsBatch: (refs, sig) => fetchSessionDatabaseViewsBatch(client, 'ws-1', refs, sig),
  resolveAssetDownloads: async () => new Map(),
});

const BACKFILL_BATCH_RESPONSES = () => [
  {
    recordMap: { collection: { 'col-1': { value: { id: 'col-1', schema: { title: { name: 'T', type: 'title' } } } } } },
  },
  { recordMap: {} },
  { recordMap: { block: { 'blk-1': { value: { id: 'blk-1', type: 'collection_view', view_ids: ['v-live'] } } } } },
  { recordMap: { collection_view: { 'v-live': { value: { id: 'v-live', name: 'Live Chart', type: 'chart' } } } } },
];

describe('database views backfill', () => {
  it('batch-backfills missing database views including stale block view_ids recovery', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nv-views-backfill-'));
    const vault = new VaultStore(path.join(dir, 'vault.sqlite'));
    onTestFinished(() => {
      vault.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    vault.upsertPage(makeSeedPage({ id: 'host-1', title: 'Host' }));
    vault.refreshDatabaseSnapshot({
      id: 'col-1',
      pageId: 'host-1',
      blockId: 'blk-1',
      viewIds: ['v-stale'],
      title: 'Stats',
      schema: SCHEMA,
      syncedAt: '2026-12-01T00:00:00.000Z',
    });
    const responses = BACKFILL_BATCH_RESPONSES();
    const client = new SessionClient({
      origin: 'https://www.notion.so',
      tokenV2: 'tok',
      rateLimitMs: 0,
      timeoutMs: 5000,
      fetchImpl: async () => jsonOk(responses.shift()),
    });
    const res = await backfillMissingDatabaseViews(makeViewsBackfillDriver(client), vault);
    expect(res).toEqual({ checked: 1, updated: 1 });
    expect(vault.listDatabasesMissingViews()).toEqual([]);
    expect(vault.listDatabaseViews('col-1').map((v) => ({ id: v.id, type: v.type }))).toEqual([
      { id: 'v-live', type: 'chart' },
    ]);
  });

  it('prioritizes database rows with hasDiscussions in smart mode and archives all rows in all mode', () => {
    const rows = Array.from({ length: AUTO_FULL_DB_CARD_LIMIT + 10 }, (_, idx) => ({
      pageId: `p-${idx}`,
      databaseId: 'db-big',
      remoteEditedAt: new Date(Date.UTC(2026, 0, 1 + Math.floor(idx / 10), idx % 24)).toISOString(),
      hasDiscussions: idx === 0,
    }));
    const selected = selectAutoRowPageIds(rows, new Set(), { dbDepth: 'smart', dbDays: 30 }).map((r) => r.pageId);
    expect(selected).toContain('p-0');
    expect(selected).toContain(`p-${AUTO_FULL_DB_CARD_LIMIT + 9}`);
    expect(selected).not.toContain('p-1');
    expect(selectAutoRowPageIds(rows, new Set(), { dbDepth: 'all', dbDays: 30 })).toHaveLength(rows.length);
  });
});
