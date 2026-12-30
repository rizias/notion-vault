import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const PackageVersionSchema = z.object({ version: z.string().min(1) });

const UI_DIR = path.dirname(fileURLToPath(import.meta.url));
const DIST_ROOT = path.resolve(UI_DIR, '..');
const PKG_JSON_PATH = path.resolve(DIST_ROOT, '..', 'package.json');
const WEB_DIR_NORM = path.resolve(UI_DIR, 'web');

interface BackendSnapshot {
  stampKey: string;
  digest: string;
}

const collectBackendFiles = (dir: string, out: string[]): void => {
  if (!fs.existsSync(dir)) return;
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = path.resolve(dir, entry.name);
    if (full === WEB_DIR_NORM) continue;
    if (entry.isDirectory()) collectBackendFiles(full, out);
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full);
  }
};

const readStampKey = (files: readonly string[]): string => {
  let maxMs = 0;
  for (const file of files) {
    const ms = Math.floor(fs.statSync(file).mtimeMs);
    if (ms > maxMs) maxMs = ms;
  }
  return `${files.length}:${maxMs}`;
};

const computeDigest = (files: readonly string[]): string => {
  const hash = createHash('sha256');
  for (const file of files) {
    hash.update(path.relative(DIST_ROOT, file));
    hash.update('\0');
    hash.update(fs.readFileSync(file));
    hash.update('\0');
  }
  return hash.digest('hex');
};

const captureBackendSnapshot = (prev: BackendSnapshot | null): BackendSnapshot | null => {
  try {
    const files: string[] = [];
    if (fs.existsSync(PKG_JSON_PATH)) files.push(PKG_JSON_PATH);
    collectBackendFiles(DIST_ROOT, files);
    if (files.length === 0) return null;
    const stampKey = readStampKey(files);
    if (prev && prev.stampKey === stampKey) return prev;
    return { stampKey, digest: computeDigest(files) };
  } catch {
    return null;
  }
};

const BOOT_SNAPSHOT = captureBackendSnapshot(null);
let cachedSnapshot = BOOT_SNAPSHOT;

export function isBackendBuildNewer(): boolean {
  if (!BOOT_SNAPSHOT) return false;
  const next = captureBackendSnapshot(cachedSnapshot);
  if (!next) return false;
  cachedSnapshot = next;
  return next.digest !== BOOT_SNAPSHOT.digest;
}

const readAppVersion = (): string => {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(PKG_JSON_PATH, 'utf8'));
    return PackageVersionSchema.parse(raw).version;
  } catch {
    return '0.0.0';
  }
};

const BOOT_VERSION = readAppVersion();

export function getAppVersion(): string {
  return BOOT_VERSION;
}
