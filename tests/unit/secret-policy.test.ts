import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { loadConfig } from '../../src/config/loader.js';
import { withAsyncFileLock, withFileLock } from '../../src/config/lock.js';
import { UiConfigSchema } from '../../src/config/schema.js';
import { mapOfficialRow } from '../../src/drivers/official/properties.js';
import { parseArgs, validateCommandFlags } from '../../src/cli/args.js';
import { AgentReadView } from '../../src/secrets/agentReadView.js';
import { detectSecrets } from '../../src/secrets/detector.js';
import {
  collectAssetAffectedPages,
  collectDatabaseAffectedPages,
  collectLockAffectedPages,
  computeEffectivelyLockedPageIds,
  computeEffectivelySecretAssetIds,
  hasContentSecretSibling,
  hasSecretAssetInShaGroupDb,
  isAssetEffectivelySecretDb,
  isDatabaseEffectivelyLocked,
  isPageEffectivelyLocked,
} from '../../src/secrets/policy.js';
import { redactDatabaseForAgentDb, redactDatabaseRowForAgentDb } from '../../src/secrets/redactionDb.js';
import { reconcileBlobTier } from '../../src/secrets/reconcile.js';
import {
  collectPageDatabaseSearchText,
  MAX_EMBEDDED_DB_INDEX_ROWS,
  runSecretDetectionForPageDb,
} from '../../src/secrets/searchIndex.js';
import { setBlockHiddenRecord } from '../../src/storage/vaultBlocks.js';
import { VaultStore } from '../../src/storage/vaultStore.js';
import { SyncCoordinator } from '../../src/ui/syncCoordinator.js';
import { makeSeedPage, makeTempHome, seedAssetFixture, seedDatabaseFixture } from '../helpers/seedFixtures.js';

