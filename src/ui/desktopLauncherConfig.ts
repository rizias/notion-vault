import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { normalizeBindDirKey } from '../config/paths.js';
import { HARDENED_BROWSER_ARGS } from './appBrowser.js';

export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const JsonRecordSchema = z.record(z.string(), z.unknown());
const GlobalCfgSchema = z
  .object({ profile: z.string().optional(), bindings: z.record(z.string(), z.string()).optional() })
  .passthrough();
const ProfileCfgSchema = z
  .object({
    language: z.string().optional(),
    ui: z.object({ host: z.string().optional(), port: z.number().optional() }).optional(),
  })
  .passthrough();
const PlacementNodeSchema = z
  .object({
    left: z.number().finite(),
    top: z.number().finite(),
    right: z.number().finite(),
    bottom: z.number().finite(),
    maximized: z.boolean().optional(),
    showCmd: z.number().optional(),
  })
  .passthrough();

export interface DesktopUiEndpoint {
  profile: string;
  passProfile: boolean;
  host: string;
  port: number;
  url: string;
  language: 'en' | 'ru';
}

export interface WindowPlacement {
  source: 'chrome-prefs' | 'fallback-json';
  left: number;
  top: number;
  width: number;
  height: number;
  maximized: boolean;
}

export const expandHomeDir = (rawPath: string): string => {
  const trimmed = rawPath.trim();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) return path.join(os.homedir(), trimmed.slice(2));
  return path.resolve(trimmed);
};

const readJsonUnknown = (filePath: string): unknown => {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return raw;
  } catch {
    return null;
  }
};

const normalizeBindPath = (rawPath: string, platform: NodeJS.Platform): string =>
  normalizeBindDirKey(rawPath, platform);

const findBoundProfile = (
  bindings: Record<string, string> | undefined,
  cwd: string,
  platform: NodeJS.Platform,
): string | null => {
  if (!bindings) return null;
  const sep = platform === 'win32' ? '\\' : '/';
  const cwdNorm = normalizeBindPath(cwd, platform);
  let bestLen = -1;
  let match: string | null = null;
  for (const [key, val] of Object.entries(bindings)) {
    const cand = normalizeBindPath(key, platform);
    const isHit = cand !== '' && (cwdNorm === cand || cwdNorm.startsWith(`${cand}${sep}`));
    if (isHit && cand.length > bestLen && val.trim() !== '') {
      bestLen = cand.length;
      match = val.trim();
    }
  }
  return match;
};

const resolveExistingProfileDir = (dataDir: string, requested: string): string => {
  const direct = path.join(dataDir, 'profiles', requested);
  const profilesRoot = path.join(dataDir, 'profiles');
  if (fs.existsSync(path.join(direct, 'profile.json')) || !fs.existsSync(profilesRoot)) return direct;
  const lower = requested.toLowerCase();
  const hit = fs.readdirSync(profilesRoot).find((entry) => entry.toLowerCase() === lower);
  return hit ? path.join(profilesRoot, hit) : direct;
};

const parsePort = (raw: string | undefined, fallback: number): number => {
  const trimmed = raw ? raw.trim() : '';
  const num = /^\d+$/.test(trimmed) ? Number(trimmed) : 0;
  return num > 0 && num <= 65_535 ? num : fallback;
};

const pickProfileSelection = (
  globalCfg: z.infer<typeof GlobalCfgSchema>,
  cwd: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): { profile: string; hasExplicit: boolean } => {
  const envProfile = env.NOTION_VAULT_PROFILE ? env.NOTION_VAULT_PROFILE.trim() : '';
  if (envProfile) return { profile: envProfile, hasExplicit: true };
  const bound = findBoundProfile(globalCfg.bindings, cwd, platform);
  if (bound) return { profile: bound, hasExplicit: true };
  const cfgProfile = globalCfg.profile ? globalCfg.profile.trim() : '';
  if (cfgProfile) return { profile: cfgProfile, hasExplicit: true };
  return { profile: 'default', hasExplicit: false };
};

const pickProfileUiSettings = (
  pData: z.infer<typeof ProfileCfgSchema>,
  env: NodeJS.ProcessEnv,
): { host: string; port: number; language: 'en' | 'ru' } => {
  const ui = pData.ui ?? {};
  const hostFromCfg = ui.host && ui.host.trim() !== '' ? ui.host : '127.0.0.1';
  const portFromCfg = ui.port && Number.isInteger(ui.port) && ui.port > 0 ? ui.port : 4321;
  const envHost = env.NOTION_VAULT_UI_HOST ? env.NOTION_VAULT_UI_HOST.trim() : '';
  const host = envHost || hostFromCfg;
  const port = parsePort(env.NOTION_VAULT_UI_PORT, portFromCfg);
  return { host, port, language: pData.language === 'ru' ? 'ru' : 'en' };
};

