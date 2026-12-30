import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { writeFileAtomic } from '../config/lock.js';

export const HTML_EXPORT_MANIFEST_FILE = '.nvault-html-export-manifest.json';
const OWNED_HTML_MARKER = '<div class="nv-export-layout">';
const OWNED_CSS_MARKER = '.nv-export-layout';
const HEADER_SNIFF_BYTES = 8192;

const isSafeHtmlExportRelPath = (rel: string): boolean => {
  if (rel === 'index.html' || rel === 'styles.css') return true;
  if (rel.includes('\\') || rel.includes('..') || rel.includes('\0')) return false;
  const parts = rel.split('/');
  if (parts.length === 1) {
    return rel !== '' && !rel.startsWith('.') && /\.html?$/i.test(rel);
  }
  if (parts.length !== 2) return false;
  const [dir, file] = parts;
  if (!file || file === '.' || file.startsWith('.')) return false;
  if (dir === 'pages') return /\.html$/i.test(file);
  return dir === 'assets';
};

const HtmlExportManifestSchema = z.object({
  version: z.literal(1),
  files: z.array(z.string().refine(isSafeHtmlExportRelPath)),
});

const normalizeManifestKey = (rel: string): string => (process.platform === 'win32' ? rel.toLowerCase() : rel);

const readFileHeaderUtf8 = (absFile: string): string => {
  if (!fs.existsSync(absFile)) return '';
  let fd: number | null = null;
  try {
    const stat = fs.statSync(absFile);
    if (!stat.isFile()) return '';
    fd = fs.openSync(absFile, 'r');
    const buf = Buffer.alloc(Math.min(HEADER_SNIFF_BYTES, stat.size));
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
};

const isOwnedHtmlFile = (absFile: string): boolean => readFileHeaderUtf8(absFile).includes(OWNED_HTML_MARKER);

export const hasExistingOwnedHtmlExport = (outDir: string): boolean => {
  if (!fs.existsSync(outDir)) return false;
  if (fs.existsSync(path.join(outDir, HTML_EXPORT_MANIFEST_FILE))) return true;
  if (isOwnedHtmlFile(path.join(outDir, 'index.html'))) return true;
  if (readFileHeaderUtf8(path.join(outDir, 'styles.css')).includes(OWNED_CSS_MARKER)) return true;
  const pagesDir = path.join(outDir, 'pages');
  if (!fs.existsSync(pagesDir)) return false;
  try {
    return fs.readdirSync(pagesDir).some((f) => /\.html?$/i.test(f) && isOwnedHtmlFile(path.join(pagesDir, f)));
  } catch {
    return false;
  }
};

const collectDiscoveredOwnedRelPaths = (outDir: string, includeOwnedAssets: boolean): string[] => {
  const discovered: string[] = [];
  const scanHtmlDir = (absDir: string, prefix: string) => {
    if (!fs.existsSync(absDir)) return;
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      if (!entry.isFile() || entry.name.startsWith('.') || !/\.html?$/i.test(entry.name)) continue;
      if (isOwnedHtmlFile(path.join(absDir, entry.name))) discovered.push(`${prefix}${entry.name}`);
    }
  };
  scanHtmlDir(outDir, '');
  scanHtmlDir(path.join(outDir, 'pages'), 'pages/');
  const assetsDir = path.join(outDir, 'assets');
  if (includeOwnedAssets && fs.existsSync(assetsDir)) {
    for (const entry of fs.readdirSync(assetsDir, { withFileTypes: true })) {
      if (entry.isFile() && !entry.name.startsWith('.')) discovered.push(`assets/${entry.name}`);
    }
  }
  return discovered;
};

const readPreviousHtmlManifest = (outDir: string): string[] => {
  const manifestPath = path.join(outDir, HTML_EXPORT_MANIFEST_FILE);
  if (!fs.existsSync(manifestPath)) return [];
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const parsed = HtmlExportManifestSchema.safeParse(raw);
    return parsed.success ? parsed.data.files : [];
  } catch {
    return [];
  }
};

const removeDirIfEmpty = (dirPath: string): void => {
  if (!fs.existsSync(dirPath)) return;
  try {
    if (fs.readdirSync(dirPath).length === 0) fs.rmdirSync(dirPath);
  } catch {
    return;
  }
};

export function reconcileHtmlExportManifest(
  outDir: string,
  writtenRelFiles: ReadonlySet<string>,
  hadOwnedExport = false,
): void {
  const activeKeys = new Set([...writtenRelFiles].map(normalizeManifestKey));
  const manifestFiles = readPreviousHtmlManifest(outDir);
  const candidates = new Set<string>([
    ...manifestFiles,
    ...collectDiscoveredOwnedRelPaths(outDir, hadOwnedExport || manifestFiles.length > 0),
  ]);
  for (const prevRel of candidates) {
    if (!isSafeHtmlExportRelPath(prevRel) || activeKeys.has(normalizeManifestKey(prevRel))) continue;
    const absTarget = path.join(outDir, ...prevRel.split('/'));
    if (fs.existsSync(absTarget)) fs.rmSync(absTarget, { force: true });
  }
  removeDirIfEmpty(path.join(outDir, 'pages'));
  removeDirIfEmpty(path.join(outDir, 'assets'));
  const sorted = [...writtenRelFiles].filter(isSafeHtmlExportRelPath).sort();
  writeFileAtomic(
    path.join(outDir, HTML_EXPORT_MANIFEST_FILE),
    `${JSON.stringify({ version: 1, files: sorted }, null, 2)}\n`,
  );
}
