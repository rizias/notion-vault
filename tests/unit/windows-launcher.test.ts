import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { z } from 'zod';
import {
  acquireLock,
  buildChromeArgs,
  parseNetstatListeningPid,
  readChromePlacement,
  resolveUiEndpoint,
} from '../../scripts/windows/launch-app.mjs';
import { parseArgs } from '../../src/cli/args.js';
import {
  handleShortcut,
  installDesktopShortcut,
  uninstallDesktopShortcut,
  type WindowsLnkSpec,
} from '../../src/cli/shortcutHandler.js';
import { protectSecret } from '../../src/config/dpapi.js';
import { findBrowserExecutable, findStandardBrowser, isSandboxedLinuxBrowser } from '../../src/ui/appBrowser.js';
import { launchDesktopApp } from '../../src/ui/desktopLauncher.js';
import {
  buildDesktopBrowserArgs,
  checkDesktopNeedsBuild,
  resolveDesktopUiEndpoint,
} from '../../src/ui/desktopLauncherConfig.js';

const makeTempDir = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nv-launcher-'));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

describe('windows and cross-platform launcher helpers', () => {
  it('resolves endpoint from bindings, profile json, and env overrides', () => {
    const dataDir = makeTempDir();
    const projectDir = path.join(dataDir, 'my-proj');
    const profileDir = path.join(dataDir, 'profiles', 'work');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, 'config.json'),
      JSON.stringify({ profile: 'default', bindings: { [projectDir]: 'work' } }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(profileDir, 'profile.json'),
      JSON.stringify({ language: 'en', ui: { host: '127.0.0.1', port: 5123 } }),
      'utf8',
    );
    expect(resolveUiEndpoint(dataDir, projectDir, {})).toEqual({
      profile: 'work',
      passProfile: true,
      host: '127.0.0.1',
      port: 5123,
      url: 'http://127.0.0.1:5123',
      language: 'en',
    });
    expect(resolveUiEndpoint(dataDir, dataDir, { NOTION_VAULT_UI_PORT: '6000' }).port).toBe(6000);
    expect(resolveDesktopUiEndpoint(dataDir, '/Users/Alice/Repo', {}, 'darwin').host).toBe('127.0.0.1');
  });

  it('reads Chrome app_window_placement, falls back to json, and rejects tiny bounds', () => {
    const dir = makeTempDir();
    const prefDir = path.join(dir, 'Default');
    const fallbackFile = path.join(dir, 'window-placement.json');
    fs.mkdirSync(prefDir, { recursive: true });
    fs.writeFileSync(
      fallbackFile,
      JSON.stringify({ left: 100, top: 80, right: 1100, bottom: 880, showCmd: 3 }),
      'utf8',
    );
    expect(readChromePlacement(dir, 'http://127.0.0.1:4321', fallbackFile)).toEqual({
      source: 'fallback-json',
      left: 100,
      top: 80,
      width: 1000,
      height: 800,
      maximized: true,
    });
    fs.writeFileSync(
      path.join(prefDir, 'Preferences'),
      JSON.stringify({
        browser: {
          app_window_placement: {
            127: { 0: { 0: { '1_/': { left: 20, top: 30, right: 1020, bottom: 730, maximized: false } } } },
          },
        },
      }),
      'utf8',
    );
    expect(readChromePlacement(dir, 'http://127.0.0.1:4321', fallbackFile)).toEqual({
      source: 'chrome-prefs',
      left: 20,
      top: 30,
      width: 1000,
      height: 700,
      maximized: false,
    });
    fs.writeFileSync(
      path.join(prefDir, 'Preferences'),
      JSON.stringify({
        browser: {
          app_window_placement: { 127: { 0: { 0: { '1_/': { left: 0, top: 0, right: 100, bottom: 100 } } } } },
        },
      }),
      'utf8',
    );
    expect(readChromePlacement(dir, 'http://127.0.0.1:4321', undefined)).toBeNull();
  });

  it('builds Chrome app args with placement flags and omits user-data-dir when sandboxed', () => {
    const placement = {
      source: 'chrome-prefs' as const,
      left: 50,
      top: 60,
      width: 1200,
      height: 900,
      maximized: true,
    };
    const args = buildChromeArgs('C:\\profile', 'http://127.0.0.1:4321/?lang=ru', placement);
    expect(args).toContain('--user-data-dir=C:\\profile');
    expect(args).toContain('--window-position=50,60');
    expect(args).toContain('--window-size=1200,900');
    expect(args).toContain('--start-maximized');
    expect(args).toContain('--app=http://127.0.0.1:4321/?lang=ru');
    const sandboxArgs = buildDesktopBrowserArgs('/home/user/.nv/app', 'http://127.0.0.1:4321', null, true);
    expect(sandboxArgs.some((a) => a.startsWith('--user-data-dir='))).toBe(false);
    expect(sandboxArgs).toContain('--app=http://127.0.0.1:4321');
  });

  it('matches exact listening port from netstat output and requires build when dist is incomplete', () => {
    const sample = [
      '  TCP    127.0.0.1:43210        0.0.0.0:0              LISTENING       9999',
      '  TCP    127.0.0.1:4321         127.0.0.1:50000        ESTABLISHED     8888',
      '  TCP    127.0.0.1:4321         0.0.0.0:0              LISTENING       7777',
    ].join('\r\n');
    expect(parseNetstatListeningPid(sample, 4321)).toBe(7777);
    expect(parseNetstatListeningPid(sample, 9999)).toBeNull();
    const pkgDir = makeTempDir();
    fs.mkdirSync(path.join(pkgDir, 'dist', 'ui', 'web'), { recursive: true });
    fs.writeFileSync(path.join(pkgDir, 'dist', 'ui', 'web', 'index.html'), '<!doctype html>\n', 'utf8');
    expect(checkDesktopNeedsBuild(pkgDir)).toBe(true);
  });

  it('recovers lockfile when dead and returns 0 cleanly when live lock is held', async () => {
    const dir = makeTempDir();
    const lockPath = path.join(dir, 'launcher.lock');
    fs.writeFileSync(lockPath, '99999999', 'utf8');
    expect(acquireLock(lockPath)).toBe(true);
    expect(fs.readFileSync(lockPath, 'utf8')).toBe(String(process.pid));
    expect(acquireLock(lockPath)).toBe(false);
    expect(await launchDesktopApp({ NOTION_VAULT_HOME: dir })).toBe(0);
  });

  it('blocks subprocesses when NOTION_VAULT_FORBID_SUBPROCESS=1 and bypasses DPAPI when disabled', () => {
    const dir = makeTempDir();
    const logFile = path.join(dir, 'subproc.jsonl');
    const prevForbid = process.env.NOTION_VAULT_FORBID_SUBPROCESS;
    const prevDisable = process.env.NOTION_VAULT_DISABLE_DPAPI;
    onTestFinished(() => {
      Reflect.deleteProperty(process.env, 'NOTION_VAULT_SUBPROCESS_LOG');
      process.env.NOTION_VAULT_FORBID_SUBPROCESS = prevForbid ?? '';
      process.env.NOTION_VAULT_DISABLE_DPAPI = prevDisable ?? '';
    });
    process.env.NOTION_VAULT_FORBID_SUBPROCESS = '1';
    process.env.NOTION_VAULT_SUBPROCESS_LOG = logFile;
    process.env.NOTION_VAULT_DISABLE_DPAPI = '1';
    expect(() => installDesktopShortcut({ platform: 'win32', env: {} })).toThrow('subprocess forbidden in fast tests:');
    expect(protectSecret('synthetic-plain-secret')).toBe('synthetic-plain-secret');
    expect(fs.readFileSync(logFile, 'utf8').trim().split('\n')).toHaveLength(1);
  });

  it('discovers standard Chromium across Windows, macOS, Linux, and Snap/Flatpak', () => {
    const winEdge = 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe';
    const macUserBrave = '/Users/alice/Applications/Brave Browser.app/Contents/MacOS/Brave Browser';
    const linuxNix = '/nix/store/bin/chromium';
    const linuxSnap = '/snap/bin/chromium';
    expect(
      findStandardBrowser({
        platform: 'win32',
        env: { ProgramFiles: 'C:\\Program Files' },
        existsSync: (p) => p === winEdge,
      }),
    ).toBe(winEdge);
    expect(
      findStandardBrowser({
        platform: 'darwin',
        homedir: '/Users/alice',
        existsSync: (p) => p === macUserBrave,
      }),
    ).toBe(macUserBrave);
    expect(
      findStandardBrowser({
        platform: 'linux',
        homedir: '/home/alice',
        env: { PATH: '/snap/bin:/nix/store/bin' },
        existsSync: (p) => p === linuxNix,
      }),
    ).toBe(linuxNix);
    expect(
      findStandardBrowser({
        platform: 'linux',
        homedir: '/home/alice',
        env: {},
        existsSync: (p) => p === linuxSnap,
      }),
    ).toBe(linuxSnap);
    expect(isSandboxedLinuxBrowser('/snap/bin/chromium')).toBe(true);
    expect(isSandboxedLinuxBrowser('/var/lib/flatpak/exports/bin/com.google.Chrome')).toBe(true);
    expect(isSandboxedLinuxBrowser('/usr/bin/google-chrome-stable')).toBe(false);
  });

  it('discovers Playwright 1.66 Chromium and headless shell caches', () => {
    const pwMac =
      '/pw/chromium-1205/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
    const pwShell = '/pw/chromium_headless_shell-1205/chrome-headless-shell-linux64/chrome-headless-shell';
    const macPaths = new Set(['/pw', pwMac]);
    const shellPaths = new Set(['/pw', pwShell]);
    expect(
      findBrowserExecutable({
        platform: 'darwin',
        homedir: '/Users/alice',
        env: { PLAYWRIGHT_BROWSERS_PATH: '/pw' },
        existsSync: (p) => macPaths.has(p),
        readdirSync: () => ['chromium_headless_shell-1205', 'chromium-1205'],
      }),
    ).toBe(pwMac);
    expect(
      findBrowserExecutable({
        platform: 'linux',
        homedir: '/home/alice',
        env: { PLAYWRIGHT_BROWSERS_PATH: '/pw' },
        existsSync: (p) => shellPaths.has(p),
        readdirSync: () => ['chromium_headless_shell-1205'],
      }),
    ).toBe(pwShell);
  });

  it('installs and uninstalls Windows shortcuts, VBS wrapper, and ICO in isolated target dir', () => {
    const targetDir = makeTempDir();
    const writtenSpecs: WindowsLnkSpec[] = [];
    const writeWindowsLnk = (spec: WindowsLnkSpec): void => {
      writtenSpecs.push(spec);
      fs.writeFileSync(spec.lnkPath, JSON.stringify(spec), 'utf8');
    };
    const installed = installDesktopShortcut({
      platform: 'win32',
      targetDir,
      execPath: 'C:\\Program Files\\nodejs\\node.exe',
      launcherEntry: 'C:\\pkg\\dist\\ui\\desktopLauncher.js',
      refreshSystemCaches: false,
      writeWindowsLnk,
    });
    expect(installed.platform).toBe('win32');
    expect(writtenSpecs).toHaveLength(2);
    expect(writtenSpecs[0]?.iconLocation).toContain('notion-vault.ico,0');
    const vbs = fs.readFileSync(path.join(targetDir, 'launcher', 'Launch-NotionVault.vbs'), 'utf8');
    expect(vbs).toContain('shell.Run(command, 0, True)');
    expect(vbs).toContain('desktopLauncher.js');
    const icoBytes = fs.readFileSync(path.join(targetDir, 'launcher', 'notion-vault.ico'));
    expect(icoBytes.subarray(0, 4)).toEqual(Buffer.from([0x00, 0x00, 0x01, 0x00]));
    const removed = uninstallDesktopShortcut({ platform: 'win32', targetDir });
    expect(removed.paths).toHaveLength(4);
    expect(fs.existsSync(path.join(targetDir, 'Desktop', 'Notion Vault.lnk'))).toBe(false);
  });

  it('installs and uninstalls macOS Notion Vault.app bundle with Info.plist and ICNS', () => {
    const targetDir = makeTempDir();
    const installed = installDesktopShortcut({
      platform: 'darwin',
      targetDir,
      execPath: '/opt/homebrew/bin/node',
      launcherEntry: '/opt/nv/dist/ui/desktopLauncher.js',
      version: '0.0.0',
      refreshSystemCaches: false,
    });
    const appDir = path.join(targetDir, 'Notion Vault.app');
    const plist = fs.readFileSync(path.join(appDir, 'Contents', 'Info.plist'), 'utf8');
    const launcher = fs.readFileSync(path.join(appDir, 'Contents', 'MacOS', 'notion-vault-launcher'), 'utf8');
    const icns = fs.readFileSync(path.join(appDir, 'Contents', 'Resources', 'notion-vault.icns'));
    expect(installed.platform).toBe('darwin');
    expect(plist).toContain('com.rizias.notion-vault');
    expect(plist).toContain('<key>LSUIElement</key>');
    expect(launcher.startsWith('#!/bin/sh\n')).toBe(true);
    expect(launcher.includes('\r\n')).toBe(false);
    expect(icns.subarray(0, 4).toString('ascii')).toBe('icns');
    const removed = uninstallDesktopShortcut({ platform: 'darwin', targetDir });
    expect(removed.paths).toEqual([appDir]);
    expect(fs.existsSync(appDir)).toBe(false);
  });

  it('installs and uninstalls Linux .desktop entry and hicolor icons via handleShortcut CLI', () => {
    const targetDir = makeTempDir();
    const outs: string[] = [];
    const errs: string[] = [];
    const io = { out: (s: string) => void outs.push(s), err: (s: string) => void errs.push(s) };
    const installCode = handleShortcut(parseArgs(['shortcut', 'install', '--json']), {
      platform: 'linux',
      targetDir,
      execPath: '/usr/bin/node',
      launcherEntry: '/usr/lib/node_modules/@rizias/notion-vault/dist/ui/desktopLauncher.js',
      refreshSystemCaches: false,
      io,
    });
    expect(installCode).toBe(0);
    expect(outs[0]).toContain('"action": "install"');
    const desktopPath = path.join(targetDir, 'applications', 'notion-vault.desktop');
    const desktopText = fs.readFileSync(desktopPath, 'utf8');
    expect(desktopText).toContain('Type=Application');
    expect(desktopText).toContain('Icon=notion-vault');
    expect(desktopText).toContain('Terminal=false');
    expect(fs.existsSync(path.join(targetDir, 'icons', 'hicolor', 'scalable', 'apps', 'notion-vault.svg'))).toBe(true);
    expect(fs.existsSync(path.join(targetDir, 'icons', 'hicolor', '512x512', 'apps', 'notion-vault.png'))).toBe(true);
    const uninstallCode = handleShortcut(parseArgs(['shortcut', 'uninstall', '--json']), {
      platform: 'linux',
      targetDir,
      refreshSystemCaches: false,
      io,
    });
    expect(uninstallCode).toBe(0);
    expect(fs.existsSync(desktopPath)).toBe(false);
    expect(handleShortcut(parseArgs(['shortcut', 'bogus']), { io })).toBe(2);
    expect(errs[0]).toContain('Unknown shortcut subcommand: bogus');
  });

  it('refuses to shut down or terminate a foreign server occupying the UI port', async () => {
    const dir = makeTempDir();
    const foreign = await startForeignHealthServer();
    onTestFinished(() => foreign.close());
    const code = await launchDesktopApp({
      NOTION_VAULT_HOME: dir,
      NOTION_VAULT_UI_PORT: String(foreign.port),
    });
    expect(code).toBe(1);
    expect(foreign.seenPaths).not.toContain('/api/shutdown');
    const errText = fs.readFileSync(path.join(dir, 'launcher-error.log'), 'utf8');
    expect(errText).toContain('already in use by another application');
  });
});

const startForeignHealthServer = async (): Promise<{
  port: number;
  seenPaths: string[];
  close: () => Promise<void>;
}> => {
  const seenPaths: string[] = [];
  const server = http.createServer((req, res) => {
    seenPaths.push(req.url ?? '');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, service: 'unrelated-local-app' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = z.object({ port: z.number() }).parse(server.address());
  return {
    port,
    seenPaths,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
};
