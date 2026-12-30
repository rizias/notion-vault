import type { Browser, Locator, Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import { initProfileFiles, loadConfig } from '../../src/config/loader.js';
import { packageMeta } from '../../src/skills/setup.js';
import { VaultStore } from '../../src/storage/vaultStore.js';
import { readNavigationEntry } from '../../src/ui/web/features/state/appRoute.ts';
import { createE2eApp, launchTestBrowser } from '../helpers/browserHarness.js';
import { makeSeedPage, seedAssetFixture } from '../helpers/seedFixtures.js';

const PAGE_A = '00000000-0000-4000-8000-000000000101';
const PAGE_B = '00000000-0000-4000-8000-000000000102';
const DB_PAGE = '00000000-0000-4000-8000-000000000401';
const DB_ID = '00000000-0000-4000-8000-000000000402';
const VIEW_BOARD = '00000000-0000-4000-8000-000000000403';
const VIEW_TABLE = '00000000-0000-4000-8000-000000000404';

const seedFullWidthRoadmap = (vault: VaultStore) => {
  const rowId = '00000000-0000-4000-8000-000000000405';
  const nestedId = '00000000-0000-4000-8000-000000000406';
  const orphanId = '00000000-0000-4000-8000-000000000407';
  const extraRootId = '00000000-0000-4000-8000-000000000408';
  const inaccessibleStubId = '00000000-0000-4000-8000-000000000409';
  const now = '2026-12-26T00:00:00.000Z';
  const statuses = ['Open', 'Done'];
  const rows = Array.from({ length: 52 }, (_, i) => ({
    id: `r-${i}`,
    databaseId: DB_ID,
    pageId: `rp-${i}`,
    title: `Task ${String(i + 1).padStart(2, '0')}`,
    properties: { status: statuses[i % 2] ?? 'Open', hiddenNote: `Note ${i}` },
    remoteEditedAt: now,
    syncedAt: now,
  }));
  vault.setWorkspaceNav({ favoriteIds: [], sharedRootIds: [DB_PAGE], privateRootIds: [] });
  vault.upsertPage(makeSeedPage({ id: DB_PAGE, title: 'Roadmap', localMarkdown: `:::database ${DB_ID}` }));
  vault.upsertPageLayout(DB_PAGE, { pageType: 'collection_view_page', isFullWidth: true });
  vault.upsertPage(makeSeedPage({ id: rowId, title: 'Row 01', isDatabaseRow: true, databaseId: DB_ID }));
  vault.upsertPage(makeSeedPage({ id: nestedId, title: 'Card Subpage', parentId: rowId }));
  vault.upsertPage(makeSeedPage({ id: orphanId, title: 'Orphan Note', parentId: 'missing-parent' }));
  vault.upsertPage(makeSeedPage({ id: extraRootId, title: 'Teamspace Root', parentId: 'team-parent' }));
  vault.upsertPage(
    makeSeedPage({
      id: inaccessibleStubId,
      title: 'Blocked Stub',
      parentId: null,
      syncStatus: 'inaccessible',
      lastError: 'HTTP 403',
    }),
  );
  vault.refreshDatabaseSnapshot({
    id: DB_ID,
    pageId: DB_PAGE,
    title: 'Roadmap',
    schema: {
      title: { name: 'Task', type: 'title' },
      status: { name: 'Status', type: 'status', options: [{ name: 'Open', color: 'blue' }] },
      hiddenNote: { name: 'Secret Note', type: 'text' },
    },
    syncedAt: now,
    rows,
  });
  vault.replaceDatabaseViews(DB_ID, [
    {
      id: VIEW_BOARD,
      name: 'Kanban',
      type: 'board',
      position: 0,
      wrapCells: true,
      properties: [{ property: 'title', visible: true }],
      sorts: [],
      filter: null,
      groupBy: { property: 'status' },
    },
    {
      id: VIEW_TABLE,
      name: 'Grid',
      type: 'table',
      position: 1,
      wrapCells: false,
      properties: [
        { property: 'title', visible: true, width: 240 },
        { property: 'status', visible: true, width: 150 },
        { property: 'hiddenNote', visible: false },
      ],
      sorts: [],
      filter: null,
      groupBy: null,
    },
  ]);
};

let browser: Browser;

beforeAll(async () => {
  browser = await launchTestBrowser();
}, 30_000);

afterAll(async () => {
  await browser.close();
});

describe('e2e: workspace startup, navigation, and live multi-profile switching', () => {
  it('shows sign-in onboarding only when signed out with zero pages', async () => {
    const app = await createE2eApp(browser, { language: 'en', authenticated: false });
    onTestFinished(() => app.close());
    await app.page.goto(`${app.server.url}/`);
    await app.page.locator('#empty-onboarding').waitFor({ state: 'visible' });
    expect(await app.page.locator('#empty-browser-login').isVisible()).toBe(true);
    expect(await app.page.locator('#empty-ready').isVisible()).toBe(false);
    expect(await app.page.locator('#sidebar-github-link').getAttribute('href')).toBe(
      'https://github.com/rizias/notion-vault',
    );
    expect(await app.page.locator('#sidebar-github-link-version').textContent()).toBe(`v${packageMeta().version}`);
    expect(await app.page.locator('#onboarding-github-link').getAttribute('href')).toBe(
      'https://github.com/rizias/notion-vault',
    );
    expect(await app.page.locator('#onboarding-github-link-version').textContent()).toBe(`v${packageMeta().version}`);
    app.assertClean();
  });

  it('navigates Library, pages, history buttons, and Ctrl+K search cleanly', async () => {
    const app = await createE2eApp(browser, {
      language: 'en',
      authenticated: true,
      seed: ({ vault }) => {
        vault.upsertPage(makeSeedPage({ id: PAGE_A, title: 'Architecture Doc' }));
        vault.upsertPage(makeSeedPage({ id: PAGE_B, title: 'Deployment Runbook', position: 1 }));
      },
    });
    onTestFinished(() => app.close());
    await app.page.goto(`${app.server.url}/`);
    await app.page.locator('#library-view a', { hasText: 'Architecture Doc' }).click();
    await app.page.locator('#page-title', { hasText: 'Architecture Doc' }).waitFor({ state: 'visible' });
    await app.page.locator('#page-tree a', { hasText: 'Deployment Runbook' }).click();
    await app.page.locator('#page-title', { hasText: 'Deployment Runbook' }).waitFor({ state: 'visible' });
    await app.page.locator('#nav-back-btn').click();
    await app.page.locator('#page-title', { hasText: 'Architecture Doc' }).waitFor({ state: 'visible' });
    await app.page.keyboard.press('Control+k');
    await app.page.locator('#search-modal [cmdk-input]').fill('Deployment');
    await app.page.locator('#search-modal [cmdk-item]', { hasText: 'Deployment Runbook' }).click();
    await app.page.locator('#page-title', { hasText: 'Deployment Runbook' }).waitFor({ state: 'visible' });
    expect(app.page.url()).toContain(`/page/${PAGE_B}`);
    app.assertClean();
  });

  it('creates and switches isolated company profiles live from sidebar', async () => {
    const app = await createE2eApp(browser, {
      language: 'en',
      authenticated: true,
      seed: ({ vault }) => {
        vault.upsertPage(makeSeedPage({ id: PAGE_A, title: 'Company A Page' }));
      },
    });
    onTestFinished(() => app.close());
    await app.page.goto(`${app.server.url}/`);
    await app.page.locator('#library-view a', { hasText: 'Company A Page' }).waitFor({ state: 'visible' });
    await app.page.locator('#profile-switcher-btn').click();
    await app.page.locator('#profile-menu input[type="text"]').fill('company-b');
    await app.page.locator('#profile-menu button[type="submit"]').click();
    await app.page.locator('#active-profile-label', { hasText: 'company-b' }).waitFor({ state: 'visible' });
    expect(await app.page.locator('#page-tree a', { hasText: 'Company A Page' }).count()).toBe(0);
    expect(loadConfig().profileName).toBe('company-b');
    await app.page.locator('#settings-close').click();
    await app.page.locator('#profile-switcher-btn').click();
    await app.page.locator('#profile-menu [data-profile-row="default"]').click();
    await app.page.locator('#page-tree a', { hasText: 'Company A Page' }).waitFor({ state: 'visible' });
    app.assertClean();
  });

  it('renders full-width views with ?v= sync and hides DB-card subpages from sidebar and Library', async () => {
    const app = await createE2eApp(browser, {
      language: 'en',
      authenticated: true,
      seed: ({ vault }) => seedFullWidthRoadmap(vault),
    });
    onTestFinished(() => app.close());
    await app.page.goto(`${app.server.url}/`);
    await app.page.locator('#library-view').waitFor({ state: 'visible' });
    expect(await app.page.locator('#page-tree [data-tree-group="scopes"]').count()).toBe(0);
    expect(await app.page.locator('#page-tree [data-tree-group="shared"]').innerText()).toContain('Teamspace Root');
    expect(await app.page.locator('#page-tree').innerText()).not.toContain('Blocked Stub');
    expect(await app.page.locator('#page-tree').innerText()).not.toContain('Card Subpage');
    expect(await app.page.locator('#library-view').innerText()).not.toContain('Orphan Note');
    await app.page.locator('[data-filter="errors"]').click();
    await app.page.locator('#sync-map-view').waitFor({ state: 'visible' });
    await app.page.locator('#sync-map-view tbody').getByText('Blocked Stub').waitFor({ state: 'visible' });
    expect(await app.page.locator('aside nav [data-active="true"]').count()).toBe(1);
    expect(await app.page.locator('[data-filter="errors"]').getAttribute('data-active')).toBe('true');
    await app.page.goto(`${app.server.url}/page/${DB_PAGE}?v=${VIEW_TABLE}`);
    await app.page.locator('.nv-db-embed table').waitFor({ state: 'visible' });
    expect(await app.page.locator('.nv-db-embed [role="tab"]').allInnerTexts()).toEqual(['Kanban', 'Grid']);
    expect(await app.page.locator('.nv-db-embed tbody tr').count()).toBe(52);
    expect(await app.page.locator('.nv-db-embed thead th').count()).toBe(2);
    expect(await app.page.locator('.nv-db-embed').getByPlaceholder('Filter rows...').isVisible()).toBe(true);
    await app.page.locator('.nv-db-embed [role="tab"]', { hasText: 'Kanban' }).click();
    expect(app.page.url()).toContain(`v=${VIEW_BOARD}`);
    app.assertClean();
  });
});

const UNSYNCED_VIEWS_PAGE = '00000000-0000-4000-8000-000000000421';
const UNSYNCED_VIEWS_DB = '00000000-0000-4000-8000-000000000422';
const MIXED_VIEWS_PAGE = '00000000-0000-4000-8000-000000000423';
const MIXED_VIEWS_DB = '00000000-0000-4000-8000-000000000424';

const makeRow = (id: string, dbId: string, pageId: string, title: string, now: string) => ({
  id,
  databaseId: dbId,
  pageId,
  title,
  properties: {},
  remoteEditedAt: now,
  syncedAt: now,
});

const makeView = (id: string, name: string, type: string, position: number) => ({
  id,
  name,
  type,
  position,
  wrapCells: true,
  properties: [],
  sorts: [],
  filter: null,
  groupBy: null,
});

const seedHonestViewsPages = (vault: VaultStore) => {
  const now = '2026-12-26T00:00:00.000Z';
  vault.upsertPage(
    makeSeedPage({ id: UNSYNCED_VIEWS_PAGE, title: 'No Views', localMarkdown: `:::database ${UNSYNCED_VIEWS_DB}` }),
  );
  vault.refreshDatabaseSnapshot({
    id: UNSYNCED_VIEWS_DB,
    pageId: UNSYNCED_VIEWS_PAGE,
    title: 'No Views',
    schema: { title: { name: 'Name', type: 'title' } },
    syncedAt: now,
    rows: [makeRow('u1', UNSYNCED_VIEWS_DB, 'up1', 'Row', now)],
  });
  vault.upsertPage(
    makeSeedPage({ id: MIXED_VIEWS_PAGE, title: 'Mixed Views', localMarkdown: `:::database ${MIXED_VIEWS_DB}` }),
  );
  vault.refreshDatabaseSnapshot({
    id: MIXED_VIEWS_DB,
    pageId: MIXED_VIEWS_PAGE,
    title: 'Mixed Views',
    schema: { title: { name: 'Name', type: 'title' } },
    syncedAt: now,
    rows: [makeRow('m1', MIXED_VIEWS_DB, 'mp1', 'Item', now)],
  });
  vault.replaceDatabaseViews(MIXED_VIEWS_DB, [
    makeView('vm-t', 'Table', 'table', 0),
    makeView('vm-c', 'Metrics', 'chart', 1),
    makeView('vm-f', 'Intake', 'form_editor', 2),
  ]);
};

const seedInlinePayments = (vault: VaultStore) => {
  const now = '2026-12-01T00:00:00.000Z';
  vault.upsertPage(makeSeedPage({ id: PAGE_A, title: 'Payments', localMarkdown: `Summary\n\n:::database ${DB_ID}` }));
  vault.refreshDatabaseSnapshot({
    id: DB_ID,
    pageId: PAGE_A,
    title: DB_ID,
    schema: {
      title: { name: 'Name', type: 'title' },
      status: { name: 'Status', type: 'select' },
      qty: { name: 'Qty', type: 'number' },
      paid: { name: 'Paid', type: 'checkbox' },
      base: { name: 'Base', type: 'number' },
      tax: { name: 'Tax', type: 'number' },
      total: { name: 'Total', type: 'number' },
      notes: { name: 'Notes', type: 'text' },
    },
    syncedAt: now,
    rows: [
      { ...makeRow('first', DB_ID, 'p1', 'Alpha', now), properties: { status: 'Open', total: '12' } },
      { ...makeRow('second', DB_ID, 'p2', 'Beta', now), properties: { status: 'Done', paid: 'true' } },
    ],
  });
  vault.replaceDatabaseViews(DB_ID, [makeView(VIEW_TABLE, 'Payments', 'table', 0)]);
};

const BOARD_COMMENTS_PAGE = 'pg-board-comments';
const BOARD_COMMENTS_DB = 'db-board-comments';

const makeRowDisc = (pageId: string, discId: string, commId: string, markdown: string, now: string) => ({
  id: discId,
  pageId,
  blockId: pageId,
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
      markdown,
      createdAt: now,
      editedAt: now,
      position: 0,
    },
  ],
});

