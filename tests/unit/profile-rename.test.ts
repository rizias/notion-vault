import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod';
import { parseArgs, validateGlobalValues } from '../../src/cli/args.js';
import { handleConfig } from '../../src/cli/configHandlers.js';
import { EXIT_NOT_FOUND, EXIT_OK, EXIT_USAGE, resolveSafeConfig } from '../../src/cli/io.js';
import { handleOpen } from '../../src/cli/openHandler.js';
import {
  bindDirectoryToProfile,
  ConfigError,
  initProfileFiles,
  listProfiles,
  loadConfig,
  ProfileSyncBusyError,
  renameProfile,
  updateProfileDescription,
} from '../../src/config/loader.js';
import { ensurePrivateDir, withFileLock } from '../../src/config/lock.js';
import { expandHomePath, normalizeBindDirKey } from '../../src/config/paths.js';
import { OfficialApiDriver } from '../../src/drivers/official/driver.js';
import { SessionClient } from '../../src/drivers/session/client.js';
import { fetchSessionDatabase } from '../../src/drivers/session/database.js';
import { SessionDriver } from '../../src/drivers/session/driver.js';
import type { RemotePageSnapshot } from '../../src/drivers/types.js';
import { exportRedactedVault } from '../../src/export/exporter.js';
import { detectDirectoryCaseInsensitive } from '../../src/export/manifest.js';
import { AgentReadView } from '../../src/secrets/agentReadView.js';
import { reconcileAssetsForPage } from '../../src/secrets/reconcile.js';
import { buildDualLinks, normalizeNotionId, parseNotionUrlTarget } from '../../src/storage/links.js';
import { VaultStore } from '../../src/storage/vaultStore.js';
import { applySnapshotToVault } from '../../src/sync/snapshotApply.js';
import { BrowserLoginManager } from '../../src/ui/browserLogin.js';
import type { BrowserLoginSocket } from '../../src/ui/browserLoginHelpers.js';
import { ProfileRuntimeRegistry } from '../../src/ui/profileRuntimeRegistry.js';
import { makeSeedPage, makeTempHome, openTestVault, seedAssetFixture } from '../helpers/seedFixtures.js';

const GlobalJsonSchema = z.object({
  profile: z.string(),
  bindings: z.record(z.string(), z.string()),
});

const captureStdout = (fn: () => number): { code: number; output: string } => {
  const chunks: string[] = [];
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    chunks.push(String(chunk));
    return true;
  });
  const code = fn();
  spy.mockRestore();
  return { code, output: chunks.join('') };
};

const makeFakeChild = () => {
  const emitter = new EventEmitter();
  let killed = false;
  return Object.assign(emitter, {
    exitCode: null,
    kill: () => {
      killed = true;
      return true;
    },
    wasKilled: () => killed,
  });
};

const makeFakeSocket = (): BrowserLoginSocket => ({
  readyState: 1,
  send: () => undefined,
  close: () => undefined,
  addEventListener: () => undefined,
  removeEventListener: () => undefined,
});