export const resolveDesktopUiEndpoint = (
  dataDir: string,
  cwd = process.cwd(),
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): DesktopUiEndpoint => {
  const globalParsed = GlobalCfgSchema.safeParse(readJsonUnknown(path.join(dataDir, 'config.json')));
  const { profile, hasExplicit } = pickProfileSelection(
    globalParsed.success ? globalParsed.data : {},
    cwd,
    env,
    platform,
  );
  const profileFile = path.join(resolveExistingProfileDir(dataDir, profile), 'profile.json');
  const profileExists = fs.existsSync(profileFile);
  const parsedProfile = ProfileCfgSchema.safeParse(profileExists ? readJsonUnknown(profileFile) : null);
  const { host, port, language } = pickProfileUiSettings(parsedProfile.success ? parsedProfile.data : {}, env);
  const bracketed = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return {
    profile,
    passProfile: hasExplicit || profileExists,
    host,
    port,
    url: `http://${bracketed}:${port}`,
    language,
  };
};

const toPlacement = (raw: unknown, source: WindowPlacement['source']): WindowPlacement | null => {
  const parsed = PlacementNodeSchema.safeParse(raw);
  if (!parsed.success) return null;
  const { left, top, right, bottom, maximized, showCmd } = parsed.data;
  const width = Math.round(right - left);
  const height = Math.round(bottom - top);
  if (width < 320 || height < 240) return null;
  return {
    source,
    left: Math.round(left),
    top: Math.round(top),
    width,
    height,
    maximized: maximized === true || showCmd === 3,
  };
};

export const readDesktopPlacement = (
  appProfile: string,
  url: string,
  fallbackFile?: string,
): WindowPlacement | null => {
  const prefs = JsonRecordSchema.safeParse(readJsonUnknown(path.join(appProfile, 'Default', 'Preferences')));
  if (prefs.success) {
    const browserRec = JsonRecordSchema.safeParse(prefs.data.browser);
    let cursor: unknown = browserRec.success ? browserRec.data.app_window_placement : null;
    try {
      for (const part of `${new URL(url).hostname}_/`.split('.')) {
        const rec = JsonRecordSchema.safeParse(cursor);
        cursor = rec.success ? rec.data[part] : null;
      }
      const hit = toPlacement(cursor, 'chrome-prefs');
      if (hit) return hit;
    } catch {
      void 0;
    }
  }
  return fallbackFile ? toPlacement(readJsonUnknown(fallbackFile), 'fallback-json') : null;
};

export const buildDesktopBrowserArgs = (
  appProfile: string,
  url: string,
  placement: WindowPlacement | null,
  omitUserDataDir = false,
): string[] => {
  const args = omitUserDataDir
    ? [...HARDENED_BROWSER_ARGS]
    : [`--user-data-dir=${appProfile}`, '--profile-directory=Default', ...HARDENED_BROWSER_ARGS];
  if (placement) {
    args.push(`--window-position=${placement.left},${placement.top}`);
    args.push(`--window-size=${placement.width},${placement.height}`);
    if (placement.maximized) args.push('--start-maximized');
  }
  args.push(`--app=${url}`);
  return args;
};

export const getMaxMtimeMs = (dir: string, stopAfterMs = Infinity): number => {
  let maxMs = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const cur = entry.isDirectory() ? getMaxMtimeMs(full, stopAfterMs) : entry.isFile() ? fs.statSync(full).mtimeMs : 0;
    if (cur > maxMs) maxMs = cur;
    if (maxMs > stopAfterMs) return maxMs;
  }
  return maxMs;
};

export const checkDesktopNeedsBuild = (packageRoot = PACKAGE_ROOT): boolean => {
  const entry = path.join(packageRoot, 'dist', 'cli', 'index.js');
  const webEntry = path.join(packageRoot, 'dist', 'ui', 'web', 'index.html');
  if (!fs.existsSync(entry) || !fs.existsSync(webEntry)) return true;
  const srcDir = path.join(packageRoot, 'src');
  if (!fs.existsSync(srcDir)) return false;
  const minBuildMs = Math.min(fs.statSync(entry).mtimeMs, fs.statSync(webEntry).mtimeMs);
  return getMaxMtimeMs(srcDir, minBuildMs) > minBuildMs;
};