const seedBoardCommentsAndResize = (vault: VaultStore): void => {
  const now = '2026-12-01T00:00:00.000Z';
  vault.upsertPage(
    makeSeedPage({
      id: BOARD_COMMENTS_PAGE,
      title: 'Board Page',
      localMarkdown: `Overview text\n\n:::database ${BOARD_COMMENTS_DB}`,
    }),
  );
  vault.upsertPage(
    makeSeedPage({ id: 'card-pub', title: 'Card Pub', isDatabaseRow: true, databaseId: BOARD_COMMENTS_DB }),
  );
  vault.upsertPage(
    makeSeedPage({
      id: 'card-lock',
      title: 'Card Lock',
      isDatabaseRow: true,
      databaseId: BOARD_COMMENTS_DB,
      secretLock: 'page',
    }),
  );
  vault.replacePageDiscussions('card-pub', [makeRowDisc('card-pub', 'd-pub', 'c-pub', 'Public note', now)]);
  vault.replacePageDiscussions('card-lock', [makeRowDisc('card-lock', 'd-lock', 'c-lock', 'Private note', now)]);
  vault.refreshDatabaseSnapshot({
    id: BOARD_COMMENTS_DB,
    pageId: BOARD_COMMENTS_PAGE,
    title: 'Initiatives',
    schema: {
      title: { name: 'Name', type: 'title' },
      status: { name: 'Status', type: 'select', options: [{ name: 'Open', color: 'blue' }] },
    },
    syncedAt: now,
    rows: [
      { ...makeRow('r-pub', BOARD_COMMENTS_DB, 'card-pub', 'Card Pub', now), properties: { status: 'Open' } },
      { ...makeRow('r-lock', BOARD_COMMENTS_DB, 'card-lock', 'Card Lock', now), properties: { status: 'Open' } },
    ],
  });
  vault.replaceDatabaseViews(BOARD_COMMENTS_DB, [
    makeView('v-board', 'Board', 'board', 0),
    makeView('v-table', 'Table', 'table', 1),
  ]);
};

