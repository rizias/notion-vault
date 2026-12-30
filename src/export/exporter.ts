import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveHumanAssetPath } from '../assets/paths.js';
import { withFileLock, writeFileAtomic } from '../config/lock.js';
import type { ProfilePaths } from '../config/paths.js';
import { getMessages, type Language } from '../i18n/index.js';
import type { AgentExportSnapshot, AgentPageView, AgentReadView } from '../secrets/agentReadView.js';
import { stripSecretMarkersForHumanExport } from '../secrets/redactor.js';
import { buildDualLinks, normalizeNotionId } from '../storage/links.js';
import type { VaultStore } from '../storage/vaultStore.js';
import { expandDatabasesOutsideFences, renderDatabaseTable, rewriteExportLinks } from './exportMarkdown.js';
import {
  detectDirectoryCaseInsensitive,
  isUnmarkedVaultPageFile,
  isVaultExportedPageFile,
  pruneOrphanVaultExports,
  pruneStaleManifestFiles,
  readPreviousManifest,
  writeManifest,
} from './manifest.js';

export interface ExportOptions {
  outDir: string;
  redacted: boolean;
  keepMarkers?: boolean;
  uiHost: string;
  uiPort: number;
  language: Language;
}

export interface ExportReport {
  outDir: string;
  pages: number;
  assets: number;
  redacted: boolean;
}

const truncateUtf8CodePoints = (text: string, maxChars: number, maxBytes: number): string => {
  let out = '';
  let bytes = 0;
  let count = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (count >= maxChars || bytes + chBytes > maxBytes) break;
    out += ch;
    bytes += chBytes;
    count += 1;
  }
  return out;
};

