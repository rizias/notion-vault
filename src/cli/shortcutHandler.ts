import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stateDir } from '../config/paths.js';
import { execFileChildSync, spawnChildSync } from '../proc/nodeSpawn.js';
import { packageMeta } from '../skills/setup.js';
import { getBoolFlag, getStringFlag, type ParsedArgs } from './args.js';
import { EXIT_OK, EXIT_USAGE, writeJson, writeOut } from './io.js';

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DEFAULT_ASSETS_DIR = path.join(PACKAGE_ROOT, 'assets');
const DEFAULT_LAUNCHER_ENTRY = path.join(PACKAGE_ROOT, 'dist', 'ui', 'desktopLauncher.js');

export interface WindowsLnkSpec {
  lnkPath: string;
  targetPath: string;
  arguments: string;
  workingDirectory: string;
  description: string;
  iconLocation: string;
}

export interface DesktopShortcutOptions {
  platform?: NodeJS.Platform;
  targetDir?: string;
  stateDir?: string;
  homedir?: string;
  env?: NodeJS.ProcessEnv;
  execPath?: string;
  launcherEntry?: string;
  assetsDir?: string;
  version?: string;
  refreshSystemCaches?: boolean;
  writeWindowsLnk?: (spec: WindowsLnkSpec) => void;
  io?: { out?: (text: string) => void; err?: (text: string) => void };
}

export interface DesktopShortcutResult {
  action: 'install' | 'uninstall';
  platform: NodeJS.Platform;
  paths: string[];
}

const escapeXml = (value: string): string =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');

const quotePosixSingle = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

const quoteDesktopExecArg = (value: string): string =>
  `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('$', '\\$').replaceAll('`', '\\`')}"`;

const escapeVbsString = (value: string): string => value.replaceAll('"', '""');

const powerShellPath = (env: NodeJS.ProcessEnv): string =>
  path.win32.join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

const resolveWindowsFolder = (specialName: 'DesktopDirectory' | 'Programs', env: NodeJS.ProcessEnv): string => {
  const script = `[Console]::Out.Write([Environment]::GetFolderPath('${specialName}'))`;
  return execFileChildSync(powerShellPath(env), ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10_000,
    env: { ...env, PSModulePath: undefined },
  }).trim();
};

const defaultWriteWindowsLnk = (spec: WindowsLnkSpec, env: NodeJS.ProcessEnv): void => {
  const script =
    '$w=New-Object -ComObject WScript.Shell;' +
    '$s=$w.CreateShortcut($env:NV_LNK_PATH);' +
    '$s.TargetPath=$env:NV_TARGET_PATH;' +
    '$s.Arguments=$env:NV_ARGUMENTS;' +
    '$s.WorkingDirectory=$env:NV_WORK_DIR;' +
    '$s.Description=$env:NV_DESC;' +
    '$s.IconLocation=$env:NV_ICON_LOC;' +
    '$s.Save()';
  execFileChildSync(powerShellPath(env), ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15_000,
    env: {
      ...env,
      PSModulePath: undefined,
      NV_LNK_PATH: spec.lnkPath,
      NV_TARGET_PATH: spec.targetPath,
      NV_ARGUMENTS: spec.arguments,
      NV_WORK_DIR: spec.workingDirectory,
      NV_DESC: spec.description,
      NV_ICON_LOC: spec.iconLocation,
    },
  });
};

const resolveWindowsTargets = (ctx: ReturnType<typeof normalizeOptions>) => {
  const desktopDir = ctx.targetDir
    ? path.join(ctx.targetDir, 'Desktop')
    : resolveWindowsFolder('DesktopDirectory', ctx.env);
  const programsDir = ctx.targetDir ? path.join(ctx.targetDir, 'Programs') : resolveWindowsFolder('Programs', ctx.env);
  const launcherDir = ctx.targetDir ? path.join(ctx.targetDir, 'launcher') : path.join(ctx.stateDir, 'launcher');
  return {
    desktopLnk: path.join(desktopDir, 'Notion Vault.lnk'),
    programsLnk: path.join(programsDir, 'Notion Vault.lnk'),
    launcherDir,
    vbsPath: path.join(launcherDir, 'Launch-NotionVault.vbs'),
    icoPath: path.join(launcherDir, 'notion-vault.ico'),
  };
};

