import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..');
const BOOT_HTML_PATH = path.join(REPO_ROOT, 'assets', 'boot.html');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const readJsonSafe = (filePath) => {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null ? parsed : null;
  } catch {
    return null;
  }
};

const normWinPath = (p) =>
  path
    .resolve(p)
    .replace(/[\\/]+$/, '')
    .toLowerCase();

const findBoundProfile = (bindings, cwd) => {
  if (!bindings || typeof bindings !== 'object') return null;
  const cwdNorm = normWinPath(cwd);
  let bestLen = -1;
  let match = null;
  for (const [key, val] of Object.entries(bindings)) {
    const cand = normWinPath(key);
    const isHit = cand !== '' && (cwdNorm === cand || cwdNorm.startsWith(`${cand}${path.sep}`));
    if (isHit && cand.length > bestLen && typeof val === 'string' && val.trim() !== '') {
      bestLen = cand.length;
      match = val.trim();
    }
  }
  return match;
};

const pickProfileFromGlobal = (globalCfg, cwd, env) => {
  const envProfile = env.NOTION_VAULT_PROFILE?.trim();
  if (envProfile) return { profile: envProfile, hasExplicit: true };
  const bound = findBoundProfile(globalCfg?.bindings, cwd);
  if (bound) return { profile: bound, hasExplicit: true };
  if (typeof globalCfg?.profile === 'string' && globalCfg.profile.trim() !== '') {
    return { profile: globalCfg.profile.trim(), hasExplicit: true };
  }
  return { profile: 'default', hasExplicit: false };
};

const parsePort = (raw, fallback) => {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  const num = /^\d+$/.test(trimmed) ? Number(trimmed) : 0;
  return num > 0 && num <= 65535 ? num : fallback;
};

const pickProfileUi = (profileCfg, env) => {
  const ui = profileCfg?.ui;
  const hostFromCfg = typeof ui?.host === 'string' && ui.host ? ui.host : '127.0.0.1';
  const portFromCfg = Number.isInteger(ui?.port) && ui.port > 0 ? ui.port : 4321;
  const host = env.NOTION_VAULT_UI_HOST?.trim() || hostFromCfg;
  const port = parsePort(env.NOTION_VAULT_UI_PORT, portFromCfg);
  return { host, port, language: profileCfg?.language === 'en' ? 'en' : 'ru' };
};

export const resolveUiEndpoint = (dataDir, cwd = process.cwd(), env = process.env) => {
  const globalCfg = readJsonSafe(path.join(dataDir, 'config.json'));
  const { profile, hasExplicit } = pickProfileFromGlobal(globalCfg, cwd, env);
  const profileCfgPath = path.join(dataDir, 'profiles', profile, 'profile.json');
  const profileExists = fs.existsSync(profileCfgPath);
  const profileCfg = profileExists ? readJsonSafe(profileCfgPath) : null;
  const { host, port, language } = pickProfileUi(profileCfg, env);
  return { profile, passProfile: hasExplicit || profileExists, host, port, url: `http://${host}:${port}`, language };
};

const toPlacement = (node, source) => {
  if (!node || typeof node !== 'object') return null;
  const { left, top, right, bottom } = node;
  if (![left, top, right, bottom].every((n) => typeof n === 'number' && Number.isFinite(n))) return null;
  const width = Math.round(right - left);
  const height = Math.round(bottom - top);
  if (width < 320 || height < 240) return null;
  const maximized = node.maximized === true || node.showCmd === 3;
  return { source, left: Math.round(left), top: Math.round(top), width, height, maximized };
};

const readChromePrefPlacement = (appProfile, url) => {
  const prefs = readJsonSafe(path.join(appProfile, 'Default', 'Preferences'));
  let node = prefs?.browser?.app_window_placement;
  if (!node || typeof node !== 'object') return null;
  try {
    const host = new URL(url).hostname;
    for (const part of `${host}_/`.split('.')) {
      if (!node || typeof node !== 'object' || !(part in node)) return null;
      node = node[part];
    }
    return toPlacement(node, 'chrome-prefs');
  } catch {
    return null;
  }
};

