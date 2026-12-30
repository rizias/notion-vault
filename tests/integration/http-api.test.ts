import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initProfileFiles, loadConfig } from '../../src/config/loader.js';
import type { NotionDriver, RemotePageSnapshot } from '../../src/drivers/types.js';
import { AgentReadView } from '../../src/secrets/agentReadView.js';
import { syncSearchIndexForPage } from '../../src/secrets/searchIndex.js';
import { VaultStore } from '../../src/storage/vaultStore.js';
import { startUiServer } from '../../src/ui/server.js';
import { makeSeedPage, makeTempHome, openTestVault, seedAssetFixture } from '../helpers/seedFixtures.js';

const StateSchema = z.object({
  counts: z.object({ total: z.number() }),
  updateAvailable: z.boolean(),
  backgroundSyncs: z.array(z.object({ profile: z.string() })),
});

const EditSchema = z.object({
  page: z.object({ syncStatus: z.string(), localMarkdown: z.string() }),
  html: z.string(),
  toc: z.array(z.object({ text: z.string() })),
});

const StampSchema = z.object({ profile: z.string(), revisionStamp: z.string() });
const ResolveSchema = z.object({ page: z.object({ syncStatus: z.string() }) });

const SearchSchema = z.object({ results: z.array(z.object({ title: z.string() })) });

const SyncStatusSchema = z.object({
  progress: z.object({ running: z.boolean() }),
  backgroundSyncs: z.array(z.object({ profile: z.string() })),
});

const ProfilesSchema = z.object({
  active: z.string(),
  profiles: z.array(z.object({ name: z.string(), syncing: z.boolean() })),
});

const CancelSchema = z.object({
  ok: z.boolean(),
  cancelled: z.boolean(),
  profile: z.string(),
});

const seedHiddenUserFixture = () => {
  makeTempHome('nv-http-users-');
  const { config, vault } = openTestVault();
  const pid = '00000000-0000-4000-8000-000000000801';
  const uid = '00000000-0000-4000-8000-000000000802';
  const dbId = '00000000-0000-4000-8000-000000000803';
  const now = '2026-12-26T00:00:00.000Z';
  const sha = 'b'.repeat(64);
  const fileName = `${sha}.txt`;
  fs.mkdirSync(config.paths.publicAssetsDir, { recursive: true });
  fs.writeFileSync(path.join(config.paths.publicAssetsDir, fileName), 'Owner: Bob Jones', 'utf8');
  vault.upsertUsers([{ id: uid, name: 'Bob Jones', email: 'bob@example.test', avatarUrl: null, updatedAt: now }]);
  vault.upsertPage(
    makeSeedPage({ id: pid, title: 'Team Notes', createdBy: 'Bob Jones', localMarkdown: 'Call @Bob Jones soon.' }),
  );
  vault.refreshDatabaseSnapshot({
    id: dbId,
    pageId: pid,
    title: 'Team',
    schema: { title: { name: 'Task', type: 'title' }, owners: { name: 'Owners', type: 'person' } },
    syncedAt: now,
    rows: [
      {
        id: 'r1',
        databaseId: dbId,
        pageId: pid,
        title: 'Ship',
        properties: { owners: 'Alice Smith, Bob Jones' },
        remoteEditedAt: null,
        syncedAt: now,
      },
    ],
  });
  seedAssetFixture(vault, {
    id: 'note-txt',
    pageId: pid,
    sourceUrl: 'https://example.test/notes.txt',
    originalName: 'notes.txt',
    mime: 'text/plain',
    ext: '.txt',
    sha256: sha,
    sizeBytes: 16,
    isSecret: false,
    status: 'saved',
    storageZone: 'public',
    fileName,
    lastError: null,
    updatedAt: now,
  });
  syncSearchIndexForPage(vault.db, pid, { uiHost: '127.0.0.1', uiPort: 4321 });
  return { config, pid, uid, dbId, fileName };
};

const mkSnap = (id: string, title: string): RemotePageSnapshot => ({
  id,
  parentId: null,
  title,
  markdown: `# ${title}\nBody`,
  childPageIds: [],
  linkedPageIds: [],
  assets: [],
  databases: [],
  version: 2,
  remoteEditedAt: '2026-12-22T10:00:00.000Z',
  deleted: false,
  icon: null,
  cover: null,
  origin: 'https://www.notion.so',
});

const makeBlockingDriver = (rootId: string): { driver: NotionDriver; started: Promise<void> } => {
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const handlers = new Map<string, NotionDriver['fetchPage']>([
    [
      rootId,
      async (_id, signal) => {
        entered();
        await new Promise<void>((resolve) => {
          signal?.addEventListener('abort', () => resolve(), { once: true });
          setTimeout(resolve, 10_000);
        });
        throw new DOMException('Aborted', 'AbortError');
      },
    ],
  ]);
  const fallbackFetch: NotionDriver['fetchPage'] = async (id) => mkSnap(id, 'Other Refreshed');
  return {
    started,
    driver: {
      kind: 'session',
      origin: 'https://www.notion.so',
      verifyAuth: async () => ({ ok: true }),
      listRootScopes: async () => [],
      checkVersions: async () => new Map(),
      fetchPage: async (id, signal) => (handlers.get(id) ?? fallbackFetch)(id, signal),
      fetchDatabase: async () => {
        throw new Error('unused');
      },
      resolveAssetDownloads: async () => new Map(),
    },
  };
};

const seedBgSyncFixture = () => {
  initProfileFiles('default');
  initProfileFiles('work');
  const { config, vault } = openTestVault('default');
  const rootId = '00000000-0000-4000-8000-00000000d101';
  const otherId = '00000000-0000-4000-8000-00000000d102';
  vault.upsertScope({
    id: 's1',
    serverName: 'main',
    rootPageId: rootId,
    label: 'Root',
    dbDepth: 'all',
    dbDays: 30,
    createdAt: '2026-12-22T00:00:00.000Z',
  });
  vault.upsertPage(makeSeedPage({ id: rootId, title: 'Root' }));
  vault.upsertPage(makeSeedPage({ id: otherId, title: 'Other' }));
  return { config, rootId, otherId };
};

