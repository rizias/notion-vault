import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { withFileLock, writeFileAtomic } from '../config/lock.js';

export type AgentKind = 'claude' | 'codex' | 'agents';
export type Templates = string | { common: string; claude?: string; codex?: string; agents?: string };
export type TargetId = 'global' | 'project' | 'custom';

export interface TargetOption {
  id: TargetId;
  label: string;
  roots: string[];
}

export interface ChosenTarget {
  id: TargetId;
  harnesses?: AgentKind[];
  root?: string;
}

export interface Ask {
  chooseTargets(request: { skills: string[]; options: TargetOption[] }): Promise<ChosenTarget[]>;
  confirm(request: { message: string; paths: string[] }): Promise<boolean>;
}

export type SkipReason = 'foreign-files' | 'unavailable' | 'failed';

export interface SkippedPath {
  path: string;
  reason: SkipReason;
  files?: string[];
  message?: string;
}

export interface InstallReport {
  skills: string[];
  installed: string[];
  skipped: SkippedPath[];
  pruned: string[];
}

export interface RefreshReport {
  refreshed: string[];
  skipped: SkippedPath[];
}

export interface InstalledCopy {
  path: string;
  files: string[];
}

export interface RegistryEntry {
  version: string;
  skills: Record<string, InstalledCopy[]>;
  unavailable?: Record<string, number>;
}

export type Registry = Record<string, RegistryEntry>;

const InstalledCopySchema = z.object({
  path: z.string(),
  files: z.array(z.string()),
});

const RegistryEntrySchema = z.object({
  version: z.string(),
  skills: z.record(z.string(), z.array(InstalledCopySchema)),
  unavailable: z.record(z.string(), z.number()).optional(),
});

const RegistrySchema = z.record(z.string(), RegistryEntrySchema);

export const toSlash = (value: string): string => value.replace(/\\/g, '/');

export const samePath = (a: string, b: string): boolean =>
  process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;

export const findPathKey = (paths: Record<string, number>, target: string): string | undefined =>
  Object.keys(paths).find((key) => samePath(key, target));

export const note = (quiet: boolean | undefined, message: string): void => {
  if (quiet === true) return;
  process.stderr.write(`${message}\n`);
};

export const registryPath = (stateDir: string): string => path.join(path.resolve(stateDir), 'skills-registry.json');
const registryLockPath = (stateDir: string): string => `${registryPath(stateDir)}.lock`;

export type RegistryReadResult = { ok: true; registry: Registry } | { ok: false; file: string; message: string };

export function readRegistryStrict(stateDir: string): RegistryReadResult {
  const file = registryPath(stateDir);
  if (!fs.existsSync(file)) return { ok: true, registry: {} };
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    return { ok: false, file, message: error instanceof Error ? error.message : String(error) };
  }
  try {
    const parsed: unknown = JSON.parse(raw.replace(/^\uFEFF/, ''));
    const validated = RegistrySchema.safeParse(parsed);
    if (!validated.success) {
      return { ok: false, file, message: validated.error.issues[0]?.message ?? 'Expected JSON object' };
    }
    return { ok: true, registry: validated.data };
  } catch (error) {
    return { ok: false, file, message: error instanceof Error ? error.message : String(error) };
  }
}

export function withRegistryLock<T>(stateDir: string, work: () => T): T {
  return withFileLock(registryLockPath(stateDir), { timeoutMs: 5000, pollMs: 20 }, work);
}

export function writeRegistry(stateDir: string, registry: Registry): void {
  writeFileAtomic(registryPath(stateDir), `${JSON.stringify(registry, null, 2)}\n`, 0o600);
}

export function recordInstall(
  registry: Registry,
  pkgName: string,
  version: string,
  skill: string,
  dest: string,
  files: string[],
): void {
  const entry = registry[pkgName] ?? { version, skills: {} };
  const copies = (entry.skills[skill] ?? []).filter((copy) => !samePath(copy.path, toSlash(dest)));
  copies.push({ path: toSlash(dest), files: [...files].sort() });
  entry.skills[skill] = copies.sort((a, b) => a.path.localeCompare(b.path));
  entry.version = version;
  registry[pkgName] = entry;
}

export function recordedFiles(registry: Registry, pkgName: string, skill: string, dest: string): string[] {
  return registry[pkgName]?.skills[skill]?.find((copy) => samePath(copy.path, toSlash(dest)))?.files ?? [];
}