const openTempEnv = (prefix: string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbFile = path.join(dir, 'vault.sqlite');
  const paths = { publicAssetsDir: path.join(dir, 'public'), privateAssetsDir: path.join(dir, 'private') };
  const vault = new VaultStore(dbFile);
  onTestFinished(() => {
    vault.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, dbFile, paths, vault };
};

const makeAsset = (overrides: Parameters<typeof seedAssetFixture>[1]) => overrides;

describe('src/secrets/policy unified secrecy rules', () => {
  it('propagates branch locks and locks shared databases fail-closed when any host is locked', () => {
    const { vault } = openTempEnv('nv-policy-');
    vault.upsertPage(makeSeedPage({ id: 'root-locked', title: 'Locked', secretLock: 'branch' }));
    vault.upsertPage(makeSeedPage({ id: 'child-page', title: 'Child', parentId: 'root-locked' }));
    vault.upsertPage(makeSeedPage({ id: 'public-host', title: 'Public Host' }));
    vault.upsertPage(makeSeedPage({ id: 'referrer', title: 'Ref', localMarkdown: '[x](notion-page:child-page)' }));
    seedDatabaseFixture(vault, {
      id: 'shared-db',
      pageId: 'public-host',
      title: 'Shared DB',
      schema: {},
      secretColumns: [],
      syncedAt: null,
    });
    vault.replacePageDatabases('root-locked', ['shared-db']);
    vault.replacePageDatabases('public-host', ['shared-db']);
    vault.replacePageLinks('referrer', ['child-page']);
    expect(isPageEffectivelyLocked(vault.db, 'child-page')).toBe(true);
    expect(isDatabaseEffectivelyLocked(vault.db, 'shared-db')).toBe(true);
    expect(isPageEffectivelyLocked(vault.db, 'public-host')).toBe(false);
    expect(collectLockAffectedPages(vault.db, 'root-locked').affected.has('child-page')).toBe(true);
    expect(collectLockAffectedPages(vault.db, 'root-locked').refs.has('referrer')).toBe(true);
  });

  it('evaluates asset secrecy with overrides, page locks, and distinct sha256 siblings', () => {
    const { vault } = openTempEnv('nv-policy-');
    vault.upsertPage(makeSeedPage({ id: 'p1', title: 'P1' }));
    vault.upsertPage(makeSeedPage({ id: 'p2', title: 'P2', localMarkdown: 'See nvault-asset://a1' }));
    const standalone = makeAsset({
      id: 'a-solo',
      pageId: 'p1',
      sourceUrl: 'https://example.test/solo',
      originalName: 'solo.txt',
      mime: 'text/plain',
      ext: '.txt',
      sha256: 'solo-sha',
      sizeBytes: 10,
      isSecret: false,
      secretOverride: 'show',
      autoSecretReason: 'key',
      status: 'saved',
      storageZone: 'public',
      fileName: 'solo-sha.txt',
      thumbName: null,
      lastError: null,
      updatedAt: '2026-12-20T00:00:00.000Z',
    });
    seedAssetFixture(vault, standalone);
    expect(isAssetEffectivelySecretDb(vault.db, standalone, false)).toBe(false);
    expect(isAssetEffectivelySecretDb(vault.db, standalone, true)).toBe(true);
    const baseAsset = { ...standalone, id: 'a1', sha256: 'shared-sha', secretOverride: null, autoSecretReason: null };
    seedAssetFixture(vault, baseAsset);
    seedAssetFixture(vault, { ...baseAsset, id: 'a2', isSecret: true, secretOverride: 'hide' });
    expect(hasContentSecretSibling(vault.db, 'shared-sha', 'a1')).toBe(true);
    expect(isAssetEffectivelySecretDb(vault.db, baseAsset, false)).toBe(true);
    expect(collectAssetAffectedPages(vault.db, 'a1').has('p2')).toBe(true);
  });

  it('restricts public siblings sharing sha256 with a hidden-block asset', () => {
    const { dbFile, paths, vault } = openTempEnv('nv-reconcile-hid-');
    fs.mkdirSync(paths.publicAssetsDir, { recursive: true });
    fs.writeFileSync(path.join(paths.publicAssetsDir, 'hid-sha.txt'), 'secret');
    vault.upsertPage(makeSeedPage({ id: 'p-hid', title: 'Hidden Block Page' }));
    vault.upsertPage(makeSeedPage({ id: 'p-pub', title: 'Public Page' }));
    setBlockHiddenRecord(vault.db, 'p-hid', 'blk-1', true);
    const base = {
      sourceUrl: 'https://example.test/hid',
      originalName: 'hid.txt',
      mime: 'text/plain',
      ext: '.txt',
      sha256: 'hid-sha',
      sizeBytes: 6,
      isSecret: false,
      status: 'saved' as const,
      storageZone: 'public' as const,
      fileName: 'hid-sha.txt',
      lastError: null,
      updatedAt: '2026-12-20T00:00:00.000Z',
    };
    const pubSibling = { ...base, id: 'a-pub', pageId: 'p-pub', blockId: null };
    seedAssetFixture(vault, { ...base, id: 'a-hid', pageId: 'p-hid', blockId: 'blk-1' });
    seedAssetFixture(vault, pubSibling);
    expect(hasContentSecretSibling(vault.db, 'hid-sha', 'a-pub')).toBe(true);
    expect(isAssetEffectivelySecretDb(vault.db, pubSibling)).toBe(true);
    expect(reconcileBlobTier(vault, paths, 'hid-sha', '.txt')).toBe('private');
    expect(fs.existsSync(path.join(paths.publicAssetsDir, 'hid-sha.txt'))).toBe(false);
    expect(fs.existsSync(path.join(paths.privateAssetsDir, 'hid-sha.txt'))).toBe(true);
    const view = new AgentReadView(dbFile, paths, { uiHost: '127.0.0.1', uiPort: 0 });
    onTestFinished(() => view.close());
    expect(view.getAsset('a-pub')?.isSecret).toBe(true);
    expect(view.getAsset('a-pub')?.publicPath).toBeNull();
  });

  it('restricts public siblings sharing sha256 with a locked-page asset', () => {
    const { paths, vault } = openTempEnv('nv-reconcile-lock-');
    fs.mkdirSync(paths.publicAssetsDir, { recursive: true });
    fs.writeFileSync(path.join(paths.publicAssetsDir, 'lck-sha.txt'), 'secret');
    vault.upsertPage(makeSeedPage({ id: 'p-lck', title: 'Locked Page', secretLock: 'page' }));
    vault.upsertPage(makeSeedPage({ id: 'p-open', title: 'Open Page' }));
    const base = {
      sourceUrl: 'https://example.test/lck',
      originalName: 'lck.txt',
      mime: 'text/plain',
      ext: '.txt',
      sha256: 'lck-sha',
      sizeBytes: 6,
      isSecret: false,
      status: 'saved' as const,
      storageZone: 'public' as const,
      fileName: 'lck-sha.txt',
      lastError: null,
      updatedAt: '2026-12-20T00:00:00.000Z',
    };
    const openSibling = { ...base, id: 'a-open', pageId: 'p-open' };
    seedAssetFixture(vault, { ...base, id: 'a-lck', pageId: 'p-lck' });
    seedAssetFixture(vault, openSibling);
    expect(isAssetEffectivelySecretDb(vault.db, openSibling)).toBe(true);
    expect(reconcileBlobTier(vault, paths, 'lck-sha', '.txt')).toBe('private');
  });

  it('fails closed on corrupt secret_columns_json and unresolved hidden block mappings', () => {
    const { dbFile, paths, vault } = openTempEnv('nv-failclosed-');
    vault.upsertPage(makeSeedPage({ id: 'row-p', title: 'Sensitive Title', databaseId: 'db-bad' }));
    vault.upsertPage(makeSeedPage({ id: 'hid-p', title: 'Hid Page', localMarkdown: 'edited hidden content' }));
    seedDatabaseFixture(vault, {
      id: 'db-bad',
      pageId: 'hid-p',
      title: 'Corrupt DB',
      schema: { title: { name: 'Title', type: 'title' } },
      secretColumns: [],
      syncedAt: null,
    });
    vault.db.prepare('UPDATE databases SET secret_columns_json = ? WHERE id = ?').run('["key",null]', 'db-bad');
    setBlockHiddenRecord(vault.db, 'hid-p', 'missing-blk', true);
    const view = new AgentReadView(dbFile, paths, { uiHost: '127.0.0.1', uiPort: 0 });
    onTestFinished(() => view.close());
    expect(view.listDatabases()).toEqual([]);
    expect(view.getDatabase('db-bad')).toBeUndefined();
    expect(view.getPage('row-p')?.title).toBe('[REDACTED:column]');
    expect(view.getPage('hid-p')?.redactedMarkdown).toBe('[SECRET PAGE]');
    expect(view.getDiff('hid-p', 'local-remote')?.isSecretLocked).toBe(true);
    expect(view.getDiff('hid-p', 'local-remote')?.redacted).toBe(true);
  });

  it('collects affected pages for database column secrecy changes', () => {
    const { vault } = openTempEnv('nv-policy-');
    vault.upsertPage(makeSeedPage({ id: 'row-p', title: 'Row Page', databaseId: 'db-x' }));
    vault.upsertPage(makeSeedPage({ id: 'link-p', title: 'Link Page' }));
    vault.replacePageLinks('link-p', ['row-p']);
    const affected = collectDatabaseAffectedPages(vault.db, 'db-x');
    expect([...affected].sort()).toEqual(['link-p', 'row-p']);
  });

  it('fails closed when a short hidden block becomes empty on local edit', () => {
    const { dbFile, paths, vault } = openTempEnv('nv-short-hid-');
    vault.upsertPage(makeSeedPage({ id: 'p-pin', title: 'Pin', localMarkdown: 'Intro\n\nPIN' }));
    vault.replacePageBlocks('p-pin', [
      { blockId: 's1', blockType: 'text', markdown: 'Intro' },
      { blockId: 's2', blockType: 'text', markdown: 'PIN' },
    ]);
    setBlockHiddenRecord(vault.db, 'p-pin', 's2', true);
    vault.upsertPage(
      makeSeedPage({
        id: 'p-pin',
        title: 'Pin',
        remoteMarkdown: 'Intro\n\nPIN',
        localMarkdown: 'Intro updated\nPIN 482910',
        syncStatus: 'edited',
      }),
    );
    vault.replacePageBlocks('p-pin', [
      { blockId: 's1', blockType: 'text', markdown: 'Intro updated\nPIN 482910' },
      { blockId: 's2', blockType: 'text', markdown: '' },
    ]);
    const view = new AgentReadView(dbFile, paths, { uiHost: '127.0.0.1', uiPort: 0 });
    onTestFinished(() => view.close());
    expect(view.getPage('p-pin')?.redactedMarkdown).toBe('[SECRET PAGE]');
  });

  it('fails closed on empty hidden block exact-join and applies reverse page-level allow override', () => {
    const { dbFile, paths, vault } = openTempEnv('nv-empty-hidden-');
    const secretText = 'password=OrchidReverse99';
    vault.upsertPage(
      makeSeedPage({
        id: 'p-empty-h',
        title: 'Safe',
        remoteMarkdown: 'Top\n\nSecret',
        localMarkdown: 'Top\n\n',
        syncStatus: 'edited',
      }),
    );
    vault.replacePageBlocks('p-empty-h', [
      { blockId: 'b1', blockType: 'text', markdown: 'Top' },
      { blockId: 'b2', blockType: 'text', markdown: '' },
    ]);
    vault.setBlockHidden('p-empty-h', 'b2', true);
    vault.upsertPage(makeSeedPage({ id: 'p-rev', title: secretText, localMarkdown: secretText }));
    runSecretDetectionForPageDb(vault.db, 'p-rev');
    const [hit] = detectSecrets(secretText);
    vault.upsertSecretRule({
      fingerprint: hit?.fingerprint ?? '',
      kind: hit?.kind ?? 'kv_secret',
      preview: hit?.preview ?? '',
      secretValue: 'OrchidReverse99',
      status: 'confirmed',
      createdAt: '2026-12-22T00:00:00.000Z',
      updatedAt: '2026-12-22T00:00:00.000Z',
    });
    vault.updateFindingStatusOnPage('p-rev', hit?.fingerprint ?? '', 'allowed');
    const view = new AgentReadView(dbFile, paths, { uiHost: '127.0.0.1', uiPort: 0 });
    onTestFinished(() => view.close());
    expect(view.getPage('p-empty-h')?.redactedMarkdown).toBe('[SECRET PAGE]');
    expect(view.getPage('p-rev')?.redactedMarkdown).toContain('OrchidReverse99');
  });

  it('validates CLI global flag values and tracks single-page sync busy state in SyncCoordinator', async () => {
    expect(validateCommandFlags('config', parseArgs(['config', 'init', '--lang', 'fr']))).toContain('--lang');
    expect(validateCommandFlags('init', parseArgs(['init', '--profile', '-z']))).toContain('--profile');
    const missingConfig = path.join(os.tmpdir(), 'nonexistent-nvault-9f8e7d6c.json');
    expect(validateCommandFlags('config', parseArgs(['config', 'init', '--config', missingConfig]))).toContain(
      'Config file not found',
    );
    const coordinator = new SyncCoordinator();
    await expect(
      coordinator.runExclusive('scope', () => {
        throw new Error('sync boom');
      }),
    ).rejects.toThrow('sync boom');
    expect(coordinator.isAnyBusy()).toBe(false);
    let busyInside = false;
    await coordinator.runPageSync('p1', async () => {
      busyInside = coordinator.isAnyBusy();
    });
    expect(busyInside).toBe(true);
    expect(coordinator.isAnyBusy()).toBe(false);
  });

  it('preserves hidden DB view ownership across edits and tracks branch moves in policyGeneration', () => {
    const { dbFile, paths, vault } = openTempEnv('nv-r4-db-owners-');
    vault.upsertPage(makeSeedPage({ id: 'host', title: 'Host', localMarkdown: ':::database db-multi' }));
    vault.refreshDatabaseSnapshot({
      id: 'db-multi',
      pageId: 'host',
      blockId: 'v1',
      title: 'T',
      schema: {},
      syncedAt: null,
    });
    vault.replacePageDatabases('host', [
      { databaseId: 'db-multi', blockId: 'v1' },
      { databaseId: 'db-multi', blockId: 'v2' },
    ]);
    vault.setBlockHidden('host', 'v1', true);
    vault.upsertPage(makeSeedPage({ id: 'host', title: 'Host Edited', localMarkdown: ':::database db-multi\nedit' }));
    vault.upsertPage(makeSeedPage({ id: 'locked-root', title: 'Root', secretLock: 'branch' }));
    vault.upsertPage(makeSeedPage({ id: 'child', title: 'Child', parentId: null }));
    const view = new AgentReadView(dbFile, paths, { uiHost: '127.0.0.1', uiPort: 0 });
    onTestFinished(() => view.close());
    expect(view.getDatabase('db-multi')).toBeUndefined();
    const genBefore = view.readPolicyGeneration();
    vault.upsertPage(makeSeedPage({ id: 'child', title: 'Child', parentId: 'locked-root' }));
    expect(view.readPolicyGeneration()).not.toBe(genBefore);
  });

  it('rejects incompatible DB schemas, reclaims corrupt .reclaim locks, and honors abort signals', async () => {
    const badDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nv-bad-schema-'));
    onTestFinished(() => fs.rmSync(badDir, { recursive: true, force: true }));
    const badDbFile = path.join(badDir, 'vault.sqlite');
    const rawDb = new DatabaseSync(badDbFile);
    rawDb.exec('CREATE TABLE pages (id TEXT PRIMARY KEY); PRAGMA user_version = 1;');
    rawDb.close();
    expect(() => new VaultStore(badDbFile)).toThrow(/Incompatible vault database schema/i);
    const lockFile = path.join(badDir, 'test.lock');
    const deadTime = new Date(Date.now() - 30_000);
    fs.writeFileSync(lockFile, JSON.stringify({ pid: 999999, token: 'dead' }));
    fs.writeFileSync(`${lockFile}.reclaim`, '{corrupt');
    fs.utimesSync(`${lockFile}.reclaim`, deadTime, deadTime);
    const ran = withFileLock(lockFile, { timeoutMs: 2000, pollMs: 10 }, () => 'ok');
    expect(ran).toBe('ok');
    const ac = new AbortController();
    ac.abort();
    await expect(withAsyncFileLock(lockFile, { signal: ac.signal }, async () => 'nope')).rejects.toThrow(/abort/i);
  });

  it('tracks block-map ownership in policyGeneration, rejects old 2-col PK, and blocks BLOB metadata', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nv-r5-policy-'));
    onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dbFile = path.join(dir, 'vault.sqlite');
    const vault = new VaultStore(dbFile);
    onTestFinished(() => vault.close());
    vault.upsertPage(makeSeedPage({ id: 'p-gen', title: 'Gen', remoteMarkdown: 'orange' }));
    const view = new AgentReadView(
      dbFile,
      { publicAssetsDir: path.join(dir, 'pub') },
      { uiHost: '127.0.0.1', uiPort: 0 },
    );
    onTestFinished(() => view.close());
    const gen1 = view.readPolicyGeneration();
    vault.replaceRemotePageBlocks('p-gen', [{ blockId: 'b1', blockType: 'paragraph', markdown: 'orange' }], 'orange');
    expect(view.readPolicyGeneration()).not.toBe(gen1);
    vault.db
      .prepare('INSERT INTO databases (id, title, schema_json, secret_columns_json, revision) VALUES (?, ?, ?, ?, 1)')
      .run('db-blob', 'Blob', '{}', Buffer.from([1, 2, 3]));
    expect(view.getDatabase('db-blob')).toBeUndefined();
    const oldDbFile = path.join(dir, 'old-pk.sqlite');
    const oldDb = new DatabaseSync(oldDbFile);
    oldDb.exec(
      'CREATE TABLE pages (id TEXT PRIMARY KEY); CREATE TABLE page_bodies (page_id TEXT, remote_block_map TEXT);' +
        'CREATE TABLE page_local_edits (page_id TEXT, local_blocks_json TEXT);' +
        'CREATE TABLE page_databases (page_id TEXT, database_id TEXT, block_id TEXT, ' +
        'PRIMARY KEY (page_id, database_id));' +
        'CREATE TABLE page_children (parent_id TEXT, child_id TEXT);' +
        'CREATE TABLE databases (id TEXT, block_id TEXT, view_ids_json TEXT);' +
        'CREATE TABLE database_rows (id TEXT); ' +
        'CREATE TABLE assets (id TEXT, owner_block_id TEXT, auto_secret_reason TEXT);' +
        'CREATE TABLE hidden_blocks (page_id TEXT, block_id TEXT); CREATE TABLE secret_rules (fingerprint TEXT);' +
        'CREATE TABLE secret_phrases (id TEXT); CREATE TABLE secret_findings (id TEXT);' +
        "CREATE VIRTUAL TABLE agent_search_fts USING fts5(title, body, content='', " +
        "contentless_delete=1, tokenize='unicode61');" +
        'PRAGMA user_version = 1;',
    );
    oldDb.close();
    expect(() => new VaultStore(oldDbFile)).toThrow(/Incompatible vault database schema/i);
  });

  it('prefers official row property id and redacts unmapped keys when secret columns exist', () => {
    const { vault } = openTempEnv('nv-r6-col-');
    const schema = { stable: { name: 'OldName', type: 'rich_text' } };
    const mapped = mapOfficialRow(
      { id: 'r1', properties: { NewName: { id: 'stable', type: 'rich_text', rich_text: [{ plain_text: 'top' }] } } },
      new Map([['OldName', 'stable']]),
    );
    expect(mapped.properties.stable).toBe('top');
    vault.refreshDatabaseSnapshot({
      id: 'db-r',
      pageId: null,
      title: 'T',
      schema,
      syncedAt: null,
      rows: [
        {
          id: 'r1',
          databaseId: 'db-r',
          pageId: 'p-r1',
          title: 'T',
          properties: { NewName: 'top' },
          remoteEditedAt: null,
          syncedAt: null,
        },
      ],
    });
    vault.setDatabaseSecretColumns('db-r', ['stable']);
    const redacted = redactDatabaseForAgentDb(vault.db, 'db-r');
    expect(redacted?.rows[0]?.properties.NewName).toBe('[REDACTED:column]');
  });

  it('checks owner_block_id for nested database views inside a hidden container', () => {
    const { vault } = openTempEnv('nv-r6-owner-');
    const hostId = '00000000-0000-4000-8000-00000000a900';
    vault.upsertPage(makeSeedPage({ id: hostId, title: 'Host' }));
    vault.refreshDatabaseSnapshot({ id: 'db-nested', pageId: hostId, title: 'Nested', schema: {}, syncedAt: null });
    vault.replacePageDatabases(hostId, [
      { databaseId: 'db-nested', blockId: 'view-blk-1', ownerBlockId: 'container-hid' },
      { databaseId: 'db-nested', blockId: 'view-blk-2', ownerBlockId: 'container-hid' },
    ]);
    setBlockHiddenRecord(vault.db, hostId, 'container-hid', true);
    expect(isDatabaseEffectivelyLocked(vault.db, 'db-nested')).toBe(true);
  });

  it('rejects schemas missing required columns or using FTS detail=none on both open paths', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nv-r6-schema-'));
    onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dbFile = path.join(dir, 'bad.sqlite');
    const seed = new VaultStore(dbFile);
    seed.close();
    const raw = new DatabaseSync(dbFile);
    raw.exec('DROP TABLE agent_search_fts');
    raw.exec(
      'CREATE VIRTUAL TABLE agent_search_fts USING fts5(' +
        "title, body, content='', contentless_delete=1, detail=none, tokenize='unicode61')",
    );
    raw.close();
    expect(() => new VaultStore(dbFile)).toThrow(/Incompatible vault database schema/i);
    expect(() => new AgentReadView(dbFile, { publicAssetsDir: dir }, { uiHost: '127.0.0.1', uiPort: 4321 })).toThrow(
      /Incompatible vault database schema/i,
    );
  });

  it('enforces localhost-only UI host in UiConfigSchema and loadConfig', () => {
    makeTempHome('nv-r6-host-');
    expect(UiConfigSchema.safeParse({ host: '127.0.0.1', port: 4321 }).success).toBe(true);
    expect(UiConfigSchema.safeParse({ host: 'localhost', port: 4321 }).success).toBe(true);
    expect(UiConfigSchema.safeParse({ host: '::1', port: 4321 }).success).toBe(true);
    expect(UiConfigSchema.safeParse({ host: '0.0.0.0', port: 4321 }).success).toBe(false);
    expect(() => loadConfig({ host: '0.0.0.0' })).toThrow(/localhost/i);
  });
});

