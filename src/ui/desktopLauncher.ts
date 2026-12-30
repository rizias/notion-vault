import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { execFileChildSync, spawnChild } from '../proc/nodeSpawn.js';
import {
  ensureAppBrowserNoTranslate,
  findStandardBrowser,
  isSandboxedLinuxBrowser,
  launchExternalUrl,
  pruneAppBrowserCache,
} from './appBrowser.js';
import {
  buildDesktopBrowserArgs,
  checkDesktopNeedsBuild,
  type DesktopUiEndpoint,
  expandHomeDir,
  getMaxMtimeMs,
  PACKAGE_ROOT,
  readDesktopPlacement,
  resolveDesktopUiEndpoint,
} from './desktopLauncherConfig.js';

const BOOT_HTML_PATH = path.join(PACKAGE_ROOT, 'assets', 'boot.html');
const BOOT_HEADERS = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'close' };
const JSON_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  Connection: 'close',
};

const HealthSchema = z
  .object({
    app: z.literal('notion-vault'),
    pid: z.number().int().positive().optional(),
    ok: z.boolean().optional(),
    booting: z.boolean().optional(),
    profile: z.string().optional(),
    serverStartedMs: z.number().optional(),
  })
  .passthrough();

const fetchHealth = async (url: string, timeoutMs = 300): Promise<z.infer<typeof HealthSchema> | null> => {
  try {
    const res = await fetch(`${url}/api/health`, { cache: 'no-store', signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const raw: unknown = await res.json();
    const parsed = HealthSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
};

const isTcpPortOccupied = (host: string, port: number, timeoutMs = 350): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (occupied: boolean): void => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(occupied);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });

const isPidAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const acquireLock = (lockPath: string): boolean => {
  try {
    fs.writeFileSync(lockPath, String(process.pid), { encoding: 'utf8', flag: 'wx' });
    return true;
  } catch {
    try {
      const rawPid = fs.readFileSync(lockPath, 'utf8').trim();
      const staleByPid = /^\d+$/.test(rawPid) && !isPidAlive(Number(rawPid));
      const ageMs = Date.now() - fs.statSync(lockPath).mtimeMs;
      if (!staleByPid && ageMs <= 30_000) return false;
      fs.unlinkSync(lockPath);
      fs.writeFileSync(lockPath, String(process.pid), { encoding: 'utf8', flag: 'wx' });
      return true;
    } catch {
      return false;
    }
  }
};

const focusWindowsBrowserPid = (pidFile: string): boolean => {
  if (process.platform !== 'win32' || !fs.existsSync(pidFile)) return false;
  try {
    const raw = fs.readFileSync(pidFile, 'utf8').trim();
    const pid = /^\d+$/.test(raw) ? Number(raw) : 0;
    if (!isPidAlive(pid)) return false;
    const out = execFileChildSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 1500,
    });
    if (!/"(?:chrome|msedge|brave)\.exe"/i.test(out)) return false;
    const ps =
      `$p=Get-Process -Id ${pid} -EA 0;if($p -and $p.MainWindowHandle -ne 0){` +
      `$w=New-Object -ComObject WScript.Shell;$null=$w.AppActivate(${pid})}`;
    execFileChildSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', ps], {
      windowsHide: true,
      timeout: 2500,
    });
    return true;
  } catch {
    return false;
  }
};

const spawnAppBrowser = (
  appProfile: string,
  url: string,
  placementFile: string,
  pidFile: string,
  log: (msg: string) => void,
): void => {
  const exe = findStandardBrowser();
  if (!exe) {
    void launchExternalUrl(url);
    log(`Launched default browser url=${url}`);
    return;
  }
  const omitProfile = process.platform === 'linux' && isSandboxedLinuxBrowser(exe);
  if (!omitProfile) {
    pruneAppBrowserCache(appProfile);
    ensureAppBrowserNoTranslate(appProfile);
  }
  const placement = omitProfile ? null : readDesktopPlacement(appProfile, url, placementFile);
  const child = spawnChild(exe, buildDesktopBrowserArgs(appProfile, url, placement, omitProfile), {
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
  if (child.pid) {
    try {
      fs.writeFileSync(pidFile, String(child.pid), 'utf8');
    } catch {
      void 0;
    }
  }
  log(`Launched browser pid=${child.pid ?? 0} url=${url}`);
};

const terminateVerifiedVaultPid = (pid: number | undefined): void => {
  if (!pid || !isPidAlive(pid) || pid === process.pid) return;
  try {
    if (process.platform === 'win32') {
      const tasks = execFileChildSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 1500,
      });
      if (/"node\.exe"/i.test(tasks)) {
        execFileChildSync('taskkill', ['/PID', String(pid), '/F'], { windowsHide: true, timeout: 2000 });
      }
      return;
    }
    const comm = execFileChildSync('ps', ['-p', String(pid), '-o', 'comm='], { encoding: 'utf8', timeout: 1500 });
    if (/\bnode$/i.test(comm.trim())) process.kill(pid, 'SIGTERM');
  } catch {
    void 0;
  }
};