describe('UI HTTP API, search, localization, and multi-profile background sync routes', () => {
  it('locks an unsynced scope root from AI before initial sync', async () => {
    makeTempHome('nv-http-presync-lock-');
    const { config, vault } = openTestVault();
    const scopeRootId = '00000000-0000-4000-8000-000000000099';
    vault.upsertScope({
      id: 'pre1',
      serverName: 'main',
      rootPageId: scopeRootId,
      label: 'Pre-Sync Locked Scope',
      dbDepth: 'all',
      dbDays: 30,
      createdAt: '2026-12-30T00:00:00.000Z',
    });
    const server = await startUiServer({ config, host: '127.0.0.1', port: 0, autoSyncIntervalMs: 0 });
    onTestFinished(() => server.close());
    const lockRes = await postApiJson(server.url, `/api/pages/${scopeRootId}/secret-lock`, { lock: 'branch' });
    expect(lockRes.status).toBe(200);
    const view = AgentReadView.open(config);
    expect(view.getPage(scopeRootId)?.isSecretLocked).toBe(true);
    view.close();
    const unsyncedSearchRes = await fetch(
      `${server.url}/api/search?q=${encodeURIComponent('https://www.notion.so/n/p/acme-corp/Release-Checklist-00000000000040008000000000000042')}`,
    );
    const unsyncedPayload = z
      .object({
        results: z.array(z.unknown()),
        unsyncedUrlTarget: z.object({ id: z.string(), titleHint: z.string(), canFetch: z.boolean() }).nullable(),
      })
      .parse(await unsyncedSearchRes.json());
    expect(unsyncedPayload.unsyncedUrlTarget).toEqual({
      id: '00000000-0000-4000-8000-000000000042',
      titleHint: 'Release Checklist',
      canFetch: false,
    });
  });

  it('supports editing, XSS escaping, secret locking, and diff resolution', async () => {
    makeTempHome('nv-http-edit-');
    const { config, vault } = openTestVault();
    const pageId = '00000000-0000-4000-8000-000000000040';
    vault.upsertPage(
      makeSeedPage({
        id: pageId,
        title: 'UI Test Page',
        baseMarkdown: '# Hello\nworld',
        localMarkdown: '# Hello\nworld',
        remoteMarkdown: '# Hello\nremote update',
      }),
    );
    const server = await startUiServer({ config, host: '127.0.0.1', port: 0, autoSyncIntervalMs: 0 });
    onTestFinished(() => server.close());

    const stateRes = await fetch(`${server.url}/api/state`);
    const state = StateSchema.parse(await stateRes.json());
    expect(state.counts.total).toBe(1);
    expect(state.updateAvailable).toBe(false);
    expect(state.backgroundSyncs).toEqual([]);

    const editRes = await fetch(`${server.url}/api/pages/${pageId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ localMarkdown: '# Hello\n\n<script>alert(1)</script>\nlocal edit' }),
    });
    const edited = EditSchema.parse(await editRes.json());
    expect(edited.page.syncStatus).toBe('diverged');
    expect(edited.html).toContain('&lt;script&gt;');
    expect(edited.html).not.toContain('<script>');
    expect(edited.toc[0]?.text).toBe('Hello');

    await fetch(`${server.url}/api/pages/${pageId}/secret-lock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lock: 'page' }),
    });
    const view = AgentReadView.open(config);
    expect(view.getPage(pageId)?.isSecretLocked).toBe(true);
    view.close();

    const stamp1 = StampSchema.parse(await (await fetch(`${server.url}/api/pages/${pageId}`)).json());
    const resolveRes = await fetch(`${server.url}/api/pages/${pageId}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'keep-local',
        expectedRevisionStamp: stamp1.revisionStamp,
        expectedProfile: stamp1.profile,
      }),
    });
    expect(ResolveSchema.parse(await resolveRes.json()).page.syncStatus).toBe('edited');
  });

  it('supports Unicode case-insensitive search and exact-case search via API', async () => {
    makeTempHome('nv-http-search-');
    const { config, vault } = openTestVault();
    vault.upsertPage(
      makeSeedPage({
        id: '00000000-0000-4000-8000-000000000051',
        title: 'Работа с Кибана',
        localMarkdown: 'Логи 100% готовы',
      }),
    );
    vault.upsertPage(
      makeSeedPage({
        id: '00000000-0000-4000-8000-000000000052',
        title: 'DevOps Guide',
        localMarkdown: 'Plain_notes entry',
      }),
    );
    const server = await startUiServer({ config, host: '127.0.0.1', port: 0, autoSyncIntervalMs: 0 });
    onTestFinished(() => server.close());
    const search = async (params: Record<string, string>) => {
      const res = await fetch(`${server.url}/api/search?${new URLSearchParams(params).toString()}`);
      return SearchSchema.parse(await res.json()).results.map((r) => r.title);
    };
    expect(await search({ q: 'кибана' })).toEqual(['Работа с Кибана']);
    expect(await search({ q: '100%' })).toEqual(['Работа с Кибана']);
    expect(await search({ q: 'plain_notes' })).toEqual(['DevOps Guide']);
    expect(await search({ q: 'кибана', caseSensitive: '1' })).toEqual([]);
    expect(await search({ q: 'Кибана', caseSensitive: '1' })).toEqual(['Работа с Кибана']);
    expect(await search({ q: '   ' })).toEqual([]);
  });

  it('serves localized Content-Language header on index.html', async () => {
    makeTempHome('nv-http-lang-');
    initProfileFiles('default');
    const cfg = loadConfig({ lang: 'ru' });
    const server = await startUiServer({ config: cfg, host: '127.0.0.1', port: 0, autoSyncIntervalMs: 0 });
    onTestFinished(() => server.close());
    const res = await fetch(`${server.url}/`);
    expect(res.headers.get('content-language')).toBe('ru');
    expect(await res.text()).toContain('<html lang="ru" translate="no" class="notranslate">');
  });

  it('tracks and cancels background profile sync without aborting on profile switch', async () => {
    makeTempHome('nv-http-bgsync-');
    const { config, rootId, otherId } = seedBgSyncFixture();
    const { driver, started } = makeBlockingDriver(rootId);
    const server = await startUiServer({
      config,
      host: '127.0.0.1',
      port: 0,
      autoSyncIntervalMs: 0,
      driverOverride: driver,
    });
    onTestFinished(() => server.close());
    expect((await fetch(`${server.url}/api/sync?async=1`, { method: 'POST' })).status).toBe(202);
    await started;
    expect((await fetch(`${server.url}/api/pages/${otherId}/sync`, { method: 'POST' })).status).toBe(200);
    await fetch(`${server.url}/api/profiles/switch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'work' }),
    });
    const status = SyncStatusSchema.parse(await (await fetch(`${server.url}/api/sync/status`)).json());
    expect(status.backgroundSyncs.map((s) => s.profile)).toEqual(['default']);
    const profiles = ProfilesSchema.parse(await (await fetch(`${server.url}/api/profiles`)).json());
    expect(profiles.active).toBe('work');
    expect(profiles.profiles.find((p) => p.name === 'default')?.syncing).toBe(true);
    const cancel = CancelSchema.parse(
      await (
        await fetch(`${server.url}/api/sync/cancel`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ profile: 'default' }),
        })
      ).json(),
    );
    expect(cancel.cancelled).toBe(true);
    expect(cancel.profile).toBe('default');
  });

  it('moves hidden-block asset out of assets-public and canonicalizes win32 profile switch', async () => {
    makeTempHome('nv-http-hide-asset-');
    const { config, vault } = openTestVault('default');
    const p1 = '00000000-0000-4000-8000-00000000d201';
    const sha = 'a'.repeat(64);
    fs.mkdirSync(config.paths.publicAssetsDir, { recursive: true });
    fs.writeFileSync(path.join(config.paths.publicAssetsDir, `${sha}.txt`), 'secret-body');
    vault.upsertPage(makeSeedPage({ id: p1, title: 'Owner', localMarkdown: 'Public\n\nSecret block' }));
    vault.replacePageBlocks(p1, [
      { blockId: 'b1', blockType: 'text', markdown: 'Public' },
      { blockId: 'b2', blockType: 'text', markdown: 'Secret block' },
    ]);
    seedAssetFixture(vault, {
      id: 'a-hid',
      pageId: p1,
      blockId: 'b2',
      sourceUrl: 'https://example.test/a.txt',
      originalName: 'a.txt',
      mime: 'text/plain',
      ext: '.txt',
      sha256: sha,
      sizeBytes: 11,
      isSecret: false,
      status: 'saved',
      storageZone: 'public',
      fileName: `${sha}.txt`,
      thumbName: null,
      lastError: null,
      updatedAt: '2026-12-22T00:00:00.000Z',
    });
    const server = await startUiServer({ config, host: '127.0.0.1', port: 0, autoSyncIntervalMs: 0 });
    onTestFinished(() => server.close());
    const hideRes = await fetch(`${server.url}/api/pages/${p1}/hidden-blocks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ blockId: 'b2', hidden: true }),
    });
    expect(hideRes.status).toBe(200);
    expect(fs.existsSync(path.join(config.paths.publicAssetsDir, `${sha}.txt`))).toBe(false);
    expect(fs.existsSync(path.join(config.paths.privateAssetsDir, `${sha}.txt`))).toBe(true);
    const sw = await fetch(`${server.url}/api/profiles/switch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Default' }),
    });
    expect(sw.status).toBe(200);
    expect(z.object({ profile: z.string() }).parse(await sw.json()).profile).toBe('default');
  });

  it('rejects hidden-block requests without an explicit boolean hidden flag', async () => {
    makeTempHome('nv-http-hidden-strict-');
    const { config, vault } = openTestVault();
    const p1 = '00000000-0000-4000-8000-000000000230';
    vault.upsertPage(makeSeedPage({ id: p1, title: 'Doc', localMarkdown: 'Intro\n\nSecret' }));
    vault.setBlockHidden(p1, 'b2', true);
    const server = await startUiServer({ config, host: '127.0.0.1', port: 0, autoSyncIntervalMs: 0 });
    onTestFinished(() => server.close());
    const badRes = await fetch(`${server.url}/api/pages/${p1}/hidden-blocks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ blockId: 'b2' }),
    });
    expect(badRes.status).toBe(400);
    expect(vault.listHiddenBlockIds(p1).has('b2')).toBe(true);
  });

  it('resolves diverged status to synced when PUT saves text equal to remoteMarkdown', async () => {
    makeTempHome('nv-http-same-remote-');
    const { config, vault } = openTestVault();
    const p1 = '00000000-0000-4000-8000-000000000231';
    vault.upsertPage(
      makeSeedPage({
        id: p1,
        title: 'Doc',
        baseMarkdown: 'base',
        localMarkdown: 'local',
        remoteMarkdown: 'remote',
        syncStatus: 'diverged',
      }),
    );
    const server = await startUiServer({ config, host: '127.0.0.1', port: 0, autoSyncIntervalMs: 0 });
    onTestFinished(() => server.close());
    const put = await fetch(`${server.url}/api/pages/${p1}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ localMarkdown: 'remote' }),
    });
    expect(put.status).toBe(200);
    expect(vault.getPage(p1)?.syncStatus).toBe('synced');
    expect(vault.getPage(p1)?.baseMarkdown).toBe('remote');
  });

  it('rejects partial conflict separator markers in apply-merge resolution', async () => {
    makeTempHome('nv-http-partial-conflict-');
    const { config, vault } = openTestVault();
    const p1 = '00000000-0000-4000-8000-000000000232';
    vault.upsertPage(makeSeedPage({ id: p1, title: 'Doc', localMarkdown: 'a', syncStatus: 'diverged' }));
    const server = await startUiServer({ config, host: '127.0.0.1', port: 0, autoSyncIntervalMs: 0 });
    onTestFinished(() => server.close());
    const stampP1 = StampSchema.parse(await (await fetch(`${server.url}/api/pages/${p1}`)).json());
    const res = await fetch(`${server.url}/api/pages/${p1}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'apply-merge',
        mergedMarkdown: 'L\n=======\nR',
        expectedRevisionStamp: stampP1.revisionStamp,
        expectedProfile: stampP1.profile,
      }),
    });
    expect(res.status).toBe(400);
  });

  it('applies page finding overrides identically in AgentReadView listPages and getPage', () => {
    makeTempHome('nv-agent-list-override-');
    const { config, vault } = openTestVault();
    const p1 = '00000000-0000-4000-8000-000000000233';
    vault.upsertPage(makeSeedPage({ id: p1, title: 'Orchid9876', localMarkdown: 'password=Orchid9876' }));
    const fp = 'fp-test-override';
    vault.upsertSecretRule({
      fingerprint: fp,
      kind: 'password',
      preview: 'Orc***',
      secretValue: null,
      status: 'allowed',
      createdAt: '2026-12-22T00:00:00.000Z',
      updatedAt: '2026-12-22T00:00:00.000Z',
    });
    vault.db
      .prepare(
        `INSERT INTO secret_findings (
          id, page_id, kind, fingerprint, preview, secret_value, start_offset, end_offset, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('f-1', p1, 'password', fp, 'Orc***', 'Orchid9876', 0, 19, 'confirmed', '2026-12-22T00:00:00.000Z');
    const view = AgentReadView.open(config);
    onTestFinished(() => view.close());
    expect(view.getPage(p1)?.title).toBe('[REDACTED:secret]');
    expect(view.listPages()[0]?.title).toBe('[REDACTED:secret]');
  });

  it('masks relation rollup formula and entity-encoded locked page links in getDatabase', () => {
    makeTempHome('nv-agent-db-links-');
    const { config, vault } = openTestVault();
    const lockedId = '00000000-0000-4000-8000-000000000234';
    vault.upsertPage(makeSeedPage({ id: lockedId, title: 'Orchid', secretLock: 'branch' }));
    const schema = {
      relation: { name: 'relation', type: 'relation' },
      rollup: { name: 'rollup', type: 'rollup' },
      formula: { name: 'formula', type: 'formula' },
      encoded: { name: 'encoded', type: 'rich_text' },
    };
    vault.refreshDatabaseSnapshot({
      id: 'db-links',
      pageId: null,
      title: 'Public',
      schema,
      syncedAt: '2026-12-22T00:00:00.000Z',
      rows: [
        {
          id: 'r1',
          databaseId: 'db-links',
          pageId: 'row-pub',
          title: 'Public Row',
          properties: {
            relation: `[Orchid](notion-page:${lockedId})`,
            rollup: `[Orchid](notion-page:${lockedId})`,
            formula: `[Orchid](notion-page:${lockedId})`,
            encoded: `[Orchid](notion-page&colon;${lockedId})`,
          },
          remoteEditedAt: null,
          syncedAt: '2026-12-22T00:00:00.000Z',
        },
      ],
    });
    const view = AgentReadView.open(config);
    onTestFinished(() => view.close());
    const row = view.getDatabase('db-links')?.rows[0]?.properties;
    expect(JSON.stringify(row)).not.toContain('Orchid');
    expect(row?.relation).toContain('[SECRET PAGE]');
    expect(row?.encoded).toContain('[SECRET PAGE]');
  });

  it('rejects cross-profile mutations, stale merges, corrupt column toggles, and invalid scopes', async () => {
    makeTempHome('nv-http-r4-guards-');
    const { config, vault } = openTestVault();
    const p1 = '00000000-0000-4000-8000-000000000240';
    vault.upsertPage(makeSeedPage({ id: p1, title: 'Doc', remoteVersion: 2, localMarkdown: 'a', remoteMarkdown: 'b' }));
    vault.db
      .prepare('INSERT INTO databases (id, title, schema_json, secret_columns_json, revision) VALUES (?, ?, ?, ?, 1)')
      .run('db-corrupt', 'Bad', '{}', '{not-json');
    const server = await startUiServer({ config, host: '127.0.0.1', port: 0, autoSyncIntervalMs: 0 });
    onTestFinished(() => server.close());
    const cross = await fetch(`${server.url}/api/pages/${p1}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-Vault-Profile': 'other-profile' },
      body: JSON.stringify({ localMarkdown: 'oops' }),
    });
    expect(cross.status).toBe(409);
    const staleMerge = await fetch(`${server.url}/api/pages/${p1}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'apply-merge', mergedMarkdown: 'merged', expectedRemoteVersion: 1 }),
    });
    expect(staleMerge.status).toBe(409);
    const corruptRes = await fetch(`${server.url}/api/databases/db-corrupt/secret-columns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toggleColumn: 'col', secret: true }),
    });
    expect(corruptRes.status).toBe(409);
    const badScope = await fetch(`${server.url}/api/pages/${p1}/secret-phrases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phrase: 'secretword', scope: 'workspace' }),
    });
    expect(badScope.status).toBe(400);
    const stampReset = StampSchema.parse(await (await fetch(`${server.url}/api/pages/${p1}`)).json());
    const resetRes = await fetch(`${server.url}/api/pages/${p1}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'reset-remote',
        expectedRevisionStamp: stampReset.revisionStamp,
        expectedProfile: stampReset.profile,
      }),
    });
    expect(resetRes.status).toBe(200);
    expect(vault.listRevisions(p1)[0]?.source).toBe('local-edit');
  });

  it('guards GET diff profile and requires revision stamp on edit/resolve', async () => {
    makeTempHome('nv-http-r5-guards-');
    const { config, vault } = openTestVault();
    const hostId = '00000000-0000-4000-8000-000000000250';
    vault.upsertPage(makeSeedPage({ id: hostId, title: 'LockedHost', secretLock: 'page', localMarkdown: 'plain' }));
    const server = await startUiServer({ config, host: '127.0.0.1', port: 0, autoSyncIntervalMs: 0 });
    onTestFinished(() => server.close());
    const diffRes = await fetch(`${server.url}/api/pages/${hostId}/diff`, { headers: { 'X-Vault-Profile': 'bad' } });
    expect(diffRes.status).toBe(409);
    const stamp = StampSchema.parse(await (await fetch(`${server.url}/api/pages/${hostId}`)).json());
    const verOnly = await fetch(`${server.url}/api/pages/${hostId}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'apply-merge', mergedMarkdown: 'x', expectedRemoteVersion: 1 }),
    });
    expect(verOnly.status).toBe(409);
    const editOk = await fetch(`${server.url}/api/pages/${hostId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ localMarkdown: 'updated', expectedRevisionStamp: stamp.revisionStamp }),
    });
    expect(editOk.status).toBe(200);
    const stalePut = await fetch(`${server.url}/api/pages/${hostId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ localMarkdown: 'stale', expectedRevisionStamp: stamp.revisionStamp }),
    });
    expect(stalePut.status).toBe(409);
  });

  it('removes indexed DB row and referencing asset labels from FTS when marker moves to locked host', async () => {
    makeTempHome('nv-http-r6-marker-fts-');
    const { config, vault } = openTestVault();
    const hostId = '00000000-0000-4000-8000-000000000253';
    const rowId = '00000000-0000-4000-8000-000000000251';
    const refPageId = '00000000-0000-4000-8000-000000000259';
    vault.upsertPage(makeSeedPage({ id: hostId, title: 'LockedHost', secretLock: 'page', localMarkdown: 'plain' }));
    vault.upsertPage(makeSeedPage({ id: rowId, title: 'OrchidMarkerRow', databaseId: 'db-m', isDatabaseRow: true }));
    vault.upsertPage(
      makeSeedPage({ id: refPageId, title: 'RefHost', localMarkdown: '[RowAssetLabel](nvault-asset://a-row-ref)' }),
    );
    seedAssetFixture(vault, {
      id: 'a-row-ref',
      pageId: rowId,
      sourceUrl: 'https://example.test/row.png',
      originalName: 'row.png',
      mime: 'image/png',
      ext: '.png',
      sha256: null,
      sizeBytes: null,
      isSecret: false,
      status: 'pending',
      storageZone: null,
      fileName: null,
      lastError: null,
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    vault.refreshDatabaseSnapshot({ id: 'db-m', pageId: null, title: 'DB', schema: {}, syncedAt: null });
    syncSearchIndexForPage(vault.db, rowId, { uiHost: '127.0.0.1', uiPort: 4321 });
    syncSearchIndexForPage(vault.db, refPageId, { uiHost: '127.0.0.1', uiPort: 4321 });
    const ftsStmt = vault.db.prepare('SELECT rowid FROM agent_search_fts WHERE agent_search_fts MATCH ?');
    expect(ftsStmt.all('OrchidMarkerRow')).toHaveLength(1);
    expect(ftsStmt.all('RowAssetLabel')).toHaveLength(1);
    const server = await startUiServer({ config, host: '127.0.0.1', port: 0, autoSyncIntervalMs: 0 });
    onTestFinished(() => server.close());
    const stamp = StampSchema.parse(await (await fetch(`${server.url}/api/pages/${hostId}`)).json());
    const addMarker = await fetch(`${server.url}/api/pages/${hostId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ localMarkdown: ':::database db-m', expectedRevisionStamp: stamp.revisionStamp }),
    });
    expect(addMarker.status).toBe(200);
    expect(ftsStmt.all('OrchidMarkerRow')).toEqual([]);
    expect(ftsStmt.all('RowAssetLabel')).toEqual([]);
  });

  it('rejects BLOB secret-column toggles with 409 and invalid bulk finding scopes with 400', async () => {
    makeTempHome('nv-http-r5-blob-bulk-');
    const { config, vault } = openTestVault();
    const hostId = '00000000-0000-4000-8000-000000000252';
    vault.upsertPage(makeSeedPage({ id: hostId, title: 'Doc' }));
    vault.db
      .prepare('INSERT INTO databases (id, title, schema_json, secret_columns_json, revision) VALUES (?, ?, ?, ?, 1)')
      .run('db-blob-http', 'Blob', '{}', Buffer.from([9, 8]));
    const server = await startUiServer({ config, host: '127.0.0.1', port: 0, autoSyncIntervalMs: 0 });
    onTestFinished(() => server.close());
    const blobToggle = await fetch(`${server.url}/api/databases/db-blob-http/secret-columns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toggleColumn: 'c', secret: true }),
    });
    expect(blobToggle.status).toBe(409);
    const badBulk = await fetch(`${server.url}/api/pages/${hostId}/findings/bulk`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'confirm', scope: 'workspace' }),
    });
    expect(badBulk.status).toBe(400);
  });

  it('keeps saved attachment private when unlock transaction rolls back on FTS failure', async () => {
    makeTempHome('nv-http-r6-tx-');
    const { config, vault } = openTestVault();
    const pid = '00000000-0000-4000-8000-000000000260';
    const sha = 'a'.repeat(64);
    fs.mkdirSync(config.paths.privateAssetsDir, { recursive: true });
    fs.writeFileSync(path.join(config.paths.privateAssetsDir, `${sha}.png`), 'priv-img');
    vault.upsertPage(makeSeedPage({ id: pid, title: 'TxLock', secretLock: 'page' }));
    seedAssetFixture(vault, {
      id: 'a-tx',
      pageId: pid,
      sourceUrl: 'https://example.test/p.png',
      originalName: 'p.png',
      mime: 'image/png',
      sha256: sha,
      ext: '.png',
      sizeBytes: 8,
      fileName: `${sha}.png`,
      status: 'saved',
      storageZone: 'private',
      isSecret: false,
      lastError: null,
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    const server = await startUiServer({ config, host: '127.0.0.1', port: 0, autoSyncIntervalMs: 0 });
    onTestFinished(() => server.close());
    vault.db.exec('DROP TABLE agent_search_fts');
    const res = await fetch(`${server.url}/api/pages/${pid}/secret-lock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lock: 'none' }),
    });
    expect(res.status).toBe(500);
    expect(vault.getPage(pid)?.secretLock).toBe('page');
    expect(fs.existsSync(path.join(config.paths.privateAssetsDir, `${sha}.png`))).toBe(true);
    expect(fs.existsSync(path.join(config.paths.publicAssetsDir, `${sha}.png`))).toBe(false);
  });

  it('guards profile URLs, returns diff markdown, rejects bad preconditions and 0.0.0.0', async () => {
    makeTempHome('nv-http-r6-prof-');
    const { config, vault } = openTestVault();
    const pid = '00000000-0000-4000-8000-000000000261';
    vault.upsertPage(
      makeSeedPage({
        id: pid,
        title: 'P',
        icon: 'https://cdn.example.test/i.png',
        cover: 'https://cdn.example.test/c.png',
        baseMarkdown: 'b',
        localMarkdown: 'l',
        remoteMarkdown: 'r',
      }),
    );
    await expect(startUiServer({ config, host: '0.0.0.0', port: 0, autoSyncIntervalMs: 0 })).rejects.toThrow(
      /localhost/i,
    );
    const server = await startUiServer({ config, host: '127.0.0.1', port: 0, autoSyncIntervalMs: 0 });
    onTestFinished(() => server.close());
    expect((await fetch(`${server.url}/api/pages/${pid}`, { headers: { 'X-Vault-Profile': 'other' } })).status).toBe(
      409,
    );
    expect((await fetch(`${server.url}/api/pages/${pid}/icon?profile=other`)).status).toBe(409);
    expect((await fetch(`${server.url}/api/assets/a1?profile=other`)).status).toBe(409);
    const detail = z
      .object({
        page: z.object({ iconUrl: z.string(), coverUrl: z.string() }),
        breadcrumbs: z.array(z.object({ iconUrl: z.string() })),
      })
      .parse(await (await fetch(`${server.url}/api/pages/${pid}`)).json());
    expect(detail.page.iconUrl).toContain('?profile=default');
    expect(detail.page.coverUrl).toContain('?profile=default');
    expect(detail.breadcrumbs[0]?.iconUrl).toContain('?profile=default');
    const diff = z
      .object({ baseMarkdown: z.string(), localMarkdown: z.string(), remoteMarkdown: z.string() })
      .parse(await (await fetch(`${server.url}/api/pages/${pid}/diff`)).json());
    expect(diff).toEqual({ baseMarkdown: 'b', localMarkdown: 'l', remoteMarkdown: 'r' });
    const badPut = await fetch(`${server.url}/api/pages/${pid}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ localMarkdown: 'x', expectedRevisionStamp: 123, expectedProfile: 456 }),
    });
    expect(badPut.status).toBe(400);
  });

  it('returns in-memory lite sync status without SQLite diagnostics when lite=1', async () => {
    makeTempHome('nv-http-sync-lite-');
    const { config } = openTestVault();
    const server = await startUiServer({ config, host: '127.0.0.1', port: 0, autoSyncIntervalMs: 0 });
    onTestFinished(() => server.close());
    const liteBody = z
      .record(z.string(), z.unknown())
      .parse(await (await fetch(`${server.url}/api/sync/status?lite=1`)).json());
    expect(Object.keys(liteBody).sort()).toEqual(['backgroundSyncs', 'progress']);
    const fullBody = z
      .record(z.string(), z.unknown())
      .parse(await (await fetch(`${server.url}/api/sync/status`)).json());
    expect(Object.keys(fullBody)).toContain('pageCounts');
    expect(Object.keys(fullBody)).toContain('recentRuns');
  });

  it('persists client errors to ui-errors.jsonl and validates payload and origin', async () => {
    const tmpHome = makeTempHome('nv-http-error-log-');
    const { config } = openTestVault();
    const server = await startUiServer({ config, host: '127.0.0.1', port: 0, autoSyncIntervalMs: 0 });
    onTestFinished(() => server.close());
    const badRes = await fetch(`${server.url}/api/client-errors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source: 'unknown', message: '' }),
    });
    expect(badRes.status).toBe(400);
    const crossOriginRes = await fetch(`${server.url}/api/client-errors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example.test' },
      body: JSON.stringify({ source: 'client-error', message: 'blocked' }),
    });
    expect(crossOriginRes.status).toBe(403);
    const okRes = await fetch(`${server.url}/api/client-errors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source: 'react-boundary', message: 'removeChild boom', route: '/page/test' }),
    });
    expect(okRes.status).toBe(200);
    const logs = z
      .object({
        logFile: z.string(),
        entries: z.array(z.object({ source: z.string(), message: z.string(), route: z.string().optional() })),
      })
      .parse(await (await fetch(`${server.url}/api/logs/errors?limit=10`)).json());
    expect(logs.logFile.startsWith(tmpHome)).toBe(true);
    expect(fs.existsSync(logs.logFile)).toBe(true);
    expect(logs.entries[0]).toMatchObject({
      source: 'react-boundary',
      message: 'removeChild boom',
      route: '/page/test',
    });
  });

  it('hides person via API, redacts AgentReadView/DB/FTS, and moves text asset to private', async () => {
    const { config, pid, uid, dbId, fileName } = seedHiddenUserFixture();
    const server = await startUiServer({ config, host: '127.0.0.1', port: 0, autoSyncIntervalMs: 0 });
    onTestFinished(() => server.close());
    const dbPayload = z
      .object({ users: z.array(z.object({ id: z.string(), isSecret: z.boolean() })) })
      .parse(await (await fetch(`${server.url}/api/databases/${dbId}`)).json());
    expect(dbPayload.users[0]?.id).toBe(uid);
    const hideRes = await fetch(`${server.url}/api/users/${uid}/secret`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ isSecret: true }),
    });
    expect(hideRes.status).toBe(200);
    const view = AgentReadView.open(config);
    onTestFinished(() => view.close());
    expect(view.getPage(pid)?.redactedMarkdown).toBe('Call PERSON_01 soon.');
    expect(view.getDatabase(dbId)?.rows[0]?.properties.owners).toBe('Alice Smith, PERSON_01');
    expect(view.search('Bob Jones')).toEqual([]);
    expect(view.getAsset('note-txt')?.isSecret).toBe(true);
    expect(fs.existsSync(path.join(config.paths.publicAssetsDir, fileName))).toBe(false);
    expect(fs.existsSync(path.join(config.paths.privateAssetsDir, fileName))).toBe(true);
  });

  it('serves Privacy Hub people, AI view, local overrides, and history revert', async () => {
    const { config, pid, uid } = seedHiddenUserFixture();
    const server = await startUiServer({ config, host: '127.0.0.1', port: 0, autoSyncIntervalMs: 0 });
    onTestFinished(() => server.close());
    await fetch(`${server.url}/api/users/${uid}/secret`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ isSecret: true }),
    });
    const people = z
      .object({ users: z.array(z.object({ id: z.string(), pseudonym: z.string().nullable() })), total: z.number() })
      .parse(await (await fetch(`${server.url}/api/privacy/people?filter=hidden&page=1&pageSize=25`)).json());
    expect(people.users[0]?.pseudonym).toBe('PERSON_01');
    const aiPage = z
      .object({ aiView: z.boolean(), html: z.string() })
      .parse(await (await fetch(`${server.url}/api/pages/${pid}?view=ai`)).json());
    expect(aiPage.aiView).toBe(true);
    expect(aiPage.html).toContain('PERSON_01');
    await fetch(`${server.url}/api/pages/${pid}/user-override`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: uid, mode: 'show' }),
    });
    const openAiPage = z
      .object({ html: z.string() })
      .parse(await (await fetch(`${server.url}/api/pages/${pid}?view=ai`)).json());
    expect(openAiPage.html).toContain('Bob Jones');
    const history = z
      .object({ entries: z.array(z.object({ id: z.string(), action: z.string() })) })
      .parse(await (await fetch(`${server.url}/api/privacy/history`)).json());
    expect(history.entries[0]?.action).toBe('page_user_override');
    const rev = await fetch(`${server.url}/api/privacy/history/${history.entries[0]?.id}/revert`, { method: 'POST' });
    expect(rev.status).toBe(200);
  });

  it('persists import privacy defaults and exposes rowPersonIds on database route', async () => {
    const { config, dbId } = seedHiddenUserFixture();
    const server = await startUiServer({ config, host: '127.0.0.1', port: 0, autoSyncIntervalMs: 0 });
    onTestFinished(() => server.close());
    const savedDefs = z.object({ hideNewPeople: z.boolean(), hideExtraContacts: z.boolean() }).parse(
      await (
        await fetch(`${server.url}/api/privacy/import-defaults`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            hideSecretsValueOnly: true,
            hideNewPeople: true,
            hideSecretTextAssets: true,
            hideExtraContacts: true,
          }),
        })
      ).json(),
    );
    expect(savedDefs.hideNewPeople).toBe(true);
    expect(savedDefs.hideExtraContacts).toBe(true);
    const dbRes = z
      .object({ rowPersonIds: z.record(z.string(), z.record(z.string(), z.array(z.string()))).optional() })
      .parse(await (await fetch(`${server.url}/api/databases/${dbId}`)).json());
    expect(dbRes.rowPersonIds).toEqual({});
  });

  it('serves lightweight /api/health and handles state/tree with hidden namesakes', async () => {
    const { config, uid } = seedHiddenUserFixture();
    const { VaultStore } = await import('../../src/storage/vaultStore.js');
    const vault = new VaultStore(config.paths.vaultDbFile);
    const uid2 = '00000000-0000-4000-8000-000000000899';
    const pid2 = '00000000-0000-4000-8000-000000000898';
    vault.upsertUsers([
      {
        id: uid2,
        name: 'Bob Jones',
        email: 'bob2@example.test',
        avatarUrl: null,
        updatedAt: '2026-12-26T00:00:00.000Z',
      },
    ]);
    vault.upsertPage(makeSeedPage({ id: pid2, title: 'Notes 2', localMarkdown: 'Ask Bob Jones today.' }));
    vault.addExclusion(pid2, 'user');
    vault.close();
    const server = await startUiServer({ config, host: '127.0.0.1', port: 0, autoSyncIntervalMs: 0 });
    onTestFinished(() => server.close());
    const health = z
      .object({ ok: z.boolean(), profile: z.string(), serverStartedMs: z.number() })
      .parse(await (await fetch(`${server.url}/api/health`)).json());
    expect(health.ok).toBe(true);
    expect(health.profile).toBe(config.profileName);
    const beforeState = z
      .object({ counts: z.object({ findings: z.number() }) })
      .parse(await (await fetch(`${server.url}/api/state`)).json());
    expect(beforeState.counts.findings).toBe(0);
    await fetch(`${server.url}/api/users/${uid}/secret`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ isSecret: true }),
    });
    const afterState = z
      .object({ counts: z.object({ findings: z.number() }) })
      .parse(await (await fetch(`${server.url}/api/state`)).json());
    expect(afterState.counts.findings).toBe(1);
    const tree = z
      .object({ pages: z.array(z.object({ id: z.string(), isExcluded: z.boolean().optional() })) })
      .parse(await (await fetch(`${server.url}/api/tree`)).json());
    expect(tree.pages.find((p) => p.id === pid2)?.isExcluded).toBe(true);
  });

  it('redacts embedded databases when requested with ?view=ai', async () => {
    const { config, uid, dbId } = seedHiddenUserFixture();
    const server = await startUiServer({ config, host: '127.0.0.1', port: 0, autoSyncIntervalMs: 0 });
    onTestFinished(() => server.close());
    await fetch(`${server.url}/api/users/${uid}/secret`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ isSecret: true }),
    });
    const raw = await (await fetch(`${server.url}/api/databases/${dbId}?view=ai`)).text();
    expect(raw).toContain('PERSON_01');
    expect(raw).not.toContain('Bob Jones');
    const parsed = z
      .object({
        users: z.array(z.unknown()),
        rowPersonIds: z.record(z.string(), z.unknown()),
        rows: z.array(z.object({ properties: z.record(z.string(), z.string()) })),
      })
      .parse(JSON.parse(raw));
    expect(parsed.users).toEqual([]);
    expect(parsed.rowPersonIds).toEqual({});
    expect(parsed.rows[0]?.properties.owners).toBe('Alice Smith, PERSON_01');
  });

  it('excludes database-row descendants from /api/tree while keeping search and scope root flags', async () => {
    makeTempHome('nv-http-tree-clean-');
    const { config, vault } = openTestVault();
    const scopeId = '00000000-0000-4000-8000-00000000e101';
    const rowId = '00000000-0000-4000-8000-00000000e102';
    const childId = '00000000-0000-4000-8000-00000000e103';
    const grandChildId = '00000000-0000-4000-8000-00000000e104';
    vault.upsertScope({
      id: 's1',
      serverName: 'main',
      rootPageId: scopeId,
      label: 'Primary',
      dbDepth: 'all',
      dbDays: 30,
      createdAt: '2026-12-26T00:00:00.000Z',
    });
    vault.upsertPage(makeSeedPage({ id: scopeId, title: 'Root Scope', parentId: 'missing-parent' }));
    vault.upsertPage(makeSeedPage({ id: rowId, title: 'DB Card', isDatabaseRow: true, databaseId: 'db-x' }));
    vault.upsertPage(makeSeedPage({ id: childId, title: 'Nested Checklist', parentId: rowId }));
    vault.upsertPage(makeSeedPage({ id: grandChildId, title: 'Deep Note', parentId: childId }));
    const server = await startUiServer({ config, host: '127.0.0.1', port: 0, autoSyncIntervalMs: 0 });
    onTestFinished(() => server.close());
    const tree = z
      .object({ pages: z.array(z.object({ id: z.string(), isScopeRoot: z.boolean().optional() })) })
      .parse(await (await fetch(`${server.url}/api/tree`)).json());
    expect(tree.pages.map((p) => p.id)).toEqual([scopeId]);
    expect(tree.pages[0]?.isScopeRoot).toBe(true);
    const search = z
      .object({ results: z.array(z.object({ id: z.string() })) })
      .parse(await (await fetch(`${server.url}/api/search?q=Nested`)).json());
    expect(search.results.map((r) => r.id)).toEqual([childId]);
  });

  it('exposes full-width layout and redacts secret columns inside database views on ?view=ai', async () => {
    makeTempHome('nv-http-db-views-');
    const { config, vault } = openTestVault();
    const pageId = '00000000-0000-4000-8000-00000000e201';
    const dbId = '00000000-0000-4000-8000-00000000e202';
    vault.upsertPage(makeSeedPage({ id: pageId, title: 'Board Page', localMarkdown: `:::database ${dbId}` }));
    vault.refreshDatabaseSnapshot({
      id: dbId,
      pageId,
      title: 'Roadmap',
      schema: {
        title: { name: 'Task', type: 'title' },
        secretCol: { name: 'Token', type: 'text' },
        status: { name: 'Status', type: 'status' },
      },
      syncedAt: '2026-12-26T00:00:00.000Z',
    });
    vault.setDatabaseSecretColumns(dbId, ['secretCol']);
    const filter = {
      and: [
        { property: 'secretCol', operator: 'string_contains', value: 'TOPSECRET' },
        { property: 'status', operator: 'status_is', value: 'Open' },
      ],
    };
    const props = [
      { property: 'title', visible: true, width: 240 },
      { property: 'secretCol', visible: true },
    ];
    const sorts = [{ property: 'secretCol', direction: 'ascending' as const }];
    const baseView = { id: 'v-1', name: 'Primary', type: 'table', position: 0, wrapCells: false };
    vault.replaceDatabaseViews(dbId, [
      { ...baseView, properties: props, sorts, filter, groupBy: { property: 'secretCol' } },
    ]);
    const server = await startUiServer({ config, host: '127.0.0.1', port: 0, autoSyncIntervalMs: 0 });
    onTestFinished(() => server.close());
    const detail = z
      .object({ page: z.object({ pageType: z.string(), isFullWidth: z.boolean() }) })
      .parse(await (await fetch(`${server.url}/api/pages/${pageId}`)).json());
    expect(detail.page.pageType).toBe('collection_view_page');
    expect(detail.page.isFullWidth).toBe(true);
    const aiPayload = z
      .object({ database: z.object({ views: z.array(z.unknown()) }) })
      .parse(await (await fetch(`${server.url}/api/databases/${dbId}?view=ai`)).json());
    const viewsJson = JSON.stringify(aiPayload.database.views);
    expect(viewsJson).not.toContain('TOPSECRET');
    expect(viewsJson).not.toContain('"secretCol"');
    expect(viewsJson).toContain('"status"');
  });

  it('returns rowCommentCounts and redacts locked/hidden-block counts in AI view', async () => {
    makeTempHome('nv-http-row-comments-');
    const { config, vault } = openTestVault();
    seedRowCommentDb(vault);
    const server = await startUiServer({ config, host: '127.0.0.1', port: 0, autoSyncIntervalMs: 0 });
    onTestFinished(() => server.close());
    const countSchema = z.object({
      rowCommentCounts: z.record(z.string(), z.object({ open: z.number(), total: z.number() })),
    });
    const human = countSchema.parse(await (await fetch(`${server.url}/api/databases/db-rc`)).json());
    expect(human.rowCommentCounts).toEqual({ 'r-pub': { open: 2, total: 2 }, 'r-lock': { open: 1, total: 1 } });
    const ai = countSchema.parse(await (await fetch(`${server.url}/api/databases/db-rc?view=ai`)).json());
    expect(ai.rowCommentCounts).toEqual({ 'r-pub': { open: 1, total: 1 } });
  });

  it('renames active default profile via API while background company sync continues uninterrupted', async () => {
    makeTempHome('nv-http-prof-rename-');
    const { config, rootId, otherId } = seedClosedBgSyncFixture();
    const { driver, started } = makeBlockingDriver(rootId);
    const server = await startUiServer({
      config,
      host: '127.0.0.1',
      port: 0,
      autoSyncIntervalMs: 0,
      driverOverride: driver,
    });
    onTestFinished(() => server.close());
    expect((await fetch(`${server.url}/api/sync?async=1`, { method: 'POST' })).status).toBe(202);
    await started;
    await postApiJson(server.url, '/api/profiles/switch', { name: 'work' });
    expect(
      (await postApiJson(server.url, '/api/profiles/rename', { oldName: 'default', newName: 'company-a' })).status,
    ).toBe(409);
    expect(
      (await postApiJson(server.url, '/api/profiles/description', { name: 'default', description: 'Syncing' })).status,
    ).toBe(200);
    expect(
      (
        await postApiJson(server.url, '/api/profiles/rename', {
          oldName: 'work',
          newName: 'company-b',
          description: 'Company B',
        })
      ).status,
    ).toBe(200);
    const st = SyncStatusSchema.parse(await (await fetch(`${server.url}/api/sync/status`)).json());
    expect(st.backgroundSyncs.map((s) => s.profile)).toEqual(['default']);
    await postApiJson(server.url, '/api/sync/cancel', { profile: 'default' });
    expect(
      (await postApiJson(server.url, '/api/profiles/rename', { oldName: 'default', newName: 'company-a' })).status,
    ).toBe(200);
    await postApiJson(server.url, '/api/profiles/switch', { name: 'company-a' });
    const pageRes = await fetch(`${server.url}/api/pages/${otherId}`, { headers: { 'X-Vault-Profile': 'company-a' } });
    expect(pageRes.status).toBe(200);
  });

  it('switches profiles case-insensitively on Linux and parses ?v= Notion DB URLs in /api/scopes', async () => {
    makeTempHome('nv-http-linux-switch-');
    const { config } = openTestVault('default');
    const platSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    onTestFinished(() => platSpy.mockRestore());
    const server = await startUiServer({ config, host: '127.0.0.1', port: 0, autoSyncIntervalMs: 0 });
    onTestFinished(() => server.close());
    const sw = await postApiJson(server.url, '/api/profiles/switch', { name: 'Default' });
    expect(sw.status).toBe(200);
    expect(z.object({ profile: z.string() }).parse(await sw.json()).profile).toBe('default');
    const dbPageId = '11111111111141118111111111111111';
    const viewId = '22222222222242228222222222222222';
    const scopeRes = await postApiJson(server.url, '/api/scopes', {
      url: `https://www.notion.so/acme/Roadmap-${dbPageId}?v=${viewId}`,
    });
    expect(scopeRes.status).toBe(201);
    const created = z.object({ scope: z.object({ rootPageId: z.string() }) }).parse(await scopeRes.json());
    expect(created.scope.rootPageId).toBe('11111111-1111-4111-8111-111111111111');
  });

  it('preserves rowProperties and keeps card out of /api/tree after on-demand POST /api/pages/:id/sync', async () => {
    makeTempHome('nv-http-ondemand-card-');
    const { config, vault } = openTestVault('default');
    const hostId = '00000000-0000-4000-8000-00000000c101';
    const dbId = '00000000-0000-4000-8000-00000000c102';
    const cardId = '00000000-0000-4000-8000-00000000c103';
    const ts = '2026-12-26T00:00:00.000Z';
    vault.upsertPage(makeSeedPage({ id: hostId, title: 'Board Host', localMarkdown: `:::database ${dbId}` }));
    vault.refreshDatabaseSnapshot({
      id: dbId,
      pageId: hostId,
      title: 'Tasks',
      schema: { title: { name: 'Task', type: 'title' }, status: { name: 'Status', type: 'status' } },
      syncedAt: ts,
      rows: [
        {
          id: cardId,
          databaseId: dbId,
          pageId: cardId,
          title: 'Ship v1',
          properties: { status: 'In Progress' },
          remoteEditedAt: ts,
          syncedAt: ts,
        },
      ],
    });
    const driver = makeBlockingDriver('unused-root').driver;
    const server = await startUiServer({
      config,
      host: '127.0.0.1',
      port: 0,
      autoSyncIntervalMs: 0,
      driverOverride: driver,
    });
    onTestFinished(() => server.close());
    expect((await fetch(`${server.url}/api/pages/${cardId}/sync`, { method: 'POST' })).status).toBe(200);
    const detail = z
      .object({
        rowProperties: z.object({ databaseId: z.string(), properties: z.record(z.string(), z.string()) }).nullable(),
      })
      .parse(await (await fetch(`${server.url}/api/pages/${cardId}`)).json());
    expect(detail.rowProperties?.databaseId).toBe(dbId);
    expect(detail.rowProperties?.properties.status).toBe('In Progress');
    const tree = z
      .object({ pages: z.array(z.object({ id: z.string() })) })
      .parse(await (await fetch(`${server.url}/api/tree`)).json());
    expect(tree.pages.map((p) => p.id)).toEqual([hostId]);
  });

  it('masks authors, locked breadcrumbs, locked backlinks, and secret orphan assets on ?view=ai', async () => {
    const { config, childId } = seedAiMetadataPrivacyFixture();
    const server = await startUiServer({ config, host: '127.0.0.1', port: 0, autoSyncIntervalMs: 0 });
    onTestFinished(() => server.close());
    const aiDetail = z
      .object({
        page: z.object({ createdBy: z.string().nullable(), lastEditedBy: z.string().nullable() }),
        breadcrumbs: z.array(z.object({ id: z.string(), title: z.string() })),
        backlinks: z.array(z.object({ id: z.string() })),
        orphanAssets: z.array(z.object({ originalName: z.string() })),
      })
      .parse(await (await fetch(`${server.url}/api/pages/${childId}?view=ai`)).json());
    expect(aiDetail.page.createdBy).toBe('PERSON_01');
    expect(aiDetail.page.lastEditedBy).toBe('PERSON_01');
    expect(aiDetail.breadcrumbs[0]?.title).toBe('[SECRET PAGE]');
    expect(aiDetail.backlinks).toEqual([]);
    expect(aiDetail.orphanAssets[0]?.originalName).toBe('[REDACTED FILE]');
  });

  it('resolves Notion URLs offline across pages, virtual cards, DB hosts, and profiles', async () => {
    const { config, hostId, cardPageId, dbId, otherPageId } = seedOfflineUrlSearchFixture();
    const server = await startUiServer({ config, host: '127.0.0.1', port: 0, autoSyncIntervalMs: 0 });
    onTestFinished(() => server.close());
    const HitListSchema = z.object({
      results: z.array(
        z.object({
          id: z.string(),
          title: z.string(),
          profile: z.string().optional(),
          matchedByUrl: z.boolean().optional(),
          viewId: z.string().optional(),
          blockId: z.string().optional(),
        }),
      ),
    });
    const dbUrl = `https://www.notion.so/acme/${dbId.replaceAll('-', '')}?v=00000000000040008000000000007777`;
    const dbRes = HitListSchema.parse(
      await (await fetch(`${server.url}/api/search?q=${encodeURIComponent(dbUrl)}`)).json(),
    );
    expect(dbRes.results[0]).toMatchObject({
      id: hostId,
      profile: 'acme-corp',
      matchedByUrl: true,
      viewId: '00000000-0000-4000-8000-000000007777',
    });
    const peekUrl = `https://www.notion.so/acme/${hostId.replaceAll('-', '')}?p=${cardPageId.replaceAll('-', '')}`;
    const cardRes = HitListSchema.parse(
      await (await fetch(`${server.url}/api/search?q=${encodeURIComponent(peekUrl)}`)).json(),
    );
    expect(cardRes.results[0]).toMatchObject({ id: cardPageId, title: 'Virtual Card', matchedByUrl: true });
    const crossUrl = `https://www.notion.so/globex/Doc-${otherPageId.replaceAll('-', '')}#00000000000040008000000000008888`;
    const crossRes = HitListSchema.parse(
      await (await fetch(`${server.url}/api/search?q=${encodeURIComponent(crossUrl)}`)).json(),
    );
    expect(crossRes.results[0]).toMatchObject({
      id: otherPageId,
      title: 'Globex Offline Doc',
      profile: 'globex-labs',
      matchedByUrl: true,
      blockId: '00000000-0000-4000-8000-000000008888',
    });
  });

  it('streams standalone HTML via GET /api/pages/:id/export-html and enforces 403 on locked clean pages', async () => {
    const { config, pid, uid } = seedHiddenUserFixture();
    const lockedId = '00000000-0000-4000-8000-000000000899';
    const v = new VaultStore(config.paths.vaultDbFile);
    v.setUserSecret(uid, true);
    v.addSecretPhrase(pid, 'soon');
    v.upsertPage(makeSeedPage({ id: lockedId, title: 'Locked Doc', secretLock: 'page', localMarkdown: 'SECRET_X' }));
    v.close();
    const server = await startUiServer({ config, host: '127.0.0.1', port: 0, autoSyncIntervalMs: 0 });
    onTestFinished(() => server.close());

    const cleanRes = await fetch(`${server.url}/api/pages/${pid}/export-html?mode=clean`);
    expect(cleanRes.status).toBe(200);
    expect(cleanRes.headers.get('content-disposition')).toContain('attachment; filename="team-notes-00000801.html"');
    const cleanHtml = await cleanRes.text();
    expect(cleanHtml).toContain('Call Member 1 ••••••••.');
    expect(cleanHtml).not.toContain('Bob Jones');
    expect(cleanHtml).not.toContain('PERSON_01');
    expect(cleanHtml).not.toContain('[REDACTED:');

    const origRes = await fetch(`${server.url}/api/pages/${pid}/export-html?mode=original`);
    expect(origRes.status).toBe(200);
    expect(await origRes.text()).toContain('Call @Bob Jones soon.');

    const lockedCleanRes = await fetch(`${server.url}/api/pages/${lockedId}/export-html?mode=clean`);
    expect(lockedCleanRes.status).toBe(403);
    const badModeRes = await fetch(`${server.url}/api/pages/${pid}/export-html?mode=invalid`);
    expect(badModeRes.status).toBe(400);
  });

  it('exports multi-page offline HTML subtree folders via POST /api/pages/:id/export-html', async () => {
    const home = makeTempHome('nv-http-html-folder-');
    initProfileFiles('default');
    const config = loadConfig({ profile: 'default' });
    const vault = new VaultStore(config.paths.vaultDbFile);
    const rootId = '00000000-0000-4000-8000-000000007101';
    const subId = '00000000-0000-4000-8000-000000007102';
    const lockSubId = '00000000-0000-4000-8000-000000007103';
    vault.upsertPage(
      makeSeedPage({
        id: rootId,
        title: 'Handbook Root',
        localMarkdown:
          `# Handbook Root\n\nSee [Chapter One](notion-page:${subId}) ` + `and [Secret](notion-page:${lockSubId}).`,
      }),
    );
    vault.upsertPage(
      makeSeedPage({
        id: subId,
        parentId: rootId,
        title: 'Chapter One',
        localMarkdown: `# Chapter One\n\nReturn to [Root](notion-page:${rootId}).`,
      }),
    );
    vault.upsertPage(makeSeedPage({ id: lockSubId, parentId: rootId, title: 'Secret Chapter', secretLock: 'page' }));
    vault.replacePageChildren(rootId, [subId, lockSubId]);
    vault.close();

    const server = await startUiServer({ config, host: '127.0.0.1', port: 0, autoSyncIntervalMs: 0 });
    onTestFinished(() => server.close());
    const outDir = path.join(home, 'exported-handbook');
    const res = await postApiJson(server.url, `/api/pages/${rootId}/export-html`, {
      mode: 'clean',
      includeSubpages: true,
      outDir,
    });
    expect(res.status).toBe(200);
    const payload = z
      .object({ ok: z.boolean(), outPath: z.string(), pageCount: z.number(), mode: z.string() })
      .parse(await res.json());
    expect(payload).toMatchObject({ ok: true, outPath: outDir, pageCount: 2, mode: 'clean' });
    const indexHtml = fs.readFileSync(path.join(outDir, 'index.html'), 'utf8');
    expect(indexHtml).toContain('href="./pages/chapter-one-00007102.html"');
    expect(indexHtml).toContain('<span class="nv-page-link-plain">••••••••</span>');
    expect(indexHtml).not.toContain('Secret Chapter');
    const subHtml = fs.readFileSync(path.join(outDir, 'pages', 'chapter-one-00007102.html'), 'utf8');
    expect(subHtml).toContain('href="../index.html"');
  });

  it('sanitizes classified phrases in default clean POST /api/pages/:id/export-html directory slug', async () => {
    const home = makeTempHome('nv-http-html-slug-');
    const homeSpy = vi.spyOn(os, 'homedir').mockReturnValue(home);
    onTestFinished(() => homeSpy.mockRestore());
    initProfileFiles('default');
    const config = loadConfig({ profile: 'default' });
    const vault = new VaultStore(config.paths.vaultDbFile);
    const rootId = '00000000-0000-4000-8000-000000007109';
    vault.upsertPage(makeSeedPage({ id: rootId, title: 'Handbook Root', localMarkdown: '# Handbook Root\n\nBody.' }));
    vault.addSecretPhrase(rootId, 'Handbook');
    vault.close();
    const server = await startUiServer({ config, host: '127.0.0.1', port: 0, autoSyncIntervalMs: 0 });
    onTestFinished(() => server.close());
    const defRes = await postApiJson(server.url, `/api/pages/${rootId}/export-html`, {
      mode: 'clean',
      includeSubpages: true,
    });
    expect(defRes.status).toBe(200);
    const defPayload = z.object({ outPath: z.string() }).parse(await defRes.json());
    expect(defPayload.outPath.toLowerCase()).not.toContain('handbook');
    expect(path.basename(defPayload.outPath)).toMatch(/^root-\d{8}-\d{6}$/);
  });
});

