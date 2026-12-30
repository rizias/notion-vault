import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { type ResolvedConfig, updateProfileDescription } from '../config/loader.js';
import { formatHostForUrl, isLocalhostHost } from '../config/schema.js';
import { type UpdateService, updateService } from '../config/updateNotifier.js';
import type { NotionDriver } from '../drivers/types.js';
import { runSync } from '../sync/engine.js';
import { formatApiError } from './apiErrors.js';
import { tryLaunchBrowserApp } from './appBrowser.js';
import { BrowserLoginManager } from './browserLogin.js';
import { isBackendBuildNewer } from './buildVersionCheck.js';
import { appendUiErrorLog } from './errorLog.js';
import { BadRequestError, type RouteContext } from './httpUtils.js';
import { ProfileRuntimeRegistry } from './profileRuntimeRegistry.js';
import { dispatchApiRequest, sendJson } from './routes.js';

export interface UiServerOptions {
  config: ResolvedConfig;
  host: string;
  port: number;
  openApp?: boolean;
  driverOverride?: NotionDriver;
  autoSyncIntervalMs?: number;
  updates?: UpdateService;
  isBuildNewer?: () => boolean;
}

export interface StartedUiServer {
  url: string;
  port: number;
  close(): Promise<void>;
  onShutdown(callback: () => void): void;
}

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const localWebDir = path.join(moduleDir, 'web');
const builtWebDir = path.resolve(moduleDir, '..', '..', 'dist', 'ui', 'web');
const isBuiltIndex = (dir: string): boolean => {
  const indexFile = path.join(dir, 'index.html');
  return fs.existsSync(indexFile) && !fs.readFileSync(indexFile, 'utf8').includes('src="/main.tsx"');
};
const resolveWebDir = (): string => (isBuiltIndex(localWebDir) ? localWebDir : builtWebDir);

const STATIC_MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

const resolveStaticFile = (clean: string): string | null => {
  const webRoot = path.resolve(resolveWebDir());
  const primary = path.resolve(webRoot, clean);
  const rel = path.relative(webRoot, primary);
  if (rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel) && fs.existsSync(primary)) {
    return fs.statSync(primary).isDirectory() ? null : primary;
  }
  return null;
};

const spaPaths = new Set(['/', '/library', '/sync-map', '/privacy']);

function isSpaPath(pathname: string): boolean {
  if (spaPaths.has(pathname)) return true;
  const encoded = /^\/page\/([^/]+)$/.exec(pathname)?.[1];
  if (!encoded) return false;
  try {
    const id = decodeURIComponent(encoded);
    return id.trim() !== '' && !id.includes('/') && !id.includes('\\') && !id.includes('\0');
  } catch {
    return false;
  }
}

const serveStatic = (pathname: string, activeLang: 'en' | 'ru', res: http.ServerResponse): void => {
  const spa = isSpaPath(pathname);
  const clean = spa ? 'index.html' : pathname.replace(/^\/+/, '');
  const resolved = !spa && clean.toLowerCase() === 'index.html' ? null : resolveStaticFile(clean);
  if (!resolved) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(formatApiError(activeLang, 'not_found'));
    return;
  }
  const ext = path.extname(resolved).toLowerCase();
  const headers: http.OutgoingHttpHeaders = {
    'Content-Type': STATIC_MIME[ext] ?? 'application/octet-stream',
    'Cache-Control': 'no-store',
  };
  if (clean === 'index.html') {
    headers['Content-Language'] = activeLang;
    res.writeHead(200, headers);
    const html = fs.readFileSync(resolved, 'utf8').replace('<html lang="en"', `<html lang="${activeLang}"`);
    res.end(html);
    return;
  }
  res.writeHead(200, headers);
  fs.createReadStream(resolved).pipe(res);
};