describe('multi-company profile rename, paths, drivers, export case probe, and browser login', () => {
  it('renames default profile to company-a, promotes active profile, and updates default description', () => {
    const home = makeTempHome('nv-prof-rename-');
    const initPaths = initProfileFiles('default');
    const vault = new VaultStore(initPaths.vaultDbFile);
    vault.upsertPage(makeSeedPage({ id: '11111111-1111-4111-8111-111111111111', title: 'Architecture' }));
    vault.close();
    const res = renameProfile('default', 'company-a');
    expect(res).toEqual({
      oldProfile: 'default',
      profile: 'company-a',
      description: 'company-a',
      active: true,
      updatedBindings: [],
    });
    expect(fs.existsSync(path.join(home, 'profiles', 'default'))).toBe(false);
    expect(fs.existsSync(path.join(home, 'profiles', 'company-a', 'vault.sqlite'))).toBe(true);
    const reloaded = loadConfig();
    expect(reloaded.profileName).toBe('company-a');
    expect(reloaded.description).toBe('company-a');
    const view = AgentReadView.open(reloaded);
    onTestFinished(() => view.close());
    expect(view.getPage('11111111-1111-4111-8111-111111111111')?.title).toBe('Architecture');
  });

  it('rewrites bound project directories to the renamed profile and preserves other company bindings', () => {
    const home = makeTempHome('nv-prof-bindings-');
    initProfileFiles('default');
    initProfileFiles('company-b');
    const repoA1 = path.join(home, 'repos', 'alpha-api');
    const repoA2 = path.join(home, 'repos', 'alpha-web');
    const repoB = path.join(home, 'repos', 'beta-core');
    fs.mkdirSync(repoA1, { recursive: true });
    fs.mkdirSync(repoA2, { recursive: true });
    fs.mkdirSync(repoB, { recursive: true });
    bindDirectoryToProfile(repoA1, 'default');
    bindDirectoryToProfile(repoA2, 'default');
    bindDirectoryToProfile(repoB, 'company-b');
    const res = renameProfile('default', 'company-a');
    expect(res.updatedBindings.sort()).toEqual([path.resolve(repoA1), path.resolve(repoA2)].sort());
    expect(loadConfig({}, repoA1).profileName).toBe('company-a');
    expect(loadConfig({}, repoA2).profileName).toBe('company-a');
    expect(loadConfig({}, repoB).profileName).toBe('company-b');
    expect(listProfiles().find((p) => p.name === 'company-a')?.boundDirs).toBe(2);
    expect(listProfiles().find((p) => p.name === 'company-b')?.boundDirs).toBe(1);
  });

  it('preserves custom profile descriptions on rename unless an explicit override is provided', () => {
    makeTempHome('nv-prof-desc-keep-');
    initProfileFiles('acme', { description: 'Acme Engineering Org' });
    const first = renameProfile('acme', 'acme-prod');
    expect(first.description).toBe('Acme Engineering Org');
    expect(loadConfig({ profile: 'acme-prod' }).description).toBe('Acme Engineering Org');
    const second = renameProfile('acme-prod', 'acme-core', { description: 'Acme Core Platform' });
    expect(second.description).toBe('Acme Core Platform');
    expect(loadConfig({ profile: 'acme-core' }).description).toBe('Acme Core Platform');
  });

  it('performs atomic two-hop case-only profile rename across case-insensitive filesystems', () => {
    const home = makeTempHome('nv-prof-caseonly-');
    initProfileFiles('CompanyA');
    const repoDir = path.join(home, 'repo-case');
    fs.mkdirSync(repoDir, { recursive: true });
    bindDirectoryToProfile(repoDir, 'CompanyA');
    const res = renameProfile('CompanyA', 'companyA');
    expect(res.oldProfile).toBe('CompanyA');
    expect(res.profile).toBe('companyA');
    expect(listProfiles().map((p) => p.name)).toEqual(['companyA']);
    const rawGlobal: unknown = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
    const parsedGlobal = GlobalJsonSchema.parse(rawGlobal);
    expect(parsedGlobal.profile).toBe('companyA');
    expect(Object.values(parsedGlobal.bindings)).toEqual(['companyA']);
  });

  it('blocks profile rename with ProfileSyncBusyError when sync.lock or sync-page lock is held', () => {
    const home = makeTempHome('nv-prof-lock-guard-');
    const paths = initProfileFiles('default');
    withFileLock(path.join(paths.profileDir, 'sync.lock'), { timeoutMs: 1000 }, () => {
      expect(() => renameProfile('default', 'company-a')).toThrow(ProfileSyncBusyError);
    });
    withFileLock(path.join(paths.profileDir, 'sync-page-1234abcd.lock'), { timeoutMs: 1000 }, () => {
      expect(() => renameProfile('default', 'company-a')).toThrow(ProfileSyncBusyError);
    });
    expect(fs.existsSync(path.join(home, 'profiles', 'default', 'profile.json'))).toBe(true);
  });

  it('rejects invalid names, missing profiles, and case-insensitive target collisions', () => {
    makeTempHome('nv-prof-errors-');
    initProfileFiles('default');
    initProfileFiles('CompanyB');
    expect(() => renameProfile('bad name!', 'company-a')).toThrow(ConfigError);
    expect(() => renameProfile('default', '../escape')).toThrow(ConfigError);
    expect(() => renameProfile('nonexistent', 'company-a')).toThrow(/not found/i);
    expect(() => renameProfile('default', 'companyb')).toThrow(/already exists/i);
    expect(() => initProfileFiles('companyb')).toThrow(/collides/i);
  });

  it('initializes first non-default profile as active and updates description case-insensitively', () => {
    makeTempHome('nv-prof-first-nondefault-');
    initProfileFiles('company-a', { description: 'Initial workspace' });
    const cfg = loadConfig();
    expect(cfg.profileName).toBe('company-a');
    expect(cfg.description).toBe('Initial workspace');
    const updated = updateProfileDescription('COMPANY-A', '  Company A Global HQ  ');
    expect(updated).toEqual({ profile: 'company-a', description: 'Company A Global HQ' });
    expect(loadConfig().description).toBe('Company A Global HQ');
  });

  it('wires CLI config rename, config describe, and config profiles commands', () => {
    const home = makeTempHome('nv-cli-config-rename-');
    initProfileFiles('default');
    const repoDir = path.join(home, 'bound-proj');
    fs.mkdirSync(repoDir, { recursive: true });
    bindDirectoryToProfile(repoDir, 'default');
    const cfg = loadConfig({}, home, { loadCredentials: false });
    const ren = captureStdout(() =>
      handleConfig(parseArgs(['config', 'rename', 'default', 'company-a', '--description', 'Alpha', '--json']), cfg),
    );
    expect(ren.code).toBe(EXIT_OK);
    const renJson = z
      .object({ ok: z.boolean(), profile: z.string(), description: z.string() })
      .parse(JSON.parse(ren.output));
    expect(renJson).toEqual({ ok: true, profile: 'company-a', description: 'Alpha' });
    const desc = captureStdout(() =>
      handleConfig(parseArgs(['config', 'describe', 'company-a', 'Alpha Engineering']), cfg),
    );
    expect(desc.code).toBe(EXIT_OK);
    const list = captureStdout(() => handleConfig(parseArgs(['config', 'profiles']), cfg));
    expect(list.output).toContain('* company-a - Alpha Engineering (1 bound)');
  });

  it('expands leading tilde in NOTION_VAULT_HOME and --config paths', () => {
    expect(expandHomePath('~')).toBe(os.homedir());
    expect(expandHomePath('~/nvault-dir')).toBe(path.join(os.homedir(), 'nvault-dir'));
    expect(expandHomePath('~\\nvault-dir')).toBe(path.join(os.homedir(), 'nvault-dir'));
    const home = makeTempHome('nv-tilde-cfg-');
    const paths = initProfileFiles('default');
    expect(validateGlobalValues(parseArgs(['tree', '--config', paths.profileFile]))).toBeNull();
    expect(validateGlobalValues(parseArgs(['tree', '--config', path.join(home, 'missing.json')]))).toContain(
      'Config file not found',
    );
  });

  it('skips credential decryption on auth set, config metadata subcommands, and agent read commands', () => {
    makeTempHome('nv-skip-creds-');
    const paths = initProfileFiles('default');
    fs.writeFileSync(paths.credentialsFile, '{corrupt-unreadable-json', 'utf8');
    expect(
      resolveSafeConfig(parseArgs(['auth', 'set', 'main', '--kind', 'official-api', '--api-token', 'secret_1']))
        .profileName,
    ).toBe('default');
    expect(resolveSafeConfig(parseArgs(['config', 'rename', 'default', 'company-a'])).profileName).toBe('default');
    expect(resolveSafeConfig(parseArgs(['tree', '--json'])).profileName).toBe('default');
  });

  it('wraps undecryptable dpapi secrets on non-Windows in ConfigError and degrades gracefully for ui', () => {
    makeTempHome('nv-dpapi-nonwin-');
    const paths = initProfileFiles('default');
    fs.writeFileSync(
      paths.profileFile,
      JSON.stringify({ defaultServer: 'main', servers: { main: { kind: 'session' } } }),
      'utf8',
    );
    fs.writeFileSync(paths.credentialsFile, JSON.stringify({ main: { tokenV2: 'dpapi:encrypted-win-blob' } }), 'utf8');
    const platSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    onTestFinished(() => platSpy.mockRestore());
    expect(() => loadConfig()).toThrow(ConfigError);
    expect(() => loadConfig()).toThrow(/nvault auth set/);
    const uiCfg = resolveSafeConfig(parseArgs(['ui']));
    expect(uiCfg.servers[0]?.credentials.tokenV2.set).toBe(false);
  });

  it('extracts Notion page and database IDs from ?v= view URLs, ?p= peek URLs, and #block hashes', () => {
    const dbId = '11111111111141118111111111111111';
    const viewId = '22222222222242228222222222222222';
    const peekId = '33333333333343338333333333333333';
    const blockId = '44444444444444448444444444444444';
    expect(normalizeNotionId(`https://www.notion.so/acme/Tasks-${dbId}?v=${viewId}`)).toBe(
      '11111111-1111-4111-8111-111111111111',
    );
    expect(normalizeNotionId(`https://www.notion.so/acme/Tasks-${dbId}?v=${viewId}&p=${peekId}&pm=s`)).toBe(
      '33333333-3333-4333-8333-333333333333',
    );
    expect(normalizeNotionId(`https://www.notion.so/acme/Guide-${dbId}#${blockId}`)).toBe(
      '11111111-1111-4111-8111-111111111111',
    );
  });

  it('formats IPv6 ::1 host with brackets in buildDualLinks', () => {
    const id = '11111111-1111-4111-8111-111111111111';
    const links = buildDualLinks(id, '::1', 4321);
    expect(links.localUrl).toBe(`http://[::1]:4321/page/${id}`);
    expect(buildDualLinks(id, '[::1]', 4321).localUrl).toBe(`http://[::1]:4321/page/${id}`);
  });

  it('preserves exported markdown file across case-only page title rename (Alpha -> alpha)', () => {
    const home = makeTempHome('nv-export-case-');
    const outDir = path.join(home, 'exported');
    fs.mkdirSync(outDir, { recursive: true });
    expect(typeof detectDirectoryCaseInsensitive(outDir)).toBe('boolean');
    const { config, vault } = openTestVault('default');
    const pid = '11111111-1111-4111-8111-111111111111';
    vault.upsertPage(makeSeedPage({ id: pid, title: 'Alpha', localMarkdown: 'First' }));
    const view = AgentReadView.open(config);
    onTestFinished(() => view.close());
    const opts = { outDir, redacted: true, uiHost: '127.0.0.1', uiPort: 4321, language: 'en' as const };
    const platSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    onTestFinished(() => platSpy.mockRestore());
    exportRedactedVault(view, opts);
    vault.upsertPage(makeSeedPage({ id: pid, title: 'alpha', localMarkdown: 'Second' }));
    exportRedactedVault(view, opts);
    const files = fs.readdirSync(path.join(outDir, 'pages'));
    expect(files).toHaveLength(1);
    expect(fs.readFileSync(path.join(outDir, 'pages', files[0] ?? ''), 'utf8')).toContain('Second');
  });

  it('preserves isDatabaseRow and databaseId when syncing a virtual DB row card on demand', () => {
    makeTempHome('nv-ondemand-row-');
    const { vault } = openTestVault('default');
    const dbId = '00000000-0000-4000-8000-00000000db01';
    const cardId = '00000000-0000-4000-8000-00000000ca01';
    const now = '2026-12-26T00:00:00.000Z';
    vault.refreshDatabaseSnapshot({
      id: dbId,
      pageId: null,
      title: 'Sprint',
      schema: { title: { name: 'Task', type: 'title' }, status: { name: 'Status', type: 'status' } },
      syncedAt: now,
      rows: [
        {
          id: cardId,
          databaseId: dbId,
          pageId: cardId,
          title: 'Card 1',
          properties: { status: 'Doing' },
          remoteEditedAt: now,
          syncedAt: now,
        },
      ],
    });
    const snap: RemotePageSnapshot = {
      id: cardId,
      parentId: dbId,
      title: 'Card 1',
      markdown: 'Card body details',
      childPageIds: [],
      linkedPageIds: [],
      assets: [],
      databases: [],
      version: 1,
      remoteEditedAt: now,
      deleted: false,
      icon: null,
      cover: null,
      origin: 'https://www.notion.so',
    };
    applySnapshotToVault(vault, snap, { scopeId: null, isDatabaseRow: false, databaseId: null });
    expect(vault.getPage(cardId)?.isDatabaseRow).toBe(true);
    expect(vault.getPage(cardId)?.databaseId).toBe(dbId);
  });

  it('queries full database table without upstream last_edited_time filter when dbDepth is recent_days', async () => {
    const rawBodies: string[] = [];
    const dbId = '22222222-2222-4222-8222-222222222222';
    const responses = new Map<string, unknown>([
      [
        `https://api.notion.com/v1/databases/${dbId}`,
        { title: [], properties: { Name: { id: 'title', type: 'title' } } },
      ],
      [
        `https://api.notion.com/v1/databases/${dbId}/query`,
        {
          results: [
            {
              id: '11111111-1111-4111-8111-111111111111',
              last_edited_time: '2020-01-01T00:00:00.000Z',
              properties: {},
            },
          ],
          has_more: false,
        },
      ],
    ]);
    const official = new OfficialApiDriver({
      apiToken: 'secret_test',
      rateLimitMs: 0,
      timeoutMs: 5000,
      fetchImpl: async (url, init) => {
        const req = new Request(url, init);
        rawBodies.push(await req.text());
        return new Response(JSON.stringify(responses.get(req.url) ?? {}), { status: 200 });
      },
    });
    const snap = await official.fetchDatabase(
      { id: dbId, blockId: 'b1', viewIds: ['v1'], title: 'DB', schema: {} },
      { dbDepth: 'recent_days', dbDays: 7 },
    );
    expect(snap.rows).toHaveLength(1);
    expect(rawBodies[1]).toBe(JSON.stringify({ page_size: 100 }));
  });

  it('queries session database without date_is_after filter on recent_days', async () => {
    const queryBodies: string[] = [];
    const rowId = '11111111-1111-4111-8111-111111111111';
    const dbId = '22222222-2222-4222-8222-222222222222';
    const viewId = '33333333-3333-4333-8333-333333333333';
    const client = new SessionClient({
      origin: 'https://www.notion.so',
      tokenV2: 'tok',
      rateLimitMs: 0,
      timeoutMs: 5000,
      fetchImpl: async (url, init) => {
        const req = new Request(url, init);
        queryBodies.push(await req.text());
        return new Response(
          JSON.stringify({
            recordMap: {
              block: {
                [rowId]: { value: { id: rowId, type: 'page', alive: true, properties: { title: [['Old Row']] } } },
              },
              collection: {},
            },
            result: { reducerResults: { collection_group_results: { blockIds: [rowId], hasMore: false, total: 1 } } },
          }),
          { status: 200 },
        );
      },
    });
    const res = await fetchSessionDatabase(
      client,
      undefined,
      {
        id: dbId,
        blockId: 'b1',
        viewIds: [viewId],
        title: 'DB',
        schema: { title: { name: 'Name', type: 'title' } },
        views: [makeStubTableView(viewId)],
      },
      { dbDepth: 'recent_days', dbDays: 30 },
    );
    expect(res.rows).toHaveLength(1);
    expect(queryBodies[0]).not.toContain('date_is_after');
  });

  it('derives per-page space_id in SessionDriver.fetchPage on multi-workspace accounts', async () => {
    const { driver, pageB, spaceB, seenSpaceHeaders } = buildMultiSpaceSessionHarness();
    await driver.verifyAuth();
    const snap = await driver.fetchPage(pageB);
    expect(snap.title).toBe('Space B Doc');
    expect(seenSpaceHeaders.at(-1)).toBe(spaceB);
  });

  it('isolates BrowserLoginManager per-run cleanup on cancel + restart and pins target profile', async () => {
    makeTempHome('nv-browser-race-');
    initProfileFiles('company-a');
    initProfileFiles('company-b');
    let activeCfg = loadConfig({ profile: 'company-a' }, process.cwd(), { loadCredentials: false });
    const harness = buildRaceLoginHarness();
    const startLogin = () =>
      harness.mgr.start({
        getConfig: () => activeCfg,
        reloadConfig: () => undefined,
        serverName: 'main',
        origin: 'https://www.notion.so',
      });
    startLogin();
    await Promise.resolve();
    const cancelPromise = harness.mgr.cancel();
    activeCfg = loadConfig({ profile: 'company-b' }, process.cwd(), { loadCredentials: false });
    startLogin();
    activeCfg = loadConfig({ profile: 'company-a' }, process.cwd(), { loadCredentials: false });
    harness.releaseRun1();
    await cancelPromise;
    await vi.waitFor(() => expect(harness.mgr.getSnapshot().status).toBe('connected'));
    expect(harness.children[0]?.wasKilled()).toBe(true);
    expect(harness.cleanedDirs).toEqual(['/tmp/nv-run-1', '/tmp/nv-run-2']);
    const credB = loadConfig({ profile: 'company-b' }, process.cwd(), { loadCredentials: false }).paths.credentialsFile;
    const credA = loadConfig({ profile: 'company-a' }, process.cwd(), { loadCredentials: false }).paths.credentialsFile;
    expect(fs.readFileSync(credB, 'utf8')).toContain('dpapi:synthetic-session-token-1234567890');
    expect(fs.readFileSync(credA, 'utf8')).toBe('{}\n');
  });

  it('rescans page text assets into assets-private when a page-level hidden-user override is set', () => {
    makeTempHome('nv-override-asset-');
    const { config, vault } = openTestVault('default');
    const pid = '00000000-0000-4000-8000-000000009901';
    const uid = '00000000-0000-4000-8000-000000009902';
    const sha = 'e'.repeat(64);
    const fileName = `${sha}.txt`;
    fs.mkdirSync(config.paths.publicAssetsDir, { recursive: true });
    fs.writeFileSync(path.join(config.paths.publicAssetsDir, fileName), 'Contact Dana Scully directly.', 'utf8');
    vault.upsertUsers([
      {
        id: uid,
        name: 'Dana Scully',
        email: 'dana@example.test',
        avatarUrl: null,
        updatedAt: '2026-12-26T00:00:00.000Z',
      },
    ]);
    vault.upsertPage(makeSeedPage({ id: pid, title: 'Case File', localMarkdown: 'See attached.' }));
    seedAssetFixture(vault, {
      id: 'dana-note',
      pageId: pid,
      sourceUrl: 'https://example.test/case.txt',
      originalName: 'case.txt',
      mime: 'text/plain',
      ext: '.txt',
      sha256: sha,
      sizeBytes: 29,
      isSecret: false,
      status: 'saved',
      storageZone: 'public',
      fileName,
      lastError: null,
      updatedAt: '2026-12-26T00:00:00.000Z',
    });
    vault.setPageUserOverride(pid, uid, 'hide');
    reconcileAssetsForPage(vault, config.paths, pid);
    expect(fs.existsSync(path.join(config.paths.publicAssetsDir, fileName))).toBe(false);
    expect(fs.existsSync(path.join(config.paths.privateAssetsDir, fileName))).toBe(true);
  });

  it.each([
    [
      'https://www.notion.so/acme/Roadmap-00000000000040008000000000001010?v=00000000000040008000000000002022#00000000000040008000000000003001',
      {
        id: '00000000-0000-4000-8000-000000001010',
        viewId: '00000000-0000-4000-8000-000000002022',
        blockId: '00000000-0000-4000-8000-000000003001',
      },
    ],
    [
      'https://acme.notion.site/Board-00000000000040008000000000001010?p=00000000000040008000000000009999&pm=s#block-blk-callout-1',
      { id: '00000000-0000-4000-8000-000000009999', blockId: 'blk-callout-1' },
    ],
    ['00000000-0000-4000-8000-000000001010', { id: '00000000-0000-4000-8000-000000001010' }],
    ['architecture search query', null],
  ] as const)('parses offline Notion URL target %s', (raw, expected) => {
    expect(parseNotionUrlTarget(raw)).toEqual(expected);
  });

  it('resolves nvault open offline across local company profiles with view and block anchors', async () => {
    makeTempHome('nv-open-cli-');
    initProfileFiles('acme-corp');
    initProfileFiles('globex-labs');
    const globexCfg = loadConfig({ profile: 'globex-labs' });
    const globexVault = new VaultStore(globexCfg.paths.vaultDbFile);
    onTestFinished(() => globexVault.close());
    const pageId = '00000000-0000-4000-8000-000000005101';
    globexVault.upsertPage(makeSeedPage({ id: pageId, title: 'Globex Spec' }));
    const activeCfg = resolveSafeConfig(parseArgs(['open', pageId]));
    const outs: string[] = [];
    const errs: string[] = [];
    const io = { out: (s: string) => void outs.push(s), err: (s: string) => void errs.push(s) };
    const url =
      'https://www.notion.so/globex/Spec-00000000000040008000000000005101' +
      '?v=00000000000040008000000000005202#00000000000040008000000000005303';
    const launched: string[] = [];
    const code = await handleOpen(parseArgs(['open', url, '--json']), activeCfg, {
      io,
      launchWindow: (localUrl) => {
        launched.push(localUrl);
        return true;
      },
    });
    expect(code).toBe(EXIT_OK);
    expect(launched).toEqual([
      `http://127.0.0.1:4321/page/${pageId}?v=00000000-0000-4000-8000-000000005202#block-00000000-0000-4000-8000-000000005303`,
    ]);
    expect(outs[0]).toContain('"profile": "globex-labs"');
    expect(await handleOpen(parseArgs(['open', 'not-a-notion-url']), activeCfg, { io })).toBe(EXIT_USAGE);
    expect(
      await handleOpen(parseArgs(['open', '00000000-0000-4000-8000-00000000ffff', '--no-browser']), activeCfg, { io }),
    ).toBe(EXIT_NOT_FOUND);
  });

  it('masks locked page titles and uses stored page origin in nvault open', async () => {
    makeTempHome('nv-open-locked-');
    initProfileFiles('acme-corp');
    initProfileFiles('globex-labs');
    const globexCfg = loadConfig({ profile: 'globex-labs' });
    const globexVault = new VaultStore(globexCfg.paths.vaultDbFile);
    onTestFinished(() => globexVault.close());
    const lockedId = '00000000-0000-4000-8000-000000007701';
    globexVault.upsertPage(
      makeSeedPage({
        id: lockedId,
        title: 'Private Acquisition Deal',
        secretLock: 'page',
        origin: 'https://globex.notion.site',
      }),
    );
    const activeCfg = resolveSafeConfig(parseArgs(['open', lockedId]));
    const outs: string[] = [];
    const io = { out: (s: string) => void outs.push(s) };
    const code = await handleOpen(parseArgs(['open', lockedId, '--no-browser', '--json']), activeCfg, { io });
    expect(code).toBe(EXIT_OK);
    const raw: unknown = JSON.parse(outs[0] ?? '{}');
    const parsed = z
      .object({ id: z.string(), title: z.string(), profile: z.string(), notionUrl: z.string(), opened: z.boolean() })
      .parse(raw);
    expect(parsed.title).toBe('[SECRET PAGE]');
    expect(parsed.title).not.toContain('Acquisition');
    expect(parsed.profile).toBe('globex-labs');
    expect(parsed.notionUrl).toBe('https://globex.notion.site/00000000000040008000000000007701');
    expect(parsed.opened).toBe(false);
  });

  it('reports opened false when running server rejects profile switch during nvault open', async () => {
    makeTempHome('nv-open-switch-fail-');
    initProfileFiles('acme-corp');
    initProfileFiles('globex-labs');
    const globexCfg = loadConfig({ profile: 'globex-labs' });
    const globexVault = new VaultStore(globexCfg.paths.vaultDbFile);
    onTestFinished(() => globexVault.close());
    const pageId = '00000000-0000-4000-8000-000000007702';
    globexVault.upsertPage(makeSeedPage({ id: pageId, title: 'Public Roadmap' }));
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const req = new Request(input, init);
      return buildMockSwitchFailureResponse(req.url);
    });
    onTestFinished(() => fetchSpy.mockRestore());
    const activeCfg = resolveSafeConfig(parseArgs(['open', pageId]));
    const outs: string[] = [];
    const code = await handleOpen(parseArgs(['open', pageId, '--json']), activeCfg, {
      io: { out: (s: string) => void outs.push(s) },
    });
    expect(code).toBe(EXIT_OK);
    const raw: unknown = JSON.parse(outs[0] ?? '{}');
    const parsed = z.object({ opened: z.boolean(), profile: z.string() }).parse(raw);
    expect(parsed.profile).toBe('globex-labs');
    expect(parsed.opened).toBe(false);
  });

  it('renames implicit first-run default profile and keeps active runtime alive on collision', () => {
    makeTempHome('nv-first-run-rename-');
    const initialCfg = loadConfig({}, process.cwd(), { ignoreUndecryptableDpapi: true });
    expect(initialCfg.profileFileExists).toBe(false);
    const registry = new ProfileRuntimeRegistry(initialCfg, '127.0.0.1', () => 4321);
    onTestFinished(() => void registry.closeAll());
    initProfileFiles('company-b');
    expect(() => registry.rename('default', 'company-b')).toThrow(ConfigError);
    expect(registry.getActive().profileName).toBe('default');
    const renamed = registry.rename('default', 'company-a', 'Company A');
    expect(renamed.profile).toBe('company-a');
    expect(registry.getActive().profileName).toBe('company-a');
    expect(listProfiles().map((p) => p.name)).toEqual(['company-a', 'company-b']);
  });

  it('normalizes case-insensitive bindings and preserves external directory modes', () => {
    const home = makeTempHome('nv-bind-case-');
    const extBase = fs.mkdtempSync(path.join(os.tmpdir(), 'nv-ext-shared-'));
    onTestFinished(() => fs.rmSync(extBase, { recursive: true, force: true }));
    fs.chmodSync(extBase, 0o755);
    const beforeMode = fs.statSync(extBase).mode & 0o777;
    ensurePrivateDir(extBase);
    const afterMode = fs.statSync(extBase).mode & 0o777;
    expect(afterMode).toBe(beforeMode);
    expect(normalizeBindDirKey('/Users/Alice/Work/Repo/', 'darwin')).toBe('/users/alice/work/repo');
    expect(normalizeBindDirKey('/home/Alice/Work/Repo/', 'linux')).toBe('/home/Alice/Work/Repo');
    expect(fs.existsSync(home)).toBe(true);
  });
});

