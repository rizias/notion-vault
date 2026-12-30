import fs from 'node:fs';
import { type Browser, type BrowserContext, chromium, type Page } from 'playwright-core';
import { expect, onTestFinished, vi } from 'vitest';
import {
  initProfileFiles,
  loadConfig,
  type ResolvedConfig,
  saveServerAuth,
  updateProfileLanguage,
} from '../../src/config/loader.js';
import type { UpdateService } from '../../src/config/updateNotifier.js';
import type { NotionDriver } from '../../src/drivers/types.js';
import { VaultStore } from '../../src/storage/vaultStore.js';
import { findBrowserExecutable } from '../../src/ui/appBrowser.js';
import { type StartedUiServer, startUiServer } from '../../src/ui/server.js';
import { cleanupTempDir, makeTempDir } from './temp.js';

const HEADLESS_LAUNCH_ARGS = ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'];

export async function launchTestBrowser(): Promise<Browser> {
  const executablePath = findBrowserExecutable();
  const launchConfigs = new Map<boolean, Parameters<typeof chromium.launch>[0]>([
    [true, { headless: true, executablePath, args: HEADLESS_LAUNCH_ARGS }],
    [false, { headless: true, args: HEADLESS_LAUNCH_ARGS }],
  ]);
  return chromium.launch(launchConfigs.get(executablePath !== undefined));
}

const createOfflineStubDriver = (): NotionDriver => ({
  kind: 'session',
  origin: 'https://www.notion.so',
  verifyAuth: async () => ({ ok: true, userName: 'E2E User' }),
  listRootScopes: async () => [],
  checkVersions: async () => new Map(),
  fetchPage: async () => {
    throw new Error('Offline E2E driver does not fetch remote pages');
  },
  fetchDatabase: async () => {
    throw new Error('Offline E2E driver does not fetch remote databases');
  },
  resolveAssetDownloads: async () => new Map(),
  fetchPageHistory: async () => [],
});

export interface E2eSeedOptions {
  language?: 'en' | 'ru';
  authenticated?: boolean;
  updates?: UpdateService;
  isBuildNewer?: () => boolean;
  seed?: (ctx: { vault: VaultStore; config: ResolvedConfig }) => void;
}

export interface E2eApp {
  page: Page;
  context: BrowserContext;
  server: StartedUiServer;
  config: ResolvedConfig;
  tmpDir: string;
  assertClean(): void;
  close(): Promise<void>;
}

const noopSeed = (): void => undefined;

const writePlaintextE2eAuth = (config: ResolvedConfig): void => {
  saveServerAuth(config, {
    serverName: 'main',
    kind: 'session',
    creds: {},
    origin: 'https://www.notion.so',
  });
  fs.writeFileSync(
    config.paths.credentialsFile,
    `${JSON.stringify({ main: { tokenV2: 'synthetic-e2e-token' } }, null, 2)}\n`,
    { encoding: 'utf8', mode: 0o600 },
  );
};

export async function createE2eApp(browser: Browser, options: E2eSeedOptions = {}): Promise<E2eApp> {
  const tmpDir = makeTempDir('nvault-e2e-');
  vi.stubEnv('NOTION_VAULT_HOME', tmpDir);
  vi.stubEnv('NOTION_VAULT_PROFILE', undefined);
  vi.stubEnv('NOTION_VAULT_LANGUAGE', undefined);
  onTestFinished(() => {
    vi.unstubAllEnvs();
    cleanupTempDir(tmpDir);
  });
  initProfileFiles('default');
  const initialConfig = loadConfig();
  updateProfileLanguage(initialConfig, options.language ?? 'en');
  const authActions = new Map<boolean, () => void>([[true, () => writePlaintextE2eAuth(initialConfig)]]);
  (authActions.get(Boolean(options.authenticated)) ?? noopSeed)();
  const config = loadConfig();
  const vault = new VaultStore(config.paths.vaultDbFile);
  (options.seed ?? noopSeed)({ vault, config });
  vault.close();
  const server = await startUiServer({
    config,
    host: '127.0.0.1',
    port: 0,
    openApp: false,
    autoSyncIntervalMs: 0,
    updates: options.updates,
    isBuildNewer: options.isBuildNewer,
    driverOverride: createOfflineStubDriver(),
  });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  const failedRequests: string[] = [];
  const externalRequests: string[] = [];
  await page.route(/^https?:\/\/(?!(?:localhost|127(?:\.\d+){3}|\[::1\])(?::\d+)?\/)/i, (route, request) => {
    externalRequests.push(request.url());
    return route.abort();
  });
  page.on('pageerror', (err) => pageErrors.push(err.message));
  page.on('console', (msg) => {
    const collector = new Map<string, () => void>([['error', () => consoleErrors.push(msg.text())]]);
    (collector.get(msg.type()) ?? noopSeed)();
  });
  page.on('response', (res) => {
    const collector = new Map<boolean, () => void>([[true, () => failedRequests.push(`${res.status()} ${res.url()}`)]]);
    (collector.get(res.status() >= 400) ?? noopSeed)();
  });
  return {
    page,
    context,
    server,
    config,
    tmpDir,
    assertClean: () => {
      expect(externalRequests, 'external HTTP requests').toEqual([]);
      expect(pageErrors, 'pageerror events').toEqual([]);
      expect(consoleErrors, 'console.error messages').toEqual([]);
      expect(failedRequests, 'HTTP >= 400 responses').toEqual([]);
    },
    close: async () => {
      await context.close();
      await server.close();
      vi.unstubAllEnvs();
      cleanupTempDir(tmpDir);
    },
  };
}