const seedBulkLockGraph = (vault: VaultStore): string[] => {
  const row = (id: string, databaseId: string, pageId: string) => ({
    id,
    databaseId,
    pageId,
    title: id,
    properties: {},
    remoteEditedAt: null,
    syncedAt: null,
  });
  vault.upsertPage(makeSeedPage({ id: 'p-page', title: 'Direct', secretLock: 'page' }));
  vault.upsertPage(makeSeedPage({ id: 'p-page-child', title: 'ChildOfPage', parentId: 'p-page' }));
  vault.upsertPage(makeSeedPage({ id: 'p-branch', title: 'Branch', secretLock: 'branch' }));
  vault.upsertPage(makeSeedPage({ id: 'p-branch-child', title: 'ChildOfBranch', parentId: 'p-branch' }));
  vault.upsertPage(makeSeedPage({ id: 'p-host-hid', title: 'HostHidden' }));
  vault.upsertPage(makeSeedPage({ id: 'p-row-hid', title: 'RowHidden' }));
  vault.upsertPage(makeSeedPage({ id: 'p-row-hid-child', title: 'RowChild', parentId: 'p-row-hid' }));
  vault.upsertPage(makeSeedPage({ id: 'p-open', title: 'Open' }));
  vault.refreshDatabaseSnapshot({
    id: 'db-hid',
    pageId: 'p-host-hid',
    blockId: 'b-hid',
    title: 'HiddenDB',
    schema: {},
    syncedAt: null,
    rows: [row('r1', 'db-hid', 'p-row-hid')],
  });
  vault.refreshDatabaseSnapshot({
    id: 'db-shared',
    pageId: 'p-open',
    title: 'SharedDB',
    schema: {},
    syncedAt: null,
    rows: [row('r2', 'db-shared', 'p-row-shared')],
  });
  vault.upsertPage(makeSeedPage({ id: 'p-row-shared', title: 'RowShared', databaseId: 'db-shared' }));
  vault.replacePageDatabases('p-page', ['db-shared']);
  vault.replacePageDatabases('p-open', ['db-shared']);
  setBlockHiddenRecord(vault.db, 'p-host-hid', 'b-hid', true);
  return [
    'p-page',
    'p-page-child',
    'p-branch',
    'p-branch-child',
    'p-host-hid',
    'p-row-hid',
    'p-row-hid-child',
    'p-open',
    'p-row-shared',
  ];
};

