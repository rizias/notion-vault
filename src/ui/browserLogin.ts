import { spawnChild } from '../proc/nodeSpawn.js';
import { initProfileFiles, loadConfig, type ResolvedConfig, saveServerAuth } from '../config/loader.js';
import { SessionDriver } from '../drivers/session/driver.js';
import type { AuthVerification } from '../drivers/types.js';
import type { Language } from '../i18n/index.js';
import {
  type BrowserLoginSocket,
  cleanupDirSafe,
  createLoginTempDir,
  findChromiumBinary,
  openCdpWebSocket,
  pickFreePort,
  readNotionCookieViaCdp,
  sleep,
  waitForDebuggerUrl,
} from './browserLoginHelpers.js';

export type BrowserLoginState = 'idle' | 'starting' | 'waiting' | 'verifying' | 'connected' | 'cancelled' | 'error';

export interface BrowserLoginSnapshot {
  status: BrowserLoginState;
  userName?: string;
  workspaceId?: string;
  error?: string;
}

export interface BrowserLoginStartOptions {
  getConfig: () => ResolvedConfig;
  reloadConfig: () => void;
  getLanguage?: () => Language;
  serverName: string;
  origin: string;
}

export interface BrowserLoginChild {
  readonly exitCode: number | null;
  kill(): boolean;
  once(event: 'error' | 'exit', listener: () => void): unknown;
}

export interface BrowserLoginDeps {
  findChromiumBinary: () => string | null;
  pickFreePort: () => Promise<number>;
  makeTempDir: (binary: string) => string;
  spawnBrowser: (binary: string, args: readonly string[]) => BrowserLoginChild;
  waitForDebuggerUrl: (port: number, aborted: () => boolean) => Promise<string | null>;
  openWebSocket: (wsUrl: string) => Promise<BrowserLoginSocket>;
  readCookie: (ws: BrowserLoginSocket) => Promise<string | null>;
  verifySession: (origin: string, tokenV2: string, signal: AbortSignal) => Promise<AuthVerification>;
  sleep: (ms: number) => Promise<void>;
  cleanupDir: (dir: string | null) => void;
}

interface LoginRun {
  cancelled: boolean;
  child: BrowserLoginChild | null;
  ws: BrowserLoginSocket | null;
  tempDir: string | null;
  verifyAbort: AbortController | null;
  targetProfileName: string;
  explicitConfigFile?: string;
  promise: Promise<void> | null;
}

const DEFAULT_DEPS: BrowserLoginDeps = {
  findChromiumBinary,
  pickFreePort,
  makeTempDir: createLoginTempDir,
  spawnBrowser: (binary, args) => spawnChild(binary, [...args], { stdio: 'ignore' }),
  waitForDebuggerUrl,
  openWebSocket: openCdpWebSocket,
  readCookie: readNotionCookieViaCdp,
  verifySession: (origin, tokenV2, signal) =>
    new SessionDriver({ origin, tokenV2, rateLimitMs: 350, timeoutMs: 30_000 }).verifyAuth(signal),
  sleep,
  cleanupDir: cleanupDirSafe,
};

const LOGIN_ERR = {
  noChromium: {
    en: 'No Chromium browser (Edge or Chrome) found on this system.',
    ru: 'Браузер Chromium (Edge или Chrome) не найден в системе.',
  },
  verifyFailed: { en: 'Session verification failed.', ru: 'Не удалось проверить сессию Notion.' },
  windowClosed: { en: 'Login window closed.', ru: 'Окно входа закрыто.' },
  timeout: {
    en: 'Sign-in timed out before completing login.',
    ru: 'Время ожидания входа истекло до завершения авторизации.',
  },
} as const;

const isActiveStatus = (status: BrowserLoginState): boolean =>
  status === 'starting' || status === 'waiting' || status === 'verifying';

export class BrowserLoginManager {
  private snapshot: BrowserLoginSnapshot = { status: 'idle' };
  private activeRun: LoginRun | null = null;
  private readonly deps: BrowserLoginDeps;

  constructor(deps?: Partial<BrowserLoginDeps>) {
    this.deps = { ...DEFAULT_DEPS, ...deps };
  }

  getSnapshot(): BrowserLoginSnapshot {
    return { ...this.snapshot };
  }

  private setRunSnapshot(run: LoginRun, next: BrowserLoginSnapshot): void {
    if (this.activeRun === run) this.snapshot = next;
  }

