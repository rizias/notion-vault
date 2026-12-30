import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { spawnChild } from '../proc/nodeSpawn.js';

const JsonRecordSchema = z.record(z.string(), z.unknown());
const StringListSchema = z.array(z.string());

export interface BrowserLookupOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homedir?: string;
  existsSync?: (candidate: string) => boolean;
  readdirSync?: (dir: string) => string[];
}

const resolveLookupContext = (options?: BrowserLookupOptions) => ({
  platform: options?.platform ?? process.platform,
  env: options?.env ?? process.env,
  homedir: options?.homedir ?? os.homedir(),
  existsSync: options?.existsSync ?? ((candidate: string) => fs.existsSync(candidate)),
  readdirSync: options?.readdirSync ?? ((dir: string) => fs.readdirSync(dir)),
});

const joinForPlatform = (platform: NodeJS.Platform, ...parts: string[]): string =>
  platform === 'win32' ? path.win32.join(...parts) : path.posix.join(...parts);

const matchesLinuxSandboxPath = (rawPath: string): boolean => {
  const norm = rawPath.replaceAll('\\', '/').toLowerCase();
  return (
    norm.startsWith('/snap/') ||
    norm.includes('/snap/bin/') ||
    norm.includes('/var/lib/snapd/') ||
    norm.includes('/flatpak/exports/') ||
    norm.includes('/flatpak/app/')
  );
};

export const isSandboxedLinuxBrowser = (binPath: string): boolean => {
  if (matchesLinuxSandboxPath(binPath)) return true;
  try {
    return matchesLinuxSandboxPath(fs.realpathSync(binPath));
  } catch {
    return false;
  }
};

