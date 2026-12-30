import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const loadDist = async (rel) => import(pathToFileURL(path.join(REPO_ROOT, 'dist', rel)).href);
const NOW = '2026-12-29T02:00:00.000Z';

const slowOfflineDriver = {
  kind: 'session',
  origin: 'https://www.notion.so',
  verifyAuth: async () => ({ ok: true, userName: 'Preview User' }),
  listRootScopes: async () => [],
  checkVersions: async () => new Map(),
  fetchPage: async () => {
    await new Promise((r) => setTimeout(r, 8000));
    throw new Error('offline');
  },
  fetchDatabase: async () => {
    throw new Error('offline');
  },
  resolveAssetDownloads: async () => new Map(),
  fetchPageHistory: async () => [],
};

const timedGet = async (url) => {
  const t0 = performance.now();
  const res = await fetch(url);
  const text = await res.text();
  return {
    status: res.status,
    bytes: Buffer.byteLength(text, 'utf8'),
    ms: Math.round((performance.now() - t0) * 100) / 100,
    json: JSON.parse(text),
  };
};

const withTempServer = async (seedFn, bodyFn) => {
  const loader = await loadDist('config/loader.js');
  const store = await loadDist('storage/vaultStore.js');
  const blocks = await loadDist('storage/vaultBlocks.js');
  const srvMod = await loadDist('ui/server.js');
  const browserMod = await loadDist('ui/appBrowser.js');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nvault-verify-ext-'));
  const prevHome = process.env.NOTION_VAULT_HOME;
  process.env.NOTION_VAULT_HOME = tmpDir;
  let server;
  let browser;
  try {
    loader.initProfileFiles('default');
    const initCfg = loader.loadConfig({ profile: 'default' });
    loader.updateProfileLanguage(initCfg, 'en');
    loader.saveServerAuth(initCfg, {
      serverName: 'main',
      kind: 'session',
      creds: { tokenV2: 'synthetic-verify-token' },
      origin: 'https://www.notion.so',
    });
    const config = loader.loadConfig({ profile: 'default' });
    const vault = new store.VaultStore(config.paths.vaultDbFile);
    seedFn(vault, blocks);
    vault.close();
    server = await srvMod.startUiServer({
      config,
      host: '127.0.0.1',
      port: 0,
      openApp: false,
      driverOverride: slowOfflineDriver,
    });
    const executablePath = browserMod.findBrowserExecutable();
    browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    return await bodyFn(page, server.url);
  } finally {
    await browser?.close();
    await server?.close();
    if (prevHome === undefined) delete process.env.NOTION_VAULT_HOME;
    else process.env.NOTION_VAULT_HOME = prevHome;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
};

const seedScale5000 = (vault, blocks) => {
  const total = 5000;
  vault.upsertUsers([
    { id: 'u-1', name: 'Alice Novak', email: 'alice@example.invalid', avatarUrl: null, updatedAt: NOW },
    { id: 'u-2', name: 'Alice Novak', email: 'alice.two@example.invalid', avatarUrl: null, updatedAt: NOW },
    { id: 'u-3', name: 'Bob Carter', email: 'bob@example.invalid', avatarUrl: null, updatedAt: NOW },
  ]);
  vault.setUserSecret('u-1', true);
  vault.ensureUserPseudonym('u-1');
  vault.setUserAliases('u-1', ['A. Novak']);
  const prefixes = ['Meeting Notes', 'Specification', 'Release Plan', 'Retrospective', 'Verification Plan'];
  const favIds = [];
  vault.runInTransaction(() => {
    for (let i = 0; i < total; i += 1) {
      const num = String(i + 1).padStart(4, '0');
      const id = `p-${num}`;
      const isFav = i < 13;
      if (isFav) favIds.push(id);
      let body = `Entry mentioning Alice Novak (#${num}).`;
      if (i % 10 === 0) body = `Email-only contact: alice@example.invalid (#${num}).`;
      else if (i % 10 === 1) body = `Note signed with alias A. Novak (#${num}).`;
      vault.upsertPage({
        id,
        scopeId: null,
        parentId: null,
        title: `${prefixes[i % prefixes.length]} #${num}`,
        isDatabaseRow: false,
        databaseId: null,
        isFavorite: isFav,
        secretLock: 'none',
        isNotionLocked: false,
        agentHint: '',
        remoteVersion: 1,
        remoteCreatedAt: NOW,
        remoteEditedAt: NOW,
        createdBy: i % 10 === 2 ? 'Alice Novak' : 'Bob Carter',
        lastEditedBy: 'Bob Carter',
        syncedAt: NOW,
        syncStatus: 'synced',
        lastError: null,
        icon: null,
        cover: null,
        origin: 'https://www.notion.so',
        position: i,
        viewedAt: null,
        baseMarkdown: body,
        localMarkdown: body,
        remoteMarkdown: body,
      });
      if (i % 10 === 2) vault.setPageAuthors(id, 'u-1', 'u-3');
    }
    vault.refreshDatabaseSnapshot({
      id: 'db-team',
      pageId: 'p-0001',
      title: 'Team',
      schema: { title: { name: 'Name', type: 'title' }, owner: { name: 'Owner', type: 'person' } },
      syncedAt: NOW,
      rows: [
        {
          id: 'r-1',
          databaseId: 'db-team',
          pageId: 'p-0002',
          title: 'Task',
          properties: { title: 'Task', owner: 'Alice Novak' },
          remoteEditedAt: NOW,
          syncedAt: NOW,
        },
      ],
    });
    vault.replaceDatabaseRowPeople('db-team', [{ rowId: 'r-1', personIds: { owner: ['u-1'] } }]);
    blocks.setBlockHiddenRecord(vault.db, 'p-0001', 'blk-hidden-101', true);
    blocks.setBlockHiddenRecord(vault.db, 'p-0002', 'blk-hidden-202', true);
    vault.setWorkspaceNav({ favoriteIds: favIds, sharedRootIds: favIds, privateRootIds: [] });
  });
};

const assertScaleMetrics = (metrics) => {
  const checks = [
    [metrics.aliceMentionCount === 5000, `Expected 5000 mentions, got ${metrics.aliceMentionCount}`],
    [metrics.aliceInlinePreviewLen === 20, `Expected preview 20, got ${metrics.aliceInlinePreviewLen}`],
    [metrics.peopleBytes <= 25000, `People payload too large: ${metrics.peopleBytes}`],
    [metrics.pagesEmailTotal === 500, `Expected 500 email mentions, got ${metrics.pagesEmailTotal}`],
    [metrics.stateWarmMs <= 250, `Warm /api/state too slow: ${metrics.stateWarmMs}ms`],
    [metrics.pages1Ms <= 100, `Person pages too slow: ${metrics.pages1Ms}ms`],
    [metrics.dbMs <= 100, `Database route too slow: ${metrics.dbMs}ms`],
  ];
  for (const [ok, msg] of checks) {
    if (!ok) throw new Error(msg);
  }
};

export const scenarioScale5000 = async (_page, state) => {
  const dir = path.join(state.evidenceDir, 'scale-and-pagination-5000');
  fs.mkdirSync(dir, { recursive: true });
  return withTempServer(seedScale5000, async (page, serverUrl) => {
    const stateCold = await timedGet(`${serverUrl}/api/state`);
    const stateWarm = await timedGet(`${serverUrl}/api/state`);
    await timedGet(`${serverUrl}/api/privacy/people`);
    const peopleWarm = await timedGet(`${serverUrl}/api/privacy/people`);
    const pages1 = await timedGet(`${serverUrl}/api/privacy/people/u-1/pages?page=1&pageSize=20`);
    const pagesEmail = await timedGet(`${serverUrl}/api/privacy/people/u-1/pages?role=email&page=1&pageSize=20`);
    const dbRes = await timedGet(`${serverUrl}/api/databases/db-team?limit=20&offset=0`);
    const alice = peopleWarm.json.users.find((u) => u.id === 'u-1');
    const metrics = {
      stateColdMs: stateCold.ms,
      stateWarmMs: stateWarm.ms,
      peopleWarmMs: peopleWarm.ms,
      peopleBytes: peopleWarm.bytes,
      aliceMentionCount: alice?.mentionCount,
      aliceInlinePreviewLen: alice?.pages?.length,
      pages1Ms: pages1.ms,
      pages1Total: pages1.json.total,
      pagesEmailTotal: pagesEmail.json.total,
      dbMs: dbRes.ms,
    };
    assertScaleMetrics(metrics);
    await page.goto(serverUrl, { waitUntil: 'networkidle' });
    await page.locator('#toggle-all-favorites').waitFor({ state: 'visible' });
    await page.locator('#toggle-all-favorites').click();
    await page.waitForTimeout(150);
    await page.screenshot({ path: path.join(dir, '04-sidebar-13-favorites.png') });
    await page.locator('#open-privacy').click();
    await page.getByRole('tab', { name: 'People' }).click();
    await page.waitForSelector('[data-person-row="u-1"]');
    await page.locator('[data-person-row="u-1"]').click();
    await page.waitForSelector('#privacy-person-mentions');
    await page.waitForTimeout(350);
    await page.screenshot({ path: path.join(dir, '01-people-5000-mentions.png') });
    await page.locator('#privacy-person-pages-role').click();
    await page.getByRole('option', { name: 'Email' }).click();
    await page.waitForTimeout(350);
    await page.screenshot({ path: path.join(dir, '02-people-5000-email-filtered.png') });
    await page.getByRole('tab', { name: 'Pages & blocks' }).click();
    await page.waitForSelector('#privacy-hidden-blocks');
    await page.waitForTimeout(250);
    await page.screenshot({ path: path.join(dir, '03-privacy-hidden-blocks.png') });
    fs.writeFileSync(path.join(dir, 'proof.json'), JSON.stringify(metrics, null, 2), 'utf8');
    return { scenario: 'scale-and-pagination-5000', ok: true, ...metrics };
  });
};

const seedBoardsAndOndemand = (vault) => {
  vault.upsertUsers([
    { id: 'u-1', name: 'Alice Novak', email: 'alice@example.invalid', avatarUrl: null, updatedAt: NOW },
  ]);
  vault.setUserSecret('u-1', true);
  vault.ensureUserPseudonym('u-1');
  vault.upsertPage({
    id: 'host-archive',
    scopeId: null,
    parentId: null,
    title: 'Large Task Archive',
    isDatabaseRow: false,
    databaseId: null,
    isFavorite: false,
    secretLock: 'none',
    isNotionLocked: false,
    agentHint: '',
    remoteVersion: 1,
    remoteCreatedAt: NOW,
    remoteEditedAt: NOW,
    createdBy: 'Alice Novak',
    lastEditedBy: 'Alice Novak',
    syncedAt: NOW,
    syncStatus: 'synced',
    lastError: null,
    icon: '🗄️',
    cover: null,
    origin: 'https://www.notion.so',
    position: 0,
    viewedAt: null,
    baseMarkdown: ':::database db-arch',
    localMarkdown: ':::database db-arch',
    remoteMarkdown: ':::database db-arch',
  });
  vault.upsertPageLayout('host-archive', { pageType: 'collection_view_page', isFullWidth: true });
  vault.refreshDatabaseSnapshot({
    id: 'db-arch',
    pageId: 'host-archive',
    title: 'Large Task Archive',
    schema: {
      title: { name: 'Task', type: 'title' },
      status: {
        name: 'Status',
        type: 'status',
        options: [
          { id: 's1', name: 'In Progress', color: 'blue' },
          { id: 's2', name: 'Done', color: 'green' },
        ],
      },
      owner: { name: 'Assignee', type: 'person' },
      summary: { name: 'Summary', type: 'text' },
    },
    syncedAt: NOW,
    rows: [
      {
        id: 'arch-row-1',
        databaseId: 'db-arch',
        pageId: 'unsynced-card-1',
        title: 'Archived Card #42',
        properties: {
          title: 'Archived Card #42',
          status: 'Done',
          owner: 'Alice Novak',
          summary: 'Opens instantaneously with all properties.',
        },
        remoteEditedAt: NOW,
        syncedAt: NOW,
      },
    ],
  });
  vault.replaceDatabaseRowPeople('db-arch', [{ rowId: 'arch-row-1', personIds: { owner: ['u-1'] } }]);
  vault.replaceDatabaseViews('db-arch', [
    {
      id: 'v-b',
      position: 0,
      name: 'Board',
      type: 'board',
      wrapCells: true,
      sorts: [],
      filter: null,
      groupBy: { property: 'status', statusGroupBy: 'option', colorColumns: true, hiddenValues: ['In Progress'] },
      properties: [
        { property: 'title', visible: true },
        { property: 'owner', visible: true },
      ],
    },
  ]);
  vault.setWorkspaceNav({ favoriteIds: [], sharedRootIds: ['host-archive'], privateRootIds: [] });
};

export const scenarioBoardsCommentsOndemand = async (_page, state) => {
  const dir = path.join(state.evidenceDir, 'boards-comments-ondemand');
  fs.mkdirSync(dir, { recursive: true });
  const launcherPath = path.join(REPO_ROOT, 'dist', 'ui', 'desktopLauncher.js');
  const bootPath = path.join(REPO_ROOT, 'assets', 'boot.html');
  if (!fs.existsSync(launcherPath) || !fs.existsSync(bootPath)) {
    throw new Error('Desktop launcher artifacts missing');
  }
  const t0 = performance.now();
  const ver = spawnSync(process.execPath, [state.cliEntry, '--version'], { encoding: 'utf8', timeout: 10_000 });
  const cliColdMs = Math.round((performance.now() - t0) * 100) / 100;
  if (ver.status !== 0 || cliColdMs > 3000) {
    throw new Error(`CLI cold --version check failed: status=${ver.status} ms=${cliColdMs}`);
  }
  return withTempServer(seedBoardsAndOndemand, async (page, serverUrl) => {
    await page.goto(`${serverUrl}/page/host-archive`, { waitUntil: 'networkidle' });
    await page.locator('[data-board-hidden-columns] button').first().click();
    await page.locator('[data-board-column="In Progress"]').waitFor({ state: 'visible' });
    await page.getByRole('link', { name: 'Archived Card #42' }).click();
    await page.waitForSelector('#page-properties');
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(dir, 'ondemand-card-human.png') });
    await page.locator('#ai-view-toggle').click();
    await page.waitForSelector('#ai-view-bar');
    await page.waitForTimeout(200);
    const aiText = await page.locator('#page-properties').innerText();
    const spinnerVisible = await page
      .locator('#page-properties ~ *')
      .filter({ hasText: 'Loading card content' })
      .count();
    if (!aiText.includes('PERSON_01') || aiText.includes('Alice Novak')) {
      throw new Error(`AI view virtual card redaction failed: ${aiText}`);
    }
    if (spinnerVisible > 0) throw new Error('On-demand loading spinner remained visible in AI view');
    await page.screenshot({ path: path.join(dir, 'ondemand-card-ai.png') });
    const proof = { cliColdMs, boardHiddenDrawerOk: true, aiRedacted: true, spinnerClearedInAi: true };
    fs.writeFileSync(path.join(dir, 'proof.json'), JSON.stringify(proof, null, 2), 'utf8');
    return { scenario: 'boards-comments-ondemand', ok: true, ...proof };
  });
};
