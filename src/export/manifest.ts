import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { z } from 'zod';

const MANIFEST_NAME = '.nvault-export-manifest.json';

export interface ExportManifest {
  pages: string[];
  assets: string[];
  valid: boolean;
}

const VAULT_PAGE_ID_PREFIX_RE = /^---\r?\nid:\s+[a-z0-9-]+\r?\n/i;
const VAULT_NOTION_URL_RE = /\nnotionUrl:\s+https?:\/\//i;
const VAULT_LOCAL_URL_RE = /\nlocalUrl:\s+http:\/\//i;
const VAULT_EXPORT_MARKER_RE = /\nnvaultExport:\s*true\r?\n/i;
const HASH_ASSET_RE = /^[a-f0-9]{64}(?:\.[a-z0-9_-]+)?$/i;
const CLOSING_FENCE_STREAM_RE = /\r?\n---\r?\n/;
const CLOSING_FENCE_EOF_RE = /\r?\n---(?:\r?\n|$)/;
const FM_CHUNK_BYTES = 16_384;
const MAX_FM_BYTES = 8 * 1024 * 1024;

const isSingleSegmentName = (name: string): boolean =>
  path.basename(name) === name && name !== '.' && name !== '..' && !name.includes('/') && !name.includes('\\');

const SafeFileNameSchema = z
  .string()
  .min(1)
  .refine(isSingleSegmentName, { message: 'Manifest entry must be a single filename segment' });

const ExportManifestSchema = z
  .object({
    pages: z.array(SafeFileNameSchema),
    assets: z.array(SafeFileNameSchema),
  })
  .strict();

const fsKey = (name: string, caseInsensitive: boolean): string => (caseInsensitive ? name.toLowerCase() : name);

export const detectDirectoryCaseInsensitive = (dir: string): boolean => {
  const probeDir = fs.existsSync(dir) ? dir : path.dirname(dir);
  if (!fs.existsSync(probeDir)) return process.platform === 'win32' || process.platform === 'darwin';
  const token = randomUUID().replaceAll('-', '');
  const lowerPath = path.join(probeDir, `.nvault-case-${token}a.tmp`);
  const upperPath = path.join(probeDir, `.nvault-case-${token}A.tmp`);
  try {
    fs.writeFileSync(lowerPath, '', { flag: 'wx' });
    return fs.existsSync(upperPath);
  } catch {
    return process.platform === 'win32' || process.platform === 'darwin';
  } finally {
    try {
      fs.unlinkSync(lowerPath);
    } catch {
      void 0;
    }
  }
};

export const readPreviousManifest = (outDir: string): ExportManifest => {
  const file = path.join(outDir, MANIFEST_NAME);
  if (!fs.existsSync(file)) return { pages: [], assets: [], valid: false };
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    const parsed = ExportManifestSchema.safeParse(raw);
    if (!parsed.success) return { pages: [], assets: [], valid: false };
    return { pages: parsed.data.pages, assets: parsed.data.assets, valid: true };
  } catch {
    return { pages: [], assets: [], valid: false };
  }
};

export const writeManifest = (outDir: string, manifest: { pages: string[]; assets: string[] }): void => {
  fs.writeFileSync(path.join(outDir, MANIFEST_NAME), JSON.stringify(manifest, null, 2), 'utf8');
};

const matchVaultFrontmatter = (text: string, closeRe: RegExp, requireMarker = true): boolean => {
  const closeMatch = closeRe.exec(text.slice(3));
  if (!closeMatch) return false;
  const fm = text.slice(0, 3 + closeMatch.index + closeMatch[0].length);
  const baseMatch = VAULT_PAGE_ID_PREFIX_RE.test(fm) && VAULT_NOTION_URL_RE.test(fm) && VAULT_LOCAL_URL_RE.test(fm);
  return baseMatch && (!requireMarker || VAULT_EXPORT_MARKER_RE.test(fm));
};