const MOCK_SWITCH_RESPONSES = new Map<string, { body: unknown; status: number }>([
  ['http://127.0.0.1:4321/api/health', { body: { ok: true, app: 'notion-vault', profile: 'acme-corp' }, status: 200 }],
]);

const buildMockSwitchFailureResponse = (url: string): Response => {
  const entry = MOCK_SWITCH_RESPONSES.get(url) ?? { body: { error: 'switch failed' }, status: 500 };
  return new Response(JSON.stringify(entry.body), { status: entry.status });
};

const makeStubTableView = (id: string) => ({
  id,
  name: 'All',
  type: 'table',
  position: 0,
  wrapCells: false,
  properties: [],
  sorts: [],
  filter: null,
  groupBy: null,
});

const buildMultiSpaceSessionHarness = () => {
  const spaceA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const spaceB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const pageB = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const childB = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const seenSpaceHeaders: (string | null)[] = [];
  const payloads = new Map<string, unknown>([
    [
      'https://www.notion.so/api/v3/loadUserContent',
      { recordMap: { space: { [spaceA]: { value: { id: spaceA } } }, notion_user: {} } },
    ],
    [
      'https://www.notion.so/api/v3/loadPageChunk',
      {
        cursor: { stack: [] },
        recordMap: {
          block: {
            [pageB]: {
              value: {
                id: pageB,
                type: 'page',
                space_id: spaceB,
                content: [childB],
                properties: { title: [['Space B Doc']] },
              },
            },
          },
        },
      },
    ],
    [
      'https://www.notion.so/api/v3/syncRecordValuesMain',
      {
        recordMap: {
          block: {
            [childB]: { value: { id: childB, type: 'text', space_id: spaceB, properties: { title: [['Hello']] } } },
          },
        },
      },
    ],
  ]);
  const driver = new SessionDriver({
    origin: 'https://www.notion.so',
    tokenV2: 'tok',
    rateLimitMs: 0,
    timeoutMs: 5000,
    fetchImpl: async (url, init) => {
      const req = new Request(url, init);
      seenSpaceHeaders.push(req.headers.get('x-notion-space-id'));
      return new Response(JSON.stringify(payloads.get(req.url) ?? { recordMap: {} }), { status: 200 });
    },
  });
  return { driver, pageB, spaceB, seenSpaceHeaders };
};