export const readChromePlacement = (appProfile, url, fallbackFile) => {
  const prefHit = readChromePrefPlacement(appProfile, url);
  if (prefHit) return prefHit;
  if (!fallbackFile) return null;
  return toPlacement(readJsonSafe(fallbackFile), 'fallback-json');
};

const hasTranslateBlocklist = (prefs) => {
  const enabled = prefs?.translate?.enabled;
  const sites = Array.isArray(prefs?.translate_site_blocklist) ? prefs.translate_site_blocklist : [];
  const langs = Array.isArray(prefs?.translate_blocked_languages) ? prefs.translate_blocked_languages : [];
  return enabled === false && sites.includes('127.0.0.1') && langs.includes('ru');
};

export const ensureNoTranslateFast = (appProfile) => {
  const defaultDir = path.join(appProfile, 'Default');
  const prefsFile = path.join(defaultDir, 'Preferences');
  const prefs = readJsonSafe(prefsFile) ?? {};
  if (hasTranslateBlocklist(prefs)) return false;
  fs.mkdirSync(defaultDir, { recursive: true });
  const prevTranslate = typeof prefs.translate === 'object' && prefs.translate !== null ? prefs.translate : {};
  const prevSites = Array.isArray(prefs.translate_site_blocklist) ? prefs.translate_site_blocklist : [];
  const prevLangs = Array.isArray(prefs.translate_blocked_languages) ? prefs.translate_blocked_languages : [];
  prefs.translate = { ...prevTranslate, enabled: false };
  prefs.translate_site_blocklist = [...new Set([...prevSites, '127.0.0.1', 'localhost'])];
  prefs.translate_blocked_languages = [...new Set([...prevLangs, 'en', 'ru'])];
  fs.writeFileSync(prefsFile, JSON.stringify(prefs), 'utf8');
  return true;
};

const getMaxMtimeMs = (dir, stopAfterMs = Infinity) => {
  let maxMs = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const subMax = getMaxMtimeMs(full, stopAfterMs);
      if (subMax > maxMs) maxMs = subMax;
    } else if (entry.isFile()) {
      const mtime = fs.statSync(full).mtimeMs;
      if (mtime > maxMs) maxMs = mtime;
    }
    if (maxMs > stopAfterMs) return maxMs;
  }
  return maxMs;
};

export const checkNeedsBuild = (repoRoot) => {
  const entry = path.join(repoRoot, 'dist', 'cli', 'index.js');
  const webEntry = path.join(repoRoot, 'dist', 'ui', 'web', 'index.html');
  if (!fs.existsSync(entry) || !fs.existsSync(webEntry)) return true;
  const minBuildMs = Math.min(fs.statSync(entry).mtimeMs, fs.statSync(webEntry).mtimeMs);
  const srcDir = path.join(repoRoot, 'src');
  if (!fs.existsSync(srcDir)) return false;
  return getMaxMtimeMs(srcDir, minBuildMs) > minBuildMs;
};

export const getLatestDistMs = (repoRoot) => {
  const distDir = path.join(repoRoot, 'dist');
  return fs.existsSync(distDir) ? Math.floor(getMaxMtimeMs(distDir)) : 0;
};

