import fs from 'node:fs';
import path from 'node:path';
import type { Browser, Locator, Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import { AgentReadView } from '../../src/secrets/agentReadView.js';
import { runSecretDetectionForPageDb, syncSearchIndexForPage } from '../../src/secrets/searchIndex.js';
import type { VaultStore } from '../../src/storage/vaultStore.js';
import { createE2eApp, launchTestBrowser } from '../helpers/browserHarness.js';
import { makeSeedPage, seedAssetFixture } from '../helpers/seedFixtures.js';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

const boxWidth = (box: { width: number } | null): number => Math.round(box?.width ?? 0);
const boxX = (box: { x: number } | null): number => box?.x ?? 0;
const boxRight = (box: { x: number; width: number } | null): number => boxX(box) + (box?.width ?? 0);

const srgbChannelLuminance = (channel255: number): number => {
  const u = channel255 / 255;
  const low = Number(u <= 0.04045);
  return low * (u / 12.92) + (1 - low) * ((u + 0.055) / 1.055) ** 2.4;
};

const parseRgbLuminance = (rgb: string): number => {
  const nums = (rgb.match(/\d+/g) ?? []).map(Number);
  const r = srgbChannelLuminance(nums[0] ?? 0);
  const g = srgbChannelLuminance(nums[1] ?? 0);
  const b = srgbChannelLuminance(nums[2] ?? 0);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

const wcagContrastRatio = (fgRgb: string, bgRgb: string): number => {
  const lumA = parseRgbLuminance(fgRgb);
  const lumB = parseRgbLuminance(bgRgb);
  return (Math.max(lumA, lumB) + 0.05) / (Math.min(lumA, lumB) + 0.05);
};

const readSettledButtonContrast = (loc: Locator) =>
  loc.evaluate((el) => {
    const style = getComputedStyle(el);
    return {
      animations: el.getAnimations().length,
      color: style.color,
      bg: style.backgroundColor,
    };
  });

const assertAiToggleContrast = async (page: Page, aiToggle: Locator): Promise<void> => {
  await page.mouse.move(0, 0);
  await expect.poll(async () => (await readSettledButtonContrast(aiToggle)).animations).toBe(0);
  const sample = await readSettledButtonContrast(aiToggle);
  expect(sample.color).toBe('rgb(255, 255, 255)');
  expect(wcagContrastRatio(sample.color, sample.bg)).toBeGreaterThanOrEqual(5.5);
};

const seedPeopleDbPage = (vault: VaultStore) => {
  const dbId = '00000000-0000-4000-8000-000000000881';
  const uidA = '00000000-0000-4000-8000-000000000882';
  const uidB = '00000000-0000-4000-8000-000000000883';
  const now = '2026-12-26T00:00:00.000Z';
  vault.upsertUsers([
    { id: uidA, name: 'Alice Smith', email: 'alice@example.test', avatarUrl: null, updatedAt: now },
    { id: uidB, name: 'Bob Jones', email: 'bob@example.test', avatarUrl: null, updatedAt: now },
  ]);
  vault.upsertPage(
    makeSeedPage({
      id: P1,
      title: 'People Privacy',
      createdBy: 'Bob Jones',
      localMarkdown: `Mention @Bob Jones here.\n\n:::database ${dbId}`,
    }),
  );
  vault.refreshDatabaseSnapshot({
    id: dbId,
    pageId: P1,
    title: 'Owners DB',
    schema: { title: { name: 'Item', type: 'title' }, owners: { name: 'Owners', type: 'person' } },
    syncedAt: now,
    rows: [
      {
        id: 'row-p1',
        databaseId: dbId,
        pageId: P1,
        title: 'Release Task',
        properties: { owners: 'Alice Smith, Bob Jones' },
        remoteEditedAt: now,
        syncedAt: now,
      },
    ],
  });
  syncSearchIndexForPage(vault.db, P1, { uiHost: '127.0.0.1', uiPort: 4321 });
  return { dbId, uidB };
};

const seedImageLayoutPage = (vault: VaultStore, publicAssetsDir: string) => {
  const sha = 'a'.repeat(64);
  const fileName = `${sha}.png`;
  const md = [
    '![**Bold** [link](https://example.test)<br>Line 2](nvault-asset://img-c?align=center&width=240)',
    '![](nvault-asset://img-r?align=right&width=200)',
  ].join('\n\n');
  fs.mkdirSync(publicAssetsDir, { recursive: true });
  fs.writeFileSync(path.join(publicAssetsDir, fileName), TINY_PNG);
  vault.upsertPage(makeSeedPage({ id: P1, title: 'Image Layout', localMarkdown: md }));
  const base = {
    pageId: P1,
    sourceUrl: 'https://img.example.test/sample.png',
    originalName: 'sample.png',
    mime: 'image/png',
    ext: '.png',
    sha256: sha,
    sizeBytes: TINY_PNG.byteLength,
    isSecret: false,
    status: 'saved' as const,
    storageZone: 'public' as const,
    fileName,
    lastError: null,
    updatedAt: '2026-12-26T00:00:00.000Z',
  };
  seedAssetFixture(vault, { ...base, id: 'img-c' });
  seedAssetFixture(vault, { ...base, id: 'img-r' });
};

const P1 = '00000000-0000-4000-8000-000000000301';
const P2 = '00000000-0000-4000-8000-000000000302';
const DB_ID = '00000000-0000-4000-8000-000000000399';
const ROW_PAGE_ID = '00000000-0000-4000-8000-000000000398';
const SYNTHETIC_TOKEN = ['ghp', '_TESTSYNTHETIC', '1234567890abcdefghijkl'].join('');

const seedLocatePage = (vault: VaultStore) => {
  const filler = Array.from({ length: 18 }, (_, i) => `Filler paragraph ${i + 1} for scrolling distance.`).join('\n\n');
  const beforeLines = Array.from({ length: 34 }, (_, i) => `line_${i + 1} = "val_${i + 1}"`);
  const afterLines = Array.from({ length: 5 }, (_, i) => `line_${i + 36} = "val_${i + 36}"`);
  const codeLines = [...beforeLines, `api_key = "${SYNTHETIC_TOKEN}"`, ...afterLines].join('\n');
  const md = [
    filler,
    ':::toggle Outer',
    ':::toggle Inner',
    '```properties',
    codeLines,
    '```',
    ':::',
    ':::',
    `Second occurrence: api_key = "${SYNTHETIC_TOKEN}"`,
  ].join('\n\n');
  vault.upsertPage(makeSeedPage({ id: P1, title: 'Locate Test Page', localMarkdown: md }));
  runSecretDetectionForPageDb(vault.db, P1);
};

const isMarkInViewport = (mark: ReturnType<Page['locator']>) =>
  mark.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return [r.width > 0, r.height > 0, r.top >= 0, r.bottom <= window.innerHeight].every(Boolean);
  });