const seedClosedBgSyncFixture = () => {
  initProfileFiles('default');
  initProfileFiles('work');
  const config = loadConfig({ profile: 'default' });
  const vault = new VaultStore(config.paths.vaultDbFile);
  const rootId = '00000000-0000-4000-8000-00000000d101';
  const otherId = '00000000-0000-4000-8000-00000000d102';
  vault.upsertScope({
    id: 's1',
    serverName: 'main',
    rootPageId: rootId,
    label: 'Root',
    dbDepth: 'all',
    dbDays: 30,
    createdAt: '2026-12-22T00:00:00.000Z',
  });
  vault.upsertPage(makeSeedPage({ id: rootId, title: 'Root' }));
  vault.upsertPage(makeSeedPage({ id: otherId, title: 'Other' }));
  vault.close();
  return { config, rootId, otherId };
};

const seedAiMetadataPrivacyFixture = () => {
  makeTempHome('nv-http-ai-meta-');
  initProfileFiles('default');
  const config = loadConfig({ profile: 'default' });
  const vault = new VaultStore(config.paths.vaultDbFile);
  const parentId = '00000000-0000-4000-8000-00000000a901';
  const childId = '00000000-0000-4000-8000-00000000a902';
  const backlinkId = '00000000-0000-4000-8000-00000000a903';
  const uid = '00000000-0000-4000-8000-00000000a904';
  vault.upsertUsers([
    { id: uid, name: 'Bob Secret', email: 'bob@example.test', avatarUrl: null, updatedAt: '2026-12-26T00:00:00.000Z' },
  ]);
  vault.setUserSecret(uid, true);
  vault.upsertPage(makeSeedPage({ id: parentId, title: 'Confidential Parent', secretLock: 'page' }));
  vault.upsertPage(
    makeSeedPage({ id: childId, parentId, title: 'Public Spec', createdBy: 'Bob Secret', lastEditedBy: 'Bob Secret' }),
  );
  vault.replacePageChildren(parentId, [childId]);
  vault.upsertPage(
    makeSeedPage({
      id: backlinkId,
      title: 'Secret Backlink',
      secretLock: 'page',
      localMarkdown: `[Spec](notion-page:${childId})`,
    }),
  );
  vault.replacePageLinks(backlinkId, [childId]);
  seedAssetFixture(vault, {
    id: 'sec-orphan',
    pageId: childId,
    sourceUrl: 'https://example.test/payroll.csv',
    originalName: 'payroll-2026.csv',
    mime: 'text/csv',
    ext: '.csv',
    sha256: null,
    sizeBytes: 100,
    isSecret: true,
    status: 'pending',
    storageZone: null,
    fileName: null,
    lastError: null,
    updatedAt: '2026-12-26T00:00:00.000Z',
  });
  vault.close();
  return { config, childId };
};