const buildWindowsVbs = (execPath: string, launcherEntry: string): string =>
  [
    'Option Explicit',
    'Dim shell, command, exitCode',
    'Set shell = CreateObject("WScript.Shell")',
    `command = """${escapeVbsString(execPath)}"" ""${escapeVbsString(launcherEntry)}"""`,
    'exitCode = shell.Run(command, 0, True)',
    'If exitCode <> 0 Then',
    '  MsgBox "Notion Vault could not start. See launcher-error.log in ' +
      '%USERPROFILE%\\.notion-vault\\.", 16, "Notion Vault"',
    'End If',
    '',
  ].join('\r\n');

const installWindows = (
  ctx: ReturnType<typeof normalizeOptions>,
  writeLnk: (spec: WindowsLnkSpec) => void,
): DesktopShortcutResult => {
  const targets = resolveWindowsTargets(ctx);
  fs.mkdirSync(path.dirname(targets.desktopLnk), { recursive: true });
  fs.mkdirSync(path.dirname(targets.programsLnk), { recursive: true });
  fs.mkdirSync(targets.launcherDir, { recursive: true });
  fs.copyFileSync(path.join(ctx.assetsDir, 'icons', 'notion-vault.ico'), targets.icoPath);
  fs.writeFileSync(targets.vbsPath, buildWindowsVbs(ctx.execPath, ctx.launcherEntry), 'utf8');
  const wscriptPath = path.win32.join(ctx.env.SystemRoot ?? 'C:\\Windows', 'System32', 'wscript.exe');
  for (const lnkPath of [targets.desktopLnk, targets.programsLnk]) {
    writeLnk({
      lnkPath,
      targetPath: wscriptPath,
      arguments: `"${targets.vbsPath}"`,
      workingDirectory: PACKAGE_ROOT,
      description: 'Notion Vault',
      iconLocation: `${targets.icoPath},0`,
    });
  }
  return {
    action: 'install',
    platform: 'win32',
    paths: [targets.desktopLnk, targets.programsLnk, targets.vbsPath, targets.icoPath],
  };
};

const buildMacInfoPlist = (version: string): string => {
  const safeVer = escapeXml(version);
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>CFBundleName</key>',
    '  <string>Notion Vault</string>',
    '  <key>CFBundleDisplayName</key>',
    '  <string>Notion Vault</string>',
    '  <key>CFBundleIdentifier</key>',
    '  <string>com.rizias.notion-vault</string>',
    '  <key>CFBundleVersion</key>',
    `  <string>${safeVer}</string>`,
    '  <key>CFBundleShortVersionString</key>',
    `  <string>${safeVer}</string>`,
    '  <key>CFBundlePackageType</key>',
    '  <string>APPL</string>',
    '  <key>CFBundleExecutable</key>',
    '  <string>notion-vault-launcher</string>',
    '  <key>CFBundleIconFile</key>',
    '  <string>notion-vault</string>',
    '  <key>LSUIElement</key>',
    '  <true/>',
    '  <key>NSHighResolutionCapable</key>',
    '  <true/>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
};

const installMacOs = (ctx: ReturnType<typeof normalizeOptions>): DesktopShortcutResult => {
  const appsDir = ctx.targetDir ?? path.join(ctx.homedir, 'Applications');
  const appBundle = path.join(appsDir, 'Notion Vault.app');
  const contentsDir = path.join(appBundle, 'Contents');
  const macOsDir = path.join(contentsDir, 'MacOS');
  const resourcesDir = path.join(contentsDir, 'Resources');
  fs.mkdirSync(macOsDir, { recursive: true });
  fs.mkdirSync(resourcesDir, { recursive: true });
  const infoPlist = path.join(contentsDir, 'Info.plist');
  const icnsDest = path.join(resourcesDir, 'notion-vault.icns');
  const launcherBin = path.join(macOsDir, 'notion-vault-launcher');
  fs.writeFileSync(infoPlist, buildMacInfoPlist(ctx.version), 'utf8');
  fs.copyFileSync(path.join(ctx.assetsDir, 'icons', 'notion-vault.icns'), icnsDest);
  const script = [
    '#!/bin/sh',
    'export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"',
    `exec ${quotePosixSingle(ctx.execPath)} ${quotePosixSingle(ctx.launcherEntry)} "$@"`,
    '',
  ].join('\n');
  fs.writeFileSync(launcherBin, script, { encoding: 'utf8', mode: 0o755 });
  fs.chmodSync(launcherBin, 0o755);
  if (!ctx.targetDir && ctx.refreshSystemCaches && process.platform === 'darwin') {
    const lsregister =
      '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';
    if (fs.existsSync(lsregister)) {
      spawnChildSync(lsregister, ['-f', appBundle], { stdio: 'ignore' });
    }
  }
  return { action: 'install', platform: 'darwin', paths: [appBundle, infoPlist, launcherBin, icnsDest] };
};

