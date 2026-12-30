import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { z } from 'zod';
import { findCachedPageMedia, pageMediaCacheKey } from '../../src/assets/pageMedia.js';
import { initProfileFiles, loadConfig } from '../../src/config/loader.js';
import type { NotionDriver, RemotePageSnapshot } from '../../src/drivers/types.js';
import { AgentReadView } from '../../src/secrets/agentReadView.js';
import { reconcileAssetsForPage } from '../../src/secrets/reconcile.js';
import { syncSearchIndexForPage } from '../../src/secrets/searchIndex.js';
import { syncDatabasesForPage } from '../../src/sync/dbSync.js';
import { runSync } from '../../src/sync/engine.js';
import { applySnapshotToVault } from '../../src/sync/snapshotApply.js';
import { ProfileRuntimeRegistry } from '../../src/ui/profileRuntimeRegistry.js';
import { startUiServer } from '../../src/ui/server.js';
import { makeSeedPage, makeTempHome, openTestVault, TINY_PNG_BASE64 } from '../helpers/seedFixtures.js';

const PAGE_ID = '00000000-0000-4000-8000-000000000030';
const EXCLUDED_ID = '00000000-0000-4000-8000-000000000031';
const DENIED_ID = '00000000-0000-4000-8000-000000000032';

const mkSnap = (id: string, markdown: string, version: number, extra: Partial<RemotePageSnapshot> = {}) => ({
  id,
  parentId: null,
  title: 'Guide',
  markdown,
  childPageIds: [],
  linkedPageIds: [],
  assets: [],
  databases: [],
  version,
  remoteEditedAt: '2026-12-21T00:00:00.000Z',
  createdBy: 'Alice',
  lastEditedBy: 'Alice',
  deleted: false,
  icon: null,
  cover: null,
  origin: 'https://www.notion.so',
  ...extra,
});

const mkDriver = (
  fetchPage: NotionDriver['fetchPage'],
  checkVersions: NotionDriver['checkVersions'] = async () => new Map(),
): NotionDriver => ({
  kind: 'session',
  origin: 'https://www.notion.so',
  verifyAuth: async () => ({ ok: true }),
  listRootScopes: async () => [],
  checkVersions,
  fetchPage,
  fetchDatabase: async (ref) => ({ id: ref.id, pageId: ref.blockId, title: ref.title, schema: {}, rows: [] }),
  resolveAssetDownloads: async () => new Map(),
});

