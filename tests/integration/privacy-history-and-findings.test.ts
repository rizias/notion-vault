import fs from 'node:fs';
import { describe, expect, it, onTestFinished } from 'vitest';
import { z } from 'zod';
import { loadConfig } from '../../src/config/loader.js';
import { setBlockHiddenRecord } from '../../src/storage/vaultBlocks.js';
import { VaultStore } from '../../src/storage/vaultStore.js';
import { startUiServer } from '../../src/ui/server.js';
import { makeSeedPage, makeTempHome, seedAssetFixture, seedDatabaseFixture } from '../helpers/seedFixtures.js';

const PageDetailResponseSchema = z.object({
  findings: z.array(
    z.object({
      id: z.string(),
      status: z.string(),
      lineContext: z.string().optional(),
      lineMatchStart: z.number().optional(),
      lineMatchEnd: z.number().optional(),
      lineNumber: z.number().optional(),
    }),
  ),
  secretPhrases: z.array(z.object({ id: z.string(), phrase: z.string() })),
});

const FindingsQuerySchema = z.object({
  items: z.array(z.object({ id: z.string(), status: z.string(), lineContext: z.string() })),
});

const HistorySchema = z.object({
  entries: z.array(
    z.object({
      id: z.string(),
      action: z.string(),
      pageId: z.string().nullable().optional(),
      revertJson: z.string().nullable(),
    }),
  ),
});

const StateSchema = z.object({
  nextAutoSyncAt: z.string().nullable().optional(),
});

const TablesAndFilesSchema = z.object({
  privateAssets: z.array(z.object({ id: z.string(), pageId: z.string() })),
});

const PaginatedDbSchema = z.object({
  rows: z.array(z.object({ id: z.string(), title: z.string() })),
  totalRows: z.number(),
});

const PeopleSchema = z.object({
  users: z.array(z.object({ id: z.string(), mentionCount: z.number(), pages: z.array(z.object({ id: z.string() })) })),
});

const PersonPagesSchema = z.object({
  items: z.array(z.object({ id: z.string(), title: z.string(), roles: z.array(z.string()) })),
  total: z.number(),
  page: z.number(),
  pageSize: z.number(),
});

const setupServer = async (autoSyncIntervalMs = 0) => {
  makeTempHome('nv-priv-audit-');
  const config = loadConfig();
  fs.mkdirSync(config.paths.profileDir, { recursive: true });
  const vault = new VaultStore(config.paths.vaultDbFile);
  const server = await startUiServer({ config, host: '127.0.0.1', port: 0, autoSyncIntervalMs });
  onTestFinished(async () => {
    await server.close();
    vault.close();
  });
  return { server, vault };
};