const getWindowsAppBrowsers = (env: NodeJS.ProcessEnv): string[] => {
  const pf = env.ProgramFiles ?? 'C:\\Program Files';
  const pf86 = env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
  const local = env.LOCALAPPDATA;
  return [
    path.win32.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.win32.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    ...(local ? [path.win32.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe')] : []),
    path.win32.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.win32.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    ...(local ? [path.win32.join(local, 'Microsoft', 'Edge', 'Application', 'msedge.exe')] : []),
    path.win32.join(pf, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
    path.win32.join(pf86, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
    ...(local ? [path.win32.join(local, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe')] : []),
  ];
};

const MAC_APP_BUNDLES: readonly [string, string][] = [
  ['Google Chrome.app', 'Google Chrome'],
  ['Brave Browser.app', 'Brave Browser'],
  ['Microsoft Edge.app', 'Microsoft Edge'],
  ['Chromium.app', 'Chromium'],
];

const getMacAppBrowsers = (homedir: string): string[] => {
  const roots = ['/Applications', path.posix.join(homedir, 'Applications')];
  return roots.flatMap((root) =>
    MAC_APP_BUNDLES.map(([bundle, exe]) => path.posix.join(root, bundle, 'Contents', 'MacOS', exe)),
  );
};

const LINUX_BINARY_NAMES = [
  'google-chrome-stable',
  'google-chrome',
  'chromium',
  'chromium-browser',
  'microsoft-edge-stable',
  'microsoft-edge',
  'brave-browser',
  'brave',
];

const FLATPAK_APP_IDS = ['com.google.Chrome', 'org.chromium.Chromium', 'com.brave.Browser', 'com.microsoft.Edge'];

const getLinuxAppBrowsers = (env: NodeJS.ProcessEnv, homedir: string): string[] => {
  const usrBins = LINUX_BINARY_NAMES.map((name) => path.posix.join('/usr/bin', name));
  const pathDirs = (env.PATH ?? '')
    .split(':')
    .map((entry) => entry.trim())
    .filter(Boolean);
  const nativePathBins = pathDirs
    .filter((dir) => !matchesLinuxSandboxPath(dir))
    .flatMap((dir) => LINUX_BINARY_NAMES.map((name) => path.posix.join(dir, name)));
  const sandboxPathBins = pathDirs
    .filter((dir) => matchesLinuxSandboxPath(dir))
    .flatMap((dir) => LINUX_BINARY_NAMES.map((name) => path.posix.join(dir, name)));
  const flatpakRoots = [
    '/var/lib/flatpak/exports/bin',
    path.posix.join(homedir, '.local', 'share', 'flatpak', 'exports', 'bin'),
  ];
  const flatpakBins = flatpakRoots.flatMap((root) => FLATPAK_APP_IDS.map((id) => path.posix.join(root, id)));
  return [...new Set([...usrBins, ...nativePathBins, '/snap/bin/chromium', ...flatpakBins, ...sandboxPathBins])];
};

export const findStandardBrowser = (options?: BrowserLookupOptions): string | undefined => {
  const ctx = resolveLookupContext(options);
  const candidates =
    ctx.platform === 'win32'
      ? getWindowsAppBrowsers(ctx.env)
      : ctx.platform === 'darwin'
        ? getMacAppBrowsers(ctx.homedir)
        : getLinuxAppBrowsers(ctx.env, ctx.homedir);
  return candidates.find((candidate) => ctx.existsSync(candidate));
};

const getPlaywrightRoots = (platform: NodeJS.Platform, env: NodeJS.ProcessEnv, homedir: string): string[] => {
  const custom = env.PLAYWRIGHT_BROWSERS_PATH?.trim();
  if (custom === '0') return [path.resolve('node_modules', 'playwright-core', '.local-browsers')];
  if (custom) return [custom];
  return [
    env.XDG_CACHE_HOME ? joinForPlatform(platform, env.XDG_CACHE_HOME, 'ms-playwright') : '',
    env.LOCALAPPDATA ? path.win32.join(env.LOCALAPPDATA, 'ms-playwright') : '',
    platform === 'win32' ? path.win32.join(homedir, 'AppData', 'Local', 'ms-playwright') : '',
    path.posix.join(homedir, '.cache', 'ms-playwright'),
    path.posix.join(homedir, 'Library', 'Caches', 'ms-playwright'),
  ].filter(Boolean);
};

const rankPlaywrightDir = (dirName: string): [number, number] => {
  const isShell = dirName.startsWith('chromium_headless_shell');
  const rev = Number(/-(\d+)$/.exec(dirName)?.[1] ?? '0');
  return [isShell ? 0 : 1, rev];
};

const PLAYWRIGHT_RELATIVE_BINS: readonly (readonly string[])[] = [
  ['chrome-win64', 'chrome.exe'],
  ['chrome-linux64', 'chrome'],
  ['chrome-linux-arm64', 'chrome'],
  ['chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'],
  ['chrome-mac-x64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'],
  ['chrome-headless-shell-win64', 'chrome-headless-shell.exe'],
  ['chrome-headless-shell-linux64', 'chrome-headless-shell'],
  ['chrome-headless-shell-linux-arm64', 'chrome-headless-shell'],
  ['chrome-headless-shell-mac-arm64', 'chrome-headless-shell'],
  ['chrome-headless-shell-mac-x64', 'chrome-headless-shell'],
  ['chrome-win', 'chrome.exe'],
  ['chrome-linux', 'chrome'],
  ['chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'],
];

const listPlaywrightDirs = (root: string, ctx: ReturnType<typeof resolveLookupContext>): string[] => {
  if (!ctx.existsSync(root)) return [];
  try {
    return ctx
      .readdirSync(root)
      .filter((d) => /^chromium(?:_headless_shell)?(?:_[a-z0-9_]+)?-\d+$/.test(d))
      .sort((a, b) => {
        const [ag, ar] = rankPlaywrightDir(a);
        const [bg, br] = rankPlaywrightDir(b);
        return bg !== ag ? bg - ag : br - ar;
      });
  } catch {
    return [];
  }
};

const findPlaywrightChromium = (options?: BrowserLookupOptions): string | undefined => {
  const ctx = resolveLookupContext(options);
  for (const root of getPlaywrightRoots(ctx.platform, ctx.env, ctx.homedir)) {
    for (const dir of listPlaywrightDirs(root, ctx)) {
      const hit = PLAYWRIGHT_RELATIVE_BINS.map((rel) => joinForPlatform(ctx.platform, root, dir, ...rel)).find(
        (candidate) => ctx.existsSync(candidate),
      );
      if (hit) return hit;
    }
  }
  return undefined;
};

export const findBrowserExecutable = (options?: BrowserLookupOptions): string | undefined => {
  const ctx = resolveLookupContext(options);
  const envPath = ctx.env.PLAYWRIGHT_EXECUTABLE_PATH?.trim();
  if (envPath && ctx.existsSync(envPath)) return envPath;
  return findStandardBrowser(ctx) ?? findPlaywrightChromium(ctx);
};

const BLOAT_DIRS = [
  'component_crx_cache',
  'screen_ai',
  'optimization_guide_model_store',
  'WasmTtsEngine',
  'Safe Browsing',
  'CertificateRevocation',
  'extensions_crx_cache',
  'OnDeviceHeadSuggestModel',
  path.join('Default', 'Cache'),
  path.join('Default', 'Code Cache'),
  path.join('Default', 'Shared Dictionary'),
  path.join('Default', 'Extensions'),
];

export const HARDENED_BROWSER_ARGS = [
  '--disable-fre',
  '--disable-component-update',
  '--disable-background-networking',
  '--disable-extensions',
  '--disable-default-apps',
  '--disable-sync',
  '--disable-client-side-phishing-detection',
  '--disable-features=Translate,OptimizationHints,OptimizationGuideModelDownloading,' +
    'MediaRouter,AutofillServerCommunication',
  '--disk-cache-size=33554432',
  '--media-cache-size=33554432',
  '--no-first-run',
  '--no-default-browser-check',
];

export const pruneAppBrowserCache = (appProfile: string): number => {
  if (!fs.existsSync(appProfile)) return 0;
  let removed = 0;
  for (const rel of BLOAT_DIRS) {
    const target = path.join(appProfile, rel);
    if (!fs.existsSync(target)) continue;
    try {
      fs.rmSync(target, { recursive: true, force: true });
      removed += 1;
    } catch {
      void 0;
    }
  }
  return removed;
};

const readJsonRecordSafe = (filePath: string): Record<string, unknown> => {
  if (!fs.existsSync(filePath)) return {};
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const parsed = JsonRecordSchema.safeParse(raw);
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
};

const mergeStringList = (raw: unknown, required: readonly string[]): string[] => {
  const parsed = StringListSchema.safeParse(raw);
  return [...new Set([...(parsed.success ? parsed.data : []), ...required])];
};

export const ensureAppBrowserNoTranslate = (appProfile: string): void => {
  const defaultDir = path.join(appProfile, 'Default');
  fs.mkdirSync(defaultDir, { recursive: true });
  const prefsFile = path.join(defaultDir, 'Preferences');
  const prefs = readJsonRecordSafe(prefsFile);
  const parsedTranslate = JsonRecordSchema.safeParse(prefs.translate);
  const prevTranslate = parsedTranslate.success ? parsedTranslate.data : {};
  prefs.translate = { ...prevTranslate, enabled: false };
  prefs.translate_site_blocklist = mergeStringList(prefs.translate_site_blocklist, ['127.0.0.1', 'localhost']);
  prefs.translate_blocked_languages = mergeStringList(prefs.translate_blocked_languages, ['en', 'ru']);
  fs.writeFileSync(prefsFile, JSON.stringify(prefs), 'utf8');
};

export const launchExternalUrl = (rawUrl: string): Promise<boolean> => {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return Promise.resolve(false);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return Promise.resolve(false);
  const cmd = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ok: boolean): void => {
      if (!settled) {
        settled = true;
        resolve(ok);
      }
    };
    try {
      const child = spawnChild(cmd, [parsed.href], { detached: true, stdio: 'ignore' });
      child.once('spawn', () => {
        child.unref();
        finish(true);
      });
      child.once('error', () => finish(false));
    } catch {
      finish(false);
    }
  });
};

const spawnBrowserOrExternal = (binary: string, args: readonly string[], fallbackUrl: string): void => {
  let settled = false;
  try {
    const child = spawnChild(binary, args, { detached: true, stdio: 'ignore' });
    child.once('spawn', () => {
      settled = true;
      child.unref();
    });
    child.once('error', () => {
      if (!settled) {
        settled = true;
        void launchExternalUrl(fallbackUrl);
      }
    });
  } catch {
    if (!settled) {
      settled = true;
      void launchExternalUrl(fallbackUrl);
    }
  }
};

export const tryLaunchBrowserApp = (url: string, stateDir: string): void => {
  const binary = findStandardBrowser();
  if (!binary) {
    void launchExternalUrl(url);
    return;
  }
  if (process.platform === 'linux' && isSandboxedLinuxBrowser(binary)) {
    spawnBrowserOrExternal(binary, [...HARDENED_BROWSER_ARGS, `--app=${url}`], url);
    return;
  }
  const appProfile = path.join(stateDir, 'app-browser');
  pruneAppBrowserCache(appProfile);
  ensureAppBrowserNoTranslate(appProfile);
  const args = [
    `--user-data-dir=${appProfile}`,
    '--profile-directory=Default',
    ...HARDENED_BROWSER_ARGS,
    `--app=${url}`,
  ];
  spawnBrowserOrExternal(binary, args, url);
};
