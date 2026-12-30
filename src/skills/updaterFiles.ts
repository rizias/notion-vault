import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type AgentKind, samePath, type Templates, toSlash } from './updaterState.js';

const FRONTMATTER = /^---\n([\s\S]*?)\n---(?=\n|$)/;
const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const stampKey = (skill: string): string => `${skill}-skill-version`;
const normalizeDoc = (text: string): string => text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

export const pathKey = (value: string): string => (process.platform === 'win32' ? value.toLowerCase() : value);

const SKILL_KIND_ENTRIES: readonly (readonly [AgentKind, string])[] = [
  ['claude', '.claude/skills'],
  ['codex', '.codex/skills'],
  ['agents', '.agents/skills'],
];

export const SKILL_SUFFIXES: Record<AgentKind, string> = {
  claude: '.claude/skills',
  codex: '.codex/skills',
  agents: '.agents/skills',
};

const readStamp = (text: string, skill: string): string | undefined => {
  const block = FRONTMATTER.exec(normalizeDoc(text));
  if (block === null) return undefined;
  const line = new RegExp(`^\\s*${escapeRegExp(stampKey(skill))}:\\s*["']?([^"'\\n]+?)["']?\\s*$`, 'm').exec(
    block[1] ?? '',
  );
  return line?.[1]?.trim();
};

export const listFiles = (dir: string): string[] =>
  fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)).replaceAll('\\', '/'))
    .sort();

export const isSafeRelative = (relative: string): boolean =>
  relative !== '' &&
  !relative.includes(':') &&
  !relative.includes('\\') &&
  relative.split('/').every((part) => part !== '' && part !== '.' && part !== '..');

export const isInsideSkillsDir = (dest: string): boolean => {
  const normalized = toSlash(path.resolve(dest)).replace(/\/+$/, '').toLowerCase();
  return Object.values(SKILL_SUFFIXES).some((suffix) => {
    const marker = `/${suffix}/`;
    const index = normalized.lastIndexOf(marker);
    if (index === -1) return false;
    const rest = normalized.slice(index + marker.length);
    return rest !== '' && !rest.includes('/') && rest !== '.' && rest !== '..';
  });
};

export const assertNoLinkedParents = (dest: string, relative: string): void => {
  const parts = relative.split('/');
  let current = dest;
  for (let i = 0; i < parts.length - 1; i += 1) {
    current = path.join(current, parts[i] ?? '');
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (stat !== undefined && stat.isSymbolicLink()) {
      throw new Error(`refusing to write through a link: ${current}`);
    }
  }
};

export const collisions = (dest: string, template: string, recorded: readonly string[]): string[] => {
  if (!fs.existsSync(dest)) return [];
  const owned = new Set(recorded.map(pathKey));
  const shipped = new Set(listFiles(template).map(pathKey));
  return listFiles(dest).filter((relative) => shipped.has(pathKey(relative)) && !owned.has(pathKey(relative)));
};

const pruneEmptyDirs = (dest: string, relative: string): void => {
  let dir = path.dirname(path.join(dest, relative));
  const stop = path.resolve(dest);
  while (path.resolve(dir) !== stop) {
    try {
      fs.rmdirSync(dir);
    } catch {
      return;
    }
    dir = path.dirname(dir);
  }
};

const hasSkillDoc = (dir: string): boolean =>
  fs.statSync(path.join(dir, 'SKILL.md'), { throwIfNoEntry: false })?.isFile() === true;

const templateRoots = (templates: Templates): string[] => {
  if (typeof templates === 'string') return [templates];
  return [templates.common, templates.claude, templates.codex, templates.agents].filter(
    (root): root is string => root !== undefined,
  );
};

export const resolveTemplate = (templates: Templates, kind: AgentKind, skill: string): string | undefined => {
  if (typeof templates === 'string') {
    const dir = path.join(templates, skill);
    return hasSkillDoc(dir) ? dir : undefined;
  }
  const roots = [templates[kind], templates.common].filter((root): root is string => root !== undefined);
  for (const root of roots) {
    const dir = path.join(root, skill);
    if (hasSkillDoc(dir)) return dir;
  }
  return undefined;
};

export const scanSkills = (templates: Templates): string[] => {
  const names = new Set<string>();
  for (const root of templateRoots(templates)) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory() && hasSkillDoc(path.join(root, entry.name))) names.add(entry.name);
    }
  }
  return [...names].sort();
};