const buildRaceLoginHarness = () => {
  const children: ReturnType<typeof makeFakeChild>[] = [];
  const cleanedDirs: (string | null)[] = [];
  let releaseRun1!: () => void;
  const gate1 = new Promise<void>((resolve) => {
    releaseRun1 = resolve;
  });
  const gatesByPort = new Map<number, Promise<void>>([[9223, gate1]]);
  let runIdx = 0;
  const mgr = new BrowserLoginManager({
    findChromiumBinary: () => '/fake/chrome',
    pickFreePort: async () => 9222 + ++runIdx,
    makeTempDir: () => `/tmp/nv-run-${runIdx}`,
    spawnBrowser: () => {
      const c = makeFakeChild();
      children.push(c);
      return c;
    },
    waitForDebuggerUrl: async (port) => {
      await (gatesByPort.get(port) ?? Promise.resolve());
      return 'ws://127.0.0.1/devtools';
    },
    openWebSocket: async () => makeFakeSocket(),
    readCookie: async () => 'dpapi:synthetic-session-token-1234567890',
    verifySession: async () => ({ ok: true, userName: 'Alice', workspaceId: 'ws-b' }),
    sleep: async () => undefined,
    cleanupDir: (d) => cleanedDirs.push(d),
  });
  return { mgr, children, cleanedDirs, releaseRun1 };
};
