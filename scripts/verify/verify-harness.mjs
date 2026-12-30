#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { VERIFY_IDS } from './mock-notion.mjs';
import { driveScenarios } from './verify-scenarios.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..');
const DIST_CLI = path.join(REPO_ROOT, 'dist', 'cli', 'index.js');
const DIST_WEB = path.join(REPO_ROOT, 'dist', 'ui', 'web', 'index.html');
const RUNS_DIR = path.join(os.tmpdir(), 'nvault-verify-runs');
const REAL_HOME_DATA = path.resolve(os.homedir(), '.notion-vault');

const getFlag = (argv, flag, fallback) => {
  const idx = argv.indexOf(flag);
  return idx >= 0 && argv[idx + 1] ? argv[idx + 1] : fallback;
};

const stateFileFor = (runId) => path.join(RUNS_DIR, `${runId}.json`);

const assertSafeVaultHome = (vaultHome) => {
  const resolved = path.resolve(vaultHome);
  const rel = path.relative(REAL_HOME_DATA, resolved);
  if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
    throw new Error(`Refusing to use live data directory: ${resolved}`);
  }
};

const ensureBuildExists = () => {
  if (!fs.existsSync(DIST_CLI) || !fs.existsSync(DIST_WEB)) {
    throw new Error('Build output missing under dist/. Run `npm run build` first.');
  }
};

const isAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const loadDistModules = async () => {
  ensureBuildExists();
  const loader = await import(pathToFileURL(path.join(REPO_ROOT, 'dist', 'config', 'loader.js')).href);
  const store = await import(pathToFileURL(path.join(REPO_ROOT, 'dist', 'storage', 'vaultStore.js')).href);
  const browser = await import(pathToFileURL(path.join(REPO_ROOT, 'dist', 'ui', 'appBrowser.js')).href);
  return { loader, store, browser };
};

const getLatestDistMs = () => {
  const distDir = path.join(REPO_ROOT, 'dist');
  let maxMs = 0;
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else maxMs = Math.max(maxMs, fs.statSync(full).mtimeMs);
    }
  };
  walk(distDir);
  return maxMs;
};

const pollJsonLine = async (logFile, timeoutMs, errMsg) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(logFile)) {
      const content = fs.readFileSync(logFile, 'utf8');
      const nl = content.indexOf('\n');
      if (nl !== -1) {
        try {
          return JSON.parse(content.slice(0, nl));
        } catch {
          void 0;
        }
      }
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(errMsg);
};

const spawnMockNotion = async (largeDbRows, logFile) => {
  const mockScript = path.join(SCRIPT_DIR, 'mock-notion.mjs');
  fs.writeFileSync(logFile, '', 'utf8');
  const fd = fs.openSync(logFile, 'a');
  const child = spawn(process.execPath, [mockScript, '--large-db-rows', String(largeDbRows)], {
    stdio: ['ignore', fd, fd],
    detached: true,
    windowsHide: true,
  });
  child.unref();
  fs.closeSync(fd);
  return pollJsonLine(logFile, 10_000, 'Mock Notion server did not report ready in 10s');
};

