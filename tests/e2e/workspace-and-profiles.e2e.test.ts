import type { Browser } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import { initProfileFiles, loadConfig } from '../../src/config/loader.js';
import { packageMeta } from '../../src/skills/setup.js';
import { type VaultStore } from '../../src/storage/vaultStore.js';
import { createE2eApp, launchTestBrowser } from '../helpers/browserHarness.js';
import { makeSeedPage } from '../helpers/seedFixtures.js';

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
    await app.page.locator('#page-tree a', { hasText: 'Blocked Stub' }).waitFor({ state: 'visible' });
    await app.page.goto(`${app.server.url}/page/${DB_PAGE}?v=${VIEW_TABLE}`);
    await app.page.locator('.nv-db-embed table').waitFor({ state: 'visible' });
    expect(await app.page.locator('.nv-db-embed [role="tab"]').allInnerTexts()).toEqual(['Kanban', 'Grid']);
    expect(await app.page.locator('.nv-db-embed tbody tr').count()).toBe(52);
    expect(await app.page.locator('.nv-db-embed thead th').count()).toBe(2);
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

describe('e2e: honest database views', () => {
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
    expect(await toggleWideModeAndMeasure(app.page)).toBeGreaterThan(100);
    expect(await dragColumnHandleRight(app.page, 'title', 120)).toBeGreaterThan(40);
    await app.page.locator('[data-table-wrap-toggle="1"]').click();
    expect(await app.page.locator('[data-table-wrap-toggle="1"]').getAttribute('aria-pressed')).toBe('false');
    await app.page.reload();
    await app.page.locator('.nv-db-embed [role="tab"]', { hasText: 'Table' }).click();
    await app.page.locator('[data-table-reset-widths="1"]').waitFor();
    await app.page.locator('[data-table-reset-widths="1"]').click();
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
});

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