describe('privacy UX, unmasked human findings, bulk endpoint, and audit revert', () => {
  it('returns unmasked lineContext to humans and strips findings on ?view=ai', async () => {
    const { server, vault } = await setupServer();
    const pageId = '00000000-0000-4000-8000-00000000a101';
    const val = ['demo', 'tok', '123456'].join('_');
    const md = `header line\nsecond line\napi_key=${val}`;
    vault.upsertPage(makeSeedPage({ id: pageId, title: 'Config', localMarkdown: md }));
    const start = md.indexOf(val);
    vault.replaceFindingsForPage(pageId, [
      {
        id: 'f-1',
        pageId,
        kind: 'kv_secret',
        fingerprint: 'fp-1',
        preview: 'dem...56',
        secretValue: val,
        startOffset: start,
        endOffset: start + val.length,
        createdAt: '2026-12-26T12:00:00.000Z',
      },
    ]);
    const human = PageDetailResponseSchema.parse(await (await fetch(`${server.url}/api/pages/${pageId}`)).json());
    expect(human.findings[0]?.lineContext).toBe(`api_key=${val}`);
    expect(human.findings[0]?.lineNumber).toBe(3);
    const ai = PageDetailResponseSchema.parse(await (await fetch(`${server.url}/api/pages/${pageId}?view=ai`)).json());
    expect(ai.findings).toEqual([]);
    expect(ai.secretPhrases).toEqual([]);
  });

  it('supports POST /api/secret-findings/bulk, status filtering, and History revert', async () => {
    const { server, vault } = await setupServer();
    const pageId = '00000000-0000-4000-8000-00000000a102';
    const md = 'token=demo_bulk_secret_value_001';
    vault.upsertPage(makeSeedPage({ id: pageId, title: 'Secrets', localMarkdown: md }));
    vault.replaceFindingsForPage(pageId, [
      {
        id: 'f-bulk-1',
        pageId,
        kind: 'kv_secret',
        fingerprint: 'fp-bulk-1',
        preview: 'dem...01',
        secretValue: 'demo_bulk_secret_value_001',
        startOffset: 6,
        endOffset: md.length,
        createdAt: '2026-12-26T12:00:00.000Z',
      },
    ]);
    const bulkRes = await fetch(`${server.url}/api/secret-findings/bulk`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: ['f-bulk-1'], action: 'confirm', scope: 'global' }),
    });
    expect(bulkRes.status).toBe(200);
    const confirmed = FindingsQuerySchema.parse(
      await (await fetch(`${server.url}/api/privacy/findings?status=confirmed`)).json(),
    );
    expect(confirmed.items.map((i) => i.id)).toEqual(['f-bulk-1']);
    const history = HistorySchema.parse(await (await fetch(`${server.url}/api/privacy/history`)).json());
    expect(history.entries[0]?.action).toBe('finding_confirm');
    expect(history.entries[0]?.pageId).toBe(pageId);
    const revRes = await fetch(`${server.url}/api/privacy/history/${history.entries[0]?.id}/revert`, {
      method: 'POST',
    });
    expect(revRes.status).toBe(200);
    expect(vault.getFinding('f-bulk-1')?.status).toBe('pending');
  });

  it('audits and reverts secret phrase additions, page locks, and hidden blocks', async () => {
    const { server, vault } = await setupServer();
    const pageId = '00000000-0000-4000-8000-00000000a103';
    vault.upsertPage(makeSeedPage({ id: pageId, title: 'Locked Doc', localMarkdown: 'hello world' }));
    const phraseRes = await fetch(`${server.url}/api/pages/${pageId}/secret-phrases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phrase: 'alpha-beta', scope: 'page' }),
    });
    expect(phraseRes.status).toBe(201);
    const lockRes = await fetch(`${server.url}/api/pages/${pageId}/secret-lock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lock: 'page' }),
    });
    expect(lockRes.status).toBe(200);
    const blockRes = await fetch(`${server.url}/api/pages/${pageId}/hidden-blocks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ blockId: 'blk-9', hidden: true }),
    });
    expect(blockRes.status).toBe(200);
    const history = HistorySchema.parse(await (await fetch(`${server.url}/api/privacy/history`)).json());
    expect(history.entries.map((e) => e.action)).toEqual(['hidden_block', 'page_secret_lock', 'secret_phrase_add']);
    expect(
      (await fetch(`${server.url}/api/privacy/history/${history.entries[0]?.id}/revert`, { method: 'POST' })).status,
    ).toBe(200);
    expect(
      (await fetch(`${server.url}/api/privacy/history/${history.entries[1]?.id}/revert`, { method: 'POST' })).status,
    ).toBe(200);
    expect(
      (await fetch(`${server.url}/api/privacy/history/${history.entries[2]?.id}/revert`, { method: 'POST' })).status,
    ).toBe(200);
    expect(vault.listHiddenBlockIds(pageId).has('blk-9')).toBe(false);
    expect(vault.getPage(pageId)?.secretLock).toBe('none');
    expect(vault.listSecretPhrasesForPage(pageId)).toEqual([]);
  });

  it('exposes nextAutoSyncAt in /api/state when auto-sync timer is enabled', async () => {
    const { server } = await setupServer(60_000);
    const state = StateSchema.parse(await (await fetch(`${server.url}/api/state`)).json());
    expect(typeof state.nextAutoSyncAt).toBe('string');
  });

  it('lists shared-sha256 and hidden-block private assets plus bulk database people mentions', async () => {
    const { server, vault } = await setupServer();
    vault.upsertPage(makeSeedPage({ id: 'p-hid', title: 'Hidden Host' }));
    vault.upsertPage(makeSeedPage({ id: 'p-sib', title: 'Sibling Host' }));
    vault.upsertPage(makeSeedPage({ id: 'p-db', title: 'People DB Host' }));
    setBlockHiddenRecord(vault.db, 'p-hid', 'blk-h1', true);
    const assetBase = {
      sourceUrl: 'https://example.test/a',
      originalName: 'doc.txt',
      mime: 'text/plain',
      ext: '.txt',
      sha256: 'shared-hid-sha',
      sizeBytes: 10,
      isSecret: false,
      secretOverride: null,
      autoSecretReason: null,
      status: 'saved' as const,
      storageZone: 'public' as const,
      fileName: 'shared-hid-sha.txt',
      thumbName: null,
      lastError: null,
      updatedAt: '2026-12-27T00:00:00.000Z',
    };
    seedAssetFixture(vault, { ...assetBase, id: 'a-hid', pageId: 'p-hid', blockId: 'blk-h1' });
    seedAssetFixture(vault, { ...assetBase, id: 'a-sib', pageId: 'p-sib' });
    vault.upsertUsers([
      {
        id: 'u-db-1',
        name: 'Sample Person',
        email: 'sample@example.test',
        avatarUrl: null,
        updatedAt: '2026-12-27T00:00:00.000Z',
      },
    ]);
    seedDatabaseFixture(vault, {
      id: 'db-people-1',
      pageId: 'p-db',
      title: 'Team Board',
      schema: { owner: { name: 'Owner', type: 'person' } },
      secretColumns: [],
      syncedAt: null,
    });
    vault.replaceDatabaseRowPeople('db-people-1', [{ rowId: 'r-1', personIds: { owner: ['u-db-1'] } }]);
    const tables = TablesAndFilesSchema.parse(await (await fetch(`${server.url}/api/privacy/tables-and-files`)).json());
    expect(tables.privateAssets.map((a) => a.id).sort()).toEqual(['a-hid', 'a-sib']);
    const people = PeopleSchema.parse(await (await fetch(`${server.url}/api/privacy/people`)).json());
    expect(people.users[0]?.pages.map((p) => p.id)).toEqual(['p-db']);
  });

  const seedPagedDbFixture = (vault: VaultStore) => {
    vault.upsertPage(makeSeedPage({ id: 'p-pg', title: 'Host' }));
    vault.refreshDatabaseSnapshot({
      id: 'db-pg-1',
      pageId: 'p-pg',
      title: 'Paged DB',
      schema: { title: { name: 'Title', type: 'title' }, note: { name: 'Note', type: 'text' } },
      syncedAt: '2026-12-27T00:00:00.000Z',
      rows: [
        {
          id: 'r-a',
          databaseId: 'db-pg-1',
          pageId: 'rp-a',
          title: 'Alpha',
          properties: { note: 'one' },
          remoteEditedAt: null,
          syncedAt: '2026-12-27T00:00:00.000Z',
        },
        {
          id: 'r-b',
          databaseId: 'db-pg-1',
          pageId: 'rp-b',
          title: 'Beta',
          properties: { note: 'two' },
          remoteEditedAt: null,
          syncedAt: '2026-12-27T00:00:00.000Z',
        },
        {
          id: 'r-c',
          databaseId: 'db-pg-1',
          pageId: 'rp-c',
          title: 'Gamma',
          properties: { note: 'three' },
          remoteEditedAt: null,
          syncedAt: '2026-12-27T00:00:00.000Z',
        },
      ],
    });
  };

  it('paginates GET /api/databases/:id with totalRows and updates secret-columns via meta only', async () => {
    const { server, vault } = await setupServer();
    seedPagedDbFixture(vault);
    const page1 = PaginatedDbSchema.parse(
      await (await fetch(`${server.url}/api/databases/db-pg-1?limit=2&offset=0`)).json(),
    );
    expect(page1.totalRows).toBe(3);
    expect(page1.rows.map((r) => r.title)).toEqual(['Alpha', 'Beta']);
    const postRes = await fetch(`${server.url}/api/databases/db-pg-1/secret-columns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toggleColumn: 'note', secret: true }),
    });
    expect(postRes.status).toBe(200);
    expect(vault.getDatabaseMeta('db-pg-1')?.secretColumns).toEqual(['note']);
  });

  it('indexes email/alias mentions, caps inline pages at 20, and paginates /api/privacy/people/:id/pages', async () => {
    const { server, vault } = await setupServer();
    vault.upsertUsers([
      {
        id: 'u-p1',
        name: 'Alice Novak',
        email: 'alice@example.test',
        avatarUrl: null,
        updatedAt: '2026-12-29T00:00:00.000Z',
      },
    ]);
    vault.setUserAliases('u-p1', ['A. Novak']);
    Array.from({ length: 24 }, (_, idx) =>
      vault.upsertPage(
        makeSeedPage({
          id: `pg-t-${idx}`,
          title: `Text ${String(idx).padStart(2, '0')}`,
          localMarkdown: 'by A. Novak',
        }),
      ),
    );
    vault.upsertPage(makeSeedPage({ id: 'pg-mail', title: 'Email Only', localMarkdown: 'contact alice@example.test' }));
    const people = PeopleSchema.parse(await (await fetch(`${server.url}/api/privacy/people`)).json());
    expect(people.users[0]?.mentionCount).toBe(25);
    expect(people.users[0]?.pages.length).toBe(20);
    const page2 = PersonPagesSchema.parse(
      await (await fetch(`${server.url}/api/privacy/people/u-p1/pages?page=2&pageSize=20`)).json(),
    );
    expect(page2.total).toBe(25);
    expect(page2.items.length).toBe(5);
    const byEmail = PersonPagesSchema.parse(
      await (await fetch(`${server.url}/api/privacy/people/u-p1/pages?role=email`)).json(),
    );
    expect(byEmail.items).toEqual([{ id: 'pg-mail', title: 'Email Only', roles: ['email'] }]);
    const byQuery = PersonPagesSchema.parse(
      await (await fetch(`${server.url}/api/privacy/people/u-p1/pages?q=Text%2003`)).json(),
    );
    expect(byQuery.items.map((p) => p.id)).toEqual(['pg-t-3']);
  });
});