describe('bulk lock computation', () => {
  it('computes bulk effectively locked page IDs identically to per-page checks', () => {
    const { vault } = openTempEnv('nv-policy-bulk-');
    expect([...computeEffectivelyLockedPageIds(vault.db)]).toEqual([]);
    const ids = seedBulkLockGraph(vault);
    const bulk = computeEffectivelyLockedPageIds(vault.db);
    expect(ids.filter((id) => bulk.has(id))).toEqual(ids.filter((id) => isPageEffectivelyLocked(vault.db, id)));
    expect([...bulk].sort()).toEqual(
      ['p-branch', 'p-branch-child', 'p-page', 'p-row-hid', 'p-row-hid-child', 'p-row-shared'].sort(),
    );
  });
});

const seedSingleRowDbFixture = (vault: VaultStore) => {
  const now = '2026-12-26T00:00:00.000Z';
  vault.upsertUsers([{ id: 'u1', name: 'Alice', email: 'alice@example.test', avatarUrl: null, updatedAt: now }]);
  vault.setUserSecret('u1', true);
  vault.upsertPage(makeSeedPage({ id: 'host-1', title: 'Host' }));
  vault.upsertPage(makeSeedPage({ id: 'row-p1', title: 'Row One', isDatabaseRow: true, databaseId: 'db-1' }));
  vault.upsertPage(makeSeedPage({ id: 'row-p2', title: 'Locked Row', secretLock: 'page', databaseId: 'db-1' }));
  vault.refreshDatabaseSnapshot({
    id: 'db-1',
    pageId: 'host-1',
    title: 'Tracker',
    schema: {
      title: { name: 'Item', type: 'title' },
      owner: { name: 'Owner', type: 'person' },
      secret: { name: 'Token', type: 'text' },
    },
    syncedAt: now,
    rows: [
      {
        id: 'r1',
        databaseId: 'db-1',
        pageId: 'row-p1',
        title: 'Row One',
        properties: { owner: 'Alice', secret: 'top-secret' },
        remoteEditedAt: null,
        syncedAt: now,
      },
      {
        id: 'r2',
        databaseId: 'db-1',
        pageId: 'row-p2',
        title: 'Locked Row',
        properties: { owner: 'Alice', secret: 'hidden' },
        remoteEditedAt: null,
        syncedAt: now,
      },
    ],
  });
  vault.setDatabaseSecretColumns('db-1', ['secret']);
  vault.replaceDatabaseRowPeople('db-1', [{ rowId: 'r1', personIds: { owner: ['u1'] } }]);
};