const dragColumnHandleRight = async (page: import('playwright-core').Page, colId: string, deltaPx: number) => {
  const handle = page.locator(`[data-col-resize-handle="${colId}"]`).first();
  const hBox = await handle.boundingBox();
  const thBefore = await page.locator('.nv-db-embed thead th').first().boundingBox();
  const startX = (hBox?.x ?? 0) + (hBox?.width ?? 0) / 2;
  const startY = (hBox?.y ?? 0) + (hBox?.height ?? 0) / 2;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX + deltaPx, startY, { steps: 6 });
  await page.mouse.up();
  const thAfter = await page.locator('.nv-db-embed thead th').first().boundingBox();
  return (thAfter?.width ?? 0) - (thBefore?.width ?? 0);
};

const toggleWideModeAndMeasure = async (page: import('playwright-core').Page) => {
  const cardBefore = await page.locator('.nv-db-embed').first().boundingBox();
  await page.locator('[data-db-expand-width="1"]').click();
  await page.locator('article[data-page-width-mode="wide"]').waitFor();
  const cardAfter = await page.locator('.nv-db-embed').first().boundingBox();
  return (cardAfter?.width ?? 0) - (cardBefore?.width ?? 0);
};

const opacity = (locator: Locator) => locator.evaluate((el) => getComputedStyle(el).opacity);

const checkStatusHeader = async (table: Locator) => {
  const status = table.locator('th').filter({ hasText: 'Status' });
  const sort = status.getByTitle('Status');
  const eye = status.getByTitle('Hide from AI');
  const arrow = sort.locator('svg').last();
  expect(await opacity(sort.locator('svg').first())).toBe('0.5');
  expect(await opacity(eye)).toBe('0');
  expect(await opacity(arrow)).toBe('0');
  await status.hover();
  expect(await opacity(eye)).toBe('0.6');
  expect(await opacity(arrow)).toBe('0.6');
  await sort.click();
  await table.locator('tbody').hover();
  expect(await opacity(arrow)).toBe('0.7');
  await status.hover();
  await eye.click();
  const hidden = status.getByTitle('Show to AI');
  await hidden.waitFor();
  await table.locator('tbody').hover();
  expect(await opacity(hidden)).toBe('1');
  await hidden.click();
  await eye.waitFor();
};