const seedIsolatedVault = (mods, ctx) => {
  process.env.NOTION_VAULT_HOME = ctx.vaultHome;
  delete process.env.NOTION_VAULT_PROFILE;
  delete process.env.NOTION_VAULT_LANGUAGE;
  mods.loader.initProfileFiles('default');
  const initial = mods.loader.loadConfig({ profile: 'default' });
  mods.loader.updateProfileLanguage(initial, ctx.lang);
  mods.loader.saveServerAuth(initial, {
    serverName: 'main',
    kind: 'session',
    creds: { tokenV2: 'synthetic-verify-token' },
    origin: ctx.mockUrl,
  });
  const profileRaw = JSON.parse(fs.readFileSync(initial.paths.profileFile, 'utf8'));
  profileRaw.servers.main.rateLimitMs = 0;
  fs.writeFileSync(initial.paths.profileFile, JSON.stringify(profileRaw, null, 2), 'utf8');
  const config = mods.loader.loadConfig({ profile: 'default' });
  const vault = new mods.store.VaultStore(config.paths.vaultDbFile);
  const now = '2026-12-26T10:00:00.000Z';
  vault.upsertScope({
    id: 'verify-alpha',
    serverName: 'main',
    rootPageId: VERIFY_IDS.scopeAlpha,
    label: 'Scope Alpha',
    dbDepth: 'smart',
    dbDays: 30,
    createdAt: '2026-12-26T09:00:00.000Z',
  });
  vault.upsertScope({
    id: 'verify-beta',
    serverName: 'main',
    rootPageId: VERIFY_IDS.scopeBeta,
    label: 'Scope Beta',
    dbDepth: 'all',
    dbDays: 30,
    createdAt: '2026-12-26T09:01:00.000Z',
  });
  vault.upsertPage({
    id: VERIFY_IDS.componentsGuide,
    scopeId: null,
    parentId: VERIFY_IDS.scopeBeta,
    title: 'Components Guide',
    isDatabaseRow: false,
    databaseId: null,
    isFavorite: false,
    secretLock: 'none',
    remoteVersion: 1,
    remoteEditedAt: now,
    createdBy: 'Alice Novak',
    lastEditedBy: 'Alice Novak',
    syncedAt: now,
    syncStatus: 'synced',
    lastError: null,
    baseMarkdown: `:::database ${VERIFY_IDS.componentsDbId}`,
    localMarkdown: `:::database ${VERIFY_IDS.componentsDbId}`,
    remoteMarkdown: `:::database ${VERIFY_IDS.componentsDbId}`,
    icon: null,
    cover: null,
    origin: ctx.mockUrl,
    position: 0,
    viewedAt: null,
  });
  vault.refreshDatabaseSnapshot({
    id: VERIFY_IDS.componentsDbId,
    pageId: VERIFY_IDS.componentsGuide,
    blockId: VERIFY_IDS.componentsDbBlock,
    viewIds: [VERIFY_IDS.componentsDbViewId],
    title: 'Components List',
    schema: {
      title: { name: 'Component', type: 'title' },
      team: { name: 'Team', type: 'select' },
      owner: { name: 'Owner', type: 'person' },
    },
    syncedAt: null,
  });
  vault.upsertPage({
    id: VERIFY_IDS.orphanPage,
    scopeId: null,
    parentId: VERIFY_IDS.orphanParentId,
    title: 'Unsynced Parent Orphan',
    isDatabaseRow: false,
    databaseId: null,
    isFavorite: false,
    secretLock: 'none',
    remoteVersion: 1,
    remoteEditedAt: now,
    createdBy: 'Alice Novak',
    lastEditedBy: 'Alice Novak',
    syncedAt: now,
    syncStatus: 'synced',
    lastError: null,
    baseMarkdown: 'Orphan page whose parent is not synced.',
    localMarkdown: 'Orphan page whose parent is not synced.',
    remoteMarkdown: 'Orphan page whose parent is not synced.',
    icon: null,
    cover: null,
    origin: ctx.mockUrl,
    position: 99,
    viewedAt: null,
  });
  vault.close();
  return config.paths.vaultDbFile;
};

const pollUiUrl = async (logFile, timeoutMs) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(logFile)) {
      const match = /http:\/\/127\.0\.0\.1:(\d+)/.exec(fs.readFileSync(logFile, 'utf8'));
      if (match) return match[0];
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error('UI server did not print ready URL in 15s');
};