  private async shutdownRun(run: LoginRun): Promise<void> {
    const { ws, child, tempDir } = run;
    run.ws = null;
    run.child = null;
    run.tempDir = null;
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify({ id: 999999, method: 'Browser.close' }));
      } catch {
        void 0;
      }
      await this.deps.sleep(300);
      try {
        ws.close();
      } catch {
        void 0;
      }
    }
    if (child && child.exitCode === null) {
      try {
        child.kill();
      } catch {
        void 0;
      }
      await this.deps.sleep(300);
    }
    if (tempDir) this.deps.cleanupDir(tempDir);
  }

  async cancel(): Promise<void> {
    const run = this.activeRun;
    if (!run) return;
    run.cancelled = true;
    run.verifyAbort?.abort();
    if (isActiveStatus(this.snapshot.status)) {
      this.snapshot = { status: 'cancelled' };
    }
    await this.shutdownRun(run);
    if (run.promise) await run.promise.catch(() => void 0);
  }

  start(options: BrowserLoginStartOptions): BrowserLoginSnapshot {
    if (this.activeRun && !this.activeRun.cancelled && isActiveStatus(this.snapshot.status)) {
      return this.getSnapshot();
    }
    const binary = this.deps.findChromiumBinary();
    const lang = options.getLanguage?.() ?? 'en';
    if (!binary) {
      this.snapshot = { status: 'error', error: LOGIN_ERR.noChromium[lang] };
      return this.getSnapshot();
    }
    const pinnedCfg = options.getConfig();
    const prevPromise = this.activeRun?.promise ?? null;
    const run: LoginRun = {
      cancelled: false,
      child: null,
      ws: null,
      tempDir: null,
      verifyAbort: null,
      targetProfileName: pinnedCfg.profileName,
      explicitConfigFile: pinnedCfg.explicitConfigFile,
      promise: null,
    };
    this.activeRun = run;
    this.snapshot = { status: 'starting' };
    run.promise = this.executeRun(run, prevPromise, binary, options);
    return this.getSnapshot();
  }

  private async verifyAndSaveToken(run: LoginRun, tokenV2: string, options: BrowserLoginStartOptions): Promise<void> {
    this.setRunSnapshot(run, { status: 'verifying' });
    const abort = new AbortController();
    run.verifyAbort = abort;
    try {
      const check = await this.deps.verifySession(options.origin, tokenV2, abort.signal);
      if (run.cancelled) {
        this.setRunSnapshot(run, { status: 'cancelled' });
        return;
      }
      if (!check.ok) {
        const lang = options.getLanguage?.() ?? 'en';
        this.setRunSnapshot(run, { status: 'error', error: check.error ?? LOGIN_ERR.verifyFailed[lang] });
        return;
      }
      if (!run.explicitConfigFile) initProfileFiles(run.targetProfileName);
      const selector = run.explicitConfigFile ? { config: run.explicitConfigFile } : { profile: run.targetProfileName };
      const targetCfg = loadConfig(selector, process.cwd(), { loadCredentials: false });
      saveServerAuth(targetCfg, {
        serverName: options.serverName,
        kind: 'session',
        creds: { tokenV2 },
        origin: options.origin,
      });
      options.reloadConfig();
      this.setRunSnapshot(run, { status: 'connected', userName: check.userName, workspaceId: check.workspaceId });
    } finally {
      if (run.verifyAbort === abort) run.verifyAbort = null;
    }
  }

  private async pollForToken(run: LoginRun, ws: BrowserLoginSocket, exited: () => boolean): Promise<string | null> {
    const deadline = Date.now() + 5 * 60_000;
    while (Date.now() < deadline && !run.cancelled && !exited()) {
      const tok = await this.deps.readCookie(ws);
      if (tok) return tok;
      await this.deps.sleep(1200);
    }
    return null;
  }

  private async executeRun(
    run: LoginRun,
    prevPromise: Promise<void> | null,
    binary: string,
    options: BrowserLoginStartOptions,
  ): Promise<void> {
    if (prevPromise) await prevPromise.catch(() => void 0);
    if (run.cancelled) return;
    await this.runFlow(run, binary, options);
  }

  private async runFlow(run: LoginRun, binary: string, options: BrowserLoginStartOptions): Promise<void> {
    const lang = options.getLanguage?.() ?? 'en';
    try {
      const port = await this.deps.pickFreePort();
      if (run.cancelled) return;
      const dir = this.deps.makeTempDir(binary);
      run.tempDir = dir;
      const loginUrl = `${options.origin.replace(/\/+$/, '')}/login`;
      const args = [
        `--remote-debugging-port=${port}`,
        `--user-data-dir=${dir}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--window-size=1040,780',
        loginUrl,
      ];
      const child = this.deps.spawnBrowser(binary, args);
      run.child = child;
      let exited = false;
      child.once('error', () => {
        exited = true;
      });
      child.once('exit', () => {
        exited = true;
      });
      const wsUrl = await this.deps.waitForDebuggerUrl(port, () => run.cancelled || exited);
      if (!wsUrl) {
        if (!run.cancelled) {
          this.setRunSnapshot(run, { status: exited ? 'cancelled' : 'error', error: LOGIN_ERR.windowClosed[lang] });
        }
        return;
      }
      const ws = await this.deps.openWebSocket(wsUrl);
      run.ws = ws;
      if (run.cancelled) return;
      this.setRunSnapshot(run, { status: 'waiting' });
      const tokenV2 = await this.pollForToken(run, ws, () => exited);
      if (run.cancelled) this.setRunSnapshot(run, { status: 'cancelled' });
      else if (!tokenV2) {
        this.setRunSnapshot(run, { status: exited ? 'cancelled' : 'error', error: LOGIN_ERR.timeout[lang] });
      } else await this.verifyAndSaveToken(run, tokenV2, options);
    } catch (error) {
      if (!run.cancelled) {
        this.setRunSnapshot(run, { status: 'error', error: error instanceof Error ? error.message : String(error) });
      }
    } finally {
      await this.shutdownRun(run);
    }
  }
}
