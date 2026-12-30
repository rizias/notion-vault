import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { fetchOfficialPageComments } from '../../src/drivers/official/comments.js';
import { SessionClient } from '../../src/drivers/session/client.js';
import { extractPageDiscussions, hydratePageDiscussionsAndComments } from '../../src/drivers/session/comments.js';
import { scanSessionBlocksForDiscussions } from '../../src/drivers/session/databaseViewsBatch.js';
import type { NotionBlockRecord, NotionRecordMap } from '../../src/drivers/session/richText.js';
import type { NotionDriver, RemoteUserRecord } from '../../src/drivers/types.js';
import { renderPageMarkdown } from '../../src/markdown/index.js';
import { redactPageDiscussionsForAgentDb } from '../../src/secrets/redactionComments.js';
import { VaultStore } from '../../src/storage/vaultStore.js';
import type { PageDiscussionRecord } from '../../src/storage/vaultTypes.js';
import { backfillMissingPageComments } from '../../src/sync/backfill.js';
import { createVersionBatchChecker } from '../../src/sync/versionCheck.js';
import {
  assignDiscussionsToBlockSlots,
  partitionPageDiscussions,
} from '../../src/ui/web/features/reader/commentAnchoring.js';
import { makeSeedPage } from '../helpers/seedFixtures.js';