const seedEmbeddedDb = (vault: VaultStore) => {
  vault.upsertPage(
    makeSeedPage({ id: P1, title: 'Initiatives Overview', localMarkdown: `Intro\n\n:::database ${DB_ID}` }),
  );
  vault.upsertPage(makeSeedPage({ id: ROW_PAGE_ID, title: 'Row Item Alpha', localMarkdown: 'Row body' }));
  const syncedAt = '2026-12-26T00:00:00.000Z';
  vault.refreshDatabaseSnapshot({
    id: DB_ID,
    pageId: P1,
    title: 'Synthetic DB',
    schema: {
      title: { name: 'Initiative Name', type: 'title' },
      colStatus: { name: 'Status', type: 'status', options: [{ name: 'Active', color: 'green' }] },
      colDesc: { name: 'Description', type: 'text' },
    },
    syncedAt,
    rows: [
      {
        id: 'row-1',
        databaseId: DB_ID,
        pageId: ROW_PAGE_ID,
        title: 'Row Item Alpha',
        properties: { colStatus: 'Active', colDesc: 'Long synthetic description text for wrapping check.' },
        remoteEditedAt: syncedAt,
        syncedAt,
      },
    ],
  });
  vault.replaceDatabaseViews(DB_ID, [
    {
      id: 'v-emb-table',
      name: 'Table',
      type: 'table',
      position: 0,
      wrapCells: true,
      properties: [],
      sorts: [],
      filter: null,
      groupBy: null,
    },
    {
      id: 'v-emb-board',
      name: 'Board',
      type: 'board',
      position: 1,
      wrapCells: true,
      properties: [],
      sorts: [],
      filter: null,
      groupBy: { property: 'colStatus' },
    },
    {
      id: 'v-emb-list',
      name: 'List',
      type: 'list',
      position: 2,
      wrapCells: true,
      properties: [],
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

describe('e2e: reader formatting, secret locking, and block hiding', () => {
  it('propagates global secret confirmation and supports Undo toast', async () => {
    const app = await createE2eApp(browser, {
      language: 'en',
      authenticated: true,
      seed: ({ vault }) => {
        vault.upsertPage(makeSeedPage({ id: P1, title: 'Token Page 1', localMarkdown: `key = ${SYNTHETIC_TOKEN}` }));
        vault.upsertPage(makeSeedPage({ id: P2, title: 'Token Page 2', localMarkdown: `bak = ${SYNTHETIC_TOKEN}` }));
        runSecretDetectionForPageDb(vault.db, P1);
        runSecretDetectionForPageDb(vault.db, P2);
        syncSearchIndexForPage(vault.db, P1, { uiHost: '127.0.0.1', uiPort: 4321 });
        syncSearchIndexForPage(vault.db, P2, { uiHost: '127.0.0.1', uiPort: 4321 });
      },
    });
    onTestFinished(() => app.close());
    await app.page.goto(`${app.server.url}/page/${P1}`);
    await app.page
      .locator('#findings-banner [data-finding-row]')
      .first()
      .getByRole('button', { name: 'Secret everywhere' })
      .click();
    const undoBtn = app.page.locator('[data-sonner-toast]').getByRole('button', { name: 'Undo' });
    await undoBtn.waitFor({ state: 'visible' });
    const view = AgentReadView.open(app.config);
    onTestFinished(() => view.close());
    expect(view.getPage(P1)?.redactedMarkdown).not.toContain(SYNTHETIC_TOKEN);
    expect(view.getPage(P2)?.redactedMarkdown).not.toContain(SYNTHETIC_TOKEN);
    await undoBtn.click();
    await app.page.locator('#findings-banner').waitFor({ state: 'visible' });
    app.assertClean();
  });

  it('locks page from AI and indexes safe agentHint without leaking body text', async () => {
    const app = await createE2eApp(browser, {
      language: 'en',
      authenticated: true,
      seed: ({ vault }) => {
        vault.upsertPage(makeSeedPage({ id: P1, title: 'Sensitive Runbook', localMarkdown: 'PRIVATE_BODY_SENTINEL' }));
        syncSearchIndexForPage(vault.db, P1, { uiHost: '127.0.0.1', uiPort: 4321 });
      },
    });
    onTestFinished(() => app.close());
    await app.page.goto(`${app.server.url}/page/${P1}`);
    await app.page.locator('#lock-select').click();
    await app.page.getByRole('option', { name: 'No AI (this page)' }).click();
    await app.page.locator('#agent-hint-input').fill('Deployment runbook (human-only)');
    await app.page.locator('#agent-hint-save').click();
    await app.page.locator('[data-sonner-toast]', { hasText: 'AI search hint saved' }).waitFor({ state: 'visible' });
    const view = AgentReadView.open(app.config);
    onTestFinished(() => view.close());
    expect(view.getPage(P1)?.isSecretLocked).toBe(true);
    expect(view.search('Deployment').map((h) => h.page.id)).toEqual([P1]);
    expect(view.search('PRIVATE_BODY_SENTINEL')).toEqual([]);
    app.assertClean();
  });

  it('hides an individual block from AI and updates AgentReadView', async () => {
    const app = await createE2eApp(browser, {
      language: 'en',
      authenticated: true,
      seed: ({ vault }) => {
        vault.upsertPage(makeSeedPage({ id: P1, title: 'Mixed Blocks', localMarkdown: 'Public alpha\n\nSecret beta' }));
        vault.replacePageBlocks(P1, [
          { blockId: 'blk-1', blockType: 'text', markdown: 'Public alpha' },
          { blockId: 'blk-2', blockType: 'text', markdown: 'Secret beta' },
        ]);
        syncSearchIndexForPage(vault.db, P1, { uiHost: '127.0.0.1', uiPort: 4321 });
      },
    });
    onTestFinished(() => app.close());
    await app.page.goto(`${app.server.url}/page/${P1}`);
    await app.page.locator('[data-block-id="blk-2"] button[data-toggle-block-ai="blk-2"]').click();
    await app.page.locator('[data-block-id="blk-2"].is-ai-hidden').waitFor({ state: 'visible' });
    const view = AgentReadView.open(app.config);
    onTestFinished(() => view.close());
    expect(view.getPage(P1)?.redactedMarkdown).toContain('Public alpha');
    expect(view.getPage(P1)?.redactedMarkdown).not.toContain('Secret beta');
    app.assertClean();
  });

  it('renders embedded database without duplicate title column and survives re-renders and navigation', async () => {
    const app = await createE2eApp(browser, {
      language: 'en',
      authenticated: true,
      seed: ({ vault }) => seedEmbeddedDb(vault),
    });
    onTestFinished(() => app.close());
    await app.page.goto(`${app.server.url}/page/${P1}`);
    const dbCard = app.page.locator('.nv-db-embed');
    await dbCard.locator('table').waitFor({ state: 'visible' });
    const headers = await dbCard.locator('thead th').allInnerTexts();
    expect(headers).toHaveLength(3);
    expect(headers[0]?.trim()).toBe('Initiative Name');
    await app.page.locator('#theme-toggle').click();
    await app.page.locator('#theme-toggle').click();
    await app.page.locator('#search-trigger').click();
    await app.page.keyboard.press('Escape');
    await dbCard.getByRole('tab', { name: 'Board' }).click();
    await dbCard.getByRole('tab', { name: 'List' }).click();
    await dbCard.getByRole('tab', { name: 'Table' }).click();
    await dbCard.getByRole('link', { name: 'Row Item Alpha' }).click();
    await app.page.locator('#page-title', { hasText: 'Row Item Alpha' }).waitFor({ state: 'visible' });
    await app.page.locator('#nav-back-btn').click();
    await dbCard.locator('table').waitFor({ state: 'visible' });
    app.assertClean();
  });

  it('aligns resized images with styled rich captions and omits figcaption when empty', async () => {
    const app = await createE2eApp(browser, {
      language: 'en',
      authenticated: true,
      seed: ({ vault, config }) => seedImageLayoutPage(vault, config.paths.publicAssetsDir),
    });
    onTestFinished(() => app.close());
    await app.page.goto(`${app.server.url}/page/${P1}`);
    const centerFig = app.page.locator('figure.nv-media-card[data-asset-id="img-c"]');
    const rightFig = app.page.locator('figure.nv-media-card[data-asset-id="img-r"]');
    await centerFig.waitFor({ state: 'visible' });
    const articleBox = await app.page.locator('article').boundingBox();
    const cBox = await centerFig.boundingBox();
    const rBox = await rightFig.boundingBox();
    expect(boxWidth(cBox)).toBeGreaterThanOrEqual(220);
    expect(boxWidth(cBox)).toBeLessThanOrEqual(260);
    expect(boxWidth(rBox)).toBeLessThanOrEqual(220);
    expect(boxX(cBox) - boxX(articleBox)).toBeGreaterThan(50);
    expect(boxRight(articleBox) - boxRight(rBox)).toBeLessThan(80);
    expect(await centerFig.locator('figcaption.nv-media-caption strong').innerText()).toBe('Bold');
    expect(await centerFig.locator('figcaption.nv-media-caption a').innerText()).toBe('link');
    expect(await centerFig.locator('figcaption.nv-media-caption br').count()).toBe(1);
    expect(await rightFig.locator('figcaption').count()).toBe(0);
    await centerFig.hover();
    const openBtn = centerFig.locator('.nv-media-toolbar a[data-slot="button"]');
    const readColors = (loc: typeof openBtn) =>
      loc.evaluate((el) => ({ bg: getComputedStyle(el).backgroundColor, color: getComputedStyle(el).color }));
    await openBtn.hover();
    await expect.poll(() => readColors(openBtn)).toEqual({ bg: 'rgb(247, 247, 245)', color: 'rgb(55, 53, 47)' });
    await app.page.locator('#theme-toggle').click();
    expect(await app.page.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(true);
    await centerFig.hover();
    await openBtn.hover();
    await expect.poll(() => readColors(openBtn)).toEqual({ bg: 'rgb(32, 32, 32)', color: 'rgb(226, 226, 224)' });
    app.assertClean();
  });

  it('hides a person from AI via database chip, highlights mentions, and redacts AgentReadView', async () => {
    const dbId = '00000000-0000-4000-8000-000000000881';
    const uidB = '00000000-0000-4000-8000-000000000883';
    const app = await createE2eApp(browser, {
      language: 'en',
      authenticated: true,
      seed: ({ vault }) => seedPeopleDbPage(vault),
    });
    onTestFinished(() => app.close());
    await app.page.goto(`${app.server.url}/page/${P1}`);
    const bobChip = app.page.locator(`[data-person-chip="${uidB}"]`);
    await bobChip.waitFor({ state: 'visible' });
    await bobChip.locator(`[data-toggle-person-secret="${uidB}"]`).click();
    await app.page.locator(`[data-person-chip="${uidB}"].is-secret`).waitFor({ state: 'visible' });
    await app.page.locator('mark.nv-secret-person', { hasText: '@Bob Jones' }).waitFor({ state: 'visible' });
    const view = AgentReadView.open(app.config);
    onTestFinished(() => view.close());
    expect(view.getPage(P1)?.redactedMarkdown).toContain('Mention PERSON_01 here.');
    expect(view.getDatabase(dbId)?.rows[0]?.properties.owners).toBe('Alice Smith, PERSON_01');
    app.assertClean();
  });

  it('opens Privacy Hub, jumps to page, toggles AI view, overrides locally, and returns back', async () => {
    const uidB = '00000000-0000-4000-8000-000000000883';
    const app = await createE2eApp(browser, {
      language: 'en',
      authenticated: true,
      seed: ({ vault }) => {
        seedPeopleDbPage(vault);
        vault.setUserSecret(uidB, true);
      },
    });
    onTestFinished(() => app.close());
    await app.page.goto(app.server.url);
    await app.page.locator('#open-privacy').click();
    await app.page.locator('#privacy-view').waitFor({ state: 'visible' });
    await app.page.getByRole('tab', { name: 'People' }).click();
    await app.page.locator(`[data-person-row="${uidB}"]`).click();
    await app.page.locator('#privacy-person-detail').getByText('PERSON_01').waitFor({ state: 'visible' });
    await app.page.locator('#privacy-person-detail button').filter({ hasText: 'People Privacy' }).click();
    await app.page.locator('#return-to-privacy-btn').waitFor({ state: 'visible' });
    await app.page.locator('#ai-view-toggle').click();
    await app.page.locator('#ai-view-bar').waitFor({ state: 'visible' });
    const aiToggle = app.page.locator('#ai-view-toggle');
    await assertAiToggleContrast(app.page, aiToggle);
    await app.page.locator('#theme-toggle').click();
    await expect.poll(() => app.page.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(true);
    await assertAiToggleContrast(app.page, aiToggle);
    await app.page.locator('#theme-toggle').click();
    await expect.poll(() => app.page.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(false);
    await app.page.locator('[data-page-user-override]').filter({ hasText: 'Show on this page' }).click();
    await app.page
      .locator('[data-page-user-override]')
      .filter({ hasText: 'Hide on this page' })
      .waitFor({ state: 'visible' });
    await app.page.locator('#return-to-privacy-btn').click();
    await app.page.locator('#privacy-people-tab').waitFor({ state: 'visible' });
    expect(await app.page.locator('#privacy-people-tab').isVisible()).toBe(true);
    app.assertClean();
  });

  it('locates findings inside nested collapsed toggles, tall code blocks, and duplicate blocks', async () => {
    const app = await createE2eApp(browser, {
      language: 'en',
      authenticated: true,
      seed: ({ vault }) => seedLocatePage(vault),
    });
    onTestFinished(() => app.close());
    await app.page.goto(`${app.server.url}/page/${P1}`);
    const rows = app.page.locator('#findings-banner [data-finding-row]');
    await rows.first().waitFor({ state: 'visible' });
    expect(await rows.count()).toBe(2);
    await rows.nth(0).getByRole('button', { name: 'Locate in page' }).click();
    const mark = app.page.locator('#page-content mark.nv-locate-mark').first();
    await mark.waitFor({ state: 'visible' });
    expect(await app.page.locator('#page-content details.nv-toggle[open]').count()).toBe(2);
    expect(await mark.evaluate((el) => Boolean(el.closest('code.hljs')))).toBe(true);
    expect(await mark.evaluate((el) => getComputedStyle(el).backgroundColor)).not.toBe('rgba(0, 0, 0, 0)');
    await expect.poll(() => isMarkInViewport(mark)).toBe(true);
    await rows.nth(1).getByRole('button', { name: 'Locate in page' }).click();
    await expect
      .poll(() =>
        app.page
          .locator('#page-content mark.nv-locate-mark')
          .first()
          .evaluate((el) => el.closest('p') !== null),
      )
      .toBe(true);
    expect(await app.page.locator('[data-sonner-toast]', { hasText: 'not found' }).count()).toBe(0);
    app.assertClean();
  });
});

const mkComment = (id: string, discId: string, markdown: string) => ({
  id,
  discussionId: discId,
  pageId: P1,
  authorId: 'u-1',
  authorName: 'Alice',
  markdown,
  createdAt: '2026-12-20T10:00:00.000Z',
  editedAt: null,
  position: 0,
});

const seedAnchoredCommentsPage = (vault: VaultStore) => {
  vault.upsertPage(makeSeedPage({ id: P1, title: 'Anchored Comments', localMarkdown: 'First\n\nSecond' }));
  vault.replacePageBlocks(P1, [
    { blockId: 'blk-1', blockType: 'text', markdown: 'First' },
    { blockId: 'blk-2', blockType: 'text', markdown: 'Second' },
  ]);
  vault.replacePageDiscussions(P1, [
    {
      id: 'd-top',
      pageId: P1,
      blockId: P1,
      context: null,
      resolved: false,
      position: 0,
      comments: [mkComment('c-top', 'd-top', 'Top discussion')],
    },
    {
      id: 'd-blk2',
      pageId: P1,
      blockId: 'blk-2',
      context: 'Second',
      resolved: false,
      position: 1,
      comments: [mkComment('c-blk2', 'd-blk2', 'Anchored on block 2')],
    },
    {
      id: 'd-orphan',
      pageId: P1,
      blockId: 'blk-missing',
      context: null,
      resolved: false,
      position: 2,
      comments: [mkComment('c-orphan', 'd-orphan', 'Unmatched thread')],
    },
  ]);
};

describe('e2e: anchored block comments', () => {
  it('anchors block comments inside data-block-id and leaves only unmatched threads in footer', async () => {
    const app = await createE2eApp(browser, {
      language: 'en',
      authenticated: true,
      seed: ({ vault }) => seedAnchoredCommentsPage(vault),
    });
    onTestFinished(() => app.close());
    await app.page.goto(`${app.server.url}/page/${P1}`);
    await app.page.locator('#page-discussions [data-discussion-id="d-top"]').waitFor({ state: 'visible' });
    const anchored = app.page.locator(
      '[data-block-id="blk-2"] [data-block-comments-for="blk-2"] [data-discussion-id="d-blk2"]',
    );
    await anchored.waitFor({ state: 'visible' });
    expect(await app.page.locator('#page-comments [data-discussion-id="d-blk2"]').count()).toBe(0);
    expect(await app.page.locator('#page-comments [data-discussion-id="d-orphan"]').count()).toBe(1);
    app.assertClean();
  });
});