const safeFileName = (title: string, id: string): string => {
  const cleanedRaw = title
    .replace(/[<>:"/\\|?*\p{Cc}]/gu, '_')
    .replace(/[. ]+$/g, '')
    .trim();
  const cleaned = truncateUtf8CodePoints(cleanedRaw, 64, 160);
  const normId = (normalizeNotionId(id) ?? id).replace(/[^a-z0-9-]/gi, '').slice(0, 36);
  return `${cleaned || 'page'}-${normId}.md`;
};

const allocateSafePageFileName = (
  pagesDir: string,
  baseName: string,
  usedKeys: Set<string>,
  caseInsensitive: boolean,
): string => {
  const stem = baseName.replace(/\.md$/i, '');
  let candidate = baseName;
  let idx = 1;
  while (true) {
    const key = caseInsensitive ? candidate.toLowerCase() : candidate;
    const target = path.join(pagesDir, candidate);
    const collidesForeign = fs.existsSync(target) && !isVaultExportedPageFile(target);
    if (!usedKeys.has(key) && !collidesForeign) {
      usedKeys.add(key);
      return candidate;
    }
    candidate = idx === 1 ? `${stem}-vault.md` : `${stem}-vault-${idx}.md`;
    idx += 1;
  }
};

const copyStagedAssetIfNew = (src: string, stagedTarget: string, liveTarget: string): boolean => {
  if (fs.existsSync(stagedTarget)) return false;
  fs.copyFileSync(src, stagedTarget);
  return !fs.existsSync(liveTarget);
};

const fsAssetKey = (name: string, caseInsensitive: boolean): string => (caseInsensitive ? name.toLowerCase() : name);

const assertAssetNotUnmanaged = (
  liveTarget: string,
  outName: string,
  prevOwnedAssetKeys: ReadonlySet<string>,
  caseInsensitive: boolean,
): void => {
  if (fs.existsSync(liveTarget) && !prevOwnedAssetKeys.has(fsAssetKey(outName, caseInsensitive))) {
    throw new Error(`Refusing export: destination asset collides with unmanaged file: ${liveTarget}`);
  }
};

const stageRedactedAssets = (
  snapshot: AgentExportSnapshot,
  stageAssetsDir: string,
  liveAssetsDir: string,
  prevOwnedAssetKeys: ReadonlySet<string>,
  caseInsensitive: boolean,
): { assetCount: number; assetFileById: Map<string, string>; writtenAssets: Set<string> } => {
  let assetCount = 0;
  const assetFileById = new Map<string, string>();
  const writtenAssets = new Set<string>();
  for (const page of snapshot.pages) {
    if (page.isSecretLocked) continue;
    for (const asset of snapshot.assetsByPage.get(page.id) ?? []) {
      if (asset.isSecret || !asset.publicPath || !asset.sha256 || !fs.existsSync(asset.publicPath)) continue;
      const outName = `${asset.sha256}${asset.ext ?? ''}`;
      const liveTarget = path.join(liveAssetsDir, outName);
      assertAssetNotUnmanaged(liveTarget, outName, prevOwnedAssetKeys, caseInsensitive);
      writtenAssets.add(outName);
      if (copyStagedAssetIfNew(asset.publicPath, path.join(stageAssetsDir, outName), liveTarget)) {
        assetCount += 1;
      }
      assetFileById.set(asset.id, `../assets/${outName}`);
    }
  }
  return { assetCount, assetFileById, writtenAssets };
};

const publishStagedDir = (stageDir: string, liveDir: string, caseInsensitive: boolean): void => {
  const existingByLower = caseInsensitive
    ? new Map(fs.readdirSync(liveDir).map((entry) => [entry.toLowerCase(), entry]))
    : null;
  for (const name of fs.readdirSync(stageDir)) {
    const oldEntry = existingByLower?.get(name.toLowerCase());
    if (oldEntry && oldEntry !== name) fs.rmSync(path.join(liveDir, oldEntry), { force: true });
    writeFileAtomic(path.join(liveDir, name), fs.readFileSync(path.join(stageDir, name)));
  }
};

const cleanupStaleOutTempDirs = (outDir: string): void => {
  for (const name of fs.readdirSync(outDir)) {
    if (name.startsWith('.nvault-backup-') || name.startsWith('.nvault-stage-')) {
      fs.rmSync(path.join(outDir, name), { recursive: true, force: true });
    }
  }
};

const capFrontmatterTitle = (title: string): string => truncateUtf8CodePoints(title, 4096, 8192);

const MANIFEST_FILE = '.nvault-export-manifest.json';

interface PublishBackup {
  backupRoot: string;
  restores: { livePath: string; backupPath: string }[];
  createdPaths: string[];
  prevManifestRaw: Buffer | null;
}

const listVaultOwnedPageNames = (pagesDir: string): string[] => {
  if (!fs.existsSync(pagesDir)) return [];
  return fs
    .readdirSync(pagesDir)
    .filter((name) => name.toLowerCase().endsWith('.md') && isVaultExportedPageFile(path.join(pagesDir, name)));
};

const backupDirFiles = (
  liveDir: string,
  backupSubDir: string,
  names: Iterable<string>,
  backup: PublishBackup,
): void => {
  fs.mkdirSync(backupSubDir, { recursive: true });
  for (const rawName of new Set(names)) {
    const name = path.basename(rawName);
    if (name !== rawName) continue;
    const livePath = path.join(liveDir, name);
    if (fs.existsSync(livePath)) {
      const backupPath = path.join(backupSubDir, name);
      fs.copyFileSync(livePath, backupPath);
      backup.restores.push({ livePath, backupPath });
    } else {
      backup.createdPaths.push(livePath);
    }
  }
};

const createPublishBackup = (
  outDir: string,
  dirs: { pagesDir: string; assetsDir: string },
  written: { pages: ReadonlySet<string>; assets: ReadonlySet<string> },
  prevManifest: ReturnType<typeof readPreviousManifest>,
): PublishBackup => {
  const backupRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nvault-export-bak-'));
  try {
    const manifestPath = path.join(outDir, MANIFEST_FILE);
    const backup: PublishBackup = {
      backupRoot,
      restores: [],
      createdPaths: [],
      prevManifestRaw: fs.existsSync(manifestPath) ? fs.readFileSync(manifestPath) : null,
    };
    const pageNames = [
      ...written.pages,
      ...(prevManifest.valid ? prevManifest.pages : []),
      ...listVaultOwnedPageNames(dirs.pagesDir),
    ];
    const assetNames = [...written.assets, ...(prevManifest.valid ? prevManifest.assets : [])];
    backupDirFiles(dirs.pagesDir, path.join(backupRoot, 'pages'), pageNames, backup);
    backupDirFiles(dirs.assetsDir, path.join(backupRoot, 'assets'), assetNames, backup);
    return backup;
  } catch (error) {
    fs.rmSync(backupRoot, { recursive: true, force: true });
    throw error;
  }
};

const restorePublishBackup = (outDir: string, backup: PublishBackup): void => {
  for (const created of backup.createdPaths) fs.rmSync(created, { force: true });
  for (const item of backup.restores) writeFileAtomic(item.livePath, fs.readFileSync(item.backupPath));
  const manifestPath = path.join(outDir, MANIFEST_FILE);
  if (backup.prevManifestRaw !== null) writeFileAtomic(manifestPath, backup.prevManifestRaw);
  else fs.rmSync(manifestPath, { force: true });
};

const reconcileExportDir = (
  outDir: string,
  dirs: { pagesDir: string; assetsDir: string; caseInsensitive: boolean },
  written: { pages: ReadonlySet<string>; assets: ReadonlySet<string> },
  prevManifest: ReturnType<typeof readPreviousManifest>,
  strict = false,
): void => {
  if (prevManifest.valid) {
    pruneStaleManifestFiles(dirs.pagesDir, prevManifest.pages, written.pages, 'page', dirs.caseInsensitive, strict);
    pruneStaleManifestFiles(dirs.assetsDir, prevManifest.assets, written.assets, 'asset', dirs.caseInsensitive, strict);
  }
  pruneOrphanVaultExports(dirs.pagesDir, written.pages, { caseInsensitive: dirs.caseInsensitive });
  writeManifest(outDir, { pages: [...written.pages], assets: [...written.assets] });
};

const renderRedactedPageContent = (
  page: AgentPageView,
  snapshot: AgentExportSnapshot,
  ctx: {
    options: ExportOptions;
    messages: ReturnType<typeof getMessages>;
    assetFileById: ReadonlyMap<string, string>;
    fileNameByPageId: ReadonlyMap<string, string>;
  },
): string => {
  const links = buildDualLinks(page.id, ctx.options.uiHost, ctx.options.uiPort, page.origin);
  const body = page.isSecretLocked
    ? ctx.messages.lockedPageNotice(links.localUrl, links.notionUrl, page.syncedAt ?? '', page.remoteEditedAt ?? '')
    : rewriteExportLinks(
        expandDatabasesOutsideFences(page.redactedMarkdown, (dbId) => {
          const db = snapshot.databases.get(dbId);
          return db ? renderDatabaseTable(db.database.title, db.database.schema, db.rows) : `[Database ${dbId}]`;
        }),
        ctx.assetFileById,
        ctx.fileNameByPageId,
        page.origin,
      );
  const frontmatter = [
    '---',
    `id: ${page.id}`,
    `title: ${JSON.stringify(capFrontmatterTitle(page.isSecretLocked ? ctx.messages.lockedPageTitle : page.title))}`,
    `notionUrl: ${links.notionUrl}`,
    `localUrl: ${links.localUrl}`,
    `secretLocked: ${page.isSecretLocked}`,
    'nvaultExport: true',
    '---',
    '',
  ].join('\n');
  return `${frontmatter}${body}\n`;
};

const stageRedactedExportOnce = (
  view: AgentReadView,
  options: ExportOptions,
  dirs: { pagesDir: string; assetsDir: string; stageRoot: string; caseInsensitive: boolean },
  prevOwnedAssetKeys: ReadonlySet<string>,
): {
  pageCount: number;
  assetCount: number;
  writtenPages: Set<string>;
  writtenAssets: Set<string>;
  policyGeneration: string;
  consistent: boolean;
} => {
  const snapshot = view.readExportSnapshot();
  if (!snapshot) throw new Error('Cannot export redacted vault: vault database is missing or unreadable.');
  const stagePages = path.join(dirs.stageRoot, 'pages');
  const stageAssets = path.join(dirs.stageRoot, 'assets');
  fs.rmSync(dirs.stageRoot, { recursive: true, force: true });
  fs.mkdirSync(stagePages, { recursive: true });
  fs.mkdirSync(stageAssets, { recursive: true });
  const fileNameByPageId = new Map<string, string>();
  const usedKeys = new Set<string>();
  for (const page of snapshot.pages) {
    const base = safeFileName(page.isSecretLocked ? 'secret-page' : page.title, page.id);
    fileNameByPageId.set(page.id, allocateSafePageFileName(dirs.pagesDir, base, usedKeys, dirs.caseInsensitive));
  }
  const { assetCount, assetFileById, writtenAssets } = stageRedactedAssets(
    snapshot,
    stageAssets,
    dirs.assetsDir,
    prevOwnedAssetKeys,
    dirs.caseInsensitive,
  );
  const messages = getMessages(options.language);
  const writtenPages = new Set<string>();
  for (const page of snapshot.pages) {
    const fileName = fileNameByPageId.get(page.id) ?? safeFileName('page', page.id);
    writtenPages.add(fileName);
    const content = renderRedactedPageContent(page, snapshot, { options, messages, assetFileById, fileNameByPageId });
    fs.writeFileSync(path.join(stagePages, fileName), content, 'utf8');
  }
  const consistent = view.readPolicyGeneration() === snapshot.policyGeneration;
  return {
    pageCount: snapshot.pages.length,
    assetCount,
    writtenPages,
    writtenAssets,
    policyGeneration: snapshot.policyGeneration,
    consistent,
  };
};

const assertNoUnverifiedExportDir = (pagesDir: string, assetsDir: string, mode: 'redacted' | 'full'): void => {
  if (fs.existsSync(pagesDir)) {
    for (const name of fs.readdirSync(pagesDir)) {
      if (!name.toLowerCase().endsWith('.md')) continue;
      if (isUnmarkedVaultPageFile(path.join(pagesDir, name))) {
        throw new Error(
          `Refusing ${mode} export into unverified pre-manifest export directory: ${pagesDir}. ` +
            'Export to an empty folder.',
        );
      }
    }
  }
  if (fs.existsSync(assetsDir) && fs.readdirSync(assetsDir).length > 0) {
    throw new Error(`Refusing ${mode} export into directory with unverified assets without manifest: ${assetsDir}.`);
  }
};

const publishWithRollback = (
  outDir: string,
  dirs: { pagesDir: string; assetsDir: string; stageRoot: string; caseInsensitive: boolean },
  written: { pages: ReadonlySet<string>; assets: ReadonlySet<string> },
  prevManifest: ReturnType<typeof readPreviousManifest>,
  verify: () => boolean,
): boolean => {
  const backup = createPublishBackup(outDir, dirs, written, prevManifest);
  let committed = false;
  try {
    publishStagedDir(path.join(dirs.stageRoot, 'pages'), dirs.pagesDir, dirs.caseInsensitive);
    publishStagedDir(path.join(dirs.stageRoot, 'assets'), dirs.assetsDir, dirs.caseInsensitive);
    reconcileExportDir(outDir, dirs, written, prevManifest, true);
    committed = verify();
    if (!committed) restorePublishBackup(outDir, backup);
    return committed;
  } catch (error) {
    if (!committed) restorePublishBackup(outDir, backup);
    throw error;
  } finally {
    fs.rmSync(backup.backupRoot, { recursive: true, force: true });
  }
};

export function exportRedactedVault(view: AgentReadView, options: ExportOptions): ExportReport {
  if (!view.isAvailable()) {
    throw new Error('Cannot export redacted vault: vault database is missing or unreadable.');
  }
  fs.mkdirSync(options.outDir, { recursive: true });
  return withFileLock(path.join(options.outDir, '.nvault-export.lock'), { timeoutMs: 30_000 }, () => {
    cleanupStaleOutTempDirs(options.outDir);
    const caseInsensitive = detectDirectoryCaseInsensitive(options.outDir);
    const pagesDir = path.join(options.outDir, 'pages');
    const assetsDir = path.join(options.outDir, 'assets');
    const prevManifest = readPreviousManifest(options.outDir);
    if (!prevManifest.valid) assertNoUnverifiedExportDir(pagesDir, assetsDir, 'redacted');
    const prevOwnedAssetKeys = new Set(
      prevManifest.valid ? prevManifest.assets.map((n) => fsAssetKey(n, caseInsensitive)) : [],
    );
    fs.mkdirSync(pagesDir, { recursive: true });
    fs.mkdirSync(assetsDir, { recursive: true });
    const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nvault-export-stage-'));
    try {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const dirs = { pagesDir, assetsDir, stageRoot, caseInsensitive };
        const staged = stageRedactedExportOnce(view, options, dirs, prevOwnedAssetKeys);
        if (!staged.consistent) continue;
        const written = { pages: staged.writtenPages, assets: staged.writtenAssets };
        const ok = publishWithRollback(
          options.outDir,
          dirs,
          written,
          prevManifest,
          () => view.readPolicyGeneration() === staged.policyGeneration,
        );
        if (ok) return { outDir: options.outDir, pages: staged.pageCount, assets: staged.assetCount, redacted: true };
      }
      throw new Error('Redacted export aborted: secret policy changed during export.');
    } finally {
      fs.rmSync(stageRoot, { recursive: true, force: true });
    }
  });
}

const stageFullAssets = (
  vault: VaultStore,
  pages: ReturnType<VaultStore['listPages']>,
  paths: Pick<ProfilePaths, 'publicAssetsDir' | 'privateAssetsDir'>,
  dirs: {
    stageAssets: string;
    liveAssets: string;
    prevOwnedAssetKeys: ReadonlySet<string>;
    caseInsensitive: boolean;
  },
) => {
  let assetCount = 0;
  const assetFileById = new Map<string, string>();
  const writtenAssets = new Set<string>();
  for (const page of pages) {
    for (const asset of vault.listAssetsForPage(page.id)) {
      const filePath = resolveHumanAssetPath(asset, paths);
      if (!filePath || !asset.sha256) continue;
      const outName = `${asset.sha256}${asset.ext ?? ''}`;
      const liveTarget = path.join(dirs.liveAssets, outName);
      assertAssetNotUnmanaged(liveTarget, outName, dirs.prevOwnedAssetKeys, dirs.caseInsensitive);
      writtenAssets.add(outName);
      if (copyStagedAssetIfNew(filePath, path.join(dirs.stageAssets, outName), liveTarget)) assetCount += 1;
      assetFileById.set(asset.id, `../assets/${outName}`);
    }
  }
  return { assetCount, assetFileById, writtenAssets };
};

const runFullExportLocked = (
  vault: VaultStore,
  paths: Pick<ProfilePaths, 'publicAssetsDir' | 'privateAssetsDir'>,
  options: ExportOptions,
): ExportReport => {
  cleanupStaleOutTempDirs(options.outDir);
  const caseInsensitive = detectDirectoryCaseInsensitive(options.outDir);
  const pagesDir = path.join(options.outDir, 'pages');
  const assetsDir = path.join(options.outDir, 'assets');
  const prevManifest = readPreviousManifest(options.outDir);
  if (!prevManifest.valid) assertNoUnverifiedExportDir(pagesDir, assetsDir, 'full');
  const prevOwnedAssetKeys = new Set(
    prevManifest.valid ? prevManifest.assets.map((n) => fsAssetKey(n, caseInsensitive)) : [],
  );
  fs.mkdirSync(pagesDir, { recursive: true });
  fs.mkdirSync(assetsDir, { recursive: true });
  const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nvault-export-full-'));
  try {
    const stagePages = path.join(stageRoot, 'pages');
    const stageAssets = path.join(stageRoot, 'assets');
    fs.mkdirSync(stagePages, { recursive: true });
    fs.mkdirSync(stageAssets, { recursive: true });
    const pages = vault.listPages(true);
    const fileNameByPageId = new Map<string, string>();
    const usedKeys = new Set<string>();
    for (const page of pages) {
      const base = safeFileName(page.title, page.id);
      fileNameByPageId.set(page.id, allocateSafePageFileName(pagesDir, base, usedKeys, caseInsensitive));
    }
    const { assetCount, assetFileById, writtenAssets } = stageFullAssets(vault, pages, paths, {
      stageAssets,
      liveAssets: assetsDir,
      prevOwnedAssetKeys,
      caseInsensitive,
    });
    const writtenPages = new Set<string>();
    for (const page of pages) {
      const links = buildDualLinks(page.id, options.uiHost, options.uiPort, page.origin);
      const raw = options.keepMarkers ? page.localMarkdown : stripSecretMarkersForHumanExport(page.localMarkdown);
      const expanded = expandDatabasesOutsideFences(raw, (dbId) => {
        const db = vault.getDatabase(dbId);
        return db ? renderDatabaseTable(db.database.title, db.database.schema, db.rows) : `[Database ${dbId}]`;
      });
      const body = rewriteExportLinks(expanded, assetFileById, fileNameByPageId, page.origin);
      const fm = [
        '---',
        `id: ${page.id}`,
        `title: ${JSON.stringify(capFrontmatterTitle(page.title))}`,
        `notionUrl: ${links.notionUrl}`,
        `localUrl: ${links.localUrl}`,
        `syncStatus: ${page.syncStatus}`,
        'nvaultExport: true',
        '---',
        '',
      ].join('\n');
      const fileName = fileNameByPageId.get(page.id) ?? safeFileName(page.title, page.id);
      writtenPages.add(fileName);
      fs.writeFileSync(path.join(stagePages, fileName), `${fm}${body}\n`, 'utf8');
    }
    const dirs = { pagesDir, assetsDir, stageRoot, caseInsensitive };
    publishWithRollback(options.outDir, dirs, { pages: writtenPages, assets: writtenAssets }, prevManifest, () => true);
    return { outDir: options.outDir, pages: pages.length, assets: assetCount, redacted: false };
  } finally {
    fs.rmSync(stageRoot, { recursive: true, force: true });
  }
};

export function exportFullVault(
  vault: VaultStore,
  paths: Pick<ProfilePaths, 'publicAssetsDir' | 'privateAssetsDir'>,
  options: ExportOptions,
): ExportReport {
  fs.mkdirSync(options.outDir, { recursive: true });
  return withFileLock(path.join(options.outDir, '.nvault-export.lock'), { timeoutMs: 30_000 }, () =>
    runFullExportLocked(vault, paths, options),
  );
}