const stopStaleServer = async (
  endpoint: DesktopUiEndpoint,
  verifiedPid: number | undefined,
  log: (msg: string) => void,
): Promise<void> => {
  log(`Stopping stale Notion Vault server on port ${endpoint.port}`);
  try {
    await fetch(`${endpoint.url}/api/shutdown`, { method: 'POST', signal: AbortSignal.timeout(1500) });
  } catch {
    void 0;
  }
  const deadline = Date.now() + 2500;
  while (Date.now() < deadline) {
    if (!(await isTcpPortOccupied(endpoint.host, endpoint.port, 200))) return;
    await sleep(100);
  }
  terminateVerifiedVaultPid(verifiedPid);
  await sleep(200);
};

interface BootServerHandle {
  state: { phase: string; error: string; hint: string };
  firstPageServed: Promise<void>;
  close: () => Promise<void>;
}

const startBootServer = async (endpoint: DesktopUiEndpoint, initialPhase: string): Promise<BootServerHandle> => {
  const html = fs.existsSync(BOOT_HTML_PATH) ? fs.readFileSync(BOOT_HTML_PATH, 'utf8') : '<h1>Notion Vault</h1>';
  const state = { phase: initialPhase, error: '', hint: '' };
  let markServed = (): void => undefined;
  let served = false;
  const firstPageServed = new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 2500);
    markServed = () => {
      if (served) return;
      served = true;
      clearTimeout(timer);
      resolve();
    };
  });
  const server = http.createServer((req, res) => {
    if ((req.url ?? '/').startsWith('/api/health')) {
      res.writeHead(200, JSON_HEADERS);
      res.end(
        JSON.stringify({
          ok: state.error === '',
          app: 'notion-vault',
          pid: process.pid,
          booting: state.error === '',
          ...state,
        }),
      );
      return;
    }
    res.writeHead(200, BOOT_HEADERS);
    res.on('finish', markServed);
    res.end(html);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(endpoint.port, endpoint.host, () => resolve());
  });
  const close = (): Promise<void> =>
    new Promise((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return { state, firstPageServed, close };
};

const runBuildStepAsync = (dataDir: string, log: (msg: string) => void): Promise<boolean> => {
  log('Running npm run build');
  const outFd = fs.openSync(path.join(dataDir, 'build.log'), 'w');
  const cmd = process.platform === 'win32' ? 'cmd.exe' : 'npm';
  const args = process.platform === 'win32' ? ['/c', 'npm', 'run', 'build'] : ['run', 'build'];
  return new Promise((resolve) => {
    const child = spawnChild(cmd, args, { cwd: PACKAGE_ROOT, stdio: ['ignore', outFd, outFd], windowsHide: true });
    const finish = (ok: boolean): void => {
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

const spawnUiServer = (
  endpoint: DesktopUiEndpoint,
  dataDir: string,
): { pid: number; getExitCode: () => number | null } => {
  const entry = path.join(PACKAGE_ROOT, 'dist', 'cli', 'index.js');
  const args = [entry, 'ui'];
  if (endpoint.passProfile) args.push('--profile', endpoint.profile);
  args.push('--host', endpoint.host, '--port', String(endpoint.port));
  const outFd = fs.openSync(path.join(dataDir, 'ui.log'), 'a');
  const errFd = fs.openSync(path.join(dataDir, 'ui-error.log'), 'a');
  let exitCode: number | null = null;
  const child = spawnChild(process.execPath, args, {
    cwd: PACKAGE_ROOT,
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

const waitForUiReady = async (
  endpoint: DesktopUiEndpoint,
  getExitCode: () => number | null,
): Promise<{ ok: true; startedMs: number } | { ok: false; reason: string }> => {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const health = await fetchHealth(endpoint.url, 300);
    if (health?.ok === true && !health.booting) return { ok: true, startedMs: health.serverStartedMs ?? 0 };
    if (getExitCode() !== null) return { ok: false, reason: 'Server exited during startup. See ui-error.log.' };
    await sleep(100);
  }
  return { ok: false, reason: 'Server did not become ready. See ui-error.log.' };
};

interface ColdStartContext {
  dataDir: string;
  appProfile: string;
  placementFile: string;
  pidFile: string;
  needsBuild: boolean;
  restarted: boolean;
  log: (msg: string) => void;
}

const runColdStart = async (endpoint: DesktopUiEndpoint, ctx: ColdStartContext): Promise<void> => {
  const phase = ctx.needsBuild ? 'build' : ctx.restarted ? 'restart' : 'start';
  const boot = await startBootServer(endpoint, phase);
  const bootUrl = `${endpoint.url}/?lang=${endpoint.language}&phase=${phase}&platform=${process.platform}`;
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
  await boot.close();
  const child = spawnUiServer(endpoint, ctx.dataDir);
  ctx.log(`Spawned UI server pid=${child.pid}`);
  const ready = await waitForUiReady(endpoint, child.getExitCode);
  if (!ready.ok) {
    const errBoot = await startBootServer(endpoint, 'start').catch(() => null);
    if (errBoot) {
      errBoot.state.error = ready.reason;
      await sleep(8000);
      await errBoot.close();
    }
    throw new Error(ready.reason);
  }
  ctx.log(`Server ready startedMs=${ready.startedMs}`);
};

const runLaunchFlow = async (dataDir: string, env: NodeJS.ProcessEnv, log: (msg: string) => void): Promise<void> => {
  const endpoint = resolveDesktopUiEndpoint(dataDir, PACKAGE_ROOT, env);
  const appProfile = path.join(dataDir, 'app-browser');
  const placementFile = path.join(dataDir, 'window-placement.json');
  const pidFile = path.join(dataDir, 'app-browser.pid');
  const needsBuild = checkDesktopNeedsBuild(PACKAGE_ROOT);
  const distDir = path.join(PACKAGE_ROOT, 'dist');
  const latestDistMs = !needsBuild && fs.existsSync(distDir) ? Math.floor(getMaxMtimeMs(distDir)) : 0;
  const health = await fetchHealth(endpoint.url, 300);
  const isFresh =
    !needsBuild &&
    health?.ok === true &&
    !health.booting &&
    (health.serverStartedMs ?? -1) >= latestDistMs &&
    (!health.profile || health.profile.toLowerCase() === endpoint.profile.toLowerCase());
  if (isFresh) {
    if (focusWindowsBrowserPid(pidFile)) {
      log('Focused existing Windows browser window');
      return;
    }
    spawnAppBrowser(appProfile, endpoint.url, placementFile, pidFile, log);
    log('Launch complete (warm)');
    return;
  }
  const restarted = Boolean(health);
  if (restarted) {
    await stopStaleServer(endpoint, health?.pid, log);
  } else if (await isTcpPortOccupied(endpoint.host, endpoint.port, 350)) {
    throw new Error(
      `Port ${endpoint.port} on ${endpoint.host} is already in use by another application. ` +
        'Set NOTION_VAULT_UI_PORT or ui.port to a free port.',
    );
  }
  await runColdStart(endpoint, { dataDir, appProfile, placementFile, pidFile, needsBuild, restarted, log });
  log('Launch complete (cold)');
};

export const launchDesktopApp = async (env: NodeJS.ProcessEnv = process.env): Promise<number> => {
  const t0 = Date.now();
  const rawHome = env.NOTION_VAULT_HOME;
  const dataDir = rawHome && rawHome.trim() !== '' ? expandHomeDir(rawHome) : path.join(os.homedir(), '.notion-vault');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const traceLog = path.join(dataDir, 'launcher.log');
  const lockPath = path.join(dataDir, 'launcher.lock');
  const log = (msg: string): void => {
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
    try {
      fs.unlinkSync(lockPath);
    } catch {
      void 0;
    }
  }
};

const isDirectRun =
  typeof process.argv[1] === 'string' && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isDirectRun) {
  void launchDesktopApp().then((code) => {
    process.exitCode = code;
  });
}