const spawnUiServer = async (vaultHome, logFile) => {
  fs.writeFileSync(logFile, '', 'utf8');
  const fd = fs.openSync(logFile, 'a');
  const child = spawn(process.execPath, [DIST_CLI, 'ui', '--host', '127.0.0.1', '--port', '0'], {
    env: { ...process.env, NOTION_VAULT_HOME: vaultHome },
    stdio: ['ignore', fd, fd],
    detached: true,
    windowsHide: true,
  });
  child.unref();
  fs.closeSync(fd);
  const uiUrl = await pollUiUrl(logFile, 15_000);
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${uiUrl}/api/health`);
      if (res.status === 200) return { uiUrl, uiPid: child.pid };
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error(`UI server at ${uiUrl} did not become healthy`);
};

const cmdLaunch = async (argv) => {
  const runId = getFlag(argv, '--run-id', `run-${Date.now()}`);
  const largeDbRows = Number(getFlag(argv, '--large-db-rows', '600'));
  const rawLang = String(getFlag(argv, '--lang', 'en'))
    .trim()
    .toLowerCase();
  if (rawLang !== 'en' && rawLang !== 'ru') {
    throw new Error(`Invalid --lang "${rawLang}". Expected en or ru.`);
  }
  const lang = rawLang;
  const vaultHome = path.join(os.tmpdir(), `nvault-verify-${runId}`);
  const evidenceDir = path.resolve(
    getFlag(argv, '--evidence-dir', path.join(os.tmpdir(), 'nvault-verify-evidence', runId)),
  );
  assertSafeVaultHome(vaultHome);
  fs.mkdirSync(RUNS_DIR, { recursive: true });
  fs.mkdirSync(vaultHome, { recursive: true });
  fs.mkdirSync(evidenceDir, { recursive: true });
  const mods = await loadDistModules();
  const mockLog = path.join(evidenceDir, 'mock-notion.log');
  const uiLog = path.join(evidenceDir, 'ui-server.log');
  const mock = await spawnMockNotion(largeDbRows, mockLog);
  const vaultDbFile = seedIsolatedVault(mods, { vaultHome, mockUrl: mock.url, lang });
  const ui = await spawnUiServer(vaultHome, uiLog);
  const state = {
    runId,
    lang,
    largeDbRows,
    uiUrl: ui.uiUrl,
    uiPid: ui.uiPid,
    mockUrl: mock.url,
    mockPid: mock.pid,
    vaultHome,
    vaultDbFile,
    evidenceDir,
    cliEntry: DIST_CLI,
  };
  fs.writeFileSync(stateFileFor(runId), JSON.stringify(state, null, 2), 'utf8');
  process.stdout.write(`${JSON.stringify(state, null, 2)}\n`);
};

const readState = (argv) => {
  const runId = getFlag(argv, '--run-id', '');
  if (!runId) throw new Error('Missing --run-id <id>');
  const file = stateFileFor(runId);
  if (!fs.existsSync(file)) throw new Error(`Run state not found: ${file}`);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
};

const cmdDoctor = async (argv) => {
  const state = readState(argv);
  assertSafeVaultHome(state.vaultHome);
  const health = await (await fetch(`${state.uiUrl}/api/health`)).json();
  const mockHealth = await (await fetch(`${state.mockUrl}/__mock/health`)).json();
  const errLogs = await (await fetch(`${state.uiUrl}/api/logs/errors?limit=20`)).json();
  const distMs = getLatestDistMs();
  const checks = {
    uiPidAlive: isAlive(state.uiPid),
    mockPidAlive: isAlive(state.mockPid),
    uiHealthOk: health?.ok === true && health?.profile === 'default',
    buildFresh: typeof health?.serverStartedMs === 'number' && health.serverStartedMs >= distMs - 1000,
    mockHealthOk: mockHealth?.ok === true,
    dbExists: fs.existsSync(state.vaultDbFile),
    zeroLoggedErrors: Array.isArray(errLogs?.entries) && errLogs.entries.length === 0,
  };
  const ok = Object.values(checks).every(Boolean);
  process.stdout.write(`${JSON.stringify({ ok, runId: state.runId, checks }, null, 2)}\n`);
  if (!ok) process.exitCode = 1;
};

const cmdDrive = async (argv) => {
  const state = readState(argv);
  assertSafeVaultHome(state.vaultHome);
  const scenario = getFlag(argv, '--scenario', 'all');
  const mods = await loadDistModules();
  const results = await driveScenarios(state, scenario, mods.browser.findBrowserExecutable);
  process.stdout.write(`${JSON.stringify({ ok: true, runId: state.runId, results }, null, 2)}\n`);
};

const cmdCli = (argv) => {
  const state = readState(argv);
  assertSafeVaultHome(state.vaultHome);
  const sep = argv.indexOf('--');
  const cliArgs = sep >= 0 ? argv.slice(sep + 1) : [];
  const res = spawnSync(process.execPath, [state.cliEntry, ...cliArgs], {
    env: { ...process.env, NOTION_VAULT_HOME: state.vaultHome },
    stdio: 'inherit',
  });
  process.exitCode = res.status ?? 1;
};

const stopPid = async (shutdownUrl, pid) => {
  try {
    await fetch(shutdownUrl, { method: 'POST' });
  } catch {
    void 0;
  }
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && isAlive(pid)) await new Promise((r) => setTimeout(r, 100));
  if (isAlive(pid)) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      void 0;
    }
  }
};

const listFilesRecursive = (dir) => {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(full));
    else out.push(full);
  }
  return out;
};

const cmdCleanup = async (argv) => {
  const state = readState(argv);
  assertSafeVaultHome(state.vaultHome);
  await stopPid(`${state.uiUrl}/api/shutdown`, state.uiPid);
  await stopPid(`${state.mockUrl}/__mock/shutdown`, state.mockPid);
  fs.rmSync(state.vaultHome, { recursive: true, force: true });
  fs.rmSync(stateFileFor(state.runId), { force: true });
  const survivingFiles = listFilesRecursive(state.evidenceDir);
  const report = {
    cleaned: true,
    runId: state.runId,
    uiPidAliveAfter: isAlive(state.uiPid),
    mockPidAliveAfter: isAlive(state.mockPid),
    vaultHomeRemoved: !fs.existsSync(state.vaultHome),
    evidenceDir: state.evidenceDir,
    evidenceExists: fs.existsSync(state.evidenceDir),
    survivingFiles,
  };
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
};

const cmdRunAll = async (argv) => {
  const runId = getFlag(argv, '--run-id', `run-${Date.now()}`);
  const nextArgv = argv.includes('--run-id') ? argv : [...argv, '--run-id', runId];
  await cmdLaunch(nextArgv);
  try {
    await cmdDoctor(['--run-id', runId]);
    if (process.exitCode && process.exitCode !== 0) return;
    await cmdDrive(['--run-id', runId, '--scenario', getFlag(argv, '--scenario', 'all')]);
  } finally {
    await cmdCleanup(['--run-id', runId]);
  }
};

const main = async () => {
  try {
    const [cmd, ...rest] = process.argv.slice(2);
    if (cmd === 'launch') return await cmdLaunch(rest);
    if (cmd === 'doctor') return await cmdDoctor(rest);
    if (cmd === 'drive') return await cmdDrive(rest);
    if (cmd === 'cli') return cmdCli(rest);
    if (cmd === 'cleanup') return await cmdCleanup(rest);
    if (cmd === 'run-all') return await cmdRunAll(rest);
    throw new Error('Usage: verify-harness.mjs <launch|doctor|drive|cli|cleanup|run-all> [options]');
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
};

void main();