const scanFrontmatterHeader = (fd: number, requireMarker = true): boolean => {
  const buf = Buffer.allocUnsafe(FM_CHUNK_BYTES);
  const decoder = new StringDecoder('utf8');
  let total = 0;
  let text = '';
  let reachedEof = false;
  while (total < MAX_FM_BYTES) {
    const read = fs.readSync(fd, buf, 0, Math.min(FM_CHUNK_BYTES, MAX_FM_BYTES - total), total);
    if (read === 0) {
      reachedEof = true;
      break;
    }
    const prevLen = text.length;
    text += decoder.write(buf.subarray(0, read));
    total += read;
    if (total === read && !text.startsWith('---')) return false;
    if (text.length > 80 && !VAULT_PAGE_ID_PREFIX_RE.test(text)) return false;
    const windowStart = Math.max(3, prevLen - 8);
    if (CLOSING_FENCE_STREAM_RE.test(text.slice(windowStart))) {
      return matchVaultFrontmatter(text, CLOSING_FENCE_STREAM_RE, requireMarker);
    }
  }
  if (!reachedEof) return false;
  text += decoder.end();
  return text.startsWith('---') ? matchVaultFrontmatter(text, CLOSING_FENCE_EOF_RE, requireMarker) : false;
};

const inspectFrontmatterFile = (filePath: string, requireMarker: boolean): boolean => {
  let fd: number;
  try {
    fd = fs.openSync(filePath, 'r');
  } catch {
    return false;
  }
  try {
    return scanFrontmatterHeader(fd, requireMarker);
  } catch {
    return false;
  } finally {
    fs.closeSync(fd);
  }
};

export const isVaultExportedPageFile = (filePath: string): boolean => inspectFrontmatterFile(filePath, true);

export const isUnmarkedVaultPageFile = (filePath: string): boolean =>
  inspectFrontmatterFile(filePath, false) && !inspectFrontmatterFile(filePath, true);

const isOwnedExportFile = (
  target: string,
  safeName: string,
  kind: 'page' | 'asset',
  caseInsensitive: boolean,
): boolean => {
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) return false;
  const mdName = caseInsensitive ? safeName.toLowerCase().endsWith('.md') : safeName.endsWith('.md');
  return kind === 'page' ? mdName && isVaultExportedPageFile(target) : HASH_ASSET_RE.test(safeName);
};

export const pruneStaleManifestFiles = (
  dir: string,
  previousOwned: readonly string[],
  keep: ReadonlySet<string>,
  kind: 'page' | 'asset',
  caseInsensitive = detectDirectoryCaseInsensitive(dir),
  strict = false,
): void => {
  const keepKeys = new Set([...keep].map((name) => fsKey(name, caseInsensitive)));
  for (const name of previousOwned) {
    if (keepKeys.has(fsKey(name, caseInsensitive))) continue;
    const safe = path.basename(name);
    if (safe !== name) continue;
    const target = path.join(dir, safe);
    if (isOwnedExportFile(target, safe, kind, caseInsensitive)) fs.rmSync(target, { force: true });
    else if (strict && fs.existsSync(target)) {
      throw new Error(`Refusing export: cannot verify ownership of stale manifest file: ${target}`);
    }
  }
};

const pruneDirOrphans = (
  dir: string,
  keepKeys: ReadonlySet<string>,
  kind: 'page' | 'asset',
  caseInsensitive: boolean,
): void => {
  if (!fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir)) {
    if (keepKeys.has(fsKey(name, caseInsensitive))) continue;
    const target = path.join(dir, name);
    if (isOwnedExportFile(target, name, kind, caseInsensitive)) fs.rmSync(target, { force: true });
  }
};

export const pruneOrphanVaultExports = (
  pagesDir: string,
  keepPages: ReadonlySet<string>,
  options?: { caseInsensitive?: boolean },
): void => {
  const caseInsensitive = options?.caseInsensitive ?? detectDirectoryCaseInsensitive(pagesDir);
  const keepPageKeys = new Set([...keepPages].map((name) => fsKey(name, caseInsensitive)));
  pruneDirOrphans(pagesDir, keepPageKeys, 'page', caseInsensitive);
};