const seedOversizedDbFixture = (vault: VaultStore) => {
  const now = '2026-12-26T00:00:00.000Z';
  vault.upsertPage(makeSeedPage({ id: 'host-big', title: 'Big Host' }));
  vault.upsertPage(makeSeedPage({ id: 'big-row-0', title: 'Needle Title', isDatabaseRow: true, databaseId: 'db-big' }));
  const needleRow = {
    id: 'br-0',
    databaseId: 'db-big',
    pageId: 'big-row-0',
    title: 'Needle Title',
    properties: { note: 'unique-needle-token' },
    remoteEditedAt: null,
    syncedAt: now,
  };
  const fillerRows = Array.from({ length: MAX_EMBEDDED_DB_INDEX_ROWS + 4 }, (_, idx) => ({
    id: `br-${idx + 1}`,
    databaseId: 'db-big',
    pageId: `big-row-${idx + 1}`,
    title: `Row ${idx + 1}`,
    properties: { note: 'filler' },
    remoteEditedAt: null,
    syncedAt: now,
  }));
  vault.refreshDatabaseSnapshot({
    id: 'db-big',
    pageId: 'host-big',
    title: 'Giant Catalog',
    schema: { title: { name: 'Item', type: 'title' }, note: { name: 'Notes', type: 'text' } },
    syncedAt: now,
    rows: [needleRow, ...fillerRows],
  });
  vault.replacePageDatabases('host-big', ['db-big']);
};

