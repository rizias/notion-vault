export interface LauncherEndpoint {
  profile: string;
  passProfile: boolean;
  host: string;
  port: number;
  url: string;
  language: 'en' | 'ru';
}

export interface LauncherPlacement {
  source: 'chrome-prefs' | 'fallback-json';
  left: number;
  top: number;
  width: number;
  height: number;
  maximized: boolean;
}

export function resolveUiEndpoint(
  dataDir: string,
  cwd?: string,
  env?: Record<string, string | undefined>,
): LauncherEndpoint;

export function readChromePlacement(appProfile: string, url: string, fallbackFile?: string): LauncherPlacement | null;

export function buildChromeArgs(appProfile: string, url: string, placement: LauncherPlacement | null): string[];

export function parseNetstatListeningPid(netstatOut: string, port: number): number | null;

export function acquireLock(lockPath: string): boolean;