const LINUX_ICON_SIZES = [48, 128, 256, 512] as const;

const resolveLinuxShareDir = (ctx: ReturnType<typeof normalizeOptions>): string => {
  if (ctx.targetDir) return ctx.targetDir;
  const xdg = ctx.env.XDG_DATA_HOME?.trim();
  return xdg ? path.resolve(xdg) : path.join(ctx.homedir, '.local', 'share');
};

const installLinux = (ctx: ReturnType<typeof normalizeOptions>): DesktopShortcutResult => {
  const shareDir = resolveLinuxShareDir(ctx);
  const applicationsDir = path.join(shareDir, 'applications');
  const hicolorDir = path.join(shareDir, 'icons', 'hicolor');
  const scalableDir = path.join(hicolorDir, 'scalable', 'apps');
  fs.mkdirSync(applicationsDir, { recursive: true });
  fs.mkdirSync(scalableDir, { recursive: true });
  const svgDest = path.join(scalableDir, 'notion-vault.svg');
  fs.copyFileSync(path.join(ctx.assetsDir, 'icons', 'notion-vault.svg'), svgDest);
  const pngDests: string[] = [];
  for (const size of LINUX_ICON_SIZES) {
    const sizeDir = path.join(hicolorDir, `${size}x${size}`, 'apps');
    fs.mkdirSync(sizeDir, { recursive: true });
    const dest = path.join(sizeDir, 'notion-vault.png');
    fs.copyFileSync(path.join(ctx.assetsDir, 'icons', `notion-vault-${size}.png`), dest);
    pngDests.push(dest);
  }
  const desktopFile = path.join(applicationsDir, 'notion-vault.desktop');
  const desktopEntry = [
    '[Desktop Entry]',
    'Version=1.0',
    'Type=Application',
    'Name=Notion Vault',
    'Comment=Local-first Notion mirror and reader',
    `Exec=${quoteDesktopExecArg(ctx.execPath)} ${quoteDesktopExecArg(ctx.launcherEntry)}`,
    'Icon=notion-vault',
    'Terminal=false',
    'Categories=Office;Utility;Development;',
    'StartupNotify=true',
    'StartupWMClass=Notion Vault',
    '',
  ].join('\n');
  fs.writeFileSync(desktopFile, desktopEntry, { encoding: 'utf8', mode: 0o644 });
  if (!ctx.targetDir && ctx.refreshSystemCaches && process.platform === 'linux') {
    spawnChildSync('update-desktop-database', [applicationsDir], { stdio: 'ignore' });
    spawnChildSync('gtk-update-icon-cache', ['-f', '-t', hicolorDir], { stdio: 'ignore' });
  }
  return { action: 'install', platform: 'linux', paths: [desktopFile, svgDest, ...pngDests] };
};

const resolveTargetDirOption = (rawOption: string | undefined, env: NodeJS.ProcessEnv): string | undefined => {
  const fromOpt = rawOption ? rawOption.trim() : '';
  const fromEnv = env.NOTION_VAULT_SHORTCUT_DIR ? env.NOTION_VAULT_SHORTCUT_DIR.trim() : '';
  const chosen = fromOpt || fromEnv;
  return chosen ? path.resolve(chosen) : undefined;
};

const normalizeOptions = (options: DesktopShortcutOptions = {}) => {
  const env = options.env ?? process.env;
  return {
    platform: options.platform ?? process.platform,
    targetDir: resolveTargetDirOption(options.targetDir, env),
    stateDir: options.stateDir ?? stateDir(),
    homedir: options.homedir ?? os.homedir(),
    env,
    execPath: options.execPath ?? process.execPath,
    launcherEntry: options.launcherEntry ?? DEFAULT_LAUNCHER_ENTRY,
    assetsDir: options.assetsDir ?? DEFAULT_ASSETS_DIR,
    version: options.version ?? packageMeta().version,
    refreshSystemCaches: options.refreshSystemCaches ?? true,
  };
};

