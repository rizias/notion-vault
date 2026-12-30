import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';

const LockFileSchema = z.object({
  pid: z.number(),
  token: z.string().min(1).optional(),
  at: z.number().optional(),
});

export interface LockOptions {
  timeoutMs?: number;
  pollMs?: number;
  signal?: AbortSignal;
}

const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_POLL_MS = 20;
const RECLAIM_STALE_MS = 10_000;

const sleepSync = (ms: number): void => {
  const shared = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(shared, 0, 0, ms);
};

const isErrnoException = (error: unknown): error is NodeJS.ErrnoException => error instanceof Error && 'code' in error;

const isProcessAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return isErrnoException(error) && error.code === 'EPERM';
  }
};

const readLockRecord = (lockPath: string) => {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    const parsed = LockFileSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
};

const safeUnlink = (filePath: string): void => {
  try {
    fs.unlinkSync(filePath);
  } catch {
    void 0;
  }
};

const resolveVaultStateRoot = (): string => {
  const override = process.env.NOTION_VAULT_HOME?.trim() ?? '';
  if (!override) return path.resolve(os.homedir(), '.notion-vault');
  if (override === '~') return path.resolve(os.homedir());
  if (override.startsWith('~/') || override.startsWith('~\\')) {
    return path.resolve(os.homedir(), override.slice(2));
  }
  return path.resolve(override);
};

const isVaultOwnedDir = (dirPath: string): boolean => {
  const root = resolveVaultStateRoot();
  const target = path.resolve(dirPath);
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

export function ensurePrivateDir(dirPath: string): void {
  const existed = fs.existsSync(dirPath);
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32' && (!existed || isVaultOwnedDir(dirPath))) {
    try {
      fs.chmodSync(dirPath, 0o700);
    } catch {
      void 0;
    }
  }
}

export function ensurePrivateFileMode(filePath: string): void {
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(filePath, 0o600);
    } catch {
      void 0;
    }
  }
}

const tryAcquireLinkLock = (lockPath: string, token: string): boolean => {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  const tempPath = `${lockPath}.${process.pid}.${token}.tmp`;
  try {
    fs.writeFileSync(tempPath, JSON.stringify({ pid: process.pid, token, at: Date.now() }), {
      encoding: 'utf8',
      mode: 0o600,
    });
    fs.linkSync(tempPath, lockPath);
    return true;
  } catch (error) {
    if (isErrnoException(error) && error.code === 'EEXIST') return false;
    throw error;
  } finally {
    safeUnlink(tempPath);
  }
};

const releaseOwnedLock = (lockPath: string, token: string): void => {
  const rec = readLockRecord(lockPath);
  if (rec?.token === token) safeUnlink(lockPath);
};

const isCorruptExpiredLock = (lockPath: string): boolean => {
  try {
    return Date.now() - fs.statSync(lockPath).mtimeMs > RECLAIM_STALE_MS;
  } catch {
    return false;
  }
};

const tryUnlinkExpiredReclaim = (reclaimPath: string): void => {
  const rec = readLockRecord(reclaimPath);
  if (rec !== null) {
    if (isProcessAlive(rec.pid)) return;
    const confirm = readLockRecord(reclaimPath);
    if (confirm && confirm.pid === rec.pid && confirm.token === rec.token) safeUnlink(reclaimPath);
    return;
  }
  if (isCorruptExpiredLock(reclaimPath) && readLockRecord(reclaimPath) === null) safeUnlink(reclaimPath);
};

const tryReclaimStaleLock = (lockPath: string): void => {
  const reclaimPath = `${lockPath}.reclaim`;
  const reclaimToken = randomUUID();
  let acquired = tryAcquireLinkLock(reclaimPath, reclaimToken);
  if (!acquired) {
    tryUnlinkExpiredReclaim(reclaimPath);
    acquired = tryAcquireLinkLock(reclaimPath, reclaimToken);
  }
  if (!acquired) return;
  try {
    const target = readLockRecord(lockPath);
    if (target === null && isCorruptExpiredLock(lockPath)) {
      safeUnlink(lockPath);
      return;
    }
    if (target && !isProcessAlive(target.pid)) {
      const current = readLockRecord(lockPath);
      if (current && current.pid === target.pid && current.token === target.token) safeUnlink(lockPath);
    }
  } finally {
    releaseOwnedLock(reclaimPath, reclaimToken);
  }
};

export function isLockHeld(lockPath: string): boolean {
  if (!fs.existsSync(lockPath)) return false;
  const token = randomUUID();
  if (tryAcquireLinkLock(lockPath, token)) {
    releaseOwnedLock(lockPath, token);
    return false;
  }
  tryReclaimStaleLock(lockPath);
  if (tryAcquireLinkLock(lockPath, token)) {
    releaseOwnedLock(lockPath, token);
    return false;
  }
  return true;
}

export function withFileLock<T>(lockPath: string, options: LockOptions, work: () => T): T {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const deadline = Date.now() + timeoutMs;
  const token = randomUUID();
  while (!tryAcquireLinkLock(lockPath, token)) {
    tryReclaimStaleLock(lockPath);
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for file lock: ${lockPath}`);
    sleepSync(pollMs);
  }
  try {
    return work();
  } finally {
    releaseOwnedLock(lockPath, token);
  }
}

export async function withAsyncFileLock<T>(lockPath: string, options: LockOptions, work: () => Promise<T>): Promise<T> {
  options.signal?.throwIfAborted();
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const deadline = Date.now() + timeoutMs;
  const token = randomUUID();
  while (!tryAcquireLinkLock(lockPath, token)) {
    if (options.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    tryReclaimStaleLock(lockPath);
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for file lock: ${lockPath}`);
    await delay(pollMs, undefined, { signal: options.signal });
  }
  try {
    options.signal?.throwIfAborted();
    return await work();
  } finally {
    releaseOwnedLock(lockPath, token);
  }
}

export function writeFileAtomic(filePath: string, content: string | Buffer, mode?: number): void {
  if (mode !== undefined && (mode & 0o077) === 0) {
    ensurePrivateDir(path.dirname(filePath));
  } else {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
  }
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    if (mode !== undefined) {
      fs.writeFileSync(tempPath, content, { mode });
    } else {
      fs.writeFileSync(tempPath, content);
    }
    fs.renameSync(tempPath, filePath);
    if (mode !== undefined && process.platform !== 'win32') {
      fs.chmodSync(filePath, mode);
    }
  } catch (error) {
    safeUnlink(tempPath);
    throw error;
  }
}
