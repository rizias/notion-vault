import os from 'node:os';
import path from 'node:path';
import type { Browser } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createUpdateService } from '../../src/config/updateNotifier.js';
import { createE2eApp, launchTestBrowser } from '../helpers/browserHarness.js';
import { makeSeedPage } from '../helpers/seedFixtures.js';

const P1 = '00000000-0000-4000-8000-000000000401';
const P2 = '00000000-0000-4000-8000-000000000402';
const evidence = path.join(os.tmpdir(), 'nvault-update-notifier-evidence');

let browser: Browser;

beforeAll(async () => {
  browser = await launchTestBrowser();
}, 30_000);

afterAll(async () => {
  await browser.close();
});

describe('e2e: update notifications', () => {
  it.each([
    { language: 'en', message: 'Update available. v0.1.0 -> v0.2.0. Run nvault update.' },
    { language: 'ru', message: 'Доступно обновление. v0.1.0 -> v0.2.0. Выполните nvault update.' },
  ] satisfies { language: 'en' | 'ru'; message: string }[])(
    'shows an npm release in $language',
    async ({ language, message }) => {
      const pkg = { name: '@example/vault', version: '0.1.0' };
      const updates = createUpdateService({
        env: {},
        argv: [],
        isCi: false,
        packageMeta: () => pkg,
        now: () => 0,
        createNotifier: () => ({
          update: { name: pkg.name, current: pkg.version, latest: '0.2.0', type: 'minor' },
          check: () => undefined,
          notify: () => undefined,
        }),
      });
      const app = await createE2eApp(browser, {
        language,
        authenticated: true,
        updates,
        isBuildNewer: () => false,
        seed: ({ vault }) => vault.upsertPage(makeSeedPage({ id: P1, title: 'Project notes' })),
      });
      onTestFinished(() => app.close());
      await app.page.clock.install();
      await app.page.goto(app.server.url);
      const banner = app.page.locator('#sidebar-update-banner');
      await banner.waitFor({ state: 'visible' });
      expect(await banner.textContent()).toBe(message);
      const toast = app.page.locator('[data-sonner-toast][data-mounted="true"]', { hasText: message });
      await toast.waitFor({ state: 'visible' });
      expect(await toast.count()).toBe(1);
      await app.page.screenshot({ path: path.join(evidence, `banner-${language}.png`), animations: 'disabled' });
      await app.page.clock.fastForward(10_000);
      await toast.waitFor({ state: 'detached' });
      const poll = app.page.waitForResponse('**/api/state?updates=1');
      await app.page.clock.fastForward(50_000);
      expect((await poll).status()).toBe(200);
      expect(await banner.textContent()).toBe(message);
      await app.page.locator('#lang-toggle').click();
      await banner.filter({ hasNotText: message }).waitFor({ state: 'visible' });
      expect(await app.page.locator('[data-sonner-toast]').count()).toBe(0);
      app.assertClean();
    },
  );

  it('advises relaunching after local changes and clears both notices on return to none', async () => {
    const isBuildNewer = vi.fn<() => boolean>(() => true);
    const app = await createE2eApp(browser, {
      language: 'en',
      authenticated: true,
      isBuildNewer,
      seed: ({ vault }) => vault.upsertPage(makeSeedPage({ id: P1, title: 'Project notes' })),
    });
    onTestFinished(() => app.close());
    await app.page.goto(app.server.url);
    const message = 'Server files changed. Relaunch Notion Vault.';
    const banner = app.page.locator('#sidebar-update-banner');
    await banner.waitFor({ state: 'visible' });
    expect(await banner.textContent()).toBe(message);
    const toast = app.page.locator('[data-sonner-toast][data-mounted="true"]', { hasText: message });
    await toast.waitFor({ state: 'visible' });
    await app.page.screenshot({ path: path.join(evidence, 'banner-local-en.png'), animations: 'disabled' });
    isBuildNewer.mockReturnValue(false);
    const poll = app.page.waitForResponse('**/api/state?updates=1');
    await app.page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
    expect((await poll).status()).toBe(200);
    await banner.waitFor({ state: 'detached' });
    await toast.waitFor({ state: 'detached' });
    expect(await banner.count()).toBe(0);
    app.assertClean();
  });
});

describe('e2e: editor, 3-way diff merge, and offline media fallback', () => {
  it('edits page locally and inspects change in History modal', async () => {
    const app = await createE2eApp(browser, {
      language: 'en',
      authenticated: true,
      seed: ({ vault }) => {
        vault.upsertPage(makeSeedPage({ id: P1, title: 'Editable Doc', localMarkdown: 'Original line' }));
      },
    });
    onTestFinished(() => app.close());
    await app.page.goto(`${app.server.url}/page/${P1}`);
    await app.page.locator('#edit-btn').click();
    const cmContent = app.page.locator('#editor-layout .cm-content');
    await cmContent.click();
    await app.page.keyboard.press('End');
    await app.page.keyboard.press('Enter');
    await app.page.keyboard.type('Added local line');
    await app.page.locator('#save-edit-btn').click();
    await app.page.locator('#page-meta-strip', { hasText: 'Edited' }).waitFor({ state: 'visible' });
    await app.page.locator('#history-btn').click();
    await app.page.locator('#history-modal [data-history-tab="local"]').click();
    await app.page.locator('#history-diff', { hasText: 'Added local line' }).waitFor({ state: 'visible' });
    expect(await app.page.locator('#history-diff').textContent()).toContain('Added local line');
    app.assertClean();
  });

  it('applies clean 3-way merge from Diff dialog', async () => {
    const app = await createE2eApp(browser, {
      language: 'en',
      authenticated: true,
      seed: ({ vault }) => {
        vault.upsertPage(
          makeSeedPage({
            id: P1,
            title: 'Diverged Merge Page',
            syncStatus: 'diverged',
            baseMarkdown: 'Line A\nLine B\nLine C',
            localMarkdown: 'Line A local\nLine B\nLine C',
            remoteMarkdown: 'Line A\nLine B\nLine C remote',
          }),
        );
      },
    });
    onTestFinished(() => app.close());
    await app.page.goto(`${app.server.url}/page/${P1}`);
    await app.page.locator('#diff-btn').click();
    const modal = app.page.locator('#diff-modal');
    await modal.waitFor({ state: 'visible' });
    await modal.getByRole('button', { name: 'Apply 3-way merge' }).click();
    await modal.waitFor({ state: 'hidden' });
    await app.page.locator('#page-content', { hasText: 'Line C remote' }).waitFor({ state: 'visible' });
    expect(await app.page.locator('#page-content').textContent()).toContain('Line A local');
    expect(await app.page.locator('#page-content').textContent()).toContain('Line C remote');
    app.assertClean();
  });

  it('renders pages with uncached cover and icon offline without HTTP errors or delays', async () => {
    const app = await createE2eApp(browser, {
      language: 'en',
      authenticated: true,
      seed: ({ vault }) => {
        vault.upsertPage(
          makeSeedPage({
            id: P2,
            title: 'Offline Media Page',
            cover: 'https://images.example.test/offline-cover.png',
            icon: 'https://images.example.test/offline-icon.png',
          }),
        );
      },
    });
    onTestFinished(() => app.close());
    await app.page.goto(`${app.server.url}/page/${P2}`);
    await app.page.locator('#page-title', { hasText: 'Offline Media Page' }).waitFor({ state: 'visible' });
    expect(await app.page.locator('#page-title').textContent()).toContain('Offline Media Page');
    app.assertClean();
  });
});