describe('single-row redaction and oversized DB indexing', () => {
  it('redacts a single database row identically to full-database redaction', () => {
    const { vault } = openTempEnv('nv-single-row-');
    seedSingleRowDbFixture(vault);
    const fullRow = redactDatabaseForAgentDb(vault.db, 'db-1')?.rows.find((r) => r.pageId === 'row-p1');
    const singleRow = redactDatabaseRowForAgentDb(vault.db, 'db-1', 'row-p1');
    expect(singleRow).toEqual(fullRow);
    expect(singleRow?.properties.owner).toBe('PERSON_01');
    expect(singleRow?.properties.secret).toBe('[REDACTED:column]');
    expect(redactDatabaseRowForAgentDb(vault.db, 'db-1', 'row-p2')).toBeUndefined();
  });

  it('indexes only header metadata for oversized embedded databases while keeping row pages searchable', () => {
    const { vault } = openTempEnv('nv-large-db-fts-');
    seedOversizedDbFixture(vault);
    const hostText = collectPageDatabaseSearchText(vault.db, {
      id: 'host-big',
      isDatabaseRow: false,
      databaseId: null,
      isSecretLocked: false,
    });
    expect(hostText).toContain('Giant Catalog');
    expect(hostText).toContain('Notes');
    expect(hostText).not.toContain('unique-needle-token');
    const rowText = collectPageDatabaseSearchText(vault.db, {
      id: 'big-row-0',
      isDatabaseRow: true,
      databaseId: 'db-big',
      isSecretLocked: false,
    });
    expect(rowText).toContain('unique-needle-token');
  });
});

