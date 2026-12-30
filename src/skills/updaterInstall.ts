import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  collisions,
  isSafeRelative,
  kindOfBase,
  listFiles,
  placeSkill,
  resolveTemplate,
  scanSkills,
  SKILL_SUFFIXES,
} from './updaterFiles.js';
import {
  type AgentKind,
  type Ask,
  type ChosenTarget,
  findPathKey,
  type InstallReport,
  note,
  readRegistryStrict,
  recordedFiles,
  recordInstall,
  type Registry,
  samePath,
  type TargetOption,
  type Templates,
  toSlash,
  withRegistryLock,
  writeRegistry,
} from './updaterState.js';

export interface InstallOptions {
  pkgName: string;
  version: string;
  templates: Templates;
  stateDir: string;
  ask: Ask;
  projectDir?: string;
}

interface Job {
  skill: string;
  dest: string;
  kind: AgentKind;
}

const GLOBAL_HARNESSES: AgentKind[] = ['claude', 'codex', 'agents'];
const PROJECT_HARNESSES: AgentKind[] = ['claude', 'codex', 'agents'];

const conflictMessage = (pkgName: string, dest: string, files: readonly string[]): string =>
  `${pkgName}: ${dest} was not updated because user files already exist: ${files.join(', ')}.`;

const under = (base: string, harnesses: readonly AgentKind[]): string[] =>
  harnesses.map((kind) => path.join(base, ...SKILL_SUFFIXES[kind].split('/')));

const customBase = (
  input: string,
  harnesses?: readonly AgentKind[],
): { bases: string[]; skippedHarnesses: { dest: string; message: string }[] } => {
  const resolved = path.resolve(input);
  const asSlash = toSlash(resolved).replace(/\/+$/, '').toLowerCase();
  const isSkillsDir = Object.values(SKILL_SUFFIXES).some((suffix) => asSlash.endsWith(`/${suffix}`));
  if (isSkillsDir) {
    const dirKind = kindOfBase(resolved);
    const incompatible = (harnesses ?? []).filter((h) => h !== dirKind);
    const skippedHarnesses = incompatible.map((h) => ({
      dest: toSlash(resolved),
      message: `Custom skills directory ${toSlash(resolved)} matches "${dirKind}", incompatible with "${h}".`,
    }));
    if (harnesses && harnesses.length > 0 && !harnesses.includes(dirKind)) return { bases: [], skippedHarnesses };
    return { bases: [resolved], skippedHarnesses };
  }
  if (!harnesses || harnesses.length === 0) return { bases: [resolved], skippedHarnesses: [] };
  return { bases: under(resolved, harnesses), skippedHarnesses: [] };
};

const targetOptions = (projectDir: string): TargetOption[] => [
  { id: 'global', label: 'global (chosen harnesses in home directory)', roots: under(os.homedir(), GLOBAL_HARNESSES) },
  { id: 'project', label: 'project directory', roots: under(path.resolve(projectDir), PROJECT_HARNESSES) },
  { id: 'custom', label: 'custom path', roots: [] },
];

const basesFor = (
  choice: ChosenTarget,
  projectDir: string,
): { bases: string[]; skippedHarnesses: { dest: string; message: string }[] } => {
  if (choice.id === 'global') return { bases: under(os.homedir(), choice.harnesses ?? []), skippedHarnesses: [] };
  if (choice.id === 'project') {
    const root = choice.root ? path.resolve(choice.root) : path.resolve(projectDir);
    return { bases: under(root, choice.harnesses ?? []), skippedHarnesses: [] };
  }
  return choice.root === undefined ? { bases: [], skippedHarnesses: [] } : customBase(choice.root, choice.harnesses);
};

const planJobs = (templates: Templates, bases: string[], skills: string[]): { jobs: Job[]; duplicates: Job[] } => {
  const jobs: Job[] = [];
  const duplicates: Job[] = [];
  for (const base of bases) {
    for (const skill of skills) {
      const kind = kindOfBase(base);
      if (resolveTemplate(templates, kind, skill) === undefined) continue;
      const dest = toSlash(path.join(base, skill));
      const job = { skill, dest, kind };
      const taken = jobs.find((other) => samePath(other.dest, dest));
      if (taken === undefined) jobs.push(job);
      else if (taken.skill !== skill) duplicates.push(job);
    }
  }
  return { jobs, duplicates };
};

