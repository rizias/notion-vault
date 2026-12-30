import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { OfficialApiDriver } from '../../src/drivers/official/driver.js';
import { RateLimiter, waitBackoff } from '../../src/drivers/rateLimiter.js';
import { SessionClient } from '../../src/drivers/session/client.js';
import { SessionDriver } from '../../src/drivers/session/driver.js';
import { collectRootsFromUserContent } from '../../src/drivers/session/rootDiscovery.js';
import { applySnapshotToVault } from '../../src/sync/snapshotApply.js';
import { createVersionBatchChecker } from '../../src/sync/versionCheck.js';
import { makeTempHome, openTestVault } from '../helpers/seedFixtures.js';

const ROOT_ID = '00000000-0000-4000-8000-000000000010';
const CHILD_ID = '00000000-0000-4000-8000-000000000011';
const FOREIGN_ID = '00000000-0000-4000-8000-000000000099';
const PAGE_ID = '00000000-0000-4000-8000-000000000020';
const DB_ID = '00000000-0000-4000-8000-000000000021';

const UrlsBodySchema = z.object({ urls: z.array(z.object({ url: z.string() })) });

const jsonResponse = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

const nestedReplyDriver = (version: number, comments: string[], replies: Record<string, string>) => {
  const recordMap = {
    block: {
      [PAGE_ID]: { value: { id: PAGE_ID, type: 'page', alive: true, version, content: [CHILD_ID] } },
      [CHILD_ID]: { value: { id: CHILD_ID, type: 'text', alive: true, parent_id: PAGE_ID, discussions: [ROOT_ID] } },
    },
    discussion: { [ROOT_ID]: { value: { id: ROOT_ID, parent_id: CHILD_ID, alive: true, comments } } },
    comment: Object.fromEntries(
      Object.entries(replies).map(([id, text], i) => [
        id,
        { value: { id, alive: true, text: [[text]], created_time: 1000 + i } },
      ]),
    ),
  };
  return new SessionDriver({
    origin: 'https://example.test',
    timeoutMs: 1000,
    rateLimitMs: 0,
    fetchImpl: async () => jsonResponse({ recordMap }),
  });
};

async function fetchCard(driver: SessionDriver) {
  const result = (await driver.fetchPages([PAGE_ID])).get(PAGE_ID);
  assert(result?.ok);
  return { ...result.snapshot, createdBy: 'Author' };
}

const makePartialUserMergeRoutes = (uid: string) =>
  new Map<string, () => Response>([
    [
      `/v1/pages/${PAGE_ID}`,
      () =>
        jsonResponse({
          id: PAGE_ID,
          created_by: { object: 'user', id: uid },
          last_edited_by: { object: 'user', id: uid },
          properties: {
            Title: { type: 'title', title: [{ plain_text: 'Team' }] },
            Owner: {
              type: 'people',
              people: [{ id: uid, name: 'Bob Jones', person: { email: 'bob@example.test' } }],
            },
          },
        }),
    ],
    [
      `/v1/blocks/${PAGE_ID}/children`,
      () =>
        jsonResponse({
          results: [
            {
              id: 'blk-1',
              type: 'paragraph',
              paragraph: {
                rich_text: [{ type: 'mention', mention: { type: 'user', user: { id: uid, name: 'Bob Jones' } } }],
              },
            },
          ],
        }),
    ],
    [
      `/v1/databases/${DB_ID}`,
      () => jsonResponse({ title: [{ plain_text: 'DB' }], properties: { Owner: { id: 'o', type: 'people' } } }),
    ],
    [
      `/v1/databases/${DB_ID}/query`,
      () =>
        jsonResponse({
          results: [1, 2, 3].map((n) => ({
            id: `00000000-0000-4000-8000-00000000020${n}`,
            properties: { Owner: { type: 'people', people: [{ id: uid, object: 'user' }] } },
          })),
        }),
    ],
  ]);

const makeSessionUserRoutes = () => {
  const uidA = '11111111-1111-4111-8111-111111111101';
  const uidB = '11111111-1111-4111-8111-111111111102';
  const rowId = '22222222-2222-4222-8222-222222222201';
  const pageBody = {
    recordMap: {
      block: {
        [PAGE_ID]: {
          value: { id: PAGE_ID, type: 'page', version: 1, alive: true, content: ['p1'], created_by_id: uidA },
        },
        p1: {
          value: { id: 'p1', type: 'text', alive: true, properties: { title: [['Owner: '], ['‣', [['u', uidA]]]] } },
        },
      },
      notion_user: { [uidA]: { value: { id: uidA, name: 'Alice Smith', email: 'alice@example.test' } } },
    },
  };
  const dbBody = {
    result: { reducerResults: { collection_group_results: { blockIds: [rowId], hasMore: false, total: 1 } } },
    recordMap: {
      block: {
        [rowId]: {
          value: {
            id: rowId,
            type: 'page',
            alive: true,
            properties: { title: [['Task']], owners: [['‣', [['u', uidA]]], [','], ['‣', [['u', uidB]]]] },
          },
        },
      },
    },
  };
  const userValues = { results: [{ value: { id: uidB, name: 'Bob Jones', email: 'bob@example.test' } }] };
  return new Map<string, () => Response>([
    ['/api/v3/loadPageChunk', () => jsonResponse(pageBody)],
    ['/api/v3/queryCollection', () => jsonResponse(dbBody)],
    ['/api/v3/getRecordValues', () => jsonResponse(userValues)],
  ]);
};

