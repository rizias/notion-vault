import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod';
import { pageMediaCacheKey, resolvePageMediaUrl } from '../../src/assets/pageMedia.js';
import {
  bindDirectoryToProfile,
  initProfileFiles,
  loadConfig,
  saveServerAuth,
  setActiveProfile,
  unbindDirectory,
} from '../../src/config/loader.js';
import { renderPageMarkdown } from '../../src/markdown/index.js';
import { AgentReadView } from '../../src/secrets/agentReadView.js';
import { syncSearchIndexForAll } from '../../src/secrets/searchIndex.js';
import { installSkills, maybeRefreshSkills } from '../../src/skills/updater.js';
import { placeSkill } from '../../src/skills/updaterFiles.js';
import { registryPath } from '../../src/skills/updaterState.js';
import { ensureAppBrowserNoTranslate, pruneAppBrowserCache } from '../../src/ui/appBrowser.js';
import { appendUiErrorLog, readUiErrorLog, resolveUiErrorLogPath } from '../../src/ui/errorLog.js';
import { LIVE_TREE_REFRESH_MS, shouldRefreshLiveTree } from '../../src/ui/web/features/state/syncRefreshGate.js';
import { makeSeedPage, makeTempHome, openTestVault } from '../helpers/seedFixtures.js';
import { cleanupTempDir, makeTempDir } from '../helpers/temp.js';

const PrefsSchema = z.object({
  intl: z.object({ selected_languages: z.string() }),
  translate: z.object({ enabled: z.boolean() }),
  translate_site_blocklist: z.array(z.string()),
  translate_blocked_languages: z.array(z.string()),
});

const UserVersionSchema = z.object({ user_version: z.number() });

const makeDir = (prefix: string): string => {
  const dir = makeTempDir(prefix);
  onTestFinished(() => cleanupTempDir(dir));
  return dir;
};

const writeSkillTemplate = (root: string, version: string): string => {
  const dir = path.join(root, 'notion-vault');
  fs.mkdirSync(path.join(dir, 'references'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'SKILL.md'),
    `---\nname: notion-vault\ndescription: test\nnotion-vault-skill-version: ${version}\n---\nbody\n`,
    'utf8',
  );
  fs.writeFileSync(path.join(dir, 'references', 'cli.md'), `cli-${version}\n`, 'utf8');
  return root;
};