const buildRequestContext = (state: {
  registry: ProfileRuntimeRegistry;
  browserLogin: BrowserLoginManager;
  host: string;
  serverStartedMs: number;
  autoSyncMinutes: number;
  getNextAutoSyncAt: () => string | null;
  getUpdateStatus: RouteContext['getUpdateStatus'];
  getPort: () => number;
  getLanguage: () => 'en' | 'ru';
  setLanguage: (lang: 'en' | 'ru') => void;
  requestShutdown: () => void;
  driverOverride?: NotionDriver;
}): RouteContext => {
  const runtime = state.registry.getActive();
  return {
    get vault() {
      return runtime.vault;
    },
    get config() {
      return runtime.config;
    },
    reloadConfig: () => state.registry.reloadConfig(runtime.profileName),
    switchProfile: async (profileName: string) => {
      await state.browserLogin.cancel();
      const next = state.registry.switchActive(profileName);
      state.setLanguage(next.config.language.value);
    },
    renameProfile: async (oldName: string, newName: string, description?: string) => {
      if (matchesProfileName(oldName, runtime.profileName)) {
        await state.browserLogin.cancel();
      }
      const result = state.registry.rename(oldName, newName, description);
      state.setLanguage(state.registry.getActive().config.language.value);
      return result;
    },
    updateProfileDescription: (profileName: string, description: string) => {
      const updated = updateProfileDescription(profileName, description);
      state.registry.reloadConfig(updated.profile);
      return updated;
    },
    browserLogin: state.browserLogin,
    progress: runtime.progress,
    syncCoordinator: runtime.syncCoordinator,
    secretUndo: runtime.secretUndo,
    listBackgroundSyncs: () => state.registry.listBackgroundSyncs(),
    isProfileSyncing: (name) => state.registry.isProfileSyncing(name),
    getLoadedVault: (name) => state.registry.getLoadedVault(name),
    cancelProfileSync: (name) => state.registry.cancelSync(name),
    host: state.host,
    serverStartedMs: state.serverStartedMs,
    autoSyncMinutes: state.autoSyncMinutes,
    getNextAutoSyncAt: state.getNextAutoSyncAt,
    getUpdateStatus: state.getUpdateStatus,
    getPort: state.getPort,
    getLanguage: state.getLanguage,
    setLanguage: state.setLanguage,
    requestShutdown: state.requestShutdown,
    driverOverride: state.driverOverride,
  };
};

const startAutoSyncTimer = (
  registry: ProfileRuntimeRegistry,
  intervalMs: number,
  onNextAt: (iso: string | null) => void,
  driverOverride?: NotionDriver,
): NodeJS.Timeout | null => {
  if (intervalMs <= 0) {
    onNextAt(null);
    return null;
  }
  onNextAt(new Date(Date.now() + intervalMs).toISOString());
  const timer = setInterval(() => {
    onNextAt(new Date(Date.now() + intervalMs).toISOString());
    const rt = registry.getActive();
    const hasServerAuth = rt.config.servers.some(
      (s) => s.credentials.tokenV2.set || s.credentials.cookie.set || s.credentials.apiToken.set,
    );
    const hasAuth = Boolean(driverOverride) || hasServerAuth;
    if (!hasAuth || rt.vault.listScopes().length === 0 || rt.syncCoordinator.isBusy() || rt.progress.isRunning()) {
      return;
    }
    void rt.syncCoordinator
      .runExclusive('scope', (signal) =>
        runSync(rt.vault, rt.config, { progress: rt.progress, signal }, driverOverride),
      )
      .catch((err: unknown) => {
        rt.progress.fail(err instanceof Error ? err.message : String(err));
      });
  }, intervalMs);
  timer.unref();
  return timer;
};

const startServerTimers = (updates: UpdateService, ...syncOptions: Parameters<typeof startAutoSyncTimer>) => {
  void updates.start();
  const updateTimer = setInterval(() => updates.refresh(), 60_000);
  updateTimer.unref();
  const autoSyncTimer = startAutoSyncTimer(...syncOptions);
  return () => {
    clearInterval(updateTimer);
    if (autoSyncTimer) clearInterval(autoSyncTimer);
  };
};

const closeUiServer = async (
  server: http.Server,
  browserLogin: BrowserLoginManager,
  registry: ProfileRuntimeRegistry,
): Promise<void> => {
  const closed = new Promise<void>((resolve) => server.close(() => resolve()));
  server.closeIdleConnections();
  await Promise.allSettled([browserLogin.cancel(), registry.closeAll()]);
  server.closeAllConnections();
  await closed;
};

const bindServer = async (server: http.Server, port: number, host: string): Promise<number> => {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });
  const address = server.address();
  return address && typeof address === 'object' ? address.port : port;
};

const matchesProfileName = (candidate: string, activeProfile: string): boolean =>
  candidate.toLowerCase() === activeProfile.toLowerCase();

const PROFILE_EXEMPT_PATHS = new Set([
  '/api/health',
  '/api/state',
  '/api/profiles',
  '/api/client-errors',
  '/api/logs/errors',
]);
const isProfileExemptPath = (pathname: string): boolean =>
  PROFILE_EXEMPT_PATHS.has(pathname) || pathname.startsWith('/api/profiles/');