export const findBrowserExe = (env = process.env) => {
  const pf = env.ProgramFiles || 'C:\\Program Files';
  const pf86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const localApp = env.LOCALAPPDATA || '';
  const candidates = [
    path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    localApp ? path.join(localApp, 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
    path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ];
  return candidates.find((p) => p !== '' && fs.existsSync(p)) ?? null;
};

export const buildChromeArgs = (appProfile, url, placement) => {
  const disabled =
    'Translate,OptimizationHints,OptimizationGuideModelDownloading,MediaRouter,AutofillServerCommunication';
  const args = [
    `--user-data-dir=${appProfile}`,
    '--profile-directory=Default',
    '--disable-fre',
    '--disable-component-update',
    '--disable-background-networking',
    '--disable-extensions',
    '--disable-default-apps',
    '--disable-sync',
    '--disable-client-side-phishing-detection',
    `--disable-features=${disabled}`,
    '--disk-cache-size=33554432',
    '--media-cache-size=33554432',
    '--no-first-run',
    '--no-default-browser-check',
  ];
  if (placement) {
    args.push(`--window-position=${placement.left},${placement.top}`);
    args.push(`--window-size=${placement.width},${placement.height}`);
    if (placement.maximized) args.push('--start-maximized');
  }
  args.push(`--app=${url}`);
  return args;
};

const fetchHealth = async (url, timeoutMs = 300) => {
  try {
    const res = await fetch(`${url}/api/health`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const data = await res.json();
    return typeof data === 'object' && data !== null ? data : null;
  } catch {
    return null;
  }
};

const isPidAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

export const acquireLock = (lockPath) => {
  try {
    const fd = fs.openSync(lockPath, 'wx');
    fs.writeFileSync(fd, String(process.pid), 'utf8');
    fs.closeSync(fd);
    return true;
  } catch {
    try {
      const rawPid = fs.readFileSync(lockPath, 'utf8').trim();
      const staleByPid = /^\d+$/.test(rawPid) && !isPidAlive(Number(rawPid));
      const ageMs = Date.now() - fs.statSync(lockPath).mtimeMs;
      if (staleByPid || ageMs > 30_000) {
        fs.unlinkSync(lockPath);
        const fd = fs.openSync(lockPath, 'wx');
        fs.writeFileSync(fd, String(process.pid), 'utf8');
        fs.closeSync(fd);
        return true;
      }
    } catch {
      return false;
    }
    return false;
  }
};

const releaseLock = (lockPath) => {
  try {
    fs.unlinkSync(lockPath);
  } catch {
    void 0;
  }
};

const isAliveBrowserPid = (pidFile) => {
  try {
    if (!fs.existsSync(pidFile)) return null;
    const raw = fs.readFileSync(pidFile, 'utf8').trim();
    if (!/^\d+$/.test(raw)) return null;
    const pid = Number(raw);
    process.kill(pid, 0);
    const out = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 1500,
    });
    return /"(?:chrome|msedge)\.exe"/i.test(out) ? pid : null;
  } catch {
    return null;
  }
};

const focusBrowserPid = (pid) => {
  try {
    const ps =
      `$p=Get-Process -Id ${pid} -EA 0;if($p -and $p.MainWindowHandle -ne 0){` +
      `$w=New-Object -ComObject WScript.Shell;$null=$w.AppActivate(${pid})}`;
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', ps], {
      windowsHide: true,
      timeout: 2500,
    });
    return true;
  } catch {
    return false;
  }
};

const spawnAppBrowser = (appProfile, url, placementFile, pidFile, log) => {
  ensureNoTranslateFast(appProfile);
  const placement = readChromePlacement(appProfile, url, placementFile);
  const exe = findBrowserExe(process.env);
  if (!exe) {
    spawn('explorer.exe', [url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    log(`Launched default browser url=${url}`);
    return 0;
  }
  const args = buildChromeArgs(appProfile, url, placement);
  const child = spawn(exe, args, { detached: true, stdio: 'ignore' });
  child.unref();
  if (child.pid) {
    try {
      fs.writeFileSync(pidFile, String(child.pid), 'utf8');
    } catch {
      void 0;
    }
  }
  const src = placement ? `${placement.source} ${placement.left},${placement.top}` : 'none';
  log(`Launched browser pid=${child.pid ?? 0} src=${src} url=${url}`);
  return child.pid ?? 0;
};

export const parseNetstatListeningPid = (netstatOut, port) => {
  const targetSuffix = `:${port}`;
  for (const line of netstatOut.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 5) continue;
    const localAddr = parts[1] ?? '';
    const state = parts[3] ?? '';
    const pidStr = parts[4] ?? '';
    if (state !== 'LISTENING' || !localAddr.endsWith(targetSuffix)) continue;
    if (/^\d+$/.test(pidStr)) return Number(pidStr);
  }
  return null;
};

const isNodePid = (pid) => {
  try {
    const out = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 1500,
    });
    return /"node\.exe"/i.test(out);
  } catch {
    return false;
  }
};

const findListeningNodePid = (port) => {
  try {
    const out = execFileSync('netstat', ['-ano', '-p', 'TCP'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 2000,
    });
    const pid = parseNetstatListeningPid(out, port);
    return pid && isNodePid(pid) ? pid : null;
  } catch {
    return null;
  }
};