const makeOfficialUserRoutes = () => {
  const uidA = '11111111-1111-4111-8111-111111111101';
  const uidB = '11111111-1111-4111-8111-111111111102';
  return new Map<string, () => Response>([
    [
      `/v1/pages/${PAGE_ID}`,
      () =>
        jsonResponse({
          id: PAGE_ID,
          created_by: { id: uidA, name: 'Alice Smith' },
          properties: { Title: { type: 'title', title: [{ plain_text: 'P' }] } },
        }),
    ],
    [
      `/v1/blocks/${PAGE_ID}/children`,
      () =>
        jsonResponse({
          results: [
            {
              id: 'blk-1',
              type: 'paragraph',
              paragraph: {
                rich_text: [
                  {
                    type: 'mention',
                    plain_text: '@Bob Jones',
                    mention: { type: 'user', user: { id: uidB, name: 'Bob Jones' } },
                  },
                ],
              },
            },
          ],
          has_more: false,
        }),
    ],
    [
      `/v1/databases/${DB_ID}`,
      () =>
        jsonResponse({
          title: [{ plain_text: 'DB' }],
          properties: { Owner: { id: 'o1', name: 'Owner', type: 'people' } },
        }),
    ],
    [
      `/v1/databases/${DB_ID}/query`,
      () =>
        jsonResponse({
          results: [
            {
              id: 'row-1',
              properties: {
                Owner: {
                  id: 'o1',
                  type: 'people',
                  people: [{ id: uidB, name: 'Bob Jones', person: { email: 'bob@example.test' } }],
                },
              },
            },
          ],
          has_more: false,
        }),
    ],
  ]);
};

const sessionPageReply = () =>
  jsonResponse({
    recordMap: {
      block: {
        [ROOT_ID]: {
          value: {
            id: ROOT_ID,
            type: 'page',
            alive: true,
            properties: { title: [['Root']] },
            content: [CHILD_ID],
            format: { copied_from_pointer: { id: FOREIGN_ID, table: 'block' } },
          },
        },
        [CHILD_ID]: { value: { id: CHILD_ID, type: 'text', alive: true, properties: { title: [['Hello']] } } },
      },
    },
    cursor: { stack: [] },
  });

const signByKey = new Map<string, () => Response>([
  ['2', () => jsonResponse({}, 400)],
  ['1:attachment:2:bad.png', () => jsonResponse({}, 400)],
  [
    '1:attachment:1:good.png',
    () =>
      jsonResponse({ signedUrls: ['https://file.notion.com/signed/good.png'] }, 200, {
        'Set-Cookie': 'file_token=ft-abc123; Path=/; HttpOnly',
      }),
  ],
]);

const makeOfficialRoutes = () =>
  new Map<string, () => Response>([
    [
      `/v1/pages/${PAGE_ID}`,
      () =>
        jsonResponse({
          id: PAGE_ID,
          last_edited_time: '2026-12-20T10:00:00.000Z',
          properties: { title: { type: 'title', title: [{ plain_text: 'Official Page' }] } },
        }),
    ],
    [
      `/v1/blocks/${PAGE_ID}/children`,
      () =>
        jsonResponse({
          results: [
            { id: 'b1', type: 'heading_1', heading_1: { rich_text: [{ plain_text: 'Intro' }] } },
            { id: DB_ID, type: 'child_database', child_database: { title: 'Tasks' } },
          ],
          has_more: false,
        }),
    ],
    [
      `/v1/databases/${DB_ID}`,
      () =>
        jsonResponse({
          title: [{ plain_text: 'Tasks' }],
          properties: { Name: { name: 'Name', type: 'title' }, Status: { name: 'Status', type: 'status' } },
        }),
    ],
    [
      `/v1/databases/${DB_ID}/query`,
      () =>
        jsonResponse({
          results: [
            {
              id: '00000000-0000-4000-8000-000000000022',
              last_edited_time: '2026-12-21T00:00:00.000Z',
              properties: {
                Name: { type: 'title', title: [{ plain_text: 'Ship v1' }] },
                Status: { type: 'status', status: { name: 'Done' } },
              },
            },
          ],
        }),
    ],
  ]);

const readBodyKey = async (body: BodyInit | null | undefined): Promise<string> => {
  const text = await new Response(body).text();
  const raw: unknown = JSON.parse(text);
  const parsed = UrlsBodySchema.safeParse(raw);
  const byLen = new Map<number, string>([
    [1, `1:${parsed.data?.urls[0]?.url ?? ''}`],
    [2, '2'],
  ]);
  return byLen.get(parsed.data?.urls.length ?? 0) ?? '0';
};