const hasProfileMismatch = (req: http.IncomingMessage, url: URL, activeProfile: string): boolean => {
  if (!url.pathname.startsWith('/api/') || isProfileExemptPath(url.pathname)) return false;
  const header = req.headers['x-vault-profile'];
  const headerVal = (Array.isArray(header) ? header[0] : header)?.trim() ?? '';
  const queryVal = url.pathname === '/api/sync/cancel' ? '' : (url.searchParams.get('profile')?.trim() ?? '');
  if (headerVal !== '' && !matchesProfileName(headerVal, activeProfile)) return true;
  if (queryVal !== '' && !matchesProfileName(queryVal, activeProfile)) return true;
  return false;
};

const createUiHttpServer = (
  options: UiServerOptions,
  ctxState: Parameters<typeof buildRequestContext>[0],
  getState: () => { closing: boolean; boundPort: number; activeLang: 'en' | 'ru' },
): http.Server =>
  http.createServer((req, res) => {
    const st = getState();
    if (st.closing) {
      sendJson(res, 503, { error: 'Server is shutting down' });
      return;
    }
    const url = new URL(req.url ?? '/', `http://${formatHostForUrl(options.host)}:${st.boundPort}`);
    if (hasProfileMismatch(req, url, ctxState.registry.getActive().profileName)) {
      sendJson(res, 409, { error: formatApiError(st.activeLang, 'profile_mismatch'), code: 'profile_mismatch' });
      return;
    }
    dispatchApiRequest(buildRequestContext(ctxState), req, url, res)
      .then((handled) => {
        if (!handled) serveStatic(url.pathname, st.activeLang, res);
      })
      .catch((error: unknown) => {
        if (error instanceof BadRequestError) {
          sendJson(res, 400, { error: formatApiError(st.activeLang, error.code), code: error.code });
          return;
        }
        const activeRt = ctxState.registry.getActive();
        const message = error instanceof Error ? error.message : String(error);
        appendUiErrorLog(activeRt.config.paths.stateDir, {
          ts: new Date().toISOString(),
          source: 'server',
          profile: activeRt.profileName,
          method: req.method ?? 'GET',
          route: url.pathname,
          message,
          stack: error instanceof Error ? error.stack : undefined,
        });
        console.error(`[notion-vault] ${req.method ?? 'GET'} ${url.pathname}: ${message}`);
        sendJson(res, 500, { error: message });
      });
  });

export async function startUiServer(options: UiServerOptions): Promise<StartedUiServer> {
  if (!isLocalhostHost(options.host)) {
    throw new Error(`UI server host "${options.host}" must be localhost (127.0.0.1, localhost, or ::1).`);
  }
  let boundPort = options.port;
  let activeLang = options.config.language.value;
  let nextAutoSyncAt: string | null = null;
  const registry = new ProfileRuntimeRegistry(options.config, options.host, () => boundPort);
  const browserLogin = new BrowserLoginManager();
  const intervalMs = options.autoSyncIntervalMs ?? (options.port === 0 ? 0 : 15 * 60 * 1000);
  const shutdownListeners: (() => void)[] = [];
  let closingPromise: Promise<void> | null = null;
  const updates = options.updates ?? updateService;
  const isBuildNewer = options.isBuildNewer ?? isBackendBuildNewer;

  const ctxState = {
    registry,
    browserLogin,
    host: options.host,
    serverStartedMs: Date.now(),
    autoSyncMinutes: Math.round(intervalMs / 60_000),
    getNextAutoSyncAt: () => nextAutoSyncAt,
    getUpdateStatus: () => updates.status(isBuildNewer()),
    getPort: () => boundPort,
    getLanguage: () => activeLang,
    setLanguage: (lang: 'en' | 'ru') => {
      activeLang = lang;
    },
    requestShutdown: () => {
      void closeFn().finally(() => {
        for (const listener of shutdownListeners) listener();
      });
    },
    driverOverride: options.driverOverride,
  };

  const server = createUiHttpServer(options, ctxState, () => ({
    closing: closingPromise !== null,
    boundPort,
    activeLang,
  }));

  const closeFn = (): Promise<void> => {
    if (closingPromise) return closingPromise;
    stopTimers();
    closingPromise = closeUiServer(server, browserLogin, registry);
    return closingPromise;
  };

  try {
    boundPort = await bindServer(server, options.port, options.host);
  } catch (err) {
    await registry.closeAll();
    throw err;
  }
  const url = `http://${formatHostForUrl(options.host)}:${boundPort}`;
  const stopTimers = startServerTimers(
    updates,
    registry,
    intervalMs,
    (iso) => {
      nextAutoSyncAt = iso;
    },
    options.driverOverride,
  );
  if (options.openApp) tryLaunchBrowserApp(url, options.config.paths.stateDir);
  return {
    url,
    port: boundPort,
    close: closeFn,
    onShutdown: (callback: () => void) => {
      shutdownListeners.push(callback);
    },
  };
}