const stopStaleServer = async (endpoint, log) => {
  log(`Stopping stale server on port ${endpoint.port}`);
  try {
    await fetch(`${endpoint.url}/api/shutdown`, { method: 'POST', signal: AbortSignal.timeout(1500) });
  } catch {
    void 0;
  }
  const deadline = Date.now() + 2500;
  while (Date.now() < deadline) {
    if (!(await fetchHealth(endpoint.url, 200))) return;
    await sleep(100);
  }
  const pid = findListeningNodePid(endpoint.port);
  if (pid) {
    try {
      execFileSync('taskkill', ['/PID', String(pid), '/F'], { windowsHide: true, timeout: 2000 });
    } catch {
      void 0;
    }
    await sleep(200);
  }
};

const startBootServer = async (endpoint, initialPhase) => {
  const html = fs.existsSync(BOOT_HTML_PATH) ? fs.readFileSync(BOOT_HTML_PATH, 'utf8') : '<h1>Notion Vault</h1>';
  const state = { phase: initialPhase, error: '', hint: '' };
  let resolveServed = () => undefined;
  let served = false;
  const firstPageServed = new Promise((resolve) => {
    const timer = setTimeout(resolve, 2500);
    resolveServed = () => {
      if (served) return;
      served = true;
      clearTimeout(timer);
      resolve();
    };
  });
  const server = http.createServer((req, res) => {
    const reqUrl = req.url ?? '/';
    if (reqUrl.startsWith('/api/health')) {
      const payload = JSON.stringify({ ok: state.error === '', booting: state.error === '', ...state });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'close',
      });
      res.end(payload);
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'close',
    });
    res.on('finish', resolveServed);
    res.end(html);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(endpoint.port, endpoint.host, resolve);
  });
  const close = () =>
    new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  return { state, firstPageServed, close };
};

const runBuildStepAsync = (dataDir, log) => {
  log('Running npm run build');
  const buildLog = path.join(dataDir, 'build.log');
  const outFd = fs.openSync(buildLog, 'w');
  return new Promise((resolve) => {
    const child = spawn('cmd.exe', ['/c', 'npm', 'run', 'build'], {
      cwd: REPO_ROOT,
      stdio: ['ignore', outFd, outFd],
      windowsHide: true,
    });
    const finish = (ok) => {
      try {
        fs.closeSync(outFd);
      } catch {
        void 0;
      }
      resolve(ok);
    };
    child.once('error', () => finish(false));
    child.once('exit', (code) => finish(code === 0));
  });
};

const spawnUiServer = (endpoint, dataDir) => {
  const entry = path.join(REPO_ROOT, 'dist', 'cli', 'index.js');
  const args = [entry, 'ui'];
  if (endpoint.passProfile) args.push('--profile', endpoint.profile);
  args.push('--host', endpoint.host, '--port', String(endpoint.port));
  const outFd = fs.openSync(path.join(dataDir, 'ui.log'), 'a');
  const errFd = fs.openSync(path.join(dataDir, 'ui-error.log'), 'a');
  let exitCode = null;
  const child = spawn(process.execPath, args, {
    cwd: REPO_ROOT,
    detached: true,
    stdio: ['ignore', outFd, errFd],
    windowsHide: true,
  });
  child.once('exit', (code) => {
    exitCode = code ?? 1;
  });
  child.unref();
  fs.closeSync(outFd);
  fs.closeSync(errFd);
  return { pid: child.pid ?? 0, getExitCode: () => exitCode };
};

const waitForUiReady = async (endpoint, getExitCode, timeoutMs = 15_000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const health = await fetchHealth(endpoint.url, 300);
    if (health?.ok === true && !health.booting) return { ok: true, health };
    if (getExitCode() !== null) return { ok: false, reason: 'Server exited during startup. See ui-error.log.' };
    await sleep(100);
  }
  return { ok: false, reason: 'Server did not become ready. See ui-error.log.' };
};

const showBootError = async (endpoint, message) => {
  try {
    const boot = await startBootServer(endpoint, 'start');
    boot.state.error = message;
    await sleep(8000);
    await boot.close();
  } catch {
    void 0;
  }
};