const seedBatchAssetParityFixture = (vault: VaultStore) => {
  vault.upsertPage(makeSeedPage({ id: 'pub-a', title: 'Public A' }));
  vault.upsertPage(makeSeedPage({ id: 'pub-b', title: 'Public B' }));
  vault.upsertPage(makeSeedPage({ id: 'lock-p', title: 'Locked P', secretLock: 'page' }));
  setBlockHiddenRecord(vault.db, 'pub-a', 'hid-blk', true);
  const base = {
    sourceUrl: 'https://example.test/file',
    originalName: 'file.txt',
    mime: 'text/plain',
    ext: '.txt',
    sizeBytes: 12,
    isSecret: false,
    secretOverride: null,
    autoSecretReason: null,
    status: 'saved' as const,
    storageZone: 'public' as const,
    thumbName: null,
    lastError: null,
    updatedAt: '2026-12-27T00:00:00.000Z',
  };
  const items = [
    { ...base, id: 'a-pub', pageId: 'pub-a', sha256: 'sha-pub', fileName: 'sha-pub.txt' },
    {
      ...base,
      id: 'a-solo-show',
      pageId: 'pub-a',
      sha256: 'sha-solo',
      fileName: 'sha-solo.txt',
      secretOverride: 'show' as const,
      autoSecretReason: 'token',
    },
    {
      ...base,
      id: 'a-pair-show',
      pageId: 'pub-a',
      sha256: 'sha-pair',
      fileName: 'sha-pair.txt',
      isSecret: true,
      secretOverride: 'show' as const,
    },
    { ...base, id: 'a-pair-sib', pageId: 'pub-b', sha256: 'sha-pair', fileName: 'sha-pair.txt' },
    { ...base, id: 'a-hid', pageId: 'pub-a', sha256: 'sha-hid', fileName: 'sha-hid.txt', blockId: 'hid-blk' },
    { ...base, id: 'a-hid-sib', pageId: 'pub-b', sha256: 'sha-hid', fileName: 'sha-hid.txt' },
    { ...base, id: 'a-lock', pageId: 'lock-p', sha256: 'sha-lock', fileName: 'sha-lock.txt' },
    { ...base, id: 'a-lock-sib', pageId: 'pub-b', sha256: 'sha-lock', fileName: 'sha-lock.txt' },
    {
      ...base,
      id: 'a-hide-ov',
      pageId: 'pub-a',
      sha256: 'sha-hide',
      fileName: 'sha-hide.txt',
      secretOverride: 'hide' as const,
    },
  ];
  items.forEach((item) => seedAssetFixture(vault, item));
  return items;
};

