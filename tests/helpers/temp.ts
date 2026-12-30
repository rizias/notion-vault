import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tempDirs = new Set<string>();

export function trackTempDir(dir: string): string {
  tempDirs.add(dir);
  return dir;
}

export function canonicalTmpDir(): string {
  return fs.realpathSync.native(os.tmpdir());
}

export function makeTempDir(prefix = 'nvault-test-', parent = canonicalTmpDir()): string {
  return trackTempDir(fs.realpathSync.native(fs.mkdtempSync(path.join(parent, prefix))));
}

export function cleanupTempDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  tempDirs.delete(dir);
}

export function cleanupTempDirs(): void {
  [...tempDirs].forEach((dir) => {
    cleanupTempDir(dir);
  });
}