const runColdStart = async (endpoint, ctx) => {
  const phase = ctx.needsBuild ? 'build' : ctx.restarted ? 'restart' : 'start';
  const boot = await startBootServer(endpoint, phase);
  const bootUrl = `${endpoint.url}/?lang=${endpoint.language}&phase=${phase}`;
  spawnAppBrowser(ctx.appProfile, bootUrl, ctx.placementFile, ctx.pidFile, ctx.log);
  if (ctx.needsBuild) {
    const built = await runBuildStepAsync(ctx.dataDir, ctx.log);
    if (!built) {
      boot.state.error = 'Build failed.';
      boot.state.hint = 'build.log';
      await sleep(10_000);
      await boot.close();
      throw new Error('Build failed. See build.log in .notion-vault.');
    }
    boot.state.phase = 'start';
  }
  await boot.firstPageServed;
  ctx.log('Splash painted; handing port to UI server');
  await boot.close();
  const child = spawnUiServer(endpoint, ctx.dataDir);
  ctx.log(`Spawned UI server pid=${child.pid}`);
  const ready = await waitForUiReady(endpoint, child.getExitCode);
  if (!ready.ok) {
    await showBootError(endpoint, ready.reason);
    throw new Error(ready.reason);
  }
  ctx.log(`Server ready startedMs=${ready.health.serverStartedMs ?? 0}`);
};

const isServerFresh = (health, endpoint, needsBuild, latestDistMs) =>
  !needsBuild &&
  health?.ok === true &&
  !health.booting &&
  Number(health.serverStartedMs ?? -1) >= latestDistMs &&
  (!health.profile || health.profile === endpoint.profile);

const runLaunchFlow = async (dataDir, env, log) => {
  const endpoint = resolveUiEndpoint(dataDir, REPO_ROOT, env);
  const appProfile = path.join(dataDir, 'app-browser');
  const placementFile = path.join(dataDir, 'window-placement.json');
  const pidFile = path.join(dataDir, 'app-browser.pid');
  const needsBuild = checkNeedsBuild(REPO_ROOT);
  const latestDistMs = needsBuild ? 0 : getLatestDistMs(REPO_ROOT);
  const health = await fetchHealth(endpoint.url, 300);
  if (isServerFresh(health, endpoint, needsBuild, latestDistMs)) {
    const existingPid = isAliveBrowserPid(pidFile);
    if (existingPid && focusBrowserPid(existingPid)) {
      log(`Focused existing window pid=${existingPid}`);
      return;
    }
    spawnAppBrowser(appProfile, endpoint.url, placementFile, pidFile, log);
    log('Launch complete (warm)');
    return;
  }
  const restarted = Boolean(health);
  if (restarted) await stopStaleServer(endpoint, log);
  await runColdStart(endpoint, { dataDir, appProfile, placementFile, pidFile, needsBuild, restarted, log });
  log('Launch complete (cold)');
};

export const launchApp = async (env = process.env) => {
  const t0 = Date.now();
  const dataDir = env.NOTION_VAULT_HOME || path.join(os.homedir(), '.notion-vault');
  fs.mkdirSync(dataDir, { recursive: true });
  const traceLog = path.join(dataDir, 'launcher.log');
  const lockPath = path.join(dataDir, 'launcher.lock');
  const log = (msg) => {
    try {
      fs.appendFileSync(traceLog, `[${new Date().toISOString()} +${Date.now() - t0}ms] ${msg}\n`, 'utf8');
    } catch {
      void 0;
    }
  };
  if (!acquireLock(lockPath)) return 0;
  try {
    fs.writeFileSync(traceLog, '', 'utf8');
    log('Launch start');
    await runLaunchFlow(dataDir, env, log);
    return 0;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log(`ERROR: ${msg}`);
    try {
      fs.writeFileSync(path.join(dataDir, 'launcher-error.log'), `${msg}\n`, 'utf8');
    } catch {
      void 0;
    }
    return 1;
  } finally {
    releaseLock(lockPath);
  }
};

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isDirectRun) {
  const code = await launchApp();
  process.exitCode = code;
}