const createTempVault = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nv-comments-unit-'));
  const vault = new VaultStore(path.join(dir, 'vault.sqlite'));
  onTestFinished(() => {
    vault.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return vault;
};

const SESSION_DISC_RESPONSE = {
  recordMap: {
    discussion: {
      'disc-1': {
        value: {
          id: 'disc-1',
          parent_id: 'blk-1',
          context: [['Highlighted phrase']],
          resolved: true,
          comments: ['c-2', 'c-1'],
        },
      },
    },
    comment: {
      'c-1': {
        value: {
          id: 'c-1',
          parent_id: 'disc-1',
          text: [['First reply']],
          created_time: 1000,
          last_edited_time: 1000,
          created_by_id: 'u-1',
          alive: true,
        },
      },
      'c-2': {
        value: {
          id: 'c-2',
          parent_id: 'disc-1',
          text: [['Second reply']],
          created_time: 2000,
          last_edited_time: 2000,
          created_by_id: 'u-1',
          alive: true,
        },
      },
    },
  },
};

const makeDiscussion = (pageId: string, discId: string, commId: string): PageDiscussionRecord => ({
  id: discId,
  pageId,
  blockId: 'b-1',
  context: 'Note about PROJECT_ORION',
  resolved: false,
  position: 0,
  comments: [
    {
      id: commId,
      discussionId: discId,
      pageId,
      authorId: 'u-sec',
      authorName: 'Alice Novak',
      markdown: 'Alice Novak checked PROJECT_ORION',
      createdAt: '2026-12-01T10:00:00.000Z',
      editedAt: '2026-12-01T10:00:00.000Z',
      position: 0,
    },
  ],
});

describe('page discussions and comments sync, storage, and AI redaction', () => {
  it('hydrates and extracts session discussions and comments ordered by created_time', async () => {
    const blk: NotionBlockRecord = { id: 'blk-1', type: 'text', discussions: ['disc-1'] };
    const map: NotionRecordMap = {
      block: { 'blk-1': blk },
      collection: {},
      users: new Map([['u-1', { id: 'u-1', name: 'Alice Novak' }]]),
    };
    const mockFetch = async () =>
      new Response(JSON.stringify(SESSION_DISC_RESPONSE), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    const client = new SessionClient({
      origin: 'https://www.notion.so',
      tokenV2: 'tok',
      rateLimitMs: 0,
      timeoutMs: 5000,
      fetchImpl: mockFetch,
    });
    const hydrated = await hydratePageDiscussionsAndComments([blk], map, client, new Map(), { workspaceId: 'ws-1' });
    expect(hydrated).toEqual({ userIds: ['u-1'], ok: true });
    const discussions = extractPageDiscussions('pg-1', [blk], map, 'https://www.notion.so');
    expect(discussions).toHaveLength(1);
    expect(discussions[0]?.resolved).toBe(true);
    expect(discussions[0]?.context).toBe('Highlighted phrase');
    expect(discussions[0]?.comments.map((c) => c.markdown)).toEqual(['First reply', 'Second reply']);
    expect(discussions[0]?.comments[0]?.authorName).toBe('Alice Novak');
  });

  it('groups official API comments by discussion_id and degrades gracefully on 403', async () => {
    const usersOut = new Map<string, RemoteUserRecord>();
    const grouped = await fetchOfficialPageComments(
      'pg-1',
      async () => ({
        results: [
          {
            id: 'c-b',
            discussion_id: 'd-1',
            parent: { block_id: 'blk-1' },
            rich_text: [{ plain_text: 'Later' }],
            created_time: '2026-12-01T12:00:00.000Z',
            created_by: { id: 'u-1', name: 'Bob Lee' },
          },
          {
            id: 'c-a',
            discussion_id: 'd-1',
            parent: { block_id: 'blk-1' },
            rich_text: [{ plain_text: 'Earlier' }],
            created_time: '2026-12-01T10:00:00.000Z',
            created_by: { id: 'u-1', name: 'Bob Lee' },
          },
        ],
        has_more: false,
      }),
      new Map(),
      usersOut,
    );
    expect(grouped?.[0]?.comments.map((c) => c.markdown)).toEqual(['Earlier', 'Later']);
    const denied = await fetchOfficialPageComments(
      'pg-1',
      async () => {
        throw new Error('Notion API GET /comments returned HTTP 403');
      },
      new Map(),
      new Map(),
    );
    expect(denied).toBeUndefined();
  });

  it('persists discussions and enforces AI isolation for locked pages, secret people, and phrases', () => {
    const vault = createTempVault();
    vault.upsertPage(makeSeedPage({ id: 'pg-open', title: 'Open' }));
    vault.upsertPage(makeSeedPage({ id: 'pg-lock', title: 'Locked', secretLock: 'page' }));
    vault.upsertUsers([
      {
        id: 'u-sec',
        name: 'Alice Novak',
        email: 'alice@example.invalid',
        avatarUrl: null,
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
    ]);
    vault.setUserSecret('u-sec', true);
    const pseudo = vault.ensureUserPseudonym('u-sec');
    vault.addSecretPhrase('pg-open', 'PROJECT_ORION');
    vault.replacePageDiscussions('pg-open', [makeDiscussion('pg-open', 'd-1', 'c-1')]);
    vault.replacePageDiscussions('pg-lock', [makeDiscussion('pg-lock', 'd-2', 'c-2')]);
    expect(vault.listPageDiscussions('pg-open')[0]?.comments[0]?.authorName).toBe('Alice Novak');
    expect(redactPageDiscussionsForAgentDb(vault.db, 'pg-lock')).toEqual([]);
    const redacted = redactPageDiscussionsForAgentDb(vault.db, 'pg-open');
    expect(redacted[0]?.context).toBe('Note about [REDACTED:secret#1]');
    expect(redacted[0]?.comments[0]?.authorName).toBe(pseudo);
    expect(redacted[0]?.comments[0]?.markdown).toBe(`${pseudo} checked [REDACTED:secret#2]`);
  });

  it('redacts --basicAuth credentials in comments and tracks page_comment_sync for version backfill', async () => {
    const vault = createTempVault();
    const page = makeSeedPage({ id: 'pg-auth', title: 'Load Test', remoteVersion: 5, createdBy: 'Alice' });
    vault.upsertPage(page);
    const disc: PageDiscussionRecord = {
      id: 'd-auth',
      pageId: 'pg-auth',
      blockId: 'pg-auth',
      context: null,
      resolved: false,
      position: 0,
      comments: [
        {
          id: 'c-auth',
          discussionId: 'd-auth',
          pageId: 'pg-auth',
          authorId: 'u-1',
          authorName: 'Bob Lee',
          markdown: 'Run with `--basicAuth dev@SuperSecret99` on staging.',
          createdAt: '2026-12-01T10:00:00.000Z',
          editedAt: '2026-12-01T10:00:00.000Z',
          position: 0,
        },
      ],
    };
    const stubDriver: NotionDriver = {
      kind: 'session',
      origin: 'https://www.notion.so',
      verifyAuth: async () => ({ ok: true }),
      listRootScopes: async () => [],
      checkVersions: async () =>
        new Map([['pg-auth', { id: 'pg-auth', version: 5, lastEditedTime: null, alive: true, hasDiscussions: true }]]),
      fetchPage: async () => {
        throw new Error('unused');
      },
      fetchDatabase: async () => {
        throw new Error('unused');
      },
      resolveAssetDownloads: async () => new Map(),
    };
    const checker = createVersionBatchChecker(stubDriver, vault, false);
    expect(await checker.isUnchanged(page, 'pg-auth', 'pg-auth')).toBe(false);
    vault.replacePageDiscussions('pg-auth', [disc]);
    expect(vault.hasSyncedComments('pg-auth')).toBe(true);
    expect(await checker.isUnchanged(page, 'pg-auth', 'pg-auth')).toBe(true);
    const redacted = redactPageDiscussionsForAgentDb(vault.db, 'pg-auth');
    expect(redacted[0]?.comments[0]?.markdown).not.toContain('SuperSecret99');
    expect(redacted[0]?.comments[0]?.markdown).toBe('Run with `--basicAuth dev@[REDACTED:secret#1]` on staging.');
  });

  it('filters hidden blocks, redacts --basicAuth=, and blocks cross-page discussion hijacking', () => {
    const vault = createTempVault();
    vault.upsertPage(makeSeedPage({ id: 'pg-a', title: 'Page A' }));
    vault.upsertPage(makeSeedPage({ id: 'pg-b', title: 'Page B' }));
    vault.upsertPage(makeSeedPage({ id: 'pg-secret', title: 'Secret Blueprint', secretLock: 'page' }));
    const discA = makeDiscussion('pg-a', 'd-owned', 'c-owned');
    discA.comments = [
      {
        id: 'c-owned',
        discussionId: 'd-owned',
        pageId: 'pg-a',
        authorId: 'u-1',
        authorName: 'Sam',
        markdown: 'Use --basicAuth=dev@EqualPass99 and see [Secret Blueprint](notion-page:pg-secret)',
        createdAt: '2026-12-01T10:00:00.000Z',
        editedAt: '2026-12-01T10:00:00.000Z',
        position: 0,
      },
    ];
    const discHidden = makeDiscussion('pg-a', 'd-hidden', 'c-hidden');
    discHidden.blockId = 'b-hidden';
    vault.replacePageDiscussions('pg-a', [discA, discHidden]);
    vault.setBlockHidden('pg-a', 'b-hidden', true);
    vault.replacePageDiscussions('pg-b', [makeDiscussion('pg-b', 'd-owned', 'c-hijack')]);
    const redacted = redactPageDiscussionsForAgentDb(vault.db, 'pg-a');
    expect(redacted.map((d) => d.id)).toEqual(['d-owned']);
    expect(redacted[0]?.comments[0]?.markdown).not.toContain('EqualPass99');
    expect(redacted[0]?.comments[0]?.markdown).not.toContain('Secret Blueprint');
    expect(vault.listPageDiscussions('pg-a').map((d) => d.id)).toEqual(['d-hidden', 'd-owned']);
    expect(vault.listPageDiscussions('pg-b')).toEqual([]);
  });

  it('partitions and anchors direct and nested block discussions and emits comment slots', () => {
    const discs = [
      { id: 'd-top', blockId: 'pg-1', context: null, resolved: false, position: 0, comments: [] },
      { id: 'd-direct', blockId: 'blk-1', context: null, resolved: false, position: 1, comments: [] },
      { id: 'd-nested', blockId: 'blk-child', context: 'quote', resolved: false, position: 2, comments: [] },
      { id: 'd-orphan', blockId: 'blk-gone', context: null, resolved: false, position: 3, comments: [] },
    ];
    const part = partitionPageDiscussions(discs, 'pg-1');
    expect(part.top.map((d) => d.id)).toEqual(['d-top']);
    const assigned = assignDiscussionsToBlockSlots(part.inline, [{ blockId: 'blk-1', nestedBlockIds: ['blk-child'] }]);
    expect(assigned.byBlockId.get('blk-1')?.map((d) => d.id)).toEqual(['d-direct', 'd-nested']);
    expect(assigned.unattached.map((d) => d.id)).toEqual(['d-orphan']);
    const rendered = renderPageMarkdown('Hello', {
      blocks: [{ blockId: 'blk-1', blockType: 'toggle', markdown: 'Hello', nestedBlockIds: ['blk-child'] }],
    });
    expect(rendered.html).toContain('data-nested-block-ids="blk-child"');
    expect(rendered.html).toContain('data-slot-comments-block-id="blk-1"');
  });
});

const makeScanBackfillDriver = (client: SessionClient): NotionDriver => ({
  kind: 'session',
  origin: 'https://www.notion.so',
  verifyAuth: async () => ({ ok: true }),
  listRootScopes: async () => [],
  checkVersions: async () => new Map(),
  scanBlocksForDiscussions: (ids, sig) => scanSessionBlocksForDiscussions(client, 'ws-1', ids, sig),
  fetchPage: async (id) => ({
    id,
    parentId: null,
    title: 'Hit',
    markdown: 'Line',
    childPageIds: [],
    linkedPageIds: [],
    assets: [],
    databases: [],
    blocks: [{ blockId: 'blk-hit', blockType: 'text', markdown: 'Line' }],
    discussions: [makeDiscussion(id, 'd-1', 'c-1')],
    version: 1,
    remoteEditedAt: null,
    deleted: false,
    icon: null,
    cover: null,
    origin: 'https://www.notion.so',
  }),
  fetchDatabase: async () => {
    throw new Error('unused');
  },
  resolveAssetDownloads: async () => new Map(),
});

describe('page comments backfill', () => {
  it('scans child blocks for discussions and backfills pages with block-only comments', async () => {
    const vault = createTempVault();
    vault.upsertPage(makeSeedPage({ id: 'pg-hit', title: 'Hit', remoteVersion: 1 }));
    vault.upsertPage(makeSeedPage({ id: 'pg-empty', title: 'Empty', remoteVersion: 1 }));
    vault.replaceRemotePageBlocks('pg-hit', [{ blockId: 'blk-hit', blockType: 'text', markdown: 'Line' }], 'Line');
    const scanBody = {
      recordMap: {
        block: {
          'pg-hit': { value: { id: 'pg-hit', type: 'page', alive: true } },
          'blk-hit': { value: { id: 'blk-hit', type: 'text', alive: true, discussions: ['d-1'] } },
          'pg-empty': { value: { id: 'pg-empty', type: 'page', alive: true } },
        },
      },
    };
    const client = new SessionClient({
      origin: 'https://www.notion.so',
      tokenV2: 'tok',
      rateLimitMs: 0,
      timeoutMs: 5000,
      fetchImpl: async () => new Response(JSON.stringify(scanBody), { status: 200 }),
    });
    const res = await backfillMissingPageComments(makeScanBackfillDriver(client), vault);
    expect(res).toEqual({ pagesScanned: 2, pagesFetched: 1, pagesWithDiscussions: 1, errors: 0 });
    expect(vault.hasSyncedComments('pg-hit')).toBe(true);
    expect(vault.hasSyncedComments('pg-empty')).toBe(true);
    expect(vault.listPageDiscussions('pg-hit')).toHaveLength(1);
  });

  it('filters missing comment sync candidates to board rows and counts open vs resolved comments', () => {
    const vault = createTempVault();
    vault.upsertPage(makeSeedPage({ id: 'host-b', title: 'Board Host' }));
    vault.upsertPage(makeSeedPage({ id: 'row-b1', title: 'Board Card 1', isDatabaseRow: true, databaseId: 'db-b' }));
    vault.upsertPage(makeSeedPage({ id: 'row-t1', title: 'Table Row 1', isDatabaseRow: true, databaseId: 'db-t' }));
    vault.upsertPage(makeSeedPage({ id: 'reg-1', title: 'Regular Page' }));
    vault.refreshDatabaseSnapshot({ id: 'db-b', pageId: 'host-b', title: 'B', schema: {}, syncedAt: null });
    vault.refreshDatabaseSnapshot({ id: 'db-t', pageId: 'host-b', title: 'T', schema: {}, syncedAt: null });
    vault.replaceDatabaseViews('db-b', [
      {
        id: 'v-b',
        name: 'Board',
        type: 'board',
        position: 0,
        properties: [],
        wrapCells: true,
        sorts: [],
        filter: null,
        groupBy: null,
      },
    ]);
    vault.replaceDatabaseViews('db-t', [
      {
        id: 'v-t',
        name: 'Table',
        type: 'table',
        position: 0,
        properties: [],
        wrapCells: true,
        sorts: [],
        filter: null,
        groupBy: null,
      },
    ]);
    expect(vault.listPagesMissingCommentSync({ onlyBoardRows: true }).map((p) => p.id)).toEqual(['row-b1']);
    expect(vault.listPagesMissingCommentSync({ onlyDbRows: true }).map((p) => p.id)).toEqual(['row-b1', 'row-t1']);
    vault.replacePageDiscussions('row-b1', [
      makeDiscussion('row-b1', 'd-open', 'c-open'),
      { ...makeDiscussion('row-b1', 'd-res', 'c-res'), resolved: true, position: 1 },
    ]);
    expect(vault.countCommentsForPages(['row-b1', 'row-t1', 'row-b1'])).toEqual({
      'row-b1': { open: 1, total: 2 },
    });
  });
});
