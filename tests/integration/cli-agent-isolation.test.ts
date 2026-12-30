import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { syncSearchIndexForBranch } from '../../src/secrets/searchIndex.js';
import { checkDesktopNeedsBuild } from '../../src/ui/desktopLauncherConfig.js';
import { makeSeedPage, makeTempHome, openTestVault, seedAssetFixture } from '../helpers/seedFixtures.js';

const cliEntry = path.resolve('dist/cli/index.js');

const PageGetSchema = z.object({
  isSecretLocked: z.boolean(),
  localUrl: z.string(),
  notionUrl: z.string(),
  markdown: z.null(),
});

const AssetGetSchema = z.object({
  isSecret: z.boolean(),
  path: z.null(),
  localUrl: z.string(),
});

const runCli = (homeDir: string, args: string[]) =>
  spawnSync(process.execPath, [cliEntry, ...args], {
    encoding: 'utf8',
    env: { ...process.env, NOTION_VAULT_HOME: homeDir, CI: '1' },
  });

const seedLockedCliFixture = (home: string): string => {
  const { config, vault } = openTestVault();
  const pageId = '00000000-0000-4000-8000-000000000050';
  fs.mkdirSync(config.paths.privateAssetsDir, { recursive: true });
  fs.writeFileSync(path.join(config.paths.privateAssetsDir, 'secret.png'), 'private-bytes');
  vault.upsertPage(
    makeSeedPage({
      id: pageId,
      title: 'Locked Ops Page',
      secretLock: 'page',
      localMarkdown: 'SUPER_SECRET_CLI_BODY',
      baseMarkdown: 'SUPER_SECRET_CLI_BODY',
      remoteMarkdown: 'SUPER_SECRET_CLI_BODY',
    }),
  );
  seedAssetFixture(vault, {
    id: 'sec-asset',
    pageId,
    sourceUrl: 'https://example.com/secret.png',
    originalName: 'secret.png',
    mime: 'image/png',
    ext: '.png',
    sha256: 'deadbeef',
    sizeBytes: 13,
    isSecret: true,
    status: 'saved',
    storageZone: 'private',
    fileName: 'secret.png',
    thumbName: null,
    lastError: null,
    updatedAt: '2026-12-21T00:00:00.000Z',
  });
  syncSearchIndexForBranch(vault.db, pageId, { uiHost: '127.0.0.1', uiPort: 4321 });
  expect(home.length).toBeGreaterThan(0);
  return pageId;
};

describe('CLI agent read isolation', () => {
  it('prints help without update banner in CI mode', () => {
    const home = makeTempHome('nv-cli-help-');
    const res = runCli(home, ['--help']);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('Notion Vault');
    expect(res.stdout).toContain('shortcut');
    expect(res.stderr).not.toContain('Update available');
    const pkgDir = path.join(home, 'published-pkg');
    fs.mkdirSync(path.join(pkgDir, 'dist', 'cli'), { recursive: true });
    fs.mkdirSync(path.join(pkgDir, 'dist', 'ui', 'web'), { recursive: true });
    fs.writeFileSync(path.join(pkgDir, 'dist', 'cli', 'index.js'), 'export {};\n', 'utf8');
    fs.writeFileSync(path.join(pkgDir, 'dist', 'ui', 'web', 'index.html'), '<!doctype html>\n', 'utf8');
    expect(checkDesktopNeedsBuild(pkgDir)).toBe(false);
  });

  it('isolates locked pages, redacts secret assets with exit code 4, and masks tree output', () => {
    const home = makeTempHome('nv-cli-iso-');
    const pageId = seedLockedCliFixture(home);
    const getRes = runCli(home, ['get', pageId, '--json']);
    expect(getRes.status).toBe(0);
    const getJson = PageGetSchema.parse(JSON.parse(getRes.stdout));
    expect(getJson.isSecretLocked).toBe(true);
    expect(getJson.markdown).toBeNull();
    expect(getJson.localUrl).toContain(`/page/${pageId}`);
    expect(getRes.stdout).not.toContain('SUPER_SECRET_CLI_BODY');
    const assetRes = runCli(home, ['asset', 'sec-asset', '--json']);
    expect(assetRes.status).toBe(4);
    const assetJson = AssetGetSchema.parse(JSON.parse(assetRes.stdout));
    expect(assetJson.isSecret).toBe(true);
    expect(assetJson.path).toBeNull();
    const treeRes = runCli(home, ['tree', '--json']);
    expect(treeRes.status).toBe(0);
    expect(treeRes.stdout).toContain('[SECRET PAGE]');
    expect(treeRes.stdout).not.toContain('Locked Ops Page');
  });

  it('never leaks credentials or private assets in search and redacted export CLI output', () => {
    const home = makeTempHome('nv-cli-exp-');
    const { config, vault } = openTestVault();
    const outDir = path.join(home, 'agent-export');
    fs.writeFileSync(config.paths.credentialsFile, JSON.stringify({ main: { tokenV2: 'SYNTH_CRED_NEVER_LEAK' } }));
    vault.upsertPage(makeSeedPage({ id: 'p-pub', title: 'Public Doc', localMarkdown: 'Hello {{secret:INLINE_HIDE}}' }));
    syncSearchIndexForBranch(vault.db, 'p-pub', { uiHost: '127.0.0.1', uiPort: 4321 });

    const searchRes = runCli(home, ['search', 'INLINE_HIDE', '--json']);
    expect(searchRes.status).toBe(0);
    const searchJson = z.object({ results: z.array(z.unknown()) }).parse(JSON.parse(searchRes.stdout));
    expect(searchJson.results).toEqual([]);
    expect(searchRes.stdout).not.toContain('SYNTH_CRED_NEVER_LEAK');

    const expRes = runCli(home, ['export', '--out', outDir, '--redacted']);
    expect(expRes.status).toBe(0);
    const exported = fs.readdirSync(path.join(outDir, 'pages'));
    const body = fs.readFileSync(path.join(outDir, 'pages', exported[0] ?? ''), 'utf8');
    expect(body).not.toContain('INLINE_HIDE');
    expect(body).not.toContain('SYNTH_CRED_NEVER_LEAK');
  });

  it('rejects unknown flags on init and update with exit code 2', () => {
    const home = makeTempHome('nv-cli-init-flags-');
    expect(runCli(home, ['init', '--typo']).status).toBe(2);
    expect(runCli(home, ['update', '--typo']).status).toBe(2);
  });

  it('rejects flag-like missing values on export --out -z with exit code 2', () => {
    const home = makeTempHome('nv-cli-out-flag-');
    expect(runCli(home, ['export', '--out', '-z']).status).toBe(2);
  });
});