const seedRowCommentDb = (vault: ReturnType<typeof openTestVault>['vault']): void => {
  const ts = '2026-12-26T00:00:00.000Z';
  const makeDisc = (pageId: string, discId: string, commId: string, blockId: string) => ({
    id: discId,
    pageId,
    blockId,
    context: null,
    resolved: false,
    position: 0,
    comments: [
      {
        id: commId,
        discussionId: discId,
        pageId,
        authorId: null,
        authorName: 'Alice',
        markdown: 'Note',
        createdAt: ts,
        editedAt: ts,
        position: 0,
      },
    ],
  });
  vault.upsertPage(makeSeedPage({ id: 'host-rc', title: 'Host' }));
  vault.upsertPage(makeSeedPage({ id: 'row-pub', title: 'Public', isDatabaseRow: true, databaseId: 'db-rc' }));
  vault.upsertPage(
    makeSeedPage({ id: 'row-lock', title: 'Locked', isDatabaseRow: true, databaseId: 'db-rc', secretLock: 'page' }),
  );
  vault.replacePageDiscussions('row-pub', [
    makeDisc('row-pub', 'd-vis', 'c-vis', 'b-vis'),
    { ...makeDisc('row-pub', 'd-hid', 'c-hid', 'b-hid'), position: 1 },
  ]);
  vault.setBlockHidden('row-pub', 'b-hid', true);
  vault.replacePageDiscussions('row-lock', [makeDisc('row-lock', 'd-lock', 'c-lock', 'row-lock')]);
  vault.refreshDatabaseSnapshot({
    id: 'db-rc',
    pageId: 'host-rc',
    title: 'Cards',
    schema: { title: { name: 'Title', type: 'title' } },
    syncedAt: ts,
    rows: [
      {
        id: 'r-pub',
        databaseId: 'db-rc',
        pageId: 'row-pub',
        title: 'Public',
        properties: {},
        remoteEditedAt: ts,
        syncedAt: ts,
      },
      {
        id: 'r-lock',
        databaseId: 'db-rc',
        pageId: 'row-lock',
        title: 'Locked',
        properties: {},
        remoteEditedAt: ts,
        syncedAt: ts,
      },
    ],
  });
};