const startMediaFixtureServer = async (pngBytes: Buffer): Promise<{ url: string; close: () => Promise<void> }> => {
  const replies: ((res: http.ServerResponse) => void)[] = [
    (res) => res.destroy(),
    (res) => res.destroy(),
    (res) => res.writeHead(200, { 'Content-Type': 'image/png' }).end(pngBytes),
    (res) => res.writeHead(200, { 'Content-Type': 'image/png' }).end(pngBytes),
  ];
  const fallback = (res: http.ServerResponse) => res.writeHead(200, { 'Content-Type': 'image/png' }).end(pngBytes);
  const server = http.createServer((_req, res) => {
    (replies.shift() ?? fallback)(res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = z.object({ port: z.number() }).parse(server.address());
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
};

describe('sync engine, media caching, and parallel profile runtimes', () => {
  it('never overwrites locally edited pages and transitions them to diverged', async () => {
    makeTempHome('nv-sync-div-');
    const { config, vault } = openTestVault();
    await runSync(
      vault,
      config,
      { pageId: PAGE_ID },
      mkDriver(async (id) => mkSnap(id, 'base text', 1)),
    );
    const initial = vault.getPage(PAGE_ID);
    expect(initial).toBeDefined();
    vault.upsertPage({
      ...makeSeedPage({ id: PAGE_ID, title: 'Guide' }),
      ...initial,
      localMarkdown: 'my local edit',
      syncStatus: 'edited',
    });
    const summary = await runSync(
      vault,
      config,
      { pageId: PAGE_ID },
      mkDriver(
        async (id) => mkSnap(id, 'new remote text', 2),
        async (ids) => new Map(ids.map((id) => [id, { id, version: 2, lastEditedTime: null, alive: true }])),
      ),
    );
    expect(summary.diverged).toBe(1);
    expect(vault.getPage(PAGE_ID)?.syncStatus).toBe('diverged');
    expect(vault.getPage(PAGE_ID)?.localMarkdown).toBe('my local edit');
    expect(vault.getPage(PAGE_ID)?.remoteMarkdown).toBe('new remote text');
    expect(vault.getPage(PAGE_ID)?.baseMarkdown).toBe('base text');
  });

  it('respects branch exclusions, force refresh, and marks HTTP 403 pages inaccessible', async () => {
    makeTempHome('nv-sync-excl-');
    const { config, vault } = openTestVault();
    vault.addExclusion(EXCLUDED_ID, 'user');
    const skipped = await runSync(
      vault,
      config,
      { pageId: EXCLUDED_ID },
      mkDriver(async (id) => mkSnap(id, 'skip', 1)),
    );
    expect(skipped.skipped).toBe(1);
    expect(vault.getPage(EXCLUDED_ID)).toBeUndefined();
    const forced = await runSync(
      vault,
      config,
      { pageId: EXCLUDED_ID, force: true },
      mkDriver(async (id) => mkSnap(id, 'manual refresh', 2)),
    );
    expect(forced.synced).toBe(1);
    expect(vault.getPage(EXCLUDED_ID)?.localMarkdown).toContain('manual refresh');
    const denied = await runSync(
      vault,
      config,
      { pageId: DENIED_ID },
      mkDriver(async () => {
        throw new Error('Notion API returned HTTP 403');
      }),
    );
    expect(denied.errors).toBe(1);
    expect(vault.getPage(DENIED_ID)?.syncStatus).toBe('inaccessible');
  });

  it('caches covers and icons during sync and retries missing media idempotently', async () => {
    makeTempHome('nv-sync-media-');
    const { config, vault } = openTestVault();
    const pngBytes = Buffer.from(TINY_PNG_BASE64, 'base64');
    const mediaServer = await startMediaFixtureServer(pngBytes);
    onTestFinished(() => mediaServer.close());
    const coverUrl = `${mediaServer.url}/cover.png`;
    const iconUrl = `${mediaServer.url}/icon.png`;
    const driver = mkDriver(
      async (id) => mkSnap(id, 'With media', 1, { cover: coverUrl, icon: iconUrl }),
      async (ids) => new Map(ids.map((id) => [id, { id, version: 1, lastEditedTime: null, alive: true }])),
    );
    vault.upsertScope({
      id: 's-media',
      serverName: 'main',
      rootPageId: PAGE_ID,
      label: 'Media Root',
      dbDepth: 'all',
      dbDays: 30,
      createdAt: '2026-12-22T00:00:00.000Z',
    });
    const first = await runSync(vault, config, {}, driver);
    expect(first.synced).toBe(1);
    const coverKey = pageMediaCacheKey(coverUrl, 'https://www.notion.so', PAGE_ID);
    const iconKey = pageMediaCacheKey(iconUrl, 'https://www.notion.so', PAGE_ID);
    expect(findCachedPageMedia(config.paths, 'covers', coverKey)).toBeNull();
    const second = await runSync(vault, config, {}, driver);
    expect(second.skipped).toBe(1);
    expect(findCachedPageMedia(config.paths, 'covers', coverKey)).toBeTruthy();
    expect(findCachedPageMedia(config.paths, 'icons', iconKey)).toBeTruthy();
  });

  it('aborts cleanly on AbortSignal without marking pages as errored', async () => {
    makeTempHome('nv-sync-abort-');
    const { config, vault } = openTestVault();
    const R1 = '00000000-0000-4000-8000-00000000b001';
    const C1 = '00000000-0000-4000-8000-00000000b002';
    vault.upsertScope({
      id: 's1',
      serverName: 'main',
      rootPageId: R1,
      label: 'Root',
      dbDepth: 'all',
      dbDays: 30,
      createdAt: '2026-12-22T00:00:00.000Z',
    });
    vault.upsertPage(makeSeedPage({ id: C1, title: 'Child 1', syncStatus: 'synced' }));
    const ac = new AbortController();
    const handlers = new Map<string, () => Promise<RemotePageSnapshot>>([
      [R1, async () => mkSnap(R1, 'Root', 2, { childPageIds: [C1] })],
      [
        C1,
        async () => {
          ac.abort();
          throw new DOMException('Aborted', 'AbortError');
        },
      ],
    ]);
    const fallbackSnap = async () => mkSnap(R1, 'Root', 2, { childPageIds: [C1] });
    const summary = await runSync(
      vault,
      config,
      { signal: ac.signal },
      mkDriver(async (id) => (handlers.get(id) ?? fallbackSnap)()),
    );
    expect(summary.errors).toBe(0);
    expect(vault.getPage(C1)?.syncStatus).toBe('synced');
    expect(vault.listSyncRuns(5)[0]?.mode).toBe('scope:cancelled');
  });

  it('keeps background sync running after switching active profile in ProfileRuntimeRegistry', async () => {
    makeTempHome('nv-sync-parallel-');
    initProfileFiles('default');
    initProfileFiles('work');
    const defaultCfg = loadConfig({ profile: 'default' });
    const registry = new ProfileRuntimeRegistry(defaultCfg, '127.0.0.1', () => 0);
    onTestFinished(() => registry.closeAll());
    const rtDefault = registry.getActive();
    let releaseSync!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseSync = resolve;
    });
    const syncTask = rtDefault.syncCoordinator.runExclusive('scope', async () => {
      rtDefault.progress.start('run-1', 'scope', 1);
      await gate;
      rtDefault.progress.finish();
      return { synced: 1, skipped: 0, diverged: 0, errors: 0, details: [] };
    });
    const rtWork = registry.switchActive('work');
    expect(rtWork.profileName).toBe('work');
    expect(registry.isProfileSyncing('default')).toBe(true);
    expect(registry.listBackgroundSyncs().map((s) => s.profile)).toEqual(['default']);
    releaseSync();
    await syncTask;
    expect(registry.listBackgroundSyncs()).toEqual([]);
    expect(fs.existsSync(rtDefault.config.paths.vaultDbFile)).toBe(true);
    expect(fs.existsSync(rtWork.config.paths.vaultDbFile)).toBe(true);
    expect(path.dirname(rtDefault.config.paths.vaultDbFile)).not.toBe(path.dirname(rtWork.config.paths.vaultDbFile));
  });

  it('shares visited IDs across overlapping scopes so shared children sync once', async () => {
    makeTempHome('nv-sync-shared-visited-');
    const { config, vault } = openTestVault();
    const ROOT_A = '00000000-0000-4000-8000-00000000e001';
    const CHILD_B = '00000000-0000-4000-8000-00000000e002';
    vault.upsertScope({
      id: 's-a',
      serverName: 'main',
      rootPageId: ROOT_A,
      label: 'A',
      dbDepth: 'all',
      dbDays: 30,
      createdAt: '2026-12-22T00:00:00.000Z',
    });
    vault.upsertScope({
      id: 's-b',
      serverName: 'main',
      rootPageId: CHILD_B,
      label: 'B',
      dbDepth: 'all',
      dbDays: 30,
      createdAt: '2026-12-22T00:00:01.000Z',
    });
    const fetched: string[] = [];
    const kidsByParent = new Map<string, string[]>([[ROOT_A, [CHILD_B]]]);
    const summary = await runSync(
      vault,
      config,
      { force: true },
      mkDriver(async (id) => {
        fetched.push(id);
        return mkSnap(id, id, 1, { childPageIds: kidsByParent.get(id) ?? [] });
      }),
    );
    expect(fetched).toEqual([ROOT_A, CHILD_B]);
    expect(summary.synced).toBe(2);
  });

  it('preserves diverged status across sync error and retry when local edit still differs', () => {
    makeTempHome('nv-sync-diverged-retry-');
    const { vault } = openTestVault();
    const id = '00000000-0000-4000-8000-00000000e010';
    const meta = { scopeId: null, isDatabaseRow: false, databaseId: null };
    applySnapshotToVault(vault, mkSnap(id, 'base', 1), meta);
    vault.upsertPage({ ...makeSeedPage({ id, title: 'Guide' }), localMarkdown: 'local', syncStatus: 'edited' });
    applySnapshotToVault(vault, mkSnap(id, 'remote', 2), meta);
    expect(vault.getPage(id)?.syncStatus).toBe('diverged');
    vault.setPageSyncError(id, 'error', 'network', '2026-12-22T00:00:00.000Z');
    applySnapshotToVault(vault, mkSnap(id, 'remote', 2), meta);
    expect(vault.getPage(id)?.syncStatus).toBe('diverged');
  });

  it('preserves page-confirmed finding status across re-sync despite global allowed rule', () => {
    makeTempHome('nv-sync-finding-keep-');
    const { vault } = openTestVault();
    const id = '00000000-0000-4000-8000-00000000e011';
    const meta = { scopeId: null, isDatabaseRow: false, databaseId: null };
    applySnapshotToVault(vault, mkSnap(id, 'password=Orchid9876', 1, { title: 'Orchid9876' }), meta);
    const [first] = vault.listFindingsForPage(id);
    expect(first).toBeDefined();
    vault.upsertSecretRule({
      fingerprint: first?.fingerprint ?? '',
      kind: first?.kind ?? 'password',
      preview: first?.preview ?? '',
      secretValue: null,
      status: 'allowed',
      createdAt: first?.createdAt ?? '2026-12-22T00:00:00.000Z',
      updatedAt: first?.createdAt ?? '2026-12-22T00:00:00.000Z',
    });
    vault.updateFindingStatusOnPage(id, first?.fingerprint ?? '', 'confirmed');
    applySnapshotToVault(vault, mkSnap(id, 'password=Orchid9876', 2, { title: 'Orchid9876' }), meta);
    expect(vault.listFindingsForPage(id)[0]?.status).toBe('confirmed');
  });

  it('reindexes parent page FTS entry via the actual secret-lock HTTP route', async () => {
    makeTempHome('nv-sync-parent-fts-');
    const { config, vault } = openTestVault();
    const parentId = '00000000-0000-4000-8000-00000000e012';
    const childId = '00000000-0000-4000-8000-00000000e013';
    vault.upsertPage(
      makeSeedPage({ id: parentId, title: 'Parent', localMarkdown: `[Orchidchild](notion-page:${childId})` }),
    );
    vault.upsertPage(makeSeedPage({ id: childId, parentId, title: 'Orchidchild', localMarkdown: 'Child' }));
    syncSearchIndexForPage(vault.db, parentId, { uiHost: '127.0.0.1', uiPort: 4321 });
    const server = await startUiServer({ config, host: '127.0.0.1', port: 0, autoSyncIntervalMs: 0 });
    onTestFinished(() => server.close());
    const res = await fetch(`${server.url}/api/pages/${childId}/secret-lock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lock: 'page' }),
    });
    expect(res.status).toBe(200);
    const view = AgentReadView.open(config);
    onTestFinished(() => view.close());
    expect(view.search('Orchidchild')).toEqual([]);
  });

  it('skips excluded pages before checkVersions, forces branch refresh, and recovers inaccessible pages', async () => {
    makeTempHome('nv-sync-version-rules-');
    const { config, vault } = openTestVault();
    const excId = '00000000-0000-4000-8000-00000000e020';
    const recId = '00000000-0000-4000-8000-00000000e021';
    vault.upsertPage(makeSeedPage({ id: excId, title: 'Exc', remoteVersion: 5, createdBy: 'Alice' }));
    vault.addExclusion(excId);
    vault.upsertPage(
      makeSeedPage({ id: recId, title: 'Rec', remoteVersion: 5, createdBy: 'Alice', syncStatus: 'inaccessible' }),
    );
    const checked: string[] = [];
    const fetched: string[] = [];
    const driver: NotionDriver = {
      ...mkDriver(async (id) => {
        fetched.push(id);
        return mkSnap(id, `body-${id}`, 5);
      }),
      checkVersions: async (ids) => {
        checked.push(...ids);
        return new Map(ids.map((id) => [id, { id, version: 5, lastEditedTime: null, alive: true }]));
      },
    };
    await runSync(vault, config, { pageId: excId }, driver);
    expect(checked).toEqual([]);
    await runSync(vault, config, { branchRootId: excId, force: true }, driver);
    expect(fetched).toContain(excId);
    await runSync(vault, config, { pageId: recId }, driver);
    expect(vault.getPage(recId)?.syncStatus).toBe('synced');
  });

  it('keeps old sha256 on renamed asset until re-download so lock cleans assets-public', () => {
    makeTempHome('nv-sync-rename-asset-');
    const { config, vault } = openTestVault();
    const id = '00000000-0000-4000-8000-00000000e014';
    const sha = 'a'.repeat(64);
    const pubFile = path.join(config.paths.publicAssetsDir, `${sha}.txt`);
    fs.mkdirSync(config.paths.publicAssetsDir, { recursive: true });
    fs.writeFileSync(pubFile, 'orchid');
    const meta = { scopeId: null, isDatabaseRow: false, databaseId: null };
    const ref = {
      id: 'a-ren',
      blockId: 'blk',
      sourceUrl: 'https://example.test/a',
      originalName: 'Orchid.txt',
      kind: 'file' as const,
    };
    applySnapshotToVault(vault, mkSnap(id, '[Orchid](nvault-asset://a-ren)', 1, { assets: [ref] }), meta);
    vault.db
      .prepare("UPDATE assets SET sha256 = ?, file_name = ?, status = 'saved', storage_zone = 'public' WHERE id = ?")
      .run(sha, `${sha}.txt`, 'a-ren');
    applySnapshotToVault(
      vault,
      mkSnap(id, '[renamed](nvault-asset://a-ren)', 2, { assets: [{ ...ref, originalName: 'renamed.txt' }] }),
      meta,
    );
    vault.updatePageSecretLock(id, 'page');
    reconcileAssetsForPage(vault, config.paths, id, true);
    expect(fs.existsSync(pubFile)).toBe(false);
  });

  it('drops stale database row IDs when revision bumps during fetchDatabase', async () => {
    makeTempHome('nv-sync-stale-db-');
    const { vault } = openTestVault();
    const ref = {
      id: 'db-stale',
      blockId: 'db-stale',
      title: 'Table',
      viewIds: ['v1'],
      schema: { title: { name: 'Name', type: 'title' } },
    };
    vault.refreshDatabaseSnapshot({ ...ref, pageId: 'host', syncedAt: null, rows: [] });
    const driver: NotionDriver = {
      ...mkDriver(async (id) => mkSnap(id, '', 1)),
      fetchDatabase: async () => {
        vault.setDatabaseSecretColumns('db-stale', ['title']);
        return {
          id: 'db-stale',
          pageId: 'host',
          title: 'Table',
          schema: ref.schema,
          rows: [{ id: 'r-new', pageId: 'p-new', title: 'New', properties: { title: 'New' }, remoteEditedAt: null }],
        };
      },
    };
    const rowIds = await syncDatabasesForPage(driver, vault, {
      hostPageId: 'host',
      dbs: [ref],
      scope: { id: 's1', dbDepth: 'all', dbDays: 30 },
    });
    expect(rowIds).toEqual([]);
    expect(vault.getDatabase('db-stale')?.rows).toEqual([]);
  });

  it('forces branch descendants, counts deleted skips, clears removed DB host, and keeps local links', async () => {
    makeTempHome('nv-sync-r4-rules-');
    const { config, vault } = openTestVault();
    const rootId = '00000000-0000-4000-8000-00000000e030';
    const childId = '00000000-0000-4000-8000-00000000e031';
    const delId = '00000000-0000-4000-8000-00000000e032';
    vault.upsertPage(makeSeedPage({ id: rootId, title: 'Root', remoteVersion: 1 }));
    vault.upsertPage(makeSeedPage({ id: childId, parentId: rootId, title: 'Child', remoteVersion: 1 }));
    vault.addExclusion(rootId);
    const fetched: string[] = [];
    const kidsMap = new Map<string, string[]>([[rootId, [childId]]]);
    const driver = mkDriver(async (id) => {
      fetched.push(id);
      return mkSnap(id, `body-${id}`, 2, {
        childPageIds: kidsMap.get(id) ?? [],
        deleted: id === delId,
      });
    });
    const compactRoot = rootId.replace(/-/g, '');
    await runSync(vault, config, { branchRootId: compactRoot, force: true }, driver);
    expect(fetched).toEqual([rootId, childId]);
    const delSum = await runSync(vault, config, { pageId: delId, force: true }, driver);
    expect(delSum.skipped).toBe(1);
    vault.refreshDatabaseSnapshot({
      id: 'db-gone',
      pageId: rootId,
      blockId: 'b1',
      title: 'DB',
      schema: {},
      syncedAt: null,
    });
    vault.replacePageDatabases(rootId, [{ databaseId: 'db-gone', blockId: 'b1' }]);
    vault.replacePageDatabases(rootId, []);
    expect(vault.listDatabasesForHost(rootId)).toEqual([]);
    const meta = { scopeId: null, isDatabaseRow: false, databaseId: null };
    applySnapshotToVault(
      vault,
      mkSnap(rootId, `[link](notion-page:${childId})`, 3, { linkedPageIds: [childId] }),
      meta,
    );
    vault.upsertPage({ ...makeSeedPage({ id: rootId, title: 'Root' }), localMarkdown: 'plain', syncStatus: 'edited' });
    applySnapshotToVault(
      vault,
      mkSnap(rootId, `[link](notion-page:${childId})`, 4, { linkedPageIds: [childId] }),
      meta,
    );
    expect(vault.getBacklinks(childId)).toEqual([]);
  });

  it('reindexes DB row FTS when existing database moves under a hidden block on host page', async () => {
    makeTempHome('nv-sync-r4-db-move-');
    const { config, vault } = openTestVault();
    const hostId = '00000000-0000-4000-8000-00000000e040';
    const rowId = '00000000-0000-4000-8000-00000000e041';
    vault.upsertPage(makeSeedPage({ id: hostId, title: 'Host', remoteVersion: 1 }));
    vault.upsertPage(makeSeedPage({ id: rowId, title: 'OrchidRowMove', databaseId: 'db-move', isDatabaseRow: true }));
    vault.refreshDatabaseSnapshot({
      id: 'db-move',
      pageId: hostId,
      blockId: 'pub-blk',
      title: 'DB',
      schema: {},
      syncedAt: null,
    });
    vault.replacePageDatabases(hostId, [{ databaseId: 'db-move', blockId: 'pub-blk' }]);
    syncSearchIndexForPage(vault.db, rowId, { uiHost: '127.0.0.1', uiPort: 4321 });
    vault.setBlockHidden(hostId, 'hid-blk', true);
    const driver = mkDriver(async () =>
      mkSnap(hostId, ':::database db-move', 2, {
        databases: [
          { id: 'db-move', blockId: 'hid-blk', ownerBlockId: 'hid-blk', title: 'DB', schema: {}, viewIds: [] },
        ],
      }),
    );
    await runSync(vault, config, { pageId: hostId, force: true }, driver);
    const hits = vault.db
      .prepare('SELECT rowid FROM agent_search_fts WHERE agent_search_fts MATCH ?')
      .all('OrchidRowMove');
    expect(hits).toEqual([]);
  });

  it('reassigns DB blockId and viewIds together when original host drops binding', () => {
    makeTempHome('nv-sync-r5-reassign-');
    const { vault } = openTestVault();
    const hostA = '00000000-0000-4000-8000-00000000e050';
    const hostB = '00000000-0000-4000-8000-00000000e051';
    vault.upsertPage(makeSeedPage({ id: hostA, title: 'A' }));
    vault.upsertPage(makeSeedPage({ id: hostB, title: 'B' }));
    vault.refreshDatabaseSnapshot({
      id: 'db-swap',
      pageId: hostA,
      blockId: 'blk-A',
      viewIds: ['view-A'],
      title: 'Swap',
      schema: {},
      syncedAt: null,
    });
    vault.replacePageDatabases(hostA, [{ databaseId: 'db-swap', blockId: 'blk-A', viewIds: ['view-A'] }]);
    vault.replacePageDatabases(hostB, [{ databaseId: 'db-swap', blockId: 'blk-B', viewIds: ['view-B'] }]);
    vault.replacePageDatabases(hostA, []);
    const movedDb = vault.getDatabase('db-swap')?.database;
    expect(movedDb?.blockId).toBe('blk-B');
    expect(movedDb?.viewIds).toEqual(['view-B']);
  });

  it('discovers children and DB stubs on scope sync after a manual single-page fetch', async () => {
    makeTempHome('nv-sync-r5-edges-');
    const { config, vault } = openTestVault();
    const hostA = '00000000-0000-4000-8000-00000000e053';
    const childId = '00000000-0000-4000-8000-00000000e052';
    vault.upsertScope({
      id: 's-r5',
      serverName: 'main',
      rootPageId: hostA,
      label: 'A',
      dbDepth: 'all',
      dbDays: 30,
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    const fetched: string[] = [];
    const childMap = new Map<string, string[]>([[hostA, [childId]]]);
    const dbStubsMap = new Map<
      string,
      { id: string; blockId: string; title: string; schema: Record<string, never>; viewIds: string[] }[]
    >([[hostA, [{ id: 'db-stub', blockId: 'b-stub', title: 'S', schema: {}, viewIds: ['v-s'] }]]]);
    const driver: NotionDriver = {
      ...mkDriver(async (id) => {
        fetched.push(id);
        return mkSnap(id, '', 1, {
          childPageIds: childMap.get(id) ?? [],
          databases: dbStubsMap.get(id) ?? [],
        });
      }),
      checkVersions: async (ids) =>
        new Map(ids.map((id) => [id, { id, version: 1, lastEditedTime: null, alive: true }])),
    };
    await runSync(vault, config, { pageId: hostA, force: true }, driver);
    await runSync(vault, config, { scopeId: 's-r5' }, driver);
    expect(fetched).toContain(childId);
    expect(vault.getDatabase('db-stub')).toBeDefined();
  });

  it('reindexes rows when title-column secrecy changes with identical membership', async () => {
    makeTempHome('nv-sync-r6-title-sec-');
    const { vault } = openTestVault();
    const hostId = '00000000-0000-4000-8000-00000000e060';
    const rowId = '00000000-0000-4000-8000-00000000e061';
    const initialSchema = { old_t: { name: 'Name', type: 'title' }, sec_col: { name: 'Secret', type: 'rich_text' } };
    const nextSchema = { sec_col: { name: 'Name', type: 'title' } };
    const ref = { id: 'db-tsec', blockId: 'b-tsec', title: 'T', viewIds: ['v1'], schema: initialSchema };
    vault.refreshDatabaseSnapshot({ ...ref, pageId: hostId, syncedAt: null, rows: [] });
    vault.setDatabaseSecretColumns('db-tsec', ['sec_col']);
    vault.upsertPage(
      makeSeedPage({
        id: rowId,
        title: 'VioletSecretRow',
        localMarkdown: 'Sample body.',
        databaseId: 'db-tsec',
        isDatabaseRow: true,
      }),
    );
    const uiOpts = { uiHost: '127.0.0.1', uiPort: 4321 };
    syncSearchIndexForPage(vault.db, rowId, uiOpts);
    const ftsStmt = vault.db.prepare('SELECT rowid FROM agent_search_fts WHERE agent_search_fts MATCH ?');
    expect(ftsStmt.all('VioletSecretRow')).toHaveLength(1);
    const row = {
      id: 'r1',
      pageId: rowId,
      title: 'VioletSecretRow',
      properties: { sec_col: 'VioletSecretRow' },
      remoteEditedAt: null,
    };
    const driver: NotionDriver = {
      ...mkDriver(async (id) => mkSnap(id, '', 1)),
      fetchDatabase: async () => ({ id: 'db-tsec', pageId: hostId, title: 'T', schema: nextSchema, rows: [row] }),
    };
    await syncDatabasesForPage(driver, vault, {
      hostPageId: hostId,
      dbs: [ref],
      scope: { id: 's1', dbDepth: 'all', dbDays: 30 },
      uiOpts,
    });
    expect(ftsStmt.all('VioletSecretRow')).toEqual([]);
  });

  it('updates canonical DB block immediately when binding moves from hidden to public block', async () => {
    makeTempHome('nv-sync-r6-bind-swap-');
    const { config, vault } = openTestVault();
    const hostId = '00000000-0000-4000-8000-00000000e062';
    const rowId = '00000000-0000-4000-8000-00000000e063';
    vault.upsertPage(makeSeedPage({ id: hostId, title: 'H', remoteVersion: 1 }));
    vault.upsertPage(makeSeedPage({ id: rowId, title: 'AmberSwapRow', databaseId: 'db-bswap', isDatabaseRow: true }));
    vault.refreshDatabaseSnapshot({
      id: 'db-bswap',
      pageId: hostId,
      blockId: 'hid-b',
      title: 'S',
      schema: {},
      syncedAt: null,
    });
    vault.replacePageDatabases(hostId, [{ databaseId: 'db-bswap', blockId: 'hid-b', ownerBlockId: 'hid-b' }]);
    vault.setBlockHidden(hostId, 'hid-b', true);
    const driver = mkDriver(async () =>
      mkSnap(hostId, ':::database db-bswap', 2, {
        databases: [
          { id: 'db-bswap', blockId: 'pub-b', ownerBlockId: 'pub-b', title: 'S', schema: {}, viewIds: ['v2'] },
        ],
      }),
    );
    await runSync(vault, config, { pageId: hostId, force: true }, driver);
    expect(vault.getDatabase('db-bswap')?.database.blockId).toBe('pub-b');
    expect(
      vault.db.prepare('SELECT rowid FROM agent_search_fts WHERE agent_search_fts MATCH ?').all('AmberSwapRow'),
    ).toHaveLength(1);
  });

  it('prunes stale page_children after a confirmed move', async () => {
    makeTempHome('nv-sync-r6-move-');
    const { config, vault } = openTestVault();
    const parentId = '00000000-0000-4000-8000-00000000e070';
    const childId = '00000000-0000-4000-8000-00000000e071';
    const newParentId = '00000000-0000-4000-8000-00000000e072';
    vault.upsertPage(makeSeedPage({ id: parentId, title: 'OldP', remoteVersion: 1 }));
    vault.upsertPage(makeSeedPage({ id: childId, parentId, title: 'Moved', remoteVersion: 1 }));
    vault.replacePageChildren(parentId, [childId]);
    const moveDriver = mkDriver(async (id) => mkSnap(id, 'moved', 2, { parentId: newParentId }));
    await runSync(vault, config, { pageId: childId, force: true }, moveDriver);
    expect(vault.db.prepare('SELECT child_id FROM page_children WHERE parent_id = ?').all(parentId)).toEqual([]);
  });

  it('preserves nested scope dbDepth while deduplicating shared page fetches', async () => {
    makeTempHome('nv-sync-r6-depth-');
    const { config, vault } = openTestVault();
    const parentId = '00000000-0000-4000-8000-00000000e074';
    const childId = '00000000-0000-4000-8000-00000000e075';
    const rowId = '00000000-0000-4000-8000-00000000e076';
    vault.upsertScope({
      id: 's-parent',
      serverName: 'main',
      rootPageId: parentId,
      label: 'P',
      dbDepth: 'table_only',
      dbDays: 30,
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    vault.upsertScope({
      id: 's-child',
      serverName: 'main',
      rootPageId: childId,
      label: 'C',
      dbDepth: 'all',
      dbDays: 30,
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    let childFetches = 0;
    const overlapDriver: NotionDriver = {
      ...mkDriver(async (id) => {
        childFetches += Number(id === childId);
        const childDbs = new Map([
          [childId, [{ id: 'db-ov', blockId: 'b-ov', title: 'Ov', schema: {}, viewIds: ['v1'] }]],
        ]);
        const kids = new Map([[parentId, [childId]]]);
        return mkSnap(id, 'body', 3, { childPageIds: kids.get(id) ?? [], databases: childDbs.get(id) ?? [] });
      }),
      fetchDatabase: async () => ({
        id: 'db-ov',
        pageId: childId,
        title: 'Ov',
        schema: {},
        rows: [{ id: 'r-ov', pageId: rowId, title: 'RowOv', properties: {}, remoteEditedAt: null }],
      }),
    };
    await runSync(vault, config, {}, overlapDriver);
    expect(childFetches).toBe(1);
    expect(vault.getPage(rowId)).toBeDefined();
  });

  it('syncs embedded databases on single-page sync without crawling child or row pages', async () => {
    makeTempHome('nv-sync-page-db-');
    const { config, vault } = openTestVault();
    const hostId = '00000000-0000-4000-8000-00000000f001';
    const childId = '00000000-0000-4000-8000-00000000f002';
    const rowPageId = '00000000-0000-4000-8000-00000000f003';
    const dbId = '00000000-0000-4000-8000-00000000f004';
    const fetchedPages: string[] = [];
    const fetchedDbs: string[] = [];
    const singleDriver: NotionDriver = {
      ...mkDriver(async (id) => {
        fetchedPages.push(id);
        return mkSnap(id, `:::database ${dbId}`, 1, {
          childPageIds: [childId],
          databases: [{ id: dbId, blockId: 'blk-db', title: 'Items', schema: {}, viewIds: ['v-1'] }],
        });
      }),
      fetchDatabase: async (ref) => {
        fetchedDbs.push(ref.id);
        return {
          id: ref.id,
          pageId: hostId,
          title: 'Items',
          schema: { title: { name: 'Name', type: 'title' } },
          rows: [{ id: 'r-1', pageId: rowPageId, title: 'Alpha', properties: {}, remoteEditedAt: null }],
        };
      },
    };
    const summary = await runSync(vault, config, { pageId: hostId }, singleDriver);
    expect(summary.errors).toBe(0);
    expect(fetchedPages).toEqual([hostId]);
    expect(fetchedDbs).toEqual([dbId]);
    expect(vault.getDatabase(dbId)?.rows.map((r) => r.title)).toEqual(['Alpha']);
    expect(vault.getDatabase(dbId)?.database.syncedAt).not.toBeNull();
    expect(vault.getPage(childId)).toBeUndefined();
    expect(vault.getPage(rowPageId)).toBeUndefined();
  });

  it('refreshes embedded databases on an unchanged single page without force', async () => {
    makeTempHome('nv-sync-page-db-skip-');
    const { config, vault } = openTestVault();
    const hostId = '00000000-0000-4000-8000-00000000f011';
    const dbId = '00000000-0000-4000-8000-00000000f012';
    const rowPageId = '00000000-0000-4000-8000-00000000f013';
    vault.upsertPage(
      makeSeedPage({ id: hostId, title: 'Catalog', createdBy: 'Alice', localMarkdown: `:::database ${dbId}` }),
    );
    vault.refreshDatabaseSnapshot({
      id: dbId,
      pageId: hostId,
      blockId: 'blk-db',
      viewIds: ['v-1'],
      title: 'Catalog DB',
      schema: { title: { name: 'Name', type: 'title' } },
      syncedAt: null,
    });
    const fetchedDbs: string[] = [];
    const skipDriver: NotionDriver = {
      ...mkDriver(
        async (id) => mkSnap(id, `:::database ${dbId}`, 1),
        async (ids) => new Map(ids.map((id) => [id, { id, version: 1, lastEditedTime: null, alive: true }])),
      ),
      fetchDatabase: async (ref) => {
        fetchedDbs.push(ref.id);
        return {
          id: ref.id,
          pageId: hostId,
          title: 'Catalog DB',
          schema: { title: { name: 'Name', type: 'title' } },
          rows: [{ id: 'r-2', pageId: rowPageId, title: 'Beta', properties: {}, remoteEditedAt: null }],
        };
      },
    };
    const summary = await runSync(vault, config, { pageId: hostId }, skipDriver);
    expect(summary.skipped).toBe(1);
    expect(fetchedDbs).toEqual([dbId]);
    expect(vault.getDatabase(dbId)?.rows.map((r) => r.title)).toEqual(['Beta']);
    expect(vault.getDatabase(dbId)?.database.syncedAt).not.toBeNull();
    expect(vault.getPage(rowPageId)).toBeUndefined();
  });

  it('syncs all scopes regular pages and databases before draining deferred database rows', async () => {
    makeTempHome('nv-sync-two-phase-');
    const { config, vault } = openTestVault();
    const s1Root = '00000000-0000-4000-8000-00000000f101';
    const s1Row = '00000000-0000-4000-8000-00000000f102';
    const s2Root = '00000000-0000-4000-8000-00000000f103';
    const s2Child = '00000000-0000-4000-8000-00000000f104';
    const db1 = '00000000-0000-4000-8000-00000000f105';
    vault.upsertScope({
      id: 's-1',
      serverName: 'main',
      rootPageId: s1Root,
      label: 'First',
      dbDepth: 'all',
      dbDays: 30,
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    vault.upsertScope({
      id: 's-2',
      serverName: 'main',
      rootPageId: s2Root,
      label: 'Second',
      dbDepth: 'all',
      dbDays: 30,
      createdAt: '2026-01-02T00:00:00.000Z',
    });
    const order: string[] = [];
    const fairDriver: NotionDriver = {
      ...mkDriver(async (id) => {
        order.push(id);
        const kids = new Map([[s2Root, [s2Child]]]);
        const dbs = new Map([[s1Root, [{ id: db1, blockId: 'b1', title: 'Big', schema: {}, viewIds: ['v1'] }]]]);
        return mkSnap(id, `body-${id}`, 1, { childPageIds: kids.get(id) ?? [], databases: dbs.get(id) ?? [] });
      }),
      fetchDatabase: async (ref) => ({
        id: ref.id,
        pageId: s1Root,
        title: 'Big',
        schema: {},
        rows: [{ id: 'r1', pageId: s1Row, title: 'Deferred Row', properties: {}, remoteEditedAt: null }],
      }),
    };
    const summary = await runSync(vault, config, {}, fairDriver);
    expect(summary.errors).toBe(0);
    expect(order).toEqual([s1Root, s2Root, s2Child, s1Row]);
    expect(vault.getPage(s1Row)).toBeDefined();
    expect(vault.getDatabase(db1)?.rows).toHaveLength(1);
  });

  it('delivers non-empty cards to all scope after table_only or smart TTL on shared DB', async () => {
    makeTempHome('nv-sync-shared-db-depths-');
    const { config, vault } = openTestVault();
    const hTable = '00000000-0000-4000-8000-00000000f201';
    const hAll = '00000000-0000-4000-8000-00000000f202';
    const sharedDb = '00000000-0000-4000-8000-00000000f203';
    const cardId = '00000000-0000-4000-8000-00000000f204';
    const dbRef = { id: sharedDb, blockId: 'b-shared', title: 'Shared', schema: {}, viewIds: ['v1'] };
    const dbsByPage = new Map([
      [hTable, [dbRef]],
      [hAll, [dbRef]],
    ]);
    const baseScope = { serverName: 'main', dbDays: 30, createdAt: '2026-01-01T00:00:00.000Z' };
    vault.upsertScope({ ...baseScope, id: 'sc-t', rootPageId: hTable, label: 'T', dbDepth: 'table_only' });
    vault.upsertScope({ ...baseScope, id: 'sc-a', rootPageId: hAll, label: 'A', dbDepth: 'all' });
    const row = {
      id: 'r-nonempty',
      pageId: cardId,
      title: 'Card',
      properties: {},
      remoteEditedAt: null,
      hasBodyContent: true,
      hasDiscussions: false,
    };
    const driver: NotionDriver = {
      ...mkDriver(async (id) => mkSnap(id, `body-${id}`, 1, { databases: dbsByPage.get(id) ?? [] })),
      fetchDatabase: async () => ({ id: sharedDb, pageId: hTable, title: 'Shared', schema: {}, rows: [row] }),
    };
    await runSync(vault, config, {}, driver);
    expect(vault.getPage(cardId)).toBeDefined();
  });

  it('allows all scope to refresh a 2000-row DB after smart TTL skip in same run', async () => {
    makeTempHome('nv-sync-smart-then-all-');
    const { config, vault } = openTestVault();
    const hSmart = '00000000-0000-4000-8000-00000000f301';
    const hAll = '00000000-0000-4000-8000-00000000f302';
    const bigDb = '00000000-0000-4000-8000-00000000f303';
    const dbRef = { id: bigDb, blockId: 'b-big', title: 'Big', schema: {}, viewIds: ['v1'] };
    const nowIso = new Date().toISOString();
    const rowBase = { databaseId: bigDb, properties: {}, remoteEditedAt: '2026-12-28T00:00:00.000Z', syncedAt: nowIso };
    const rows = Array.from({ length: 2000 }, (_, i) => ({
      ...rowBase,
      id: `r-${i}`,
      pageId: `p-${i}`,
      title: `Row ${i}`,
      hasBodyContent: false,
      hasDiscussions: false,
    }));
    vault.refreshDatabaseSnapshot({
      id: bigDb,
      pageId: hSmart,
      blockId: 'b-big',
      viewIds: ['v1'],
      title: 'Big',
      schema: {},
      syncedAt: nowIso,
      rows,
    });
    const baseScope = { serverName: 'main', dbDays: 30, createdAt: '2026-01-01T00:00:00.000Z' };
    vault.upsertScope({ ...baseScope, id: 'sc-s', rootPageId: hSmart, label: 'S', dbDepth: 'smart' });
    vault.upsertScope({ ...baseScope, id: 'sc-a', rootPageId: hAll, label: 'A', dbDepth: 'all' });
    let fetchDbCalls = 0;
    const newRow = { ...rowBase, id: 'r-2000', pageId: 'p-2000', title: 'New', hasBodyContent: true };
    const driver: NotionDriver = {
      ...mkDriver(async (id) => mkSnap(id, 'body', 1, { databases: [dbRef] })),
      fetchDatabase: async () => {
        fetchDbCalls += 1;
        return { id: bigDb, pageId: hAll, title: 'Big', schema: {}, rows: [...rows, newRow] };
      },
    };
    await runSync(vault, config, {}, driver);
    expect(fetchDbCalls).toBe(1);
    expect(vault.countDatabaseRows(bigDb)).toBe(2001);
  }, 20_000);
});