const installJob = async (
  options: InstallOptions,
  job: Job,
  registry: Registry,
  report: InstallReport,
): Promise<void> => {
  const template = resolveTemplate(options.templates, job.kind, job.skill);
  if (template === undefined) {
    report.skipped.push({ path: job.dest, reason: 'failed' });
    return;
  }
  try {
    const recorded = recordedFiles(registry, options.pkgName, job.skill, job.dest).filter(isSafeRelative);
    const clash = collisions(job.dest, template, recorded);
    if (clash.length > 0) {
      const approved = await options.ask.confirm({
        message: `${job.dest}: overwrite existing files (${clash.join(', ')})?`,
        paths: [job.dest],
      });
      if (!approved) {
        report.skipped.push({
          path: job.dest,
          reason: 'foreign-files',
          files: clash,
          message: conflictMessage(options.pkgName, job.dest, clash),
        });
        return;
      }
    }
    const shipped = listFiles(template);
    const outcome = withRegistryLock(options.stateDir, () => {
      const fresh = readRegistryStrict(options.stateDir);
      if (!fresh.ok) throw new Error(`corrupt registry ${fresh.file}: ${fresh.message}`);
      const freshRec = recordedFiles(fresh.registry, options.pkgName, job.skill, job.dest).filter(isSafeRelative);
      const freshClash = collisions(job.dest, template, freshRec);
      const unapproved = freshClash.filter((f) => !clash.includes(f));
      if (unapproved.length > 0) return { kind: 'conflict' as const, files: unapproved };
      const claimed = [...new Set([...freshRec, ...clash, ...shipped])];
      placeSkill(template, job.dest, claimed);
      recordInstall(fresh.registry, options.pkgName, options.version, job.skill, job.dest, shipped);
      writeRegistry(options.stateDir, fresh.registry);
      return { kind: 'ok' as const };
    });
    if (outcome.kind === 'conflict') {
      report.skipped.push({
        path: job.dest,
        reason: 'foreign-files',
        files: outcome.files,
        message: conflictMessage(options.pkgName, job.dest, outcome.files),
      });
      return;
    }
    report.installed.push(job.dest);
  } catch {
    report.skipped.push({ path: job.dest, reason: 'failed' });
    note(false, `${options.pkgName}: could not install ${job.dest}`);
  }
};

export const pruneRegistry = (options: { pkgName: string; stateDir: string }): { removed: string[] } =>
  withRegistryLock(options.stateDir, () => {
    const loaded = readRegistryStrict(options.stateDir);
    if (!loaded.ok) {
      note(false, `${options.pkgName}: corrupt registry ${loaded.file} (${loaded.message})`);
      return { removed: [] };
    }
    const registry = loaded.registry;
    const entry = registry[options.pkgName];
    const removed: string[] = [];
    if (entry === undefined) return { removed };
    for (const [skill, copies] of Object.entries(entry.skills)) {
      const kept = copies.filter((copy) => {
        if (fs.existsSync(path.dirname(copy.path))) return true;
        removed.push(copy.path);
        return false;
      });
      if (kept.length > 0) entry.skills[skill] = kept;
      else delete entry.skills[skill];
    }
    if (entry.unavailable !== undefined) {
      for (const dest of removed) {
        const key = findPathKey(entry.unavailable, dest);
        if (key !== undefined) delete entry.unavailable[key];
      }
      if (Object.keys(entry.unavailable).length === 0) delete entry.unavailable;
    }
    if (removed.length > 0) writeRegistry(options.stateDir, registry);
    return { removed };
  });

export const installSkills = async (options: InstallOptions): Promise<InstallReport> => {
  const { removed: pruned } = pruneRegistry({ pkgName: options.pkgName, stateDir: options.stateDir });
  const projectDir = path.resolve(options.projectDir ?? process.cwd());
  const skills = scanSkills(options.templates);
  const report: InstallReport = { skills, installed: [], skipped: [], pruned };
  if (skills.length === 0) return report;

  const chosen = await options.ask.chooseTargets({ skills, options: targetOptions(projectDir) });
  const resolvedChoices = chosen.map((choice) => basesFor(choice, projectDir));
  const bases = resolvedChoices.flatMap((c) => c.bases);
  for (const skip of resolvedChoices.flatMap((c) => c.skippedHarnesses)) {
    report.skipped.push({ path: skip.dest, reason: 'failed', message: skip.message });
  }
  const { jobs, duplicates } = planJobs(options.templates, bases, skills);
  if (jobs.length === 0) return report;

  const message = `install ${new Set(jobs.map((job) => job.skill)).size} skill(s) into ${jobs.length} path(s)`;
  if (!(await options.ask.confirm({ message, paths: jobs.map((job) => job.dest) }))) return report;

  for (const job of duplicates) report.skipped.push({ path: job.dest, reason: 'failed' });
  const loaded = readRegistryStrict(options.stateDir);
  if (!loaded.ok) {
    note(false, `${options.pkgName}: corrupt registry ${loaded.file} (${loaded.message})`);
    return report;
  }
  for (const job of jobs) await installJob(options, job, loaded.registry, report);
  return report;
};