const postApiJson = (baseUrl: string, pathname: string, body: unknown) =>
  fetch(`${baseUrl}${pathname}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

const seedOfflineUrlSearchFixture = () => {
  makeTempHome('nv-http-url-search-');
  initProfileFiles('acme-corp');
  initProfileFiles('globex-labs');
  const hostId = '00000000-0000-4000-8000-000000006101';
  const dbId = '00000000-0000-4000-8000-000000006102';
  const cardPageId = '00000000-0000-4000-8000-000000006103';
  const otherPageId = '00000000-0000-4000-8000-000000006201';
  const acmeCfg = loadConfig({ profile: 'acme-corp' });
  const acmeVault = new VaultStore(acmeCfg.paths.vaultDbFile);
  acmeVault.upsertPage(makeSeedPage({ id: hostId, title: 'Acme Delivery Hub' }));
  acmeVault.refreshDatabaseSnapshot({
    id: dbId,
    pageId: hostId,
    title: 'Delivery DB',
    schema: { title: { name: 'Title', type: 'title' } },
    syncedAt: '2026-12-26T00:00:00.000Z',
    rows: [
      {
        id: 'row-v1',
        databaseId: dbId,
        pageId: cardPageId,
        title: 'Virtual Card',
        properties: { title: 'Virtual Card' },
        remoteEditedAt: '2026-12-26T00:00:00.000Z',
        syncedAt: '2026-12-26T00:00:00.000Z',
      },
    ],
  });
  acmeVault.close();
  const globexCfg = loadConfig({ profile: 'globex-labs' });
  const globexVault = new VaultStore(globexCfg.paths.vaultDbFile);
  globexVault.upsertPage(makeSeedPage({ id: otherPageId, title: 'Globex Offline Doc' }));
  globexVault.close();
  return { config: acmeCfg, hostId, dbId, cardPageId, otherPageId };
};