export const installDesktopShortcut = (options?: DesktopShortcutOptions): DesktopShortcutResult => {
  const ctx = normalizeOptions(options);
  if (ctx.platform === 'win32') {
    const writeLnk = options?.writeWindowsLnk ?? ((spec: WindowsLnkSpec) => defaultWriteWindowsLnk(spec, ctx.env));
    return installWindows(ctx, writeLnk);
  }
  if (ctx.platform === 'darwin') return installMacOs(ctx);
  return installLinux(ctx);
};

const removeIfExists = (targetPath: string, removed: string[]): void => {
  if (!fs.existsSync(targetPath)) return;
  fs.rmSync(targetPath, { recursive: true, force: true });
  removed.push(targetPath);
};

export const uninstallDesktopShortcut = (options?: DesktopShortcutOptions): DesktopShortcutResult => {
  const ctx = normalizeOptions(options);
  const removed: string[] = [];
  if (ctx.platform === 'win32') {
    const targets = resolveWindowsTargets(ctx);
    for (const item of [targets.desktopLnk, targets.programsLnk, targets.vbsPath, targets.icoPath]) {
      removeIfExists(item, removed);
    }
    return { action: 'uninstall', platform: 'win32', paths: removed };
  }
  if (ctx.platform === 'darwin') {
    const appsDir = ctx.targetDir ?? path.join(ctx.homedir, 'Applications');
    removeIfExists(path.join(appsDir, 'Notion Vault.app'), removed);
    return { action: 'uninstall', platform: 'darwin', paths: removed };
  }
  const shareDir = resolveLinuxShareDir(ctx);
  const hicolorDir = path.join(shareDir, 'icons', 'hicolor');
  removeIfExists(path.join(shareDir, 'applications', 'notion-vault.desktop'), removed);
  removeIfExists(path.join(hicolorDir, 'scalable', 'apps', 'notion-vault.svg'), removed);
  for (const size of LINUX_ICON_SIZES) {
    removeIfExists(path.join(hicolorDir, `${size}x${size}`, 'apps', 'notion-vault.png'), removed);
  }
  return { action: 'uninstall', platform: 'linux', paths: removed };
};

const extractTargetDirFlag = (args: ParsedArgs): string | undefined => {
  const direct = getStringFlag(args, 'target-dir');
  if (direct !== undefined) return direct;
  if (args.flags.get('target-dir') === true && typeof args.positionals[2] === 'string') {
    return args.positionals[2];
  }
  return undefined;
};

const renderShortcutOutput = (
  result: DesktopShortcutResult,
  asJson: boolean,
  io?: DesktopShortcutOptions['io'],
): void => {
  if (asJson) {
    if (io?.out) io.out(JSON.stringify(result, null, 2));
    else writeJson(result);
    return;
  }
  const emitOut = io?.out ?? writeOut;
  if (result.action === 'install') {
    emitOut(`Installed Notion Vault desktop shortcut (${result.platform}):\n  ${result.paths.join('\n  ')}`);
    return;
  }
  const summary = result.paths.length > 0 ? result.paths.join('\n  ') : 'nothing to remove';
  emitOut(`Uninstalled Notion Vault desktop shortcut (${result.platform}):\n  ${summary}`);
};

export function handleShortcut(args: ParsedArgs, overrides?: DesktopShortcutOptions): number {
  const sub = args.positionals[1] ?? 'install';
  if (sub !== 'install' && sub !== 'uninstall') {
    const emitErr = overrides?.io?.err ?? ((msg: string) => process.stderr.write(msg));
    emitErr(`Unknown shortcut subcommand: ${sub}\nUsage: shortcut [install|uninstall] [--target-dir <dir>] [--json]\n`);
    return EXIT_USAGE;
  }
  const targetDir = overrides?.targetDir ?? extractTargetDirFlag(args);
  const opts: DesktopShortcutOptions = { ...overrides, ...(targetDir ? { targetDir } : {}) };
  const result = sub === 'install' ? installDesktopShortcut(opts) : uninstallDesktopShortcut(opts);
  renderShortcutOutput(result, getBoolFlag(args, 'json'), overrides?.io);
  return EXIT_OK;
}