describe('e2e: honest database views', () => {
  it('keeps a small inline table compact, retains its only tab and reveals search on demand', async () => {
    const app = await createE2eApp(browser, {
      language: 'en',
      authenticated: true,
      seed: ({ vault }) => seedInlinePayments(vault),
    });
    onTestFinished(() => app.close());
    await app.page.goto(`${app.server.url}/page/${PAGE_A}`);
    const embed = app.page.locator('article[data-page-width-mode="standard"] .nv-db-embed');
    const table = embed.locator('table');
    await table.waitFor({ state: 'visible' });
    expect(await embed.innerText()).not.toContain(DB_ID);
    expect(await embed.locator('strong').count()).toBe(0);
    expect(await embed.getByRole('tab').allInnerTexts()).toEqual(['Payments']);
    expect(await table.locator('thead th').count()).toBe(8);
    expect((await table.boundingBox())?.width).toBeLessThanOrEqual((await embed.boundingBox())?.width ?? 0);
    expect(await embed.locator('[data-db-expand-width="1"]').isVisible()).toBe(true);
    expect(await embed.locator('[data-table-wrap-toggle="1"]').isVisible()).toBe(true);
    await embed.locator('[data-table-reset-widths="1"]').click();
    await checkStatusHeader(table);
    expect(await dragColumnHandleRight(app.page, 'title', 120)).toBeGreaterThan(40);
    expect(await app.page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBe(0);
    await table.locator('[data-col-resize-handle="title"]').dblclick();
    expect((await table.locator('th').first().boundingBox())?.width).toBe(130);
    const filter = embed.getByPlaceholder('Filter rows...');
    expect(await filter.count()).toBe(0);
    await embed.locator('[data-table-filter-toggle="1"]').click();
    expect(await filter.isVisible()).toBe(true);
    await filter.fill('Beta');
    await table.locator('[data-table-row-page-id="p1"]').waitFor({ state: 'detached' });
    expect(await table.locator('tbody tr').count()).toBe(1);
    expect(await table.locator('tbody').innerText()).toContain('Beta');
    app.assertClean();
  });

  it('shows zero fake tabs for unsynced views and flags unsupported view types explicitly', async () => {
    const app = await createE2eApp(browser, {
      language: 'en',
      authenticated: true,
      seed: ({ vault }) => seedHonestViewsPages(vault),
    });
    onTestFinished(() => app.close());
    await app.page.goto(`${app.server.url}/page/${UNSYNCED_VIEWS_PAGE}`);
    await app.page.locator('[data-db-views-unsynced="1"]').waitFor({ state: 'visible' });
    expect(await app.page.locator('.nv-db-embed [role="tab"]').count()).toBe(0);
    await app.page.goto(`${app.server.url}/page/${MIXED_VIEWS_PAGE}`);
    await app.page.locator('.nv-db-embed [role="tab"]').first().waitFor({ state: 'visible' });
    expect(await app.page.locator('.nv-db-embed [role="tab"]').allInnerTexts()).toEqual(['Table', 'Metrics', 'Intake']);
    await app.page.locator('.nv-db-embed [role="tab"]', { hasText: 'Metrics' }).click();
    await app.page.locator('[data-unsupported-view-type="chart"]').waitFor({ state: 'visible' });
    expect(await app.page.locator('[data-unsupported-view-type="chart"] table').count()).toBe(0);
    await app.page.locator('[data-unsupported-raw-toggle="1"]').click();
    await app.page.locator('[data-unsupported-view-type="chart"] table').waitFor({ state: 'visible' });
    await app.page.locator('.nv-db-embed [role="tab"]', { hasText: 'Intake' }).click();
    await app.page.locator('[data-unsupported-view-type="form_editor"]').waitFor({ state: 'visible' });
    app.assertClean();
  });

  it('shows row comment badges respecting AI view and supports table resize, expand, and wrap', async () => {
    const app = await createE2eApp(browser, {
      language: 'en',
      authenticated: true,
      seed: ({ vault }) => seedBoardCommentsAndResize(vault),
    });
    onTestFinished(() => app.close());
    await app.page.goto(`${app.server.url}/page/${BOARD_COMMENTS_PAGE}`);
    await app.page.locator('[data-board-card-page-id="card-pub"] [data-row-comment-count="1"]').waitFor();
    await app.page.locator('[data-board-card-page-id="card-lock"] [data-row-comment-count="1"]').waitFor();
    await app.page.locator('.nv-db-embed [role="tab"]', { hasText: 'Table' }).click();
    await app.page.locator('[data-table-row-page-id="card-pub"] [data-row-comment-count="1"]').waitFor();
    expect(await app.page.locator('.nv-db-embed strong').innerText()).toBe('Initiatives');
    expect(await toggleWideModeAndMeasure(app.page)).toBeGreaterThan(100);
    const firstHeader = app.page.locator('.nv-db-embed thead th').first();
    const initialWidth = (await firstHeader.boundingBox())?.width ?? 0;
    expect(await dragColumnHandleRight(app.page, 'title', 120)).toBeGreaterThan(40);
    await app.page.locator('[data-table-wrap-toggle="1"]').click();
    expect(await app.page.locator('[data-table-wrap-toggle="1"]').getAttribute('aria-pressed')).toBe('false');
    await app.page.reload();
    await app.page.locator('.nv-db-embed [role="tab"]', { hasText: 'Table' }).click();
    await app.page.locator('[data-table-reset-widths="1"]').waitFor();
    expect((await firstHeader.boundingBox())?.width).toBeGreaterThan(initialWidth + 40);
    await app.page.locator('[data-table-reset-widths="1"]').click();
    expect((await firstHeader.boundingBox())?.width).toBe(initialWidth);
    await app.page.locator('#ai-view-toggle').click();
    await app.page.locator('[data-table-row-page-id="card-pub"] [data-row-comment-count="1"]').waitFor();
    expect(await app.page.locator('[data-table-row-page-id="card-lock"] [data-row-comment-count]').count()).toBe(0);
    app.assertClean();
  });

  it('opens profile edit dialog without switching company and reacts to same-page Ctrl+K URLs', async () => {
    const blkA = '00000000-0000-4000-8000-00000000b101';
    const blkB = '00000000-0000-4000-8000-00000000b102';
    const app = await createE2eApp(browser, {
      language: 'en',
      authenticated: true,
      seed: ({ vault }) => seedProfileAndSamePageBlocks(vault, blkA, blkB),
    });
    onTestFinished(() => app.close());
    await app.page.goto(`${app.server.url}/page/${DB_PAGE}?v=${VIEW_TABLE}`);
    await app.page.locator('.nv-db-embed table').waitFor({ state: 'visible' });
    await app.page.locator('#profile-switcher-btn').click();
    await app.page.locator('[data-profile-edit="company-b"]').click();
    await app.page.locator('#profile-edit-name').waitFor({ state: 'visible' });
    expect(await app.page.locator('#profile-edit-name').inputValue()).toBe('company-b');
    expect((await app.page.locator('#active-profile-label').innerText()).trim()).toBe('default');
    await app.page.keyboard.press('Escape');
    const boardNotionUrl = `https://www.notion.so/acme/Roadmap-${DB_PAGE.replaceAll('-', '')}?v=${VIEW_BOARD.replaceAll('-', '')}`;
    await pickCtrlKUrl(app.page, boardNotionUrl);
    await app.page
      .locator(`.nv-db-embed [role="tab"][data-view-id="${VIEW_BOARD}"][aria-selected="true"]`)
      .waitFor({ state: 'visible' });
    await app.page.goto(`${app.server.url}/page/${PAGE_A}#block-${blkA}`);
    await app.page.locator(`#page-content [data-block-id="${blkA}"].nv-locate-flash`).waitFor({ state: 'visible' });
    const secondBlockUrl = `https://www.notion.so/acme/Doc-${PAGE_A.replaceAll('-', '')}#${blkB.replaceAll('-', '')}`;
    await pickCtrlKUrl(app.page, secondBlockUrl);
    await app.page.locator(`#page-content [data-block-id="${blkB}"].nv-locate-flash`).waitFor({ state: 'visible' });
    app.assertClean();
  });

  it('shows unified sync KPIs, paginated file/page diagnostics, and broken asset badges', async () => {
    const app = await createE2eApp(browser, {
      language: 'en',
      authenticated: true,
      seed: ({ vault }) => seedDiagnosticsE2e(vault),
    });
    onTestFinished(() => app.close());
    await app.page.goto(`${app.server.url}/sync-map`);
    await app.page.locator('#sync-map-view').waitFor({ state: 'visible' });
    expect(await app.page.locator('[data-sync-kpi="db-cards"]').innerText()).toContain('2');
    expect(await app.page.locator('[data-sync-kpi="inaccessible"]').innerText()).toContain('1');
    expect(await app.page.locator('[data-sync-kpi="diverged"]').innerText()).toContain('1');
    expect(await app.page.locator('[data-sync-kpi="assets-pending"]').innerText()).toContain('1');
    expect(await app.page.locator('[data-sync-kpi="assets-errors"]').innerText()).toContain('51');
    expect(await app.page.locator('[data-sync-kpi="skipped"]').innerText()).toMatch(/last full sync/i);
    expect(await app.page.locator('[data-sync-kpi="skipped"]').innerText()).toContain('7');
    await app.page.locator('[data-sync-kpi="skipped"]').click();
    await app.page.locator('[data-run-id="run-last"][aria-selected="true"]').waitFor();
    await app.page.locator('[data-sync-kpi="db-cards"]').click();
    await expect.poll(() => app.page.locator('tr[data-kind="page"]').count()).toBe(2);
    await app.page.locator('[data-sync-kpi="assets-errors"]').click();
    await app.page.locator('tr[data-kind="asset"]').first().waitFor({ state: 'visible' });
    expect(await app.page.locator('tr[data-kind="asset"]').count()).toBe(50);
    await app.page.locator('#sync-map-view button', { hasText: /Next/i }).click();
    await app.page.locator('[data-item-id="e2e-err-50"]').waitFor({ state: 'visible' });
    await app.page.locator('[data-sync-kpi="assets-pending"]').click();
    await app.page.locator('[data-item-id="e2e-pend-01"]').waitFor({ state: 'visible' });
    await app.page.locator('[data-sync-kpi="inaccessible"]').click();
    await app.page.locator('[data-item-id="diag-card-inacc"]').waitFor({ state: 'visible' });
    await app.page.locator('[data-sync-kpi="diverged"]').click();
    await app.page.locator('[data-item-id="diag-card-div"]').waitFor({ state: 'visible' });
    await app.page.goto(`${app.server.url}/page/${PAGE_A}`);
    await app.page.locator('[data-asset-error-badge="e2e-err-00"]').waitFor({ state: 'visible' });
    app.assertClean();
  });

  it('tracks top views in history for Alt+Arrow, UI buttons, browser nav, and reloads', async () => {
    const app = await createE2eApp(browser, {
      language: 'en',
      authenticated: true,
      seed: ({ vault }) => seedDiagnosticsE2e(vault),
    });
    onTestFinished(() => app.close());
    await app.page.goto(`${app.server.url}/sync-map`);
    await app.page.locator('#sync-map-view').waitFor({ state: 'visible' });
    await app.page.locator('[data-item-id="e2e-err-00"] a').click();
    await app.page.locator('#page-content').waitFor({ state: 'visible' });
    await app.page.keyboard.press('Alt+ArrowLeft');
    await app.page.locator('#sync-map-view').waitFor({ state: 'visible' });
    await app.page.keyboard.press('Alt+ArrowRight');
    await app.page.locator('#page-content').waitFor({ state: 'visible' });
    await app.page.locator('#nav-back-btn').click();
    await app.page.locator('#sync-map-view').waitFor({ state: 'visible' });
    await app.page.locator('#nav-forward-btn').click();
    await app.page.locator('#page-content').waitFor({ state: 'visible' });
    await app.page.goBack();
    await app.page.locator('#sync-map-view').waitFor({ state: 'visible' });
    await app.page.goForward();
    await app.page.locator('#page-content').waitFor({ state: 'visible' });
    await app.page.goto(`${app.server.url}/sync-map`);
    await app.page.locator('#sync-map-view').waitFor({ state: 'visible' });
    await app.page.goto(`${app.server.url}/privacy`);
    await app.page.locator('#privacy-view').waitFor({ state: 'visible' });
    expect(new URL(app.page.url()).pathname).toBe('/privacy');
    app.assertClean();
  });
});

const seedDiagnosticsE2e = (vault: VaultStore): void => {
  const now = '2026-12-28T00:00:00.000Z';
  vault.upsertPage(makeSeedPage({ id: PAGE_A, title: 'Diag Host', localMarkdown: 'Body text.' }));
  vault.upsertPage(
    makeSeedPage({ id: 'diag-card-inacc', title: 'Blocked Row', isDatabaseRow: true, syncStatus: 'inaccessible' }),
  );
  vault.upsertPage(
    makeSeedPage({ id: 'diag-card-div', title: 'Diverged Row', isDatabaseRow: true, syncStatus: 'diverged' }),
  );
  vault.recordSyncRun({
    id: 'run-last',
    startedAt: '2026-12-28T00:00:00.000Z',
    finishedAt: '2026-12-28T00:01:00.000Z',
    mode: 'scope',
    syncedCount: 1,
    skippedCount: 7,
    divergedCount: 1,
    errorCount: 1,
  });
  const insertErrAsset = vault.db.prepare(
    'INSERT INTO assets ' +
      '(id, page_id, source_url, original_name, mime, ext, size_bytes, is_secret, status, last_error, updated_at) ' +
      "VALUES (?, ?, ?, ?, 'image/png', '.png', 0, 0, 'error', 'HTTP 429', ?)",
  );
  Array.from({ length: 51 }, (_, i) => i).forEach((i) => {
    insertErrAsset.run(
      `e2e-err-${String(i).padStart(2, '0')}`,
      PAGE_A,
      `https://example.test/e2e-${i}.png`,
      `err-${String(i).padStart(2, '0')}.png`,
      now,
    );
  });
  vault.db
    .prepare(
      `INSERT INTO assets (id, page_id, source_url, original_name, mime, ext, size_bytes, is_secret, status, updated_at)
       VALUES ('e2e-pend-01', ?, 'https://example.test/p.pdf', 'queued.pdf', 'application/pdf', '.pdf', 0, 0, 'pending', ?)`,
    )
    .run(PAGE_A, now);
};

const seedProfileAndSamePageBlocks = (vault: VaultStore, blkA: string, blkB: string): void => {
  initProfileFiles('company-b', { description: 'Company B' });
  seedFullWidthRoadmap(vault);
  const md = 'First paragraph block\n\nSecond paragraph block';
  vault.upsertPage(
    makeSeedPage({ id: PAGE_A, title: 'Anchor Doc', baseMarkdown: md, localMarkdown: md, remoteMarkdown: md }),
  );
  vault.replacePageBlocks(PAGE_A, [
    { blockId: blkA, blockType: 'paragraph', markdown: 'First paragraph block' },
    { blockId: blkB, blockType: 'paragraph', markdown: 'Second paragraph block' },
  ]);
};

const pickCtrlKUrl = async (page: import('playwright-core').Page, rawUrl: string): Promise<void> => {
  await page.keyboard.press('Control+k');
  await page.locator('#search-modal [cmdk-input]').fill(rawUrl);
  const first = page.locator('#search-modal [cmdk-item]').first();
  await first.waitFor({ state: 'visible' });
  await first.click();
  await page.locator('#search-modal').waitFor({ state: 'hidden' });
};

const historyEntry = async (page: Page) =>
  readNavigationEntry(await page.evaluate((): unknown => window.history.state));

const seedNavigation = (vault: VaultStore) => {
  vault.upsertPage(
    makeSeedPage({ id: PAGE_A, title: 'Alpha', localMarkdown: `[Jump](notion-page:${PAGE_B}#block-two)` }),
  );
  vault.upsertPage(makeSeedPage({ id: PAGE_B, title: 'Bravo', localMarkdown: 'Target block', position: 1 }));
  vault.replacePageBlocks(PAGE_B, [{ blockId: 'two', blockType: 'paragraph', markdown: 'Target block' }]);
};

const openNavigation = async () => {
  const app = await createE2eApp(browser, { authenticated: true, seed: ({ vault }) => seedNavigation(vault) });
  onTestFinished(() => app.close());
  await app.page.goto(`${app.server.url}/page/${PAGE_A}`);
  await app.page.locator('#page-title', { hasText: 'Alpha' }).waitFor();
  return app;
};

const seedMap = (vault: VaultStore) => {
  vault.upsertPage(makeSeedPage({ id: PAGE_A, title: 'Diverged note', syncStatus: 'diverged' }));
  vault.upsertPage(makeSeedPage({ id: PAGE_B, title: 'Blocked note', syncStatus: 'inaccessible' }));
  vault.upsertPage(makeSeedPage({ id: 'excluded', title: 'Excluded note' }));
  vault.addExclusion('excluded');
  const asset = {
    pageId: PAGE_A,
    sourceUrl: 'https://example.test/attachment',
    mime: 'application/pdf',
    ext: '.pdf',
    sha256: null,
    sizeBytes: null,
    isSecret: false,
    updatedAt: '2026-12-26T00:00:00.000Z',
  };
  Array.from({ length: 63 }, (_, n) => `failed-${String(n).padStart(2, '0')}`).forEach((id) =>
    seedAssetFixture(vault, { ...asset, id, originalName: id + '.pdf', lastError: 'HTTP 403', status: 'error' }),
  );
  seedAssetFixture(vault, { ...asset, id: 'waiting', originalName: 'Waiting.pdf', status: 'pending', lastError: null });
};

const openMap = async () => {
  const app = await createE2eApp(browser, { authenticated: true, seed: ({ vault }) => seedMap(vault) });
  onTestFinished(() => app.close());
  await app.page.goto(`${app.server.url}/sync-map`);
  await app.page.locator('#sync-map-view').waitFor();
  return app;
};

describe('Sync Map filters and paginated diagnostics', () => {
  it('debounces typing, submits Enter immediately and cancels pending input on reset', async () => {
    const app = await openMap();
    const { page } = app;
    await page.clock.install({ time: new Date('2026-01-01T10:00:00Z') });
    await page.clock.pauseAt(new Date('2026-01-01T10:00:01Z'));
    const input = page.locator('#sync-map-search');
    const requests: string[] = [];
    await page.route('**/api/sync/map?*', (route) => {
      requests.push(new URL(route.request().url()).searchParams.get('q') ?? '');
      return route.continue();
    });
    await input.pressSequentially('failed');
    await page.clock.runFor(149);
    expect(await input.inputValue()).toBe('failed');
    expect(requests).toEqual([]);
    await page.clock.runFor(1);
    await expect.poll(() => requests).toEqual(['failed']);
    await input.fill('failed-10');
    await input.press('Enter');
    await expect.poll(() => requests).toEqual(['failed', 'failed-10']);
    await input.fill('waiting');
    await page.locator('[data-sync-kpi="assets-errors"]').click();
    await expect.poll(() => input.inputValue()).toBe('');
    await page.clock.runFor(200);
    expect(requests).toEqual(['failed', 'failed-10', '']);
    expect(new URL(page.url()).searchParams.has('q')).toBe(false);
    app.assertClean();
  });

  it('scopes results to the five English tabs without pinned diagnostics', async () => {
    const app = await openMap();
    const { page } = app;
    const map = page.locator('#sync-map-view');
    const tabs = map.getByRole('tab');
    expect(await tabs.allTextContents()).toEqual([
      'All (67)',
      'Errors (64)',
      'Changed (1)',
      'Excluded (1)',
      'Files (64)',
    ]);
    const checkTab = async (name: string, count: number) => {
      await tabs.filter({ hasText: name }).click();
      await map.locator('section[aria-busy="false"] table').waitFor();
      expect(await map.locator('tbody tr').count()).toBe(count);
      expect(await map.locator('table').count()).toBe(1);
      expect(await map.innerText()).not.toContain('Errors & diagnostics');
    };
    await checkTab('Changed', 1);
    expect(await map.locator('tbody').innerText()).toContain('Diverged note');
    await checkTab('Excluded', 1);
    expect(await map.locator('tbody').innerText()).toContain('Excluded note');
    await checkTab('Errors', 50);
    await checkTab('Files', 50);
    await checkTab('All', 50);
    app.assertClean();
  });

  it('drills into counts, reaches all 63 failures, searches and restores filters after reload', async () => {
    const app = await openMap();
    const { page } = app;
    const map = page.locator('#sync-map-view');
    const rows = map.locator('tr[data-kind]');
    const drill = async (key: string, text: string) => {
      await map.locator(`[data-kpi="${key}"]`).click();
      await expect.poll(() => rows.count()).toBe(1);
      expect(await rows.innerText()).toContain(text);
    };
    await drill('diverged', 'Diverged note');
    await drill('inaccessible', 'Blocked note');
    await drill('assetsPending', 'Waiting.pdf');
    await map.locator('[data-kpi="assetsErrors"]').click();
    await expect.poll(() => rows.count()).toBe(50);
    const first = await rows.locator('td:first-child > div:first-child').allTextContents();
    await map.getByRole('button', { name: 'Next', exact: true }).click();
    await expect.poll(() => rows.count()).toBe(13);
    const second = await rows.locator('td:first-child > div:first-child').allTextContents();
    expect(new Set([...first, ...second]).size).toBe(63);
    expect((await historyEntry(page))?.route).toEqual({
      kind: 'view',
      view: 'sync-map',
      search: new URL(page.url()).search,
    });
    await page.reload();
    await expect.poll(() => rows.count()).toBe(13);
    await map.locator('#sync-map-search').fill('failed-59');
    await expect.poll(() => rows.count()).toBe(1);
    expect(await rows.innerText()).toContain('failed-59.pdf');
    expect(new URL(page.url()).searchParams.get('page')).toBe('1');
    await page.reload();
    expect(await map.locator('#sync-map-search').inputValue()).toBe('failed-59');
    expect(await rows.innerText()).toContain('failed-59.pdf');
    expect((await historyEntry(page))?.index).toBe(0);
    app.assertClean();
  });

  it('keeps sidebar top navigation mutually exclusive and routes Errors/Changed to Sync Map tabs', async () => {
    const app = await openMap();
    const { page } = app;
    const active = page.locator('aside nav [data-active="true"]');
    await page.locator('#open-privacy').click();
    await page.locator('#privacy-view').waitFor();
    expect(await active.count()).toBe(1);
    expect(await page.locator('#open-privacy').getAttribute('data-active')).toBe('true');
    await page.locator('[data-filter="errors"]').click();
    await page.getByRole('tab', { name: 'Errors (64)', selected: true }).waitFor();
    expect(await active.count()).toBe(1);
    expect(await page.locator('[data-filter="errors"]').getAttribute('data-active')).toBe('true');
    expect(await page.locator('#open-privacy').getAttribute('data-active')).toBeNull();
    expect(await page.locator('#open-sync-map').getAttribute('data-active')).toBeNull();
    expect(await page.locator('#count-errors').innerText()).toBe('64');
    await page.goBack();
    await page.locator('#privacy-view').waitFor();
    await page.locator('[data-filter="changed"]').click();
    await page.getByRole('tab', { name: 'Changed (1)', selected: true }).waitFor();
    expect(await active.count()).toBe(1);
    expect(await page.locator('[data-filter="changed"]').getAttribute('data-active')).toBe('true');
    await page.locator('#open-sync-map').click();
    await page.getByRole('tab', { name: 'All (67)', selected: true }).waitFor();
    expect(await active.count()).toBe(1);
    expect(await page.locator('#open-sync-map').getAttribute('data-active')).toBe('true');
    await page.locator('#open-library').click();
    await page.locator('#library-view').waitFor();
    await page.locator('[data-filter="recent"]').click();
    expect(await active.count()).toBe(1);
    expect(await page.locator('#open-library').getAttribute('data-active')).toBe('true');
    await page.locator('#library-view a').first().click();
    await page.locator('#page-title').waitFor();
    expect(await active.count()).toBe(0);
    app.assertClean();
  });
});

function seedPrivacyFilters(vault: VaultStore) {
  vault.upsertPage(makeSeedPage({ id: PAGE_A, title: 'Notebook', localMarkdown: 'example'.repeat(51) }));
  vault.replaceFindingsForPage(
    PAGE_A,
    Array.from({ length: 51 }, (_, i) => ({
      id: 'item-' + i,
      pageId: PAGE_A,
      kind: 'kv_secret',
      fingerprint: 'fp-' + i,
      preview: 'ex...le',
      startOffset: i * 7,
      endOffset: i * 7 + 7,
      createdAt: '2026-12-29T10:00:00.000Z',
    })),
  );
}

describe('typed vault history', () => {
  it('restores both Privacy filter sets, pagination and the selected tab after a full reload', async () => {
    const app = await createE2eApp(browser, { authenticated: true, seed: ({ vault }) => seedPrivacyFilters(vault) });
    onTestFinished(() => app.close());
    const { page } = app;
    await page.goto(app.server.url + '/privacy');
    const select = async (target: Locator, name: string) => {
      await target.click();
      await page.getByRole('option', { name, exact: true }).click();
    };
    const findings = page.locator('#privacy-findings-tab');
    await findings.locator('#privacy-findings-search').fill('Notebook');
    await select(findings.locator('#privacy-findings-status'), 'All statuses');
    await select(findings.locator('#privacy-findings-type'), 'Keys & passwords');
    await findings.locator('#privacy-collapse-dupes').click();
    await select(findings.getByRole('combobox').filter({ hasText: '25' }), '50');
    await findings.getByRole('button', { name: 'Next', exact: true }).click();
    await findings.getByText('51-51 of 51').waitFor();
    await page.getByRole('tab', { name: 'People' }).click();
    await page.locator('#privacy-people-search').fill('Example');
    await select(page.locator('#privacy-people-filter'), 'In docs');
    await page.reload();
    await page.getByRole('tab', { name: 'People', selected: true }).waitFor();
    expect(await page.locator('#privacy-people-search').inputValue()).toBe('Example');
    expect(await page.locator('#privacy-people-filter').innerText()).toBe('In docs');
    await page.getByRole('tab', { name: 'Pending' }).click();
    await findings.getByText('51-51 of 51').waitFor();
    expect(await findings.locator('#privacy-findings-search').inputValue()).toBe('Notebook');
    expect(await findings.locator('#privacy-findings-status').innerText()).toBe('All statuses');
    expect(await findings.locator('#privacy-findings-type').innerText()).toBe('Keys & passwords');
    expect(await findings.locator('#privacy-collapse-dupes').getAttribute('aria-checked')).toBe('false');
    app.assertClean();
  });

  it('shares keyboard, browser and topbar positions across repeated views and pages', async () => {
    const app = await openNavigation();
    const { page } = app;
    const map = page.locator('#sync-map-view');
    const alpha = page.locator('#page-title', { hasText: 'Alpha' });
    const bravo = page.locator('#page-title', { hasText: 'Bravo' });
    await page.locator('#open-sync-map').click();
    await map.getByRole('link', { name: 'Bravo', exact: true }).click();
    await bravo.waitFor();
    await page.keyboard.press('Alt+ArrowLeft');
    await map.waitFor();
    await page.keyboard.press('Alt+ArrowLeft');
    await alpha.waitFor();
    await page.keyboard.press('Alt+ArrowRight');
    await map.waitFor();
    await page.goBack();
    await alpha.waitFor();
    await page.locator('#nav-forward-btn').click();
    await map.waitFor();
    await page.goForward();
    await bravo.waitFor();
    await page.locator('#open-sync-map').click();
    await map.waitFor();
    expect((await historyEntry(page))?.index).toBe(3);
    await page.locator('#nav-back-btn').click();
    await bravo.waitFor();
    expect((await historyEntry(page))?.index).toBe(2);
    await page.locator('#page-tree a', { hasText: 'Alpha' }).click();
    await alpha.waitFor();
    expect((await historyEntry(page))?.index).toBe(3);
    expect(await page.locator('#nav-forward-btn').isDisabled()).toBe(true);
    await page.keyboard.press('Alt+ArrowLeft');
    await bravo.waitFor();
    await page.reload();
    await bravo.waitFor();
    expect(await page.locator('#nav-forward-btn').isEnabled()).toBe(true);
    await page.keyboard.press('Alt+ArrowRight');
    await alpha.waitFor();
    app.assertClean();
  });

  it.each(['library', 'sync-map', 'privacy'])('reloads /%s ahead of the persisted page', async (view) => {
    const app = await openNavigation();
    const { page, server } = app;
    await page.goto(`${server.url}/${view}`);
    await page.locator(`#${view}-view`).waitFor();
    await page.reload();
    await page.locator(`#${view}-view`).waitFor();
    expect(new URL(page.url()).pathname).toBe('/' + view);
    expect((await historyEntry(page))?.route).toEqual({ kind: 'view', view });
    app.assertClean();
  });

  it('resolves a root deep link before restoring the last profile route', async () => {
    const app = await openNavigation();
    const { page } = app;
    const link = 'https://www.notion.so/example/Bravo-' + PAGE_B.replaceAll('-', '') + '#block-two';
    await page.goto(app.server.url + '/?url=' + encodeURIComponent(link));
    await page.locator('#page-title', { hasText: 'Bravo' }).waitFor();
    expect(await historyEntry(page)).toMatchObject({
      index: 0,
      route: { kind: 'page', id: PAGE_B, hash: '#block-two' },
    });
    expect(new URL(page.url()).search).toBe('');
    app.assertClean();
  });

  it('keeps internal block links and suppresses duplicate entries', async () => {
    const app = await openNavigation();
    const { page } = app;
    await page.locator('#page-content a[data-page-id]').click();
    await page.locator('#page-title', { hasText: 'Bravo' }).waitFor();
    expect(new URL(page.url()).hash).toBe('#block-two');
    expect(await historyEntry(page)).toMatchObject({
      index: 1,
      route: { kind: 'page', id: PAGE_B, hash: '#block-two' },
    });
    const response = page.waitForResponse('**/api/pages/' + PAGE_B);
    await page.locator('#page-tree a', { hasText: 'Bravo' }).click();
    await (await response).finished();
    await page.goBack();
    await page.locator('#page-title', { hasText: 'Alpha' }).waitFor();
    expect((await historyEntry(page))?.index).toBe(0);
    app.assertClean();
  });
});

describe('route transitions and profile boundaries', () => {
  it.each(['#page-tree a:has-text("Bravo")', '#nav-back-btn'])(
    'keeps unsaved editor text after failed navigation via %s',
    async (action) => {
      const app = await openNavigation();
      const { page } = app;
      await page.locator('#page-tree a', { hasText: 'Bravo' }).click();
      await page.locator('#page-title', { hasText: 'Bravo' }).waitFor();
      await page.locator('#page-tree a', { hasText: 'Alpha' }).click();
      await page.locator('#page-title', { hasText: 'Alpha' }).waitFor();
      await page.locator('#edit-btn').click();
      const editor = page.locator('#editor-layout .cm-content');
      await editor.click();
      await page.keyboard.press('ControlOrMeta+a');
      await page.keyboard.insertText('Draft survives the failed request');
      await page.route('**/api/pages/' + PAGE_B, (route) => route.fulfill({ json: { error: 'Unavailable' } }));
      await page.locator(action).click();
      await page.locator('[data-sonner-toast][data-type="error"]').waitFor();
      expect(await editor.innerText()).toBe('Draft survives the failed request');
      expect(await page.locator('#save-edit-btn').isEnabled()).toBe(true);
      expect((await historyEntry(page))?.route).toMatchObject({ kind: 'page', id: PAGE_A });
      app.assertClean();
    },
  );

  it('keeps conflict-resolution draft and history entry intact after failed browser Back', async () => {
    const app = await createE2eApp(browser, {
      authenticated: true,
      seed: ({ vault }) => {
        vault.upsertPage(makeSeedPage({ id: PAGE_A, title: 'Alpha', localMarkdown: 'Alpha body' }));
        vault.upsertPage(
          makeSeedPage({
            id: PAGE_B,
            title: 'Bravo',
            baseMarkdown: 'base line',
            localMarkdown: 'local line',
            remoteMarkdown: 'remote line',
            syncStatus: 'diverged',
          }),
        );
      },
    });
    onTestFinished(() => app.close());
    const { page } = app;
    await page.goto(`${app.server.url}/page/${PAGE_A}`);
    await page.locator('#page-title', { hasText: 'Alpha' }).waitFor();
    await page.locator('#page-tree a', { hasText: 'Bravo' }).click();
    await page.locator('#page-title', { hasText: 'Bravo' }).waitFor();
    await page.locator('#diff-btn').click();
    await page.getByRole('button', { name: 'Resolve conflicts in editor' }).click();
    const editor = page.locator('#editor-layout .cm-content');
    await editor.click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.insertText('Conflict draft survives');
    await page.route('**/api/pages/' + PAGE_A, (route) => route.fulfill({ json: { error: 'Unavailable' } }));
    await page.goBack();
    await page.locator('[data-sonner-toast][data-type="error"]').waitFor();
    await page.waitForURL('**/page/' + PAGE_B);
    expect(await editor.innerText()).toBe('Conflict draft survives');
    expect((await historyEntry(page))?.index).toBe(1);
    await page.unroute('**/api/pages/' + PAGE_A);
    await page.goBack();
    await page.locator('#page-title', { hasText: 'Alpha' }).waitFor();
    expect(new URL(page.url()).pathname).toBe('/page/' + PAGE_A);
    app.assertClean();
  });

  it.each([
    ['#page-tree a:has-text("Bravo")', PAGE_B, '#edit-btn:enabled'],
    ['#ai-view-toggle', PAGE_A, '#edit-btn:disabled'],
  ])('does not undo %s after delayed manual sync', async (action, destination, editor) => {
    const app = await openNavigation();
    const { page } = app;
    const sync = '**/api/pages/' + PAGE_A + '/sync';
    let release = () => {};
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(sync, async (route) => {
      await blocked;
      await route.fulfill({ json: { errors: 0, details: [] } });
    });
    const started = page.waitForRequest(sync);
    await page.locator('#sync-page-btn').click();
    await started;
    await page.locator(action).click();
    await page.waitForURL('**/page/' + destination + '*');
    await page.locator(editor).waitFor();
    const current = page.url();
    const requests: string[] = [];
    page.on('request', (request) => requests.push(request.url()));
    const refreshed = page.waitForResponse('**/api/tree');
    release();
    await (await refreshed).finished();
    await page.evaluate(
      () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
    );
    expect(requests.filter((url) => url.includes('/api/pages/'))).toEqual([]);
    expect(page.url()).toBe(current);
    expect(await page.locator(editor).isVisible()).toBe(true);
    app.assertClean();
  });

  it('discards a delayed detail response after browser Back leaves the reader', async () => {
    const app = await openNavigation();
    const { page } = app;
    await page.locator('#open-library').click();
    await page.locator('#library-view a', { hasText: 'Alpha' }).click();
    await page.locator('#page-title', { hasText: 'Alpha' }).waitFor();
    let release = () => {};
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const target = '**/api/pages/' + PAGE_B;
    await page.route(target, async (route) => {
      const response = await route.fetch();
      await blocked;
      await route.fulfill({ response });
    });
    await page.locator('#page-tree a', { hasText: 'Bravo' }).click();
    await page.locator('[data-page-loading]').waitFor();
    await page.goBack();
    await page.locator('#library-view').waitFor();
    expect(await page.locator('[data-page-loading]').count()).toBe(0);
    const finished = page.waitForResponse(target);
    release();
    await (await finished).finished();
    await page.evaluate(
      () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
    );
    expect(await page.locator('#library-view').isVisible()).toBe(true);
    expect(new URL(page.url()).pathname).toBe('/library');
    app.assertClean();
  });

  it('starts fresh history for a resolved URL in another profile and carries AI preview', async () => {
    const app = await createE2eApp(browser, {
      authenticated: true,
      seed: ({ vault }) => {
        seedNavigation(vault);
        initProfileFiles('second');
        const other = new VaultStore(loadConfig({ profile: 'second' }).paths.vaultDbFile);
        other.upsertPage(makeSeedPage({ id: DB_PAGE, title: 'Separate vault' }));
        other.close();
      },
    });
    onTestFinished(() => app.close());
    const { page } = app;
    await page.goto(app.server.url + '/page/' + PAGE_A + '?view=ai');
    await page.locator('#edit-btn:disabled').waitFor();
    await pickCtrlKUrl(page, 'https://www.notion.so/example/Doc-' + DB_PAGE.replaceAll('-', ''));
    await page.locator('#page-title', { hasText: 'Separate vault' }).waitFor();
    expect(await historyEntry(page)).toMatchObject({
      profile: 'second',
      index: 0,
      route: { id: DB_PAGE, search: '?view=ai' },
    });
    expect(await page.locator('#edit-btn').isDisabled()).toBe(true);
    expect(await page.locator('#nav-back-btn').isDisabled()).toBe(true);
    app.assertClean();
  });

  it('rejects foreign history without looking up its page in the active vault', async () => {
    const app = await openNavigation();
    const { page } = app;
    await page.locator('#open-sync-map').click();
    await page.locator('#sync-map-view').waitFor();
    await page.locator('#profile-switcher-btn').click();
    await page.locator('#profile-menu input[type="text"]').fill('second');
    await page.locator('#profile-menu button[type="submit"]').click();
    await page.locator('#active-profile-label', { hasText: 'second' }).waitFor();
    await page.locator('#settings-close').click();
    const requests: string[] = [];
    page.on('request', (req) => requests.push(req.url()));
    await page.goBack();
    await page.waitForURL((url) => url.pathname === '/');
    await page.locator('#empty-onboarding').waitFor();
    expect(requests.filter((url) => url.includes('/api/pages/' + PAGE_A))).toEqual([]);
    expect(await page.locator('#nav-back-btn').isDisabled()).toBe(true);
    app.assertClean();
  });

  it('restores a database card absent from the tree at the root URL', async () => {
    const app = await createE2eApp(browser, { authenticated: true, seed: ({ vault }) => seedFullWidthRoadmap(vault) });
    onTestFinished(() => app.close());
    const row = '00000000-0000-4000-8000-000000000405';
    await app.page.goto(`${app.server.url}/page/${row}?v=grid#block-test`);
    await app.page.locator('#page-title', { hasText: 'Row 01' }).waitFor();
    await app.page.goto(app.server.url);
    await app.page.locator('#page-title', { hasText: 'Row 01' }).waitFor();
    expect(app.page.url()).toContain('/page/' + row + '?v=grid#block-test');
    app.assertClean();
  });

  it('preserves database search, block and history metadata and resets the view when v is removed', async () => {
    const app = await createE2eApp(browser, { authenticated: true, seed: ({ vault }) => seedFullWidthRoadmap(vault) });
    onTestFinished(() => app.close());
    const { page } = app;
    const path = '/page/' + DB_PAGE + '?other=yes';
    await page.goto(app.server.url + path + '#block-here');
    await page.locator('[data-view-id="' + VIEW_TABLE + '"]').click();
    const expected = path + '&v=' + VIEW_TABLE + '#block-here';
    expect(page.url()).toContain(expected);
    expect(await historyEntry(page)).toMatchObject({
      index: 0,
      route: { id: DB_PAGE, search: '?other=yes&v=' + VIEW_TABLE, hash: '#block-here' },
    });
    await page.evaluate((url) => {
      window.history.pushState({ unrelated: true }, '', url);
      window.dispatchEvent(new PopStateEvent('popstate'));
    }, path + '#block-here');
    await page.locator('[data-view-id="' + VIEW_BOARD + '"][aria-selected="true"]').waitFor();
    expect((await historyEntry(page))?.route).toMatchObject({ search: '?other=yes', hash: '#block-here' });
    expect(await page.evaluate((): unknown => window.history.state)).toMatchObject({ unrelated: true });
    await page.goBack();
    await page.locator('[data-view-id="' + VIEW_TABLE + '"][aria-selected="true"]').waitFor();
    expect(page.url()).toContain(expected);
    app.assertClean();
  });
});