describe('batch asset secrecy evaluators', () => {
  it('matches isAssetEffectivelySecretDb for every asset edge case', () => {
    const { vault } = openTempEnv('nv-batch-asset-');
    const items = seedBatchAssetParityFixture(vault);
    const batch = computeEffectivelySecretAssetIds(vault.db);
    const actual = items.map((a) => ({ id: a.id, secret: batch.has(a.id) }));
    const expected = items.map((a) => ({ id: a.id, secret: isAssetEffectivelySecretDb(vault.db, a) }));
    expect(actual).toEqual(expected);
    expect(batch.has('a-pub')).toBe(false);
    expect(batch.has('a-solo-show')).toBe(false);
    expect(batch.has('a-pair-show')).toBe(false);
    expect(batch.has('a-pair-sib')).toBe(true);
    expect(batch.has('a-hid')).toBe(true);
    expect(batch.has('a-hid-sib')).toBe(true);
    expect(batch.has('a-lock')).toBe(true);
    expect(batch.has('a-lock-sib')).toBe(true);
    expect(batch.has('a-hide-ov')).toBe(true);
  });

  it('matches siblings.some(isAssetEffectivelySecretDb) in hasSecretAssetInShaGroupDb', () => {
    const { vault } = openTempEnv('nv-sha-group-');
    seedBatchAssetParityFixture(vault);
    const groups = ['sha-pub', 'sha-solo', 'sha-pair', 'sha-hid', 'sha-lock', 'sha-hide'].map((sha) =>
      vault.listAssetsBySha256(sha),
    );
    const actual = groups.map((g) => hasSecretAssetInShaGroupDb(vault.db, g));
    const expected = groups.map((g) => g.some((a) => isAssetEffectivelySecretDb(vault.db, a)));
    expect(actual).toEqual(expected);
    expect(actual).toEqual([false, false, true, true, true, true]);
  });

  it('handles unlocked vaults quickly and returns false for solo show override in sha group', () => {
    const { vault } = openTempEnv('nv-sha-unlocked-');
    vault.upsertPage(makeSeedPage({ id: 'p-open', title: 'Open' }));
    seedAssetFixture(vault, {
      id: 'solo-open',
      pageId: 'p-open',
      sourceUrl: 'https://example.test/open',
      originalName: 'open.txt',
      mime: 'text/plain',
      ext: '.txt',
      sha256: 'sha-open',
      sizeBytes: 5,
      isSecret: false,
      secretOverride: 'show',
      autoSecretReason: 'key',
      status: 'saved',
      storageZone: 'public',
      fileName: 'sha-open.txt',
      thumbName: null,
      lastError: null,
      updatedAt: '2026-12-27T00:00:00.000Z',
    });
    const group = vault.listAssetsBySha256('sha-open');
    expect(isPageEffectivelyLocked(vault.db, 'p-open')).toBe(false);
    expect(hasSecretAssetInShaGroupDb(vault.db, group)).toBe(false);
    expect(computeEffectivelySecretAssetIds(vault.db).size).toBe(0);
  });

  it('lists host DB rows via UNION and bulk-redacts AgentReadView listPages and listDatabases', () => {
    const { dbFile, paths, vault } = openTempEnv('nv-agent-bulk-');
    vault.upsertPage(makeSeedPage({ id: 'host-u', title: 'Host U' }));
    vault.upsertPage(makeSeedPage({ id: 'lock-u', title: 'Secret U', secretLock: 'page' }));
    vault.upsertPage(makeSeedPage({ id: 'row-u1', title: 'Item 1', isDatabaseRow: true, databaseId: 'db-u' }));
    vault.refreshDatabaseSnapshot({
      id: 'db-u',
      pageId: 'host-u',
      title: 'Open DB',
      schema: { title: { name: 'Name', type: 'title' } },
      syncedAt: '2026-12-27T00:00:00.000Z',
      rows: [
        {
          id: 'ru-1',
          databaseId: 'db-u',
          pageId: 'row-u1',
          title: 'Item 1',
          properties: {},
          remoteEditedAt: null,
          syncedAt: '2026-12-27T00:00:00.000Z',
        },
      ],
    });
    vault.replacePageDatabases('host-u', ['db-u']);
    expect(vault.listDatabaseRowIdsForHost('host-u').map((r) => r.pageId)).toEqual(['row-u1']);
    const view = new AgentReadView(dbFile, paths, { uiHost: '127.0.0.1', uiPort: 0 });
    onTestFinished(() => view.close());
    const pages = view.listPages(false);
    expect(pages.find((p) => p.id === 'lock-u')?.title).toBe('[SECRET PAGE]');
    expect(pages.find((p) => p.id === 'host-u')?.title).toBe('Host U');
    expect(view.listDatabases().map((d) => d.id)).toEqual(['db-u']);
  });
});