export const stampOf = (dir: string, skill: string): string | undefined => {
  try {
    return readStamp(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8'), skill);
  } catch {
    return undefined;
  }
};

const assertTargetWritable = (dest: string, relative: string): void => {
  assertNoLinkedParents(dest, relative);
  const parts = relative.split('/');
  let cur = dest;
  for (let i = 0; i < parts.length - 1; i += 1) {
    cur = path.join(cur, parts[i] ?? '');
    if (fs.existsSync(cur) && !fs.statSync(cur).isDirectory()) {
      throw new Error(`destination parent is not a directory: ${cur}`);
    }
  }
  const target = path.join(dest, relative);
  if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
    throw new Error(`destination file collides with directory: ${target}`);
  }
};

const backupExistingFile = (target: string, backupDir: string, index: number): string | null => {
  if (!fs.existsSync(target)) return null;
  const backupPath = path.join(backupDir, `${index}.bak`);
  fs.copyFileSync(target, backupPath);
  return backupPath;
};

const restorePlaceSkill = (
  backups: readonly { target: string; backup: string }[],
  createdFiles: readonly string[],
): void => {
  for (const file of createdFiles) fs.rmSync(file, { force: true });
  for (const item of backups) {
    fs.mkdirSync(path.dirname(item.target), { recursive: true });
    fs.copyFileSync(item.backup, item.target);
  }
};

const removeRetiredOwnedFiles = (
  dest: string,
  recorded: readonly string[],
  shippedKeys: ReadonlySet<string>,
  backupDir: string,
  backups: { target: string; backup: string }[],
): void => {
  for (const relative of recorded) {
    if (!isSafeRelative(relative) || shippedKeys.has(pathKey(relative))) continue;
    try {
      assertNoLinkedParents(dest, relative);
      const target = path.join(dest, relative);
      const backup = backupExistingFile(target, backupDir, backups.length);
      if (backup !== null) backups.push({ target, backup });
      fs.rmSync(target, { force: true });
      pruneEmptyDirs(dest, relative);
    } catch {
      continue;
    }
  }
};

export const placeSkill = (template: string, dest: string, recorded: readonly string[]): void => {
  if (samePath(toSlash(path.resolve(template)), toSlash(path.resolve(dest)))) {
    throw new Error(`template and destination are the same directory: ${dest}`);
  }
  if (!hasSkillDoc(template)) throw new Error(`template not found: ${template}`);
  const shipped = listFiles(template);
  const shippedKeys = new Set(shipped.map(pathKey));
  for (const relative of shipped) assertTargetWritable(dest, relative);
  const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nvault-skill-bak-'));
  const backups: { target: string; backup: string }[] = [];
  const createdFiles: string[] = [];
  try {
    fs.mkdirSync(dest, { recursive: true });
    for (const relative of shipped) {
      if (relative === 'SKILL.md') continue;
      const target = path.join(dest, relative);
      const backup = backupExistingFile(target, backupDir, backups.length);
      if (backup !== null) backups.push({ target, backup });
      else createdFiles.push(target);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(path.join(template, relative), target);
    }
    removeRetiredOwnedFiles(dest, recorded, shippedKeys, backupDir, backups);
    const skillTarget = path.join(dest, 'SKILL.md');
    const skillBackup = backupExistingFile(skillTarget, backupDir, backups.length);
    if (skillBackup !== null) backups.push({ target: skillTarget, backup: skillBackup });
    else createdFiles.push(skillTarget);
    const staging = path.join(dest, `SKILL.md.${process.pid}.tmp`);
    fs.copyFileSync(path.join(template, 'SKILL.md'), staging);
    fs.renameSync(staging, skillTarget);
  } catch (error) {
    restorePlaceSkill(backups, createdFiles);
    throw error;
  } finally {
    fs.rmSync(backupDir, { recursive: true, force: true });
  }
};

export const kindOfBase = (base: string): AgentKind => {
  const asSlash = toSlash(base).replace(/\/+$/, '').toLowerCase();
  for (const [kind, suffix] of SKILL_KIND_ENTRIES) {
    if (asSlash.endsWith(`/${suffix}`)) return kind;
  }
  return 'agents';
};
