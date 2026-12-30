import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const loadDist = async (rel) => import(pathToFileURL(path.join(REPO_ROOT, 'dist', rel)).href);

const NOW = '2026-12-28T10:00:00.000Z';
const EARLIER = '2026-12-20T08:30:00.000Z';

const makePage = (overrides) => ({
  scopeId: null,
  parentId: null,
  isDatabaseRow: false,
  databaseId: null,
  isFavorite: false,
  secretLock: 'none',
  isNotionLocked: false,
  agentHint: '',
  remoteVersion: 1,
  remoteCreatedAt: EARLIER,
  remoteEditedAt: NOW,
  createdBy: 'Alice Novak',
  lastEditedBy: 'Bob Carter',
  syncedAt: NOW,
  syncStatus: 'synced',
  lastError: null,
  icon: null,
  cover: null,
  origin: 'https://www.notion.so',
  position: 0,
  viewedAt: NOW,
  baseMarkdown: '',
  localMarkdown: '',
  remoteMarkdown: '',
  ...overrides,
});

const stubDriver = {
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

const RICH_MD = [
  'Intro with link to [Reference Page](notion-page:spec-page).',
  '',
  ':::callout 💡',
  'Important layout verification note on synthetic data.',
  ':::',
  '',
  ':::toggle Build details',
  'Inside collapsible block with `inline-code`.',
  ':::',
  '',
  ':::columns',
  ':::column',
  '### Left Column',
  '- Item one',
  '- Item two',
  ':::',
  ':::column',
  '### Right Column',
  '- Item three',
  '- Item four',
  ':::',
  ':::',
  '',
  '| Component | Status | Note |',
  '| --- | --- | --- |',
  '| Badge | Done | Center aligned |',
  '| TableFrame | Done | Unified border |',
  '',
  '```java',
  'public class HealthCheck {',
  '    private final String endpoint = "https://example.invalid/api/health";',
  '    public boolean ok() { return endpoint.startsWith("https://"); }',
  '}',
  '```',
  '',
  '```text',
  'API_TOKEN=synthetic-fake-token-1234567890abcdef',
  '```',
  '',
  ':::database db-embedded',
].join('\n');

const DB_SCHEMA = {
  title: { name: 'Task', type: 'title' },
  status: {
    name: 'Status',
    type: 'status',
    options: [
      { id: 'st-todo', name: 'To Do', color: 'gray' },
      { id: 'st-prog', name: 'In Progress', color: 'blue' },
      { id: 'st-done', name: 'Done', color: 'green' },
    ],
    groups: [
      { id: 'g-1', name: 'To-do', color: 'gray', optionIds: ['st-todo'] },
      { id: 'g-2', name: 'In progress', color: 'blue', optionIds: ['st-prog'] },
      { id: 'g-3', name: 'Complete', color: 'green', optionIds: ['st-done'] },
    ],
  },
  priority: {
    name: 'Priority',
    type: 'select',
    options: [
      { id: 'p-hi', name: 'High', color: 'red' },
      { id: 'p-md', name: 'Medium', color: 'yellow' },
      { id: 'p-lo', name: 'Low', color: 'green' },
    ],
  },
  tags: {
    name: 'Tags',
    type: 'multi_select',
    options: [
      { id: 't-ui', name: 'UI', color: 'purple' },
      { id: 't-tbl', name: 'Tables', color: 'orange' },
      { id: 't-sec', name: 'Privacy', color: 'pink' },
    ],
  },
  owner: { name: 'Assignee', type: 'person' },
  done: { name: 'Completed', type: 'checkbox' },
  due: { name: 'Due Date', type: 'date' },
  link: { name: 'Reference URL', type: 'url' },
  note: { name: 'Notes', type: 'text' },
};

const seedLayoutDb = (vault) => {
  vault.refreshDatabaseSnapshot({
    id: 'db-main',
    pageId: 'db-page',
    title: 'Releases and Tasks',
    schema: DB_SCHEMA,
    syncedAt: NOW,
    rows: [
      {
        id: 'row-1',
        databaseId: 'db-main',
        pageId: 'synced-card',
        title: 'Table and chip verification',
        properties: {
          title: 'Table and chip verification',
          status: 'In Progress',
          priority: 'High',
          tags: 'UI, Tables',
          owner: 'Alice Novak',
          done: 'false',
          due: '2026-12-28',
          link: 'https://example.invalid/very/long/path/that/must/truncate/cleanly/inside/fixed/width/column',
          note:
            'Long single-line description without wrapping to verify ' +
            'clean ellipsis truncation inside a fixed-width column.',
        },
        remoteEditedAt: NOW,
        syncedAt: NOW,
      },
      {
        id: 'row-2',
        databaseId: 'db-main',
        pageId: 'unsynced-card-1',
        title: 'Archived Card #42',
        properties: {
          title: 'Archived Card #42',
          status: 'Done',
          priority: 'Medium',
          tags: 'Privacy',
          owner: 'Alice Novak, Bob Carter',
          done: 'true',
          due: '2026-12-29',
          link: 'https://example.invalid/archive/42',
          note: 'Linked to [Interface Architecture](notion-page:spec-page).',
        },
        remoteEditedAt: NOW,
        syncedAt: NOW,
      },
      {
        id: 'row-3',
        databaseId: 'db-main',
        pageId: 'unsynced-card-2',
        title: 'Prepare Release 0.2',
        properties: {
          title: 'Prepare Release 0.2',
          status: 'To Do',
          priority: 'Low',
          tags: 'UI',
          owner: 'Carol Diaz',
          done: 'false',
          due: '2026-12-30',
          link: 'https://example.invalid/release/0-2',
          note: 'Short status note.',
        },
        remoteEditedAt: EARLIER,
        syncedAt: NOW,
      },
    ],
  });
  vault.replaceDatabaseRowPeople('db-main', [
    { rowId: 'row-1', personIds: { owner: ['u-1'] } },
    { rowId: 'row-2', personIds: { owner: ['u-1', 'u-2'] } },
    { rowId: 'row-3', personIds: { owner: ['u-3'] } },
  ]);
  vault.replaceDatabaseViews('db-main', [
    {
      id: 'v-table',
      position: 0,
      name: 'Table',
      type: 'table',
      wrapCells: false,
      sorts: [],
      filter: null,
      groupBy: null,
      properties: [
        { property: 'title', visible: true, width: 230, wrap: false },
        { property: 'status', visible: true, width: 130, wrap: false },
        { property: 'priority', visible: true, width: 120, wrap: false },
        { property: 'tags', visible: true, width: 170, wrap: false },
        { property: 'owner', visible: true, width: 250, wrap: false },
        { property: 'done', visible: true, width: 84, wrap: false },
        { property: 'due', visible: true, width: 120, wrap: false },
        { property: 'link', visible: true, width: 210, wrap: false },
        { property: 'note', visible: true, width: 220, wrap: false },
      ],
    },
    {
      id: 'v-board',
      position: 1,
      name: 'Board',
      type: 'board',
      wrapCells: true,
      sorts: [],
      filter: null,
      cardSize: 'medium',
      groupBy: { property: 'status', statusGroupBy: 'option', colorColumns: true, hiddenValues: ['Done'] },
      properties: [
        { property: 'title', visible: true },
        { property: 'priority', visible: true },
        { property: 'tags', visible: true },
        { property: 'owner', visible: true },
      ],
    },
    {
      id: 'v-list',
      position: 2,
      name: 'List',
      type: 'list',
      wrapCells: false,
      sorts: [],
      filter: null,
      groupBy: null,
      properties: [
        { property: 'title', visible: true },
        { property: 'status', visible: true },
        { property: 'owner', visible: true },
      ],
    },
    {
      id: 'v-gallery',
      position: 3,
      name: 'Gallery',
      type: 'gallery',
      wrapCells: true,
      sorts: [],
      filter: null,
      groupBy: null,
      properties: [
        { property: 'title', visible: true },
        { property: 'status', visible: true },
        { property: 'tags', visible: true },
        { property: 'owner', visible: true },
      ],
    },
    {
      id: 'v-cal',
      position: 4,
      name: 'Calendar',
      type: 'calendar',
      wrapCells: true,
      sorts: [],
      filter: null,
      groupBy: null,
      properties: [{ property: 'title', visible: true }],
    },
  ]);
};

const seedLayoutVault = (vault) => {
  vault.upsertUsers([
    { id: 'u-1', name: 'Alice Novak', email: 'alice@example.invalid', avatarUrl: null, updatedAt: NOW },
    { id: 'u-2', name: 'Bob Carter', email: 'bob@example.invalid', avatarUrl: null, updatedAt: NOW },
    { id: 'u-3', name: 'Carol Diaz', email: 'carol@example.invalid', avatarUrl: null, updatedAt: NOW },
  ]);
  vault.setUserSecret('u-1', true);
  vault.ensureUserPseudonym('u-1');
  vault.setUserAliases('u-1', ['A. Novak', 'Alice N.']);
  vault.upsertPage(
    makePage({
      id: 'db-page',
      title: 'Releases and Tasks',
      icon: '🗂️',
      isFavorite: true,
      baseMarkdown: ':::database db-main',
      localMarkdown: ':::database db-main',
      remoteMarkdown: ':::database db-main',
    }),
  );
  vault.upsertPageLayout('db-page', { pageType: 'collection_view_page', isFullWidth: true });
  vault.upsertPage(
    makePage({
      id: 'spec-page',
      title: 'Interface Architecture',
      icon: '📐',
      isFavorite: true,
      baseMarkdown: RICH_MD,
      localMarkdown: RICH_MD,
      remoteMarkdown: RICH_MD,
    }),
  );
  vault.upsertPage(
    makePage({
      id: 'child-page',
      parentId: 'spec-page',
      title: 'Nested Child Note',
      icon: '📝',
      baseMarkdown: 'Nested note for library tree verification.',
      localMarkdown: 'Nested note for library tree verification.',
      remoteMarkdown: 'Nested note for library tree verification.',
    }),
  );
  vault.upsertPage(
    makePage({
      id: 'synced-card',
      parentId: 'db-page',
      isDatabaseRow: true,
      databaseId: 'db-main',
      title: 'Table and chip verification',
      icon: '✅',
      baseMarkdown: 'Synced card body with comments.',
      localMarkdown: 'Synced card body with comments.',
      remoteMarkdown: 'Synced card body with comments.',
    }),
  );
  vault.upsertPage(
    makePage({
      id: 'err-page',
      title: 'Page with Sync Error',
      syncStatus: 'error',
      lastError: 'Simulated timeout',
      baseMarkdown: 'Test',
      localMarkdown: 'Test',
      remoteMarkdown: 'Test',
    }),
  );
  const fakeToken = 'synthetic-fake-token-1234567890abcdef';
  const tokStart = RICH_MD.indexOf(fakeToken);
  vault.replaceFindingsForPage('spec-page', [
    {
      id: 'f-1',
      pageId: 'spec-page',
      kind: 'api_key',
      fingerprint: 'fp-synthetic-1',
      preview: 'API_TOKEN=synt...cdef',
      secretValue: fakeToken,
      startOffset: tokStart,
      endOffset: tokStart + fakeToken.length,
      createdAt: NOW,
    },
  ]);
  vault.replacePageDiscussions('synced-card', [
    {
      id: 'disc-top-1',
      pageId: 'synced-card',
      blockId: 'synced-card',
      context: null,
      resolved: false,
      position: 0,
      comments: [
        {
          id: 'c-1',
          discussionId: 'disc-top-1',
          pageId: 'synced-card',
          authorId: 'u-1',
          authorName: 'Alice Novak',
          markdown: 'Verify alignment for **PERSON_01**.',
          createdAt: NOW,
          editedAt: null,
          position: 0,
        },
      ],
    },
  ]);
  seedLayoutDb(vault);
  vault.refreshDatabaseSnapshot({
    id: 'db-embedded',
    pageId: 'spec-page',
    title: 'Embedded Table',
    schema: { title: { name: 'Title', type: 'title' }, status: DB_SCHEMA.status, owner: DB_SCHEMA.owner },
    syncedAt: NOW,
    rows: [
      {
        id: 'er-1',
        databaseId: 'db-embedded',
        pageId: 'synced-card',
        title: 'Linked Task',
        properties: { title: 'Linked Task', status: 'Done', owner: 'Alice Novak' },
        remoteEditedAt: NOW,
        syncedAt: NOW,
      },
    ],
  });
  vault.replaceDatabaseRowPeople('db-embedded', [{ rowId: 'er-1', personIds: { owner: ['u-1'] } }]);
  vault.setWorkspaceNav({
    favoriteIds: ['db-page', 'spec-page'],
    sharedRootIds: ['db-page', 'spec-page', 'err-page'],
    privateRootIds: [],
  });
  vault.recordSyncRun({
    id: 'run-1',
    startedAt: EARLIER,
    finishedAt: NOW,
    mode: 'scope',
    syncedCount: 4,
    skippedCount: 12,
    divergedCount: 0,
    errorCount: 1,
  });
};

const runGeometryChecks = (assert, checks) => {
  for (const c of checks) assert(c.ok, `${c.name}: ${JSON.stringify(c.detail)}`);
};

const measureChipDelta = async (page) =>
  page.evaluate(() => {
    const chips = [...document.querySelectorAll('[data-person-chip]')].map((chip) => {
      const mids = [...chip.children].map((el) => {
        const r = el.getBoundingClientRect();
        return r.top + r.height / 2;
      });
      return mids.length > 1 ? Math.max(...mids) - Math.min(...mids) : 0;
    });
    return { count: chips.length, worstDelta: Math.round(Math.max(0, ...chips) * 100) / 100 };
  });

const measureTableAlign = async (page) =>
  page.evaluate(() => {
    const table = document.querySelector('table');
    if (!table) return { ok: false, reason: 'no table' };
    const ths = [...table.querySelectorAll('thead th')];
    const tds = [...table.querySelectorAll('tbody tr:first-child td')];
    if (ths.length === 0 || tds.length !== ths.length) return { ok: false, th: ths.length, td: tds.length };
    const deltas = ths.map((th, i) => {
      const tr = th.getBoundingClientRect();
      const dr = tds[i].getBoundingClientRect();
      return Math.max(Math.abs(tr.left - dr.left), Math.abs(tr.width - dr.width));
    });
    const maxColDelta = Math.round(Math.max(...deltas) * 100) / 100;
    return { ok: maxColDelta <= 1.5, maxColDelta };
  });

const captureLayoutScreens = async (page, serverUrl, dir, assert) => {
  const checks = [];
  const noOverflow = async (label) => {
    const res = await page.evaluate(() => ({ s: document.documentElement.scrollWidth, w: window.innerWidth }));
    checks.push({ name: `${label}:no-horiz-overflow`, ok: res.s <= res.w + 1, detail: res });
  };
  await page.goto(`${serverUrl}/page/db-page?v=v-table`, { waitUntil: 'networkidle' });
  await page.waitForSelector('table');
  await page.waitForTimeout(200);
  await page.screenshot({ path: path.join(dir, '01-fullpage-db-table.png') });
  await noOverflow('01-table');
  const chip1 = await measureChipDelta(page);
  checks.push({ name: '01-table:chip-delta<=1.5', ok: chip1.worstDelta <= 1.5, detail: chip1 });
  const tbl1 = await measureTableAlign(page);
  checks.push({ name: '01-table:header-cell-align', ok: tbl1.ok, detail: tbl1 });
  const trunc = await page.evaluate(() => {
    const ths = [...document.querySelectorAll('table thead th')];
    const rows = [...document.querySelectorAll('table tbody tr')];
    const noteIdx = ths.findIndex((t) => (t.textContent ?? '').includes('Notes'));
    const linkIdx = ths.findIndex((t) => (t.textContent ?? '').includes('Reference URL'));
    const noteEl = rows
      .map((r) => r.querySelectorAll('td')[noteIdx]?.querySelector('span'))
      .find((s) => (s?.textContent ?? '').includes('Long single-line'));
    const linkEl = rows
      .map((r) => r.querySelectorAll('td')[linkIdx]?.querySelector('a'))
      .find((a) => (a?.textContent ?? '').includes('very/long/path'));
    const clipped = ths.filter((th) => {
      const tr = th.getBoundingClientRect();
      return [...th.querySelectorAll('button')].some((b) => b.getBoundingClientRect().right > tr.right + 1);
    }).length;
    return {
      noteOk: (noteEl?.scrollWidth ?? 0) > (noteEl?.clientWidth ?? 0),
      linkOk: (linkEl?.scrollWidth ?? 0) > (linkEl?.clientWidth ?? 0),
      clipped,
    };
  });
  checks.push({
    name: '01-table:trunc-and-no-clip',
    ok: trunc.noteOk && trunc.linkOk && trunc.clipped === 0,
    detail: trunc,
  });
  await page.locator('#ai-view-toggle').click();
  await page.waitForSelector('#ai-view-bar');
  await page.waitForTimeout(200);
  await page.screenshot({ path: path.join(dir, '02-fullpage-db-table-ai.png') });
  const aiOk = await page.evaluate(() => {
    const hdr = document.querySelectorAll('table thead button[title*="AI"]').length;
    const chip = document.querySelectorAll('table tbody [data-toggle-person-secret]').length;
    const text = document.querySelector('table')?.textContent ?? '';
    return { hdr, chip, hasP01: text.includes('PERSON_01'), hasAlice: text.includes('Alice Novak') };
  });
  checks.push({
    name: '02-table-ai:clean',
    ok: aiOk.hdr === 0 && aiOk.chip === 0 && aiOk.hasP01 && !aiOk.hasAlice,
    detail: aiOk,
  });
  await page.locator('#ai-view-toggle').click();
  await page.getByRole('tab', { name: 'Board' }).click();
  await page.waitForSelector('[data-board-column]');
  await page.screenshot({ path: path.join(dir, '03-fullpage-db-board.png') });
  await noOverflow('03-board');
  await page.getByRole('tab', { name: 'List' }).click();
  await page.waitForTimeout(150);
  await page.screenshot({ path: path.join(dir, '04-db-list-view.png') });
  await page.getByRole('tab', { name: 'Gallery' }).click();
  await page.waitForTimeout(150);
  await page.screenshot({ path: path.join(dir, '05-db-gallery-view.png') });
  await page.getByRole('tab', { name: 'Calendar' }).click();
  await page.waitForTimeout(150);
  await page.screenshot({ path: path.join(dir, '06-db-calendar-view.png') });
  await page.goto(`${serverUrl}/page/synced-card`, { waitUntil: 'networkidle' });
  await page.waitForSelector('#page-properties');
  await page.waitForTimeout(150);
  await page.screenshot({ path: path.join(dir, '07-row-card-human.png') });
  const chipCard = await measureChipDelta(page);
  checks.push({ name: '07-card:chip-delta<=1.5', ok: chipCard.worstDelta <= 1.5, detail: chipCard });
  const propDelta = await page.evaluate(() => {
    const sec = document.querySelector('#page-properties');
    if (!sec) return 99;
    const rows = [...sec.children]
      .filter((el) => el.children.length === 2)
      .filter((el) => el.children[1].getBoundingClientRect().height <= 30)
      .map((row) => {
        const a = row.children[0].getBoundingClientRect();
        const b = row.children[1].getBoundingClientRect();
        return Math.abs(a.top + a.height / 2 - (b.top + b.height / 2));
      });
    return Math.round(Math.max(0, ...rows) * 100) / 100;
  });
  checks.push({ name: '07-card:prop-align<=3', ok: propDelta <= 3, detail: propDelta });
  await page.locator('#ai-view-toggle').click();
  await page.waitForSelector('#ai-view-bar');
  await page.screenshot({ path: path.join(dir, '08-row-card-ai.png') });
  await page.goto(`${serverUrl}/page/spec-page`, { waitUntil: 'networkidle' });
  await page.waitForSelector('#page-title');
  await page.waitForTimeout(200);
  await page.screenshot({ path: path.join(dir, '09-rich-reader-page.png'), fullPage: true });
  await page.locator('#open-library').click();
  await page.waitForSelector('#library-view table');
  await page.screenshot({ path: path.join(dir, '10-library-view.png') });
  checks.push({
    name: '10-library:header-cell-align',
    ok: (await measureTableAlign(page)).ok,
    detail: await measureTableAlign(page),
  });
  await page.locator('#open-sync-map').click();
  await page.waitForSelector('#sync-map-view table');
  await page.screenshot({ path: path.join(dir, '11-sync-map-view.png') });
  const statOver = await page.evaluate(
    () =>
      [...document.querySelectorAll('#sync-map-view .grid > div')].filter((c) => c.scrollWidth > c.clientWidth + 1)
        .length,
  );
  checks.push({ name: '11-sync-map:stat-overflow', ok: statOver === 0, detail: statOver });
  await page.locator('#open-privacy').click();
  await page.waitForSelector('#privacy-findings-tab table');
  await page.locator('#privacy-findings-type').click();
  await page.waitForSelector('[role="listbox"]');
  await page.waitForTimeout(150);
  await page.screenshot({ path: path.join(dir, '12-privacy-findings-dropdown.png') });
  const selDelta = await page.evaluate(() => {
    const t = document.querySelector('#privacy-findings-type')?.getBoundingClientRect().width ?? 0;
    const p = document.querySelector('[role="listbox"]')?.parentElement?.getBoundingClientRect().width ?? 0;
    return Math.round(Math.abs(t - p) * 10) / 10;
  });
  checks.push({ name: '12-privacy:select-width<=4', ok: selDelta <= 4, detail: selDelta });
  await page.keyboard.press('Escape');
  await page.getByRole('tab', { name: 'People' }).click();
  await page.waitForSelector('[data-person-row="u-1"]');
  await page.locator('[data-person-row="u-1"]').click();
  await page.waitForSelector('#privacy-person-detail');
  await page.screenshot({ path: path.join(dir, '13-privacy-people-detail.png') });
  await page.goto(`${serverUrl}/page/db-page?v=v-table`, { waitUntil: 'networkidle' });
  await page.waitForSelector('table');
  await page.locator('#theme-toggle').click();
  await page.waitForTimeout(200);
  await page.screenshot({ path: path.join(dir, '14-dark-mode-table.png') });
  const chipDark = await measureChipDelta(page);
  checks.push({ name: '14-dark:chip-delta<=1.5', ok: chipDark.worstDelta <= 1.5, detail: chipDark });
  await page.locator('#theme-toggle').click();
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.waitForTimeout(200);
  await page.screenshot({ path: path.join(dir, '15-narrow-1280-table.png') });
  await noOverflow('15-narrow-1280');
  runGeometryChecks(assert, checks);
  return checks;
};

export const scenarioUiLayoutAndGeometry = async (_page, state) => {
  const dir = path.join(state.evidenceDir, 'ui-layout-and-geometry');
  fs.mkdirSync(dir, { recursive: true });
  const loader = await loadDist('config/loader.js');
  const store = await loadDist('storage/vaultStore.js');
  const srvMod = await loadDist('ui/server.js');
  const browserMod = await loadDist('ui/appBrowser.js');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nvault-verify-layout-'));
  const prevHome = process.env.NOTION_VAULT_HOME;
  process.env.NOTION_VAULT_HOME = tmpDir;
  let server;
  let browser;
  const assert = (cond, msg) => {
    if (!cond) throw new Error(msg);
  };
  try {
    loader.initProfileFiles('default');
    const initCfg = loader.loadConfig({ profile: 'default' });
    loader.updateProfileLanguage(initCfg, 'en');
    loader.saveServerAuth(initCfg, {
      serverName: 'main',
      kind: 'session',
      creds: { tokenV2: 'synthetic-layout-token' },
      origin: 'https://www.notion.so',
    });
    const config = loader.loadConfig({ profile: 'default' });
    const vault = new store.VaultStore(config.paths.vaultDbFile);
    seedLayoutVault(vault);
    vault.close();
    server = await srvMod.startUiServer({
      config,
      host: '127.0.0.1',
      port: 0,
      openApp: false,
      driverOverride: stubDriver,
    });
    const executablePath = browserMod.findBrowserExecutable();
    browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    const errs = [];
    page.on('pageerror', (e) => errs.push(String(e)));
    page.on('console', (m) => {
      if (m.type() === 'error') errs.push(m.text());
    });
    const checks = await captureLayoutScreens(page, server.url, dir, assert);
    assert(errs.length === 0, `Console/page errors: ${errs.join(' | ')}`);
    const screenshots = fs.readdirSync(dir).filter((f) => f.endsWith('.png'));
    const proof = { screenshots: screenshots.length, checksPassed: checks.length, checks };
    fs.writeFileSync(path.join(dir, 'proof.json'), JSON.stringify(proof, null, 2), 'utf8');
    return {
      scenario: 'ui-layout-and-geometry',
      ok: true,
      screenshots: screenshots.length,
      checksPassed: checks.length,
    };
  } finally {
    await browser?.close();
    await server?.close();
    if (prevHome === undefined) delete process.env.NOTION_VAULT_HOME;
    else process.env.NOTION_VAULT_HOME = prevHome;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
};