describe('configuration, bindings, storage meta, skills, and i18n', () => {
  it('loads defaults, initializes profiles idempotently, and switches active profile', () => {
    makeTempHome('nv-cfg-');
    expect(loadConfig().profileName).toBe('default');
    expect(loadConfig().language.value).toBe('en');
    const first = initProfileFiles('default');
    fs.writeFileSync(first.profileFile, `${JSON.stringify({ description: 'keep-me' })}\n`, 'utf8');
    initProfileFiles('default');
    expect(fs.readFileSync(first.profileFile, 'utf8')).toContain('keep-me');
    initProfileFiles('work');
    setActiveProfile('work');
    expect(loadConfig().profileName).toBe('work');
    expect(loadConfig().profileSource).toBe('config');
  });

  it('applies env precedence, validates server prefixes/origins, and protects auth values', () => {
    makeTempHome('nv-cfg-env-');
    const paths = initProfileFiles('default');
    vi.stubEnv('NOTION_VAULT_LANGUAGE', 'ru');
    const cfg = loadConfig();
    expect(cfg.language).toEqual({ value: 'ru', source: 'env' });
    fs.writeFileSync(paths.credentialsFile, '{ "main": { "tokenV2": super-secret-value-xyz }', 'utf8');
    expect(() => loadConfig()).toThrowError(/Не удалось безопасно прочитать или проверить файл секретов/);
    expect(() => loadConfig()).not.toThrowError(/super-secret-value-xyz/);
    fs.unlinkSync(paths.credentialsFile);
    fs.writeFileSync(
      paths.profileFile,
      JSON.stringify({ servers: { 'foo-bar': { kind: 'session' }, foo_bar: { kind: 'session' } } }),
    );
    expect(() => loadConfig()).toThrowError(/collide on env prefix/);
    fs.writeFileSync(
      paths.profileFile,
      JSON.stringify({ servers: { main: { kind: 'session', origin: 'javascript:alert(1)' } } }),
    );
    expect(() => loadConfig()).toThrowError(/Invalid profile config/);
    fs.writeFileSync(
      paths.profileFile,
      JSON.stringify({ servers: { main: { kind: 'session', origin: 'http://127.0.0.1:8080' } } }),
    );
    expect(loadConfig().servers[0]?.origin.value).toBe('http://127.0.0.1:8080');
  });

  it('saves and reloads server credentials cleanly', () => {
    makeTempHome('nv-cfg-auth-');
    initProfileFiles('default');
    const cfg = loadConfig();
    saveServerAuth(cfg, { serverName: 'main', kind: 'session', creds: {}, origin: 'https://www.notion.so' });
    fs.writeFileSync(
      cfg.paths.credentialsFile,
      `${JSON.stringify({ main: { tokenV2: 'synthetic-token-value-123456' } }, null, 2)}\n`,
      { encoding: 'utf8', mode: 0o600 },
    );
    const reloaded = loadConfig();
    expect(reloaded.rawCredentials.main?.tokenV2).toBe('synthetic-token-value-123456');
    expect(reloaded.servers[0]?.credentials.tokenV2).toEqual({ set: true, source: 'file' });
  });

  it('stores user_version 1 with contentless FTS5 and binds project directories', () => {
    const tmpDir = makeTempHome('nv-bind-');
    const { config, vault } = openTestVault();
    vault.upsertPage(makeSeedPage({ id: 'p-clean', title: 'Alpha Runbook', localMarkdown: 'Alpha body content' }));
    syncSearchIndexForAll(vault.db, { uiHost: '127.0.0.1', uiPort: 0 });
    const check = new DatabaseSync(config.paths.vaultDbFile, { readOnly: true });
    expect(UserVersionSchema.parse(check.prepare('PRAGMA user_version').get()).user_version).toBe(1);
    check.close();
    const view = AgentReadView.open(config);
    expect(view.search('Alpha')[0]?.page.id).toBe('p-clean');
    view.close();
    initProfileFiles('work');
    const projDir = path.join(tmpDir, 'my-repo');
    const subDir = path.join(projDir, 'packages', 'app');
    fs.mkdirSync(subDir, { recursive: true });
    bindDirectoryToProfile(projDir, 'work');
    expect(loadConfig({}, subDir).profileName).toBe('work');
    expect(unbindDirectory(projDir).removed).toBe(true);
    expect(loadConfig({}, subDir).profileName).toBe('default');
  });

  it('prunes Chrome bloat dirs and preserves Preferences with translate disabled', () => {
    const profile = makeDir('nv-browser-');
    const prefs = path.join(profile, 'Default', 'Preferences');
    const crx = path.join(profile, 'component_crx_cache');
    const cache = path.join(profile, 'Default', 'Cache');
    fs.mkdirSync(path.dirname(prefs), { recursive: true });
    fs.mkdirSync(crx, { recursive: true });
    fs.mkdirSync(cache, { recursive: true });
    fs.writeFileSync(
      prefs,
      JSON.stringify({ intl: { selected_languages: 'ru-RU,ru' }, translate_site_blocklist: ['example.com'] }),
      'utf8',
    );
    fs.writeFileSync(path.join(crx, 'blob'), 'x');
    fs.writeFileSync(path.join(cache, 'item'), 'y');
    ensureAppBrowserNoTranslate(profile);
    const raw: unknown = JSON.parse(fs.readFileSync(prefs, 'utf8'));
    const parsed = PrefsSchema.parse(raw);
    expect(parsed.translate.enabled).toBe(false);
    expect(parsed.translate_site_blocklist).toEqual(['example.com', '127.0.0.1', 'localhost']);
    expect(parsed.translate_blocked_languages).toEqual(['en', 'ru']);
    expect(pruneAppBrowserCache(profile)).toBe(2);
    expect(fs.existsSync(prefs)).toBe(true);
  });

  it('installs and refreshes selected skills while rejecting corrupt or escaping registries', async () => {
    const tmpDir = makeDir('nv-skills-');
    const templates = writeSkillTemplate(path.join(tmpDir, 'tpl'), '0.1.0');
    const stateDir = path.join(tmpDir, 'state');
    const projectDir = path.join(tmpDir, 'project');
    fs.mkdirSync(projectDir, { recursive: true });
    const report = await installSkills({
      pkgName: '@rizias/notion-vault',
      version: '0.1.0',
      templates,
      stateDir,
      projectDir,
      ask: {
        chooseTargets: async () => [{ id: 'project', root: projectDir, harnesses: ['claude'] }],
        confirm: async () => true,
      },
    });
    expect(report.installed).toHaveLength(1);
    const dest = path.join(projectDir, '.claude', 'skills', 'notion-vault');
    fs.writeFileSync(path.join(dest, 'my-rules.md'), 'keep user note', 'utf8');
    writeSkillTemplate(templates, '0.2.0');
    const refreshed = maybeRefreshSkills({
      pkgName: '@rizias/notion-vault',
      version: '0.2.0',
      templates,
      stateDir,
      quiet: true,
    });
    expect(refreshed.refreshed).toHaveLength(1);
    expect(fs.readFileSync(path.join(dest, 'SKILL.md'), 'utf8')).toContain('0.2.0');
    expect(fs.readFileSync(path.join(dest, 'my-rules.md'), 'utf8')).toBe('keep user note');
    const badState = makeDir('nv-skills-bad-');
    fs.writeFileSync(registryPath(badState), '{corrupt json', 'utf8');
    maybeRefreshSkills({
      pkgName: '@rizias/notion-vault',
      version: '0.1.0',
      templates,
      stateDir: badState,
      quiet: true,
    });
    expect(fs.readFileSync(registryPath(badState), 'utf8')).toBe('{corrupt json');
  });

  it('skips unsafe skill registry entries pointing outside skills directories', () => {
    const tmpDir = makeDir('nv-skills-escape-');
    const stateDir = path.join(tmpDir, 'state');
    const templates = writeSkillTemplate(path.join(tmpDir, 'tpl'), '0.1.0');
    const outside = path.join(tmpDir, 'outside');
    fs.mkdirSync(outside, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(
      registryPath(stateDir),
      JSON.stringify({
        '@rizias/notion-vault': {
          version: '0.0.1',
          skills: { 'notion-vault': [{ path: outside, files: ['SKILL.md'] }] },
        },
      }),
      'utf8',
    );
    const res = maybeRefreshSkills({
      pkgName: '@rizias/notion-vault',
      version: '0.1.0',
      templates,
      stateDir,
      quiet: true,
    });
    expect(res.refreshed).toEqual([]);
    expect(res.skipped[0]?.reason).toBe('failed');
  });

  it('localizes backend markdown output in Russian without leaking English defaults', () => {
    const md = [
      '[[TOC]]',
      ':::database 00000000-0000-4000-8000-000000000010',
      ':::toggle',
      'Hidden',
      ':::',
      ':::secret',
      'tok',
      ':::',
      '{{secret:a}} [M](notion-page:00000000-0000-4000-8000-000000000020)',
    ].join('\n');
    const { html } = renderPageMarkdown(md, { language: 'ru' });
    expect(html).toContain('aria-label="Оглавление"');
    expect(html).toContain(
      '<div class="nv-db-embed not-prose" data-db-id="00000000-0000-4000-8000-000000000010"></div>',
    );
    expect(html).toContain('<summary>Подробнее</summary>');
    expect(html).toContain('СЕКРЕТ #1 · Скрыто от ИИ');
    expect(html).toContain('Не синхронизирована');
    expect(html).not.toContain('Not synced');
  });

  it('resolves page media URLs and generates deterministic cache keys', () => {
    const origin = 'https://www.notion.so';
    expect(resolvePageMediaUrl('/images/cover.jpg', origin)).toBe('https://www.notion.so/images/cover.jpg');
    expect(resolvePageMediaUrl('attachment:abc:icon.png', origin)).toBe('attachment:abc:icon.png');
    expect(resolvePageMediaUrl('https://cdn.example.test/a.png', origin)).toBe('https://cdn.example.test/a.png');
    expect(resolvePageMediaUrl('   ', origin)).toBeNull();
    const k1 = pageMediaCacheKey('/images/cover.jpg', origin, 'fallback');
    const k2 = pageMediaCacheKey('https://www.notion.so/images/cover.jpg', origin, 'fallback');
    expect(k1).toBe(k2);
    expect(k1).toHaveLength(24);
    expect(pageMediaCacheKey('', origin, 'fallback')).toBe('fallback');
  });

  it('rejects invalid global profiles and matches ..docs bindings', () => {
    const tmpHome = makeTempHome('nv-r5-cfg-');
    fs.writeFileSync(path.join(tmpHome, 'config.json'), JSON.stringify({ profile: 'bad profile', bindings: {} }));
    expect(() => loadConfig({})).toThrow(/profile/i);
    fs.rmSync(path.join(tmpHome, 'config.json'), { force: true });
    initProfileFiles('work');
    const parentDir = path.join(tmpHome, 'proj');
    const dotDotDocs = path.join(parentDir, '..docs');
    fs.mkdirSync(dotDotDocs, { recursive: true });
    bindDirectoryToProfile(parentDir, 'work');
    expect(loadConfig({}, dotDotDocs).profileName).toBe('work');
  });

  it('reports mixed custom harnesses, detects modified reference docs, and leaves no ownership on fail', async () => {
    const tmpDir = makeDir('nv-r5-skills-');
    const templates = writeSkillTemplate(path.join(tmpDir, 'tpl'), '0.1.0');
    const stateDir = path.join(tmpDir, 'state');
    const codexSkills = path.join(tmpDir, 'mixed', '.codex', 'skills');
    const mixedReport = await installSkills({
      pkgName: '@rizias/notion-vault',
      version: '0.1.0',
      templates,
      stateDir,
      ask: {
        chooseTargets: async () => [{ id: 'custom', root: codexSkills, harnesses: ['codex', 'claude'] }],
        confirm: async () => true,
      },
    });
    expect(mixedReport.skipped.some((s) => (s.message ?? '').includes('claude'))).toBe(true);
    const refDir = path.join(codexSkills, 'notion-vault', 'references');
    fs.mkdirSync(refDir, { recursive: true });
    fs.mkdirSync(path.join(templates, 'notion-vault', 'references'), { recursive: true });
    fs.writeFileSync(path.join(templates, 'notion-vault', 'references', 'cli.md'), 'orig', 'utf8');
    fs.writeFileSync(path.join(refDir, 'cli.md'), 'tampered', 'utf8');
    const refRes = maybeRefreshSkills({
      pkgName: '@rizias/notion-vault',
      version: '0.1.0',
      templates,
      stateDir,
      quiet: true,
    });
    expect(refRes.refreshed).toHaveLength(1);
    expect(fs.readFileSync(path.join(refDir, 'cli.md'), 'utf8')).toBe('orig');
    const failProj = path.join(tmpDir, 'failproj');
    const clashDir = path.join(failProj, '.claude', 'skills', 'notion-vault', 'references');
    fs.mkdirSync(clashDir, { recursive: true });
    fs.mkdirSync(path.join(clashDir, 'cli.md'));
    const failState = path.join(tmpDir, 'failstate');
    const failRep = await installSkills({
      pkgName: '@rizias/notion-vault',
      version: '0.1.0',
      templates,
      stateDir: failState,
      projectDir: failProj,
      ask: {
        chooseTargets: async () => [{ id: 'project', root: failProj, harnesses: ['claude'] }],
        confirm: async () => true,
      },
    });
    expect(failRep.skipped[0]?.reason).toBe('failed');
    expect(fs.existsSync(registryPath(failState))).toBe(false);
  });

  it('restores modified and retired skill files when placeSkill fails mid-update', () => {
    const tmpDir = makeDir('nv-r6-skill-rb-');
    const templateRoot = writeSkillTemplate(path.join(tmpDir, 'tpl'), '0.2.0');
    const templateDir = path.join(templateRoot, 'notion-vault');
    const dest = path.join(tmpDir, '.claude', 'skills', 'notion-vault');
    fs.mkdirSync(path.join(dest, 'references'), { recursive: true });
    fs.mkdirSync(path.join(templateDir, 'references'), { recursive: true });
    fs.writeFileSync(path.join(dest, 'SKILL.md'), '---\nnotion-vault-skill-version: 0.1.0\n---\nold\n', 'utf8');
    fs.writeFileSync(path.join(dest, 'references', 'cli.md'), 'old-cli', 'utf8');
    fs.writeFileSync(path.join(dest, 'references', 'retired.md'), 'old-retired', 'utf8');
    fs.writeFileSync(path.join(templateDir, 'references', 'cli.md'), 'new-cli', 'utf8');
    fs.mkdirSync(path.join(dest, `SKILL.md.${process.pid}.tmp`), { recursive: true });
    expect(() => placeSkill(templateDir, dest, ['SKILL.md', 'references/cli.md', 'references/retired.md'])).toThrow(
      /EISDIR|EPERM|EACCES|directory|permitted/i,
    );
    expect(fs.readFileSync(path.join(dest, 'references', 'cli.md'), 'utf8')).toBe('old-cli');
    expect(fs.readFileSync(path.join(dest, 'references', 'retired.md'), 'utf8')).toBe('old-retired');
  });

  it('reports skipped incompatible harnesses and retires removed shipped files on refresh', async () => {
    const tmpDir = makeDir('nv-r6-skill-skip-');
    const templates = writeSkillTemplate(path.join(tmpDir, 'tpl'), '0.1.0');
    const stateDir = path.join(tmpDir, 'state');
    const codexSkills = path.join(tmpDir, 'only', '.codex', 'skills');
    const onlyBad = await installSkills({
      pkgName: '@rizias/notion-vault',
      version: '0.1.0',
      templates,
      stateDir,
      ask: {
        chooseTargets: async () => [{ id: 'custom', root: codexSkills, harnesses: ['claude'] }],
        confirm: async () => true,
      },
    });
    expect(onlyBad.installed).toEqual([]);
    expect(onlyBad.skipped.some((s) => (s.message ?? '').includes('claude'))).toBe(true);
    const dest = path.join(codexSkills, 'notion-vault');
    fs.mkdirSync(path.join(dest, 'references'), { recursive: true });
    fs.writeFileSync(path.join(dest, 'SKILL.md'), '---\nnotion-vault-skill-version: 0.1.0\n---\nbody\n', 'utf8');
    fs.writeFileSync(path.join(dest, 'references', 'old.md'), 'stale', 'utf8');
    fs.mkdirSync(path.dirname(registryPath(stateDir)), { recursive: true });
    fs.writeFileSync(
      registryPath(stateDir),
      JSON.stringify({
        '@rizias/notion-vault': {
          version: '0.1.0',
          skills: { 'notion-vault': [{ path: dest, files: ['SKILL.md', 'references/old.md'] }] },
        },
      }),
      'utf8',
    );
    const refreshed = maybeRefreshSkills({
      pkgName: '@rizias/notion-vault',
      version: '0.1.0',
      templates,
      stateDir,
      quiet: true,
    });
    expect(refreshed.refreshed).toHaveLength(1);
    expect(fs.existsSync(path.join(dest, 'references', 'old.md'))).toBe(false);
  });

  it('gates live tree refreshes to visible running syncs with new progress every 5 seconds', () => {
    const base = {
      running: true,
      mode: 'scope',
      startedAt: '2026-12-26T00:00:00.000Z',
      totalQueued: 10,
      completed: 1,
      skipped: 0,
      diverged: 0,
      errors: 0,
      currentPageId: null,
      currentPageTitle: null,
      recentErrors: [],
    };
    const emptyGate = { lastKey: '', lastRefreshAt: 0 };
    expect(shouldRefreshLiveTree({ ...base, running: false }, emptyGate, 10_000, true)).toBe(false);
    expect(shouldRefreshLiveTree(base, emptyGate, 10_000, false)).toBe(false);
    expect(shouldRefreshLiveTree({ ...base, completed: 0 }, emptyGate, 10_000, true)).toBe(false);
    expect(shouldRefreshLiveTree(base, emptyGate, LIVE_TREE_REFRESH_MS, true)).toBe(true);
    const afterFirst = { lastKey: ':1:0:0:0:0', lastRefreshAt: LIVE_TREE_REFRESH_MS };
    expect(shouldRefreshLiveTree(base, afterFirst, 20_000, true)).toBe(false);
    expect(shouldRefreshLiveTree({ ...base, completed: 2 }, afterFirst, LIVE_TREE_REFRESH_MS + 4_999, true)).toBe(
      false,
    );
    expect(shouldRefreshLiveTree({ ...base, completed: 2 }, afterFirst, LIVE_TREE_REFRESH_MS * 2, true)).toBe(true);
    expect(
      shouldRefreshLiveTree({ ...base, phase: 'db_rows', completed: 2 }, emptyGate, LIVE_TREE_REFRESH_MS, true),
    ).toBe(false);
  });

  it('persists, reads newest-first, skips malformed lines, clamps limits, and rotates ui error log', () => {
    const tmpDir = makeTempHome('nv-ui-error-log-');
    const logPath = resolveUiErrorLogPath(tmpDir);
    appendUiErrorLog(tmpDir, {
      ts: '2026-12-26T00:00:01.000Z',
      source: 'client-error',
      profile: 'default',
      message: 'first failure',
    });
    fs.appendFileSync(logPath, '{not-json\n{"ts":"bad"}\n', 'utf8');
    appendUiErrorLog(tmpDir, {
      ts: '2026-12-26T00:00:02.000Z',
      source: 'react-boundary',
      profile: 'default',
      message: 'second failure',
    });
    const entries = readUiErrorLog(tmpDir, 10);
    expect(entries.map((e) => e.message)).toEqual(['second failure', 'first failure']);
    expect(readUiErrorLog(tmpDir, 1).map((e) => e.message)).toEqual(['second failure']);
    expect(readUiErrorLog(tmpDir, 0).map((e) => e.message)).toEqual(['second failure']);
    fs.writeFileSync(logPath, 'x'.repeat(2 * 1024 * 1024 + 10), 'utf8');
    appendUiErrorLog(tmpDir, {
      ts: '2026-12-26T00:00:03.000Z',
      source: 'server',
      profile: 'default',
      message: 'after rotation',
    });
    expect(fs.existsSync(path.join(path.dirname(logPath), 'ui-errors.1.jsonl'))).toBe(true);
    expect(readUiErrorLog(tmpDir, 5).map((e) => e.message)).toEqual(['after rotation']);
  });
});