describe('Notion session and official-api drivers', () => {
  it('blocks non-read-only session endpoints before network I/O', async () => {
    let called = false;
    const client = new SessionClient({
      origin: 'https://www.notion.so',
      tokenV2: 'tok',
      rateLimitMs: 0,
      timeoutMs: 5000,
      fetchImpl: async () => {
        called = true;
        return jsonResponse({});
      },
    });
    await expect(client.post('saveTransactions', {})).rejects.toThrowError(/Blocked non-read-only/);
    expect(called).toBe(false);
  });

  it('ignores copied_from_pointer and extracts signed asset URLs with fallback', async () => {
    const driver = new SessionDriver({
      origin: 'https://www.notion.so',
      tokenV2: 'tok',
      rateLimitMs: 0,
      timeoutMs: 5000,
      fetchImpl: async (_url, init) => {
        const key = await readBodyKey(init?.body);
        const handler = signByKey.get(key) ?? sessionPageReply;
        return handler();
      },
    });
    const page = await driver.fetchPage(ROOT_ID);
    expect(page.childPageIds).not.toContain(FOREIGN_ID);
    const map = await driver.resolveAssetDownloads([
      { id: 'a1', blockId: ROOT_ID, sourceUrl: 'attachment:1:good.png', originalName: 'good.png', kind: 'image' },
      { id: 'a2', blockId: ROOT_ID, sourceUrl: 'attachment:2:bad.png', originalName: 'bad.png', kind: 'image' },
    ]);
    expect(map.get('a1')?.headers.Cookie).toBe('file_token=ft-abc123');
    expect(map.has('a2')).toBe(false);
  });

  it('retries 429 with Retry-After and renders rich session blocks', async () => {
    const replies = [
      () => jsonResponse({}, 429, { 'Retry-After': '0' }),
      () =>
        jsonResponse({
          recordMap: {
            block: {
              [ROOT_ID]: { value: { id: ROOT_ID, type: 'page', version: 9, alive: true } },
            },
          },
        }),
    ];
    const fallbackReply = () => jsonResponse({}, 500);
    let idx = 0;
    const retryDriver = new SessionDriver({
      origin: 'https://www.notion.so',
      tokenV2: 'tok',
      rateLimitMs: 0,
      timeoutMs: 5000,
      fetchImpl: async () => {
        const fn = replies[idx] ?? replies[1] ?? fallbackReply;
        idx += 1;
        return fn();
      },
    });
    expect((await retryDriver.checkVersions([ROOT_ID])).get(ROOT_ID)?.version).toBe(9);
    expect(idx).toBe(2);
  });

  it('fetches official-api page blocks, tables, and database rows with Bearer auth', async () => {
    const authHeaders: string[] = [];
    const routes = makeOfficialRoutes();
    const driver = new OfficialApiDriver({
      apiToken: 'secret_synthetic',
      rateLimitMs: 0,
      timeoutMs: 5000,
      fetchImpl: async (url, init) => {
        authHeaders.push(new Headers(init?.headers).get('authorization') ?? '');
        const pathname = new URL(new Request(url).url).pathname;
        return (routes.get(pathname) ?? (() => jsonResponse({}, 404)))();
      },
    });
    const page = await driver.fetchPage(PAGE_ID);
    expect(page.markdown).toContain(`:::database ${DB_ID}`);
    expect(authHeaders.every((h) => h === 'Bearer secret_synthetic')).toBe(true);
    const firstDb = page.databases[0];
    expect(firstDb).toBeDefined();
    const db = await driver.fetchDatabase(
      firstDb ?? { id: DB_ID, blockId: DB_ID, title: 'Tasks', viewIds: [], schema: {} },
      { dbDepth: 'all', dbDays: 30 },
    );
    expect(db.rows[0]?.properties.Status).toBe('Done');
  });

  it('isolates broken linked view while keeping healthy view and cleans AbortSignal listeners', async () => {
    const syncCalls: string[] = [];
    const chunkReply = jsonResponse({
      recordMap: {
        block: {
          [ROOT_ID]: { id: ROOT_ID, type: 'page', content: ['good-db', 'bad-db'] },
          'good-db': { id: 'good-db', type: 'collection_view', view_ids: ['v-ok'] },
          'bad-db': { id: 'bad-db', type: 'collection_view', view_ids: ['v-bad'] },
        },
      },
    });
    const okView = jsonResponse({
      recordMap: {
        collection_view: {
          'v-ok': { value: { id: 'v-ok', type: 'table', format: { collection_pointer: { id: DB_ID } } } },
        },
      },
    });
    const responseMap = new Map<string, () => Response>([
      ['true:true', () => jsonResponse({ message: 'view missing' }, 400)],
      ['true:false', () => jsonResponse({ message: 'view missing' }, 400)],
      ['false:true', () => okView.clone()],
    ]);
    const driver = new SessionDriver({
      origin: 'https://example.org',
      timeoutMs: 1000,
      rateLimitMs: 0,
      fetchImpl: async (url, init) => {
        const req = new Request(url, init);
        const pathname = new URL(req.url).pathname;
        const bodyText = await req.text();
        syncCalls.push(bodyText);
        const key = `${bodyText.includes('v-bad')}:${bodyText.includes('v-ok')}`;
        const chunkMap = new Map<string, () => Response>([['/api/v3/loadPageChunk', () => chunkReply.clone()]]);
        return (chunkMap.get(pathname) ?? responseMap.get(key) ?? (() => jsonResponse({ recordMap: {} })))();
      },
    });
    const page = await driver.fetchPage(ROOT_ID);
    expect(syncCalls.length).toBeGreaterThanOrEqual(2);
    expect(page.markdown).toContain(`:::database ${DB_ID}`);
    const ac = new AbortController();
    await waitBackoff(1, ac.signal);
    expect(getEventListeners(ac.signal, 'abort').length).toBe(0);
  });

  it('traverses generic official has_children, parses icon/cover, and spaces concurrent rate-limit waits', async () => {
    const routes = new Map<string, () => Response>([
      [
        `/v1/pages/${PAGE_ID}`,
        () =>
          jsonResponse({
            id: PAGE_ID,
            icon: { type: 'emoji', emoji: '🚀' },
            cover: { type: 'external', external: { url: 'https://images.example.test/c.png' } },
            properties: { Name: { type: 'title', title: [{ plain_text: 'Home' }] } },
          }),
      ],
      [
        `/v1/blocks/${PAGE_ID}/children`,
        () =>
          jsonResponse({
            results: [{ id: 'p-parent', type: 'paragraph', has_children: true, paragraph: { rich_text: [] } }],
            has_more: false,
          }),
      ],
      [
        '/v1/blocks/p-parent/children',
        () =>
          jsonResponse({
            results: [{ id: 'c1', type: 'paragraph', paragraph: { rich_text: [{ plain_text: 'nested child' }] } }],
            has_more: false,
          }),
      ],
    ]);
    const driver = new OfficialApiDriver({
      apiToken: 'secret_synthetic',
      rateLimitMs: 0,
      timeoutMs: 5000,
      fetchImpl: async (url) => (routes.get(new URL(new Request(url).url).pathname) ?? (() => jsonResponse({}, 404)))(),
    });
    const page = await driver.fetchPage(PAGE_ID);
    expect(page.icon).toBe('🚀');
    expect(page.cover).toBe('https://images.example.test/c.png');
    expect(page.markdown).toContain('nested child');
    const limiter = new RateLimiter(10);
    const order: number[] = [];
    await Promise.all([
      limiter.wait().then(() => order.push(1)),
      limiter.wait().then(() => order.push(2)),
      limiter.wait().then(() => order.push(3)),
    ]);
    expect(order).toEqual([1, 2, 3]);
    await expect(limiter.wait(AbortSignal.abort())).rejects.toThrow(/abort/i);
  });

  it('rejects cyclic pagination cursors in OfficialApiDriver.fetchDatabase', async () => {
    const routes = new Map<string, () => Response>([
      [`/v1/databases/${DB_ID}`, () => jsonResponse({ id: DB_ID, title: [], properties: {} })],
      [`/v1/databases/${DB_ID}/query`, () => jsonResponse({ results: [], has_more: true, next_cursor: 'loop-1' })],
    ]);
    const driver = new OfficialApiDriver({
      apiToken: 'secret_synthetic',
      rateLimitMs: 0,
      timeoutMs: 5000,
      fetchImpl: async (url) => (routes.get(new URL(new Request(url).url).pathname) ?? (() => jsonResponse({}, 404)))(),
    });
    await expect(
      driver.fetchDatabase(
        { id: DB_ID, blockId: DB_ID, title: 'DB', viewIds: [], schema: {} },
        { dbDepth: 'all', dbDays: 30 },
      ),
    ).rejects.toThrow(/cyclic/i);
  });

  it('rejects session DB without viewId instead of wiping stored rows', async () => {
    const sDriver = new SessionDriver({
      origin: 'https://example.org',
      timeoutMs: 1000,
      rateLimitMs: 0,
      fetchImpl: async () => jsonResponse({}),
    });
    const ref = { id: DB_ID, blockId: DB_ID, title: 'DB', viewIds: [], schema: {} };
    await expect(sDriver.fetchDatabase(ref, { dbDepth: 'all', dbDays: 30 })).rejects.toThrow(/viewId/i);
  });

  it('paginates official roots and renders single-block tables, breadcrumbs, and unknown blocks', async () => {
    const searchReplies = [
      () => jsonResponse({ results: [{ id: PAGE_ID, object: 'page' }], has_more: true, next_cursor: 'c2' }),
      () => jsonResponse({ results: [{ id: DB_ID, object: 'page' }], has_more: false }),
    ];
    let searchIdx = 0;
    const routes = new Map<string, () => Response>([
      ['/v1/search', () => (searchReplies[searchIdx++] ?? (() => jsonResponse({ results: [] })))()],
      [`/v1/pages/${PAGE_ID}`, () => jsonResponse({ id: PAGE_ID, properties: {} })],
      [
        `/v1/blocks/${PAGE_ID}/children`,
        () =>
          jsonResponse({
            results: [
              { id: 't1', type: 'table', has_children: true, table: {} },
              { id: 'bc', type: 'breadcrumb', breadcrumb: {} },
              { id: 'fut', type: 'future_widget', future_widget: { title: 'Keep Future' } },
            ],
            has_more: false,
          }),
      ],
      [
        '/v1/blocks/t1/children',
        () =>
          jsonResponse({
            results: [
              { id: 'r1', type: 'table_row', table_row: { cells: [[{ plain_text: 'A' }]] } },
              { id: 'r2', type: 'table_row', table_row: { cells: [[{ plain_text: 'B' }]] } },
            ],
            has_more: false,
          }),
      ],
    ]);
    const official = new OfficialApiDriver({
      apiToken: 'secret_synthetic',
      rateLimitMs: 0,
      timeoutMs: 5000,
      fetchImpl: async (url) => (routes.get(new URL(new Request(url).url).pathname) ?? (() => jsonResponse({}, 404)))(),
    });
    expect((await official.listRootScopes()).length).toBe(2);
    const snap = await official.fetchPage(PAGE_ID);
    expect(snap.markdown).toContain('| A |\n| --- |\n| B |');
    expect(snap.markdown).toContain('[[BREADCRUMB]]');
    expect(snap.markdown).toContain('Keep Future');
  });

  it('rejects unresolved nested session blocks and incomplete row hydration', async () => {
    const missReplies = new Map<string, unknown>([
      [
        '/api/v3/loadPageChunk',
        {
          recordMap: {
            block: { [ROOT_ID]: { value: { id: ROOT_ID, type: 'page', alive: true, content: [CHILD_ID] } } },
          },
          cursor: { stack: [] },
        },
      ],
    ]);
    const missDriver = new SessionDriver({
      origin: 'https://example.org',
      timeoutMs: 1000,
      rateLimitMs: 0,
      fetchImpl: async (url) =>
        jsonResponse(missReplies.get(new URL(new Request(url).url).pathname) ?? { recordMap: { block: {} } }),
    });
    await expect(missDriver.fetchPage(ROOT_ID)).rejects.toThrow(/incomplete/i);
    const dbReplies = new Map<string, unknown>([
      [
        '/api/v3/queryCollection',
        { result: { reducerResults: { collection_group_results: { blockIds: [CHILD_ID] } } }, recordMap: {} },
      ],
    ]);
    const dbDriver = new SessionDriver({
      origin: 'https://example.org',
      timeoutMs: 1000,
      rateLimitMs: 0,
      fetchImpl: async (url) =>
        jsonResponse(dbReplies.get(new URL(new Request(url).url).pathname) ?? { recordMap: { block: {} } }),
    });
    await expect(
      dbDriver.fetchDatabase(
        { id: DB_ID, blockId: DB_ID, title: 'DB', viewIds: ['v1'], schema: {} },
        { dbDepth: 'all', dbDays: 30 },
      ),
    ).rejects.toThrow(/hydration incomplete/i);
  });

  it('skips child blocks and database rows explicitly denied by Notion with role none', async () => {
    const deniedReplies = new Map<string, unknown>([
      [
        '/api/v3/loadPageChunk',
        {
          recordMap: {
            block: {
              [ROOT_ID]: {
                value: {
                  id: ROOT_ID,
                  type: 'page',
                  version: 1,
                  properties: { title: [['Wiki Root']] },
                  content: [CHILD_ID],
                },
              },
            },
          },
          cursor: { stack: [] },
        },
      ],
      ['/api/v3/syncRecordValuesMain', { recordMap: { block: { [CHILD_ID]: { value: { role: 'none' } } } } }],
      [
        '/api/v3/queryCollection',
        { result: { reducerResults: { collection_group_results: { blockIds: [CHILD_ID] } } }, recordMap: {} },
      ],
    ]);
    const driver = new SessionDriver({
      origin: 'https://example.org',
      timeoutMs: 1000,
      rateLimitMs: 0,
      fetchImpl: async (url) =>
        jsonResponse(deniedReplies.get(new URL(new Request(url).url).pathname) ?? { recordMap: {} }),
    });
    const page = await driver.fetchPage(ROOT_ID);
    expect(page.title).toBe('Wiki Root');
    const db = await driver.fetchDatabase(
      { id: DB_ID, blockId: DB_ID, title: 'DB', viewIds: ['v1'], schema: {} },
      { dbDepth: 'all', dbDays: 30 },
    );
    expect(db.rows).toEqual([]);
  });

  it('handles multiline official table cells and description fallback fields', async () => {
    const routes = new Map<string, () => Response>([
      [`/v1/pages/${PAGE_ID}`, () => jsonResponse({ id: PAGE_ID, properties: {} })],
      [
        `/v1/blocks/${PAGE_ID}/children`,
        () =>
          jsonResponse({
            results: [
              { id: 't1', type: 'table', has_children: true, table: {} },
              { id: 'f1', type: 'future_desc', future_desc: { description: 'DescText' } },
            ],
            has_more: false,
          }),
      ],
      [
        '/v1/blocks/t1/children',
        () =>
          jsonResponse({
            results: [
              { id: 'r1', type: 'table_row', table_row: { cells: [[{ plain_text: 'H' }]] } },
              { id: 'r2', type: 'table_row', table_row: { cells: [[{ plain_text: 'B\nC' }]] } },
            ],
            has_more: false,
          }),
      ],
    ]);
    const official = new OfficialApiDriver({
      apiToken: 'secret_synthetic',
      rateLimitMs: 0,
      timeoutMs: 5000,
      fetchImpl: async (url) => (routes.get(new URL(new Request(url).url).pathname) ?? (() => jsonResponse({}, 404)))(),
    });
    const snap = await official.fetchPage(PAGE_ID);
    expect(snap.markdown).toContain('| B<br>C |');
    expect(snap.markdown).toContain('DescText');
  });

  it('stops session hydration at independent child pages and isolates linked collection 404s', async () => {
    const childPageId = '00000000-0000-4000-8000-000000000055';
    const subBlockId = '00000000-0000-4000-8000-000000000056';
    const seenBodies: string[] = [];
    const driver = new SessionDriver({
      origin: 'https://example.org',
      timeoutMs: 1000,
      rateLimitMs: 0,
      fetchImpl: async (url, init) => {
        const pathname = new URL(new Request(url).url).pathname;
        seenBodies.push(`${pathname}:${JSON.stringify(init?.body)}`);
        return jsonResponse({
          recordMap: {
            block: {
              [ROOT_ID]: { value: { id: ROOT_ID, type: 'page', alive: true, content: [childPageId] } },
              [childPageId]: { value: { id: childPageId, type: 'page', alive: true, content: [subBlockId] } },
            },
          },
          cursor: { stack: [] },
        });
      },
    });
    const snap = await driver.fetchPage(ROOT_ID);
    expect(snap.childPageIds).toEqual([childPageId]);
    expect(seenBodies.some((entry) => entry.includes(subBlockId))).toBe(false);
    const db404Routes = new Map<string, () => Response>([
      ['/api/v3/syncRecordValuesMain', () => jsonResponse({ error: 'Not Found' }, 404)],
    ]);
    const pageWithCv = () =>
      jsonResponse({
        recordMap: {
          block: {
            [ROOT_ID]: { value: { id: ROOT_ID, type: 'page', alive: true, content: ['cv-1'] } },
            'cv-1': {
              value: { id: 'cv-1', type: 'collection_view', alive: true, collection_id: DB_ID, view_ids: ['v1'] },
            },
          },
        },
        cursor: { stack: [] },
      });
    const db404Driver = new SessionDriver({
      origin: 'https://example.org',
      timeoutMs: 1000,
      rateLimitMs: 0,
      fetchImpl: async (url) => (db404Routes.get(new URL(new Request(url).url).pathname) ?? pageWithCv)(),
    });
    const hostSnap = await db404Driver.fetchPage(ROOT_ID);
    expect(hostSnap.id).toBe(ROOT_ID);
  });

  it('retains minRequiredTotal across adaptive query passes and rejects malformed official API payloads', async () => {
    let pass = 0;
    const stallReplies = [
      { result: { reducerResults: { collection_group_results: { blockIds: [CHILD_ID], total: 2, hasMore: true } } } },
      { result: { reducerResults: { collection_group_results: { blockIds: [CHILD_ID] } } } },
    ];
    const stallDriver = new SessionDriver({
      origin: 'https://example.org',
      timeoutMs: 1000,
      rateLimitMs: 0,
      fetchImpl: async () => jsonResponse({ ...stallReplies[Math.min(pass++, 1)], recordMap: { block: {} } }),
    });
    await expect(
      stallDriver.fetchDatabase(
        { id: DB_ID, blockId: DB_ID, title: 'DB', viewIds: ['v1'], schema: {} },
        { dbDepth: 'all', dbDays: 30 },
      ),
    ).rejects.toThrow(/stalled/i);
    const officialRoutes = new Map<string, () => Response>([
      [`/v1/pages/${PAGE_ID}`, () => jsonResponse({ id: PAGE_ID, properties: {} })],
    ]);
    const badOfficial = new OfficialApiDriver({
      apiToken: 'secret_synthetic',
      rateLimitMs: 0,
      timeoutMs: 5000,
      fetchImpl: async (url) =>
        (officialRoutes.get(new URL(new Request(url).url).pathname) ?? (() => jsonResponse({})))(),
    });
    await expect(badOfficial.fetchPage(PAGE_ID)).rejects.toThrow(/Invalid input|expected array|invalid/i);
    await expect(
      badOfficial.fetchDatabase(
        { id: DB_ID, blockId: DB_ID, title: 'DB', viewIds: [], schema: {} },
        { dbDepth: 'all', dbDays: 30 },
      ),
    ).rejects.toThrow(/Invalid input|expected record|expected array|invalid/i);
  });

  it('preserves session image alignment, width, fullWidth, and rich captions', async () => {
    const blocks = {
      [PAGE_ID]: { id: PAGE_ID, type: 'page', version: 1, alive: true, content: ['i1', 'i2', 'i3'] },
      i1: {
        id: 'i1',
        type: 'image',
        alive: true,
        format: { block_alignment: 'right', block_width: 480 },
        properties: {
          source: [['https://img.example.test/diagram.png']],
          caption: [['Bold ', [['b']]], ['\n'], ['ref', [['a', 'https://example.test/doc']]], [' [x']],
        },
      },
      i2: {
        id: 'i2',
        type: 'image',
        alive: true,
        format: { block_full_width: true },
        properties: { source: [['https://img.example.test/wide.png']], title: [['wide.png']] },
      },
      i3: {
        id: 'i3',
        type: 'image',
        alive: true,
        properties: { source: [['https://img.example.test/plain.png']], title: [['secret-name.png']] },
      },
    };
    const driver = new SessionDriver({
      origin: 'https://example.org',
      timeoutMs: 1000,
      rateLimitMs: 0,
      fetchImpl: async () =>
        jsonResponse({
          recordMap: { block: Object.fromEntries(Object.entries(blocks).map(([k, v]) => [k, { value: v }])) },
        }),
    });
    const snap = await driver.fetchPage(PAGE_ID);
    expect(snap.markdown).toContain('![**Bold** <br>[ref](https://example.test/doc) \\[x](nvault-asset://');
    expect(snap.markdown).toContain('?align=right&width=480)');
    expect(snap.markdown).toContain('![](nvault-asset://');
    expect(snap.markdown).toContain('?fullWidth=1)');
    expect(snap.markdown).toContain('?align=center)');
    expect(snap.markdown).not.toContain('secret-name.png');
  });

  it('preserves rich image captions with <br> and omits filename fallback in official-api driver', async () => {
    const blocks = [
      {
        id: 'blk-img-cap',
        type: 'image',
        image: {
          type: 'external',
          external: { url: 'https://img.example.test/cap.png' },
          caption: [{ plain_text: 'Note', annotations: { bold: true } }, { plain_text: '\nLine 2' }],
        },
      },
      {
        id: 'blk-img-empty',
        type: 'image',
        image: {
          type: 'external',
          name: 'hidden-filename.png',
          external: { url: 'https://img.example.test/e.png' },
          caption: [],
        },
      },
    ];
    const routes = new Map<string, () => Response>([
      [`/v1/blocks/${PAGE_ID}/children`, () => jsonResponse({ results: blocks, has_more: false })],
      [
        `/v1/pages/${PAGE_ID}`,
        () => jsonResponse({ id: PAGE_ID, properties: { Title: { type: 'title', title: [{ plain_text: 'P' }] } } }),
      ],
    ]);
    const driver = new OfficialApiDriver({
      apiToken: 'secret_synthetic',
      rateLimitMs: 0,
      timeoutMs: 5000,
      fetchImpl: async (url) => (routes.get(new URL(new Request(url).url).pathname) ?? (() => jsonResponse({})))(),
    });
    const snap = await driver.fetchPage(PAGE_ID);
    expect(snap.markdown).toContain('![**Note**<br>Line 2](nvault-asset://');
    expect(snap.markdown).toContain('![](nvault-asset://');
    expect(snap.markdown).not.toContain('hidden-filename.png');
  });

  it('resolves session person columns and @user mentions from notion_user records', async () => {
    const routes = makeSessionUserRoutes();
    const driver = new SessionDriver({
      origin: 'https://example.org',
      timeoutMs: 1000,
      rateLimitMs: 0,
      fetchImpl: async (url) => (routes.get(new URL(new Request(url).url).pathname) ?? (() => jsonResponse({})))(),
    });
    const pageSnap = await driver.fetchPage(PAGE_ID);
    expect(pageSnap.createdBy).toBe('Alice Smith');
    expect(pageSnap.markdown).toContain('@Alice Smith');
    expect(pageSnap.markdown).not.toContain('‣');
    const dbSnap = await driver.fetchDatabase(
      {
        id: DB_ID,
        blockId: DB_ID,
        title: 'Tasks',
        viewIds: ['v1'],
        schema: { owners: { name: 'Owners', type: 'person' } },
      },
      { dbDepth: 'all', dbDays: 30 },
    );
    expect(dbSnap.rows[0]?.properties.owners).toBe('Alice Smith, Bob Jones');
    expect(dbSnap.users?.map((u) => u.name)).toEqual(['Alice Smith', 'Bob Jones']);
  });

  it('collects users from official-api authors, people columns, and user mentions', async () => {
    const routes = makeOfficialUserRoutes();
    const driver = new OfficialApiDriver({
      apiToken: 'secret_synthetic',
      rateLimitMs: 0,
      timeoutMs: 5000,
      fetchImpl: async (url) => (routes.get(new URL(new Request(url).url).pathname) ?? (() => jsonResponse({})))(),
    });
    const pageSnap = await driver.fetchPage(PAGE_ID);
    expect(pageSnap.markdown).toContain('@Bob Jones');
    expect(pageSnap.users?.map((u) => u.name).sort()).toEqual(['Alice Smith', 'Bob Jones']);
    const dbSnap = await driver.fetchDatabase(
      { id: DB_ID, blockId: DB_ID, title: 'DB', viewIds: [], schema: {} },
      { dbDepth: 'all', dbDays: 30 },
    );
    expect(dbSnap.users?.map((u) => u.email)).toEqual(['bob@example.test']);
  });

  it('merges partial official user records without losing email or cached names', async () => {
    const uid = '00000000-0000-4000-8000-000000000101';
    const routes = makePartialUserMergeRoutes(uid);
    const driver = new OfficialApiDriver({
      apiToken: 'secret_synthetic',
      rateLimitMs: 0,
      timeoutMs: 5000,
      fetchImpl: async (url) => (routes.get(new URL(new Request(url).url).pathname) ?? (() => jsonResponse({})))(),
    });
    const pageSnap = await driver.fetchPage(PAGE_ID);
    expect(pageSnap.createdBy).toBe('Bob Jones');
    expect(pageSnap.users?.find((u) => u.id === uid)?.email).toBe('bob@example.test');
    const dbSnap = await driver.fetchDatabase(
      { id: DB_ID, blockId: DB_ID, title: 'DB', viewIds: [], schema: {} },
      { dbDepth: 'all', dbDays: 30 },
    );
    expect(dbSnap.rows.map((r) => r.properties.o)).toEqual(['Bob Jones', 'Bob Jones', 'Bob Jones']);
  });

  it('resolves user mentions inside session root discovery titles', () => {
    const uid = '11111111-1111-4111-8111-111111111102';
    const roots = collectRootsFromUserContent({
      block: {
        [ROOT_ID]: {
          value: {
            id: ROOT_ID,
            type: 'page',
            alive: true,
            parent_table: 'space',
            properties: { title: [['Team '], ['‣', [['u', uid]]]] },
          },
        },
      },
      notion_user: { [uid]: { value: { id: uid, name: 'Bob Jones' } } },
    });
    expect(roots[0]?.title).toBe('Team @Bob Jones');
  });

  it('batches 101 row cards via syncRecordValuesMain with fallback and comment guards', async () => {
    const ids = Array.from({ length: 101 }, (_, i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`);
    const rootCalls: number[] = [];
    const chunkCalls: string[] = [];
    const blocksById = new Map(
      ids.map((id, i) => [
        id,
        { value: { id, type: 'page', version: 1, alive: true, properties: { title: [[`C${i}`]] }, content: [] } },
      ]),
    );
    const reqSchema = z.object({ requests: z.array(z.object({ id: z.string() })) });
    const handlers = new Map<string, (body: string) => Response>([
      [
        '/api/v3/loadPageChunk',
        () => (chunkCalls.push('loadPageChunk'), jsonResponse({ recordMap: { block: {} }, cursor: { stack: [] } })),
      ],
      [
        '/api/v3/syncRecordValuesMain',
        (raw) => {
          const rawJson: unknown = JSON.parse(raw);
          const parsed = reqSchema.parse(rawJson);
          rootCalls.push(parsed.requests.length);
          const block = Object.fromEntries(
            parsed.requests.filter((r) => r.id !== ids[100]).map((r) => [r.id, blocksById.get(r.id)]),
          );
          return jsonResponse({ recordMap: { block } });
        },
      ],
    ]);
    const fallbackHandler = () => jsonResponse({ recordMap: { block: {} } });
    const driver = new SessionDriver({
      origin: 'https://example.org',
      timeoutMs: 1000,
      rateLimitMs: 0,
      fetchImpl: async (url, init) => {
        const body = await new Request(url, init).text();
        return (handlers.get(new URL(new Request(url).url).pathname) ?? fallbackHandler)(body);
      },
    });
    const res = await driver.fetchPages(ids);
    expect(chunkCalls).toEqual([]);
    expect(rootCalls).toEqual([100, 1]);
    expect(res.get(ids[0] ?? '')?.ok).toBe(true);
    expect(res.get(ids[100] ?? '')).toEqual({ ok: false, kind: 'fallback' });
  });

  it('retries an unchanged card until its missing nested reply is hydrated', async () => {
    makeTempHome();
    const { vault } = openTestVault();
    const meta = { scopeId: null, databaseId: DB_ID, isDatabaseRow: true };
    const first = '00000000-0000-4000-8000-00000000c301';
    const reply = '00000000-0000-4000-8000-00000000c302';
    const saved = { [first]: 'Original' };
    const initial = await fetchCard(nestedReplyDriver(1, [first], saved));
    applySnapshotToVault(vault, initial, meta);
    const thread = () => vault.listPageDiscussions(PAGE_ID)[0]?.comments.map((c) => c.markdown);
    expect(thread()).toEqual(['Original']);
    expect(vault.hasSyncedComments(PAGE_ID)).toBe(true);
    const missing = await fetchCard(nestedReplyDriver(2, [first, reply], saved));
    expect(missing.commentsIncomplete).toBe(true);
    expect(missing.discussions).toBeUndefined();
    applySnapshotToVault(vault, missing, meta);
    const stamp = vault.db.prepare('SELECT synced_at FROM page_comment_sync WHERE page_id = ?');
    expect(stamp.get(PAGE_ID)?.synced_at).toBe('incomplete');
    expect(thread()).toEqual(['Original']);
    expect(vault.hasSyncedComments(PAGE_ID)).toBe(false);
    expect(vault.listPagesMissingCommentSync({ onlyDbRows: true })).toEqual([{ id: PAGE_ID, isDatabaseRow: true }]);
    const recovered = nestedReplyDriver(2, [first, reply], { ...saved, [reply]: 'Reply' });
    expect((await recovered.checkVersions([PAGE_ID])).get(PAGE_ID)).toMatchObject({
      version: 2,
      hasDiscussions: false,
    });
    const checker = createVersionBatchChecker(recovered, vault, false);
    const unchanged = () => checker.isUnchanged(vault.getPage(PAGE_ID), PAGE_ID, ROOT_ID);
    expect(await unchanged()).toBe(false);
    applySnapshotToVault(vault, await fetchCard(recovered), meta);
    expect(thread()).toEqual(['Original', 'Reply']);
    expect(stamp.get(PAGE_ID)?.synced_at).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);
    expect(vault.listPagesMissingCommentSync()).toEqual([]);
    expect(await unchanged()).toBe(true);
    vault.db.prepare('DELETE FROM page_comment_sync WHERE page_id = ?').run(PAGE_ID);
    applySnapshotToVault(vault, { ...missing, commentsIncomplete: undefined }, meta);
    expect(await unchanged()).toBe(true);
  });

  it('preserves saved discussions on omitted comments and excludes child-page discussions', async () => {
    const parentId = '00000000-0000-4000-8000-00000000c101';
    const childId = '00000000-0000-4000-8000-00000000c102';
    const dParent = '00000000-0000-4000-8000-00000000d101';
    const dChild = '00000000-0000-4000-8000-00000000d102';
    const cMissing = '00000000-0000-4000-8000-00000000e101';
    const driver = new SessionDriver({
      origin: 'https://example.org',
      timeoutMs: 1000,
      rateLimitMs: 0,
      fetchImpl: async () =>
        jsonResponse({
          recordMap: {
            block: {
              [parentId]: {
                value: { id: parentId, type: 'page', alive: true, content: [childId], discussions: [dParent] },
              },
              [childId]: { value: { id: childId, type: 'page', alive: true, discussions: [dChild] } },
            },
            discussion: {
              [dParent]: { value: { id: dParent, parent_id: parentId, comments: [cMissing], alive: true } },
              [dChild]: { value: { id: dChild, parent_id: childId, comments: [], alive: true } },
            },
            comment: {},
          },
          cursor: { stack: [] },
        }),
    });
    const snap = await driver.fetchPage(parentId);
    expect(snap.discussions).toBeUndefined();
    const childOnly = await new SessionDriver({
      origin: 'https://example.org',
      timeoutMs: 1000,
      rateLimitMs: 0,
      fetchImpl: async () =>
        jsonResponse({
          recordMap: {
            block: {
              [parentId]: { value: { id: parentId, type: 'page', alive: true, content: [childId] } },
              [childId]: { value: { id: childId, type: 'page', alive: true, discussions: [dChild] } },
            },
            discussion: {
              [dChild]: { value: { id: dChild, parent_id: childId, comments: [], alive: true } },
            },
          },
          cursor: { stack: [] },
        }),
    }).fetchPage(parentId);
    expect(childOnly.discussions).toEqual([]);
  });

  it('treats role:none discussions as incomplete so saved comments are preserved', async () => {
    const parentId = '00000000-0000-4000-8000-00000000c201';
    const dDenied = '00000000-0000-4000-8000-00000000d201';
    const deniedSnap = await new SessionDriver({
      origin: 'https://example.org',
      timeoutMs: 1000,
      rateLimitMs: 0,
      fetchImpl: async () =>
        jsonResponse({
          recordMap: {
            block: { [parentId]: { value: { id: parentId, type: 'page', alive: true, discussions: [dDenied] } } },
            discussion: { [dDenied]: { value: { role: 'none' } } },
          },
          cursor: { stack: [] },
        }),
    }).fetchPage(parentId);
    expect(deniedSnap.discussions).toBeUndefined();
  });

  it('does not transfer child synced-block discussions to a parent page', async () => {
    const parentId = '00000000-0000-4000-8000-00000000c201';
    const childId = '00000000-0000-4000-8000-00000000c202';
    const refBlkId = '00000000-0000-4000-8000-00000000c203';
    const syncedSrcId = '00000000-0000-4000-8000-00000000c204';
    const dChild = '00000000-0000-4000-8000-00000000d202';
    const cChild = '00000000-0000-4000-8000-00000000e202';
    const transclusionSnap = await new SessionDriver({
      origin: 'https://example.org',
      timeoutMs: 1000,
      rateLimitMs: 0,
      fetchImpl: async () =>
        jsonResponse({
          recordMap: {
            block: {
              [parentId]: { value: { id: parentId, type: 'page', alive: true, content: [refBlkId, childId] } },
              [refBlkId]: {
                value: {
                  id: refBlkId,
                  type: 'transclusion_reference',
                  alive: true,
                  format: { transclusion_reference_pointer: { id: syncedSrcId, table: 'block' } },
                },
              },
              [syncedSrcId]: { value: { id: syncedSrcId, type: 'text', alive: true, discussions: [dChild] } },
              [childId]: { value: { id: childId, type: 'page', alive: true, content: [syncedSrcId] } },
            },
            discussion: {
              [dChild]: { value: { id: dChild, parent_id: syncedSrcId, comments: [cChild], alive: true } },
            },
            comment: {
              [cChild]: { value: { id: cChild, text: [['Child note']], alive: true, created_time: 1000 } },
            },
          },
          cursor: { stack: [] },
        }),
    }).fetchPage(parentId);
    expect(transclusionSnap.discussions).toEqual([]);
  });
});
