import fs from 'node:fs';
import path from 'node:path';
import {
  collisions,
  isInsideSkillsDir,
  isSafeRelative,
  kindOfBase,
  listFiles,
  pathKey,
  placeSkill,
  resolveTemplate,
  stampOf,
} from './updaterFiles.js';
import {
  findPathKey,
  type InstalledCopy,
  note,
  readRegistryStrict,
  type RefreshReport,
  type Registry,
  type RegistryEntry,
  type SkippedPath,
  type SkipReason,
  type Templates,
  withRegistryLock,
  writeRegistry,
} from './updaterState.js';

export interface RefreshOptions {
  pkgName: string;
  version: string;
  templates: Templates;
  stateDir: string;
  quiet?: boolean;
}

const DAY_MS = 24 * 60 * 60 * 1000;

const conflictMessage = (pkgName: string, dest: string, files: readonly string[]): string =>
  `${pkgName}: ${dest} was not updated because user files already exist: ${files.join(', ')}.`;

const filesMatchTemplate = (dest: string, template: string, shipped: readonly string[]): boolean => {
  for (const rel of shipped) {
    const destFile = path.join(dest, rel);
    if (!fs.existsSync(destFile) || !fs.statSync(destFile).isFile()) return false;
    if (Buffer.compare(fs.readFileSync(destFile), fs.readFileSync(path.join(template, rel))) !== 0) return false;
  }
  return true;
};

const sameOwnedSet = (recorded: readonly string[], shipped: readonly string[]): boolean => {
  const recKeys = new Set(recorded.map(pathKey));
  const shipKeys = new Set(shipped.map(pathKey));
  return recKeys.size === shipKeys.size && [...recKeys].every((k) => shipKeys.has(k));
};

const refreshOne = (
  options: RefreshOptions,
  registry: Registry,
  skill: string,
  copy: InstalledCopy,
): { outcome: SkipReason | 'refreshed' | 'current'; clash?: string[] } => {
  if (!isInsideSkillsDir(copy.path)) {
    note(options.quiet, `${options.pkgName}: skipped unsafe registry path ${copy.path}`);
    return { outcome: 'failed' };
  }
  if (copy.files.some((file) => !isSafeRelative(file))) {
    note(options.quiet, `${options.pkgName}: skipped registry entry with unsafe file path ${copy.path}`);
    return { outcome: 'failed' };
  }
  const template = resolveTemplate(options.templates, kindOfBase(path.dirname(copy.path)), skill);
  if (template === undefined) return { outcome: 'failed' };
  if (!fs.existsSync(path.dirname(copy.path))) return { outcome: 'unavailable' };
  const shipped = listFiles(template);
  const recorded = copy.files.filter(isSafeRelative);
  const clash = collisions(copy.path, template, recorded);
  if (clash.length > 0) {
    note(options.quiet, `${options.pkgName}: ${copy.path} update skipped due to user files (${clash.join(', ')})`);
    return { outcome: 'foreign-files', clash };
  }
  if (
    stampOf(copy.path, skill) === stampOf(template, skill) &&
    sameOwnedSet(recorded, shipped) &&
    filesMatchTemplate(copy.path, template, shipped)
  ) {
    return { outcome: 'current' };
  }
  try {
    const claimed = [...new Set([...recorded, ...shipped])].sort();
    placeSkill(template, copy.path, claimed);
    copy.files = shipped;
    writeRegistry(options.stateDir, registry);
    return { outcome: 'refreshed' };
  } catch {
    return { outcome: 'failed' };
  }
};

const announceUnavailable = (options: RefreshOptions, dest: string, seen: Record<string, number>): boolean => {
  if (options.quiet === true) return false;
  const key = findPathKey(seen, dest);
  if (Date.now() - (key === undefined ? 0 : (seen[key] ?? 0)) <= DAY_MS) return false;
  note(false, `${options.pkgName}: path unavailable, skipped: ${dest}`);
  seen[key ?? dest] = Date.now();
  return true;
};

const refreshEntry = (
  options: RefreshOptions,
  registry: Registry,
  entry: RegistryEntry,
  report: RefreshReport,
): { announced: boolean; seen: Record<string, number> } => {
  const seen = { ...entry.unavailable };
  let announced = false;
  for (const [skill, copies] of Object.entries(entry.skills)) {
    for (const copy of copies) {
      const { outcome, clash } = refreshOne(options, registry, skill, copy);
      if (outcome === 'current') continue;
      if (outcome === 'refreshed') {
        report.refreshed.push(copy.path);
        continue;
      }
      const skipped: SkippedPath = { path: copy.path, reason: outcome };
      if (clash !== undefined) {
        skipped.files = clash;
        skipped.message = conflictMessage(options.pkgName, copy.path, clash);
      }
      report.skipped.push(skipped);
      if (outcome === 'failed') note(options.quiet, `${options.pkgName}: could not refresh ${copy.path}`);
      if (outcome === 'unavailable') announced = announceUnavailable(options, copy.path, seen) || announced;
    }
  }
  return { announced, seen };
};

export const maybeRefreshSkills = (options: RefreshOptions): RefreshReport => {
  const report: RefreshReport = { refreshed: [], skipped: [] };
  try {
    return withRegistryLock(options.stateDir, () => {
      const loaded = readRegistryStrict(options.stateDir);
      if (!loaded.ok) {
        note(options.quiet, `${options.pkgName}: corrupt registry ${loaded.file} (${loaded.message})`);
        return report;
      }
      const registry = loaded.registry;
      const entry = registry[options.pkgName];
      if (entry === undefined) return report;
      const versionChanged = entry.version !== options.version;
      entry.version = options.version;
      const { announced, seen } = refreshEntry(options, registry, entry, report);
      if (announced) {
        entry.unavailable = seen;
        writeRegistry(options.stateDir, registry);
      }
      if (versionChanged && report.refreshed.length === 0) writeRegistry(options.stateDir, registry);
      if (report.refreshed.length > 0) {
        note(options.quiet, `${options.pkgName}: refreshed ${report.refreshed.length} skill(s) (${options.version})`);
      }
      return report;
    });
  } catch (error) {
    note(options.quiet, `${options.pkgName}: ${error instanceof Error ? error.message : String(error)}`);
    return report;
  }
};
