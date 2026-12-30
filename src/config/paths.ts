import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getMessages, parseLanguage } from '../i18n/index.js';
import { type GlobalConfig, GlobalConfigSchema, PROFILE_NAME_RE } from './schema.js';

export const BROWSER_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';

export const expandHomePath = (rawPath: string): string => {
  const trimmed = rawPath.trim();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
};

export function stateDir(): string {
  const override = process.env.NOTION_VAULT_HOME;
  if (override !== undefined && override.trim() !== '') return path.resolve(expandHomePath(override));
  return path.join(os.homedir(), '.notion-vault');
}

export type ValueSource = 'flag' | 'env' | 'file' | 'default';
export type ProfileSource = 'flag' | 'env' | 'binding' | 'config' | 'default';

export interface ConfigFlags {
  config?: string;
  profile?: string;
  lang?: string;
  host?: string;
  port?: string;
}

export interface ProfilePaths {
  stateDir: string;
  globalConfigFile: string;
  profileDir: string;
  profileFile: string;
  credentialsFile: string;
  notesFile: string;
  vaultDbFile: string;
  privateAssetsDir: string;
  publicAssetsDir: string;
}

export type ConfigErrorCode = 'invalid_profile_name' | 'profile_not_found' | 'profile_exists' | 'profile_in_use';

export class ConfigError extends Error {
  readonly code?: ConfigErrorCode;

  constructor(message: string, code?: ConfigErrorCode) {
    super(message);
    this.code = code;
  }
}

export class ProfileSyncBusyError extends Error {
  readonly code = 'profile_sync_busy' as const;
  readonly profileName: string;

  constructor(profileName: string) {
    super(`Cannot rename profile "${profileName}" while synchronization is running.`);
    this.name = 'ProfileSyncBusyError';
    this.profileName = profileName;
  }
}

export const normalizeEnvServerName = (name: string): string => name.toUpperCase().replace(/[^A-Z0-9]/g, '_');

export const parseJsonSafe = (filePath: string, isSecret: boolean): unknown => {
  const messages = getMessages(parseLanguage(process.env.NOTION_VAULT_LANGUAGE));
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed: unknown = JSON.parse(raw.replace(/^\uFEFF/, ''));
    return parsed;
  } catch (error) {
    if (isSecret) throw new ConfigError(messages.secretFileError(filePath));
    throw new ConfigError(messages.configInvalidJson(filePath, error instanceof Error ? error.message : String(error)));
  }
};

const matchesCredentialsInode = (filePath: string, credCandidate: string): boolean => {
  try {
    if (!fs.existsSync(credCandidate)) return false;
    const target = fs.statSync(filePath, { bigint: true });
    const cred = fs.statSync(credCandidate, { bigint: true });
    return target.ino !== 0n && target.ino === cred.ino && target.dev === cred.dev;
  } catch {
    return false;
  }
};

const entryMatchesCredentials = (filePath: string, profilesDir: string, ent: fs.Dirent): boolean =>
  (ent.isDirectory() || ent.isSymbolicLink()) &&
  matchesCredentialsInode(filePath, path.join(profilesDir, ent.name, 'credentials.json'));

const matchesAnyProfileCredentials = (filePath: string, profilesDir: string): boolean => {
  if (!fs.existsSync(profilesDir)) return false;
  try {
    return fs
      .readdirSync(profilesDir, { withFileTypes: true })
      .some((ent) => entryMatchesCredentials(filePath, profilesDir, ent));
  } catch {
    return false;
  }
};

export const looksLikeCredentialsFile = (filePath: string): boolean => {
  if (path.basename(filePath).toLowerCase() === 'credentials.json') return true;
  try {
    if (path.basename(fs.realpathSync(filePath)).toLowerCase() === 'credentials.json') return true;
  } catch {
    return false;
  }
  const dir = path.dirname(filePath);
  if (matchesCredentialsInode(filePath, path.join(dir, 'credentials.json'))) return true;
  const profilesDir =
    path.basename(dir).toLowerCase() === 'profiles'
      ? dir
      : path.basename(path.dirname(dir)).toLowerCase() === 'profiles'
        ? path.dirname(dir)
        : path.join(dir, 'profiles');
  if (matchesAnyProfileCredentials(filePath, profilesDir)) return true;
  const effectiveState = stateDir();
  const stateProfiles = path.join(effectiveState, 'profiles');
  return (
    path.resolve(stateProfiles) !== path.resolve(profilesDir) && matchesAnyProfileCredentials(filePath, stateProfiles)
  );
};

export const findCanonicalProfileDirName = (baseDir: string, requestedName: string): string | null => {
  const profilesDir = path.join(baseDir, 'profiles');
  if (!fs.existsSync(profilesDir)) return null;
  const lower = requestedName.toLowerCase();
  try {
    const dirs = fs
      .readdirSync(profilesDir, { withFileTypes: true })
      .filter((ent) => ent.isDirectory() && PROFILE_NAME_RE.test(ent.name));
    const exact = dirs.find((ent) => ent.name === requestedName);
    if (exact) return exact.name;
    return dirs.find((ent) => ent.name.toLowerCase() === lower)?.name ?? null;
  } catch {
    return null;
  }
};

export const readGlobalConfig = (globalFile: string): { config: GlobalConfig; exists: boolean } => {
  if (!fs.existsSync(globalFile)) return { config: GlobalConfigSchema.parse({}), exists: false };
  if (looksLikeCredentialsFile(globalFile)) {
    throw new ConfigError(`Refusing to read credentials file as global config: ${globalFile}`);
  }
  const parsed = GlobalConfigSchema.safeParse(parseJsonSafe(globalFile, false));
  if (!parsed.success) {
    throw new ConfigError(`Invalid global config ${globalFile}: ${parsed.error.issues[0]?.message ?? 'schema error'}`);
  }
  return { config: parsed.data, exists: true };
};

export const buildPaths = (baseDir: string, profileDir: string): ProfilePaths => ({
  stateDir: baseDir,
  globalConfigFile: path.join(baseDir, 'config.json'),
  profileDir,
  profileFile: path.join(profileDir, 'profile.json'),
  credentialsFile: path.join(profileDir, 'credentials.json'),
  notesFile: path.join(profileDir, 'notes.md'),
  vaultDbFile: path.join(profileDir, 'vault.sqlite'),
  privateAssetsDir: path.join(profileDir, 'assets-private'),
  publicAssetsDir: path.join(profileDir, 'assets-public'),
});

const fsCaseCache = new Map<string, boolean>();

const flipFirstAsciiLetter = (segment: string): string | null => {
  const idx = /[A-Za-z]/.exec(segment)?.index ?? -1;
  if (idx < 0) return null;
  const ch = segment[idx] ?? '';
  const flipped = ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase();
  return `${segment.slice(0, idx)}${flipped}${segment.slice(idx + 1)}`;
};

const findDeepestExistingLetterPath = (resolved: string): { existing: string; flipped: string } | null => {
  let cur = resolved;
  while (true) {
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    const swapped = flipFirstAsciiLetter(path.basename(cur));
    if (swapped && fs.existsSync(cur)) {
      return { existing: cur, flipped: path.join(parent, swapped) };
    }
    cur = parent;
  }
};

export const isCaseInsensitiveBindPath = (rawPath: string, platform: NodeJS.Platform = process.platform): boolean => {
  if (platform === 'win32') return true;
  if (platform !== process.platform) return platform === 'darwin';
  const probe = findDeepestExistingLetterPath(path.resolve(rawPath));
  if (!probe) return platform === 'darwin';
  const cached = fsCaseCache.get(probe.existing);
  if (cached !== undefined) return cached;
  let insensitive = false;
  try {
    const origStat = fs.statSync(probe.existing, { bigint: true });
    const altStat = fs.statSync(probe.flipped, { bigint: true });
    insensitive = origStat.ino === altStat.ino && origStat.dev === altStat.dev;
  } catch {
    insensitive = false;
  }
  fsCaseCache.set(probe.existing, insensitive);
  return insensitive;
};

export const normalizeBindDirKey = (rawPath: string, platform: NodeJS.Platform = process.platform): string => {
  const trimmed = rawPath.replace(/[\\/]+$/, '') || rawPath;
  const resolved = platform === process.platform ? path.resolve(trimmed) : trimmed;
  return isCaseInsensitiveBindPath(resolved, platform) ? resolved.toLowerCase() : resolved;
};

const matchBinding = (bindings: Record<string, string>, cwd: string): string | undefined => {
  const current = normalizeBindDirKey(cwd);
  let bestLen = -1;
  let bestProfile: string | undefined;
  for (const [dir, profile] of Object.entries(bindings)) {
    const candidate = normalizeBindDirKey(dir);
    const rel = path.relative(candidate, current);
    const inside =
      rel === '' ||
      (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !rel.startsWith('../') && !path.isAbsolute(rel));
    if (inside && candidate.length > bestLen) {
      bestLen = candidate.length;
      bestProfile = profile;
    }
  }
  return bestProfile;
};

export interface ResolveProfileLocationInput {
  flags: ConfigFlags;
  baseDir: string;
  globalConfig: GlobalConfig;
  globalExists: boolean;
  cwd: string;
}

const selectProfile = (input: ResolveProfileLocationInput): { name: string; source: ProfileSource } => {
  if (input.flags.profile !== undefined) {
    const trimmed = input.flags.profile.trim();
    if (trimmed === '' || !PROFILE_NAME_RE.test(trimmed)) {
      throw new ConfigError('Flag --profile must match /^[a-z0-9][a-z0-9_-]{0,31}$/i.');
    }
    return { name: trimmed, source: 'flag' };
  }
  const envProfile = process.env.NOTION_VAULT_PROFILE;
  if (envProfile !== undefined) {
    const trimmed = envProfile.trim();
    if (trimmed === '' || !PROFILE_NAME_RE.test(trimmed)) {
      throw new ConfigError('Environment variable NOTION_VAULT_PROFILE is invalid.');
    }
    return { name: trimmed, source: 'env' };
  }
  const bound = matchBinding(input.globalConfig.bindings, input.cwd);
  if (bound !== undefined) return { name: bound, source: 'binding' };
  if (input.globalExists && input.globalConfig.profile !== '') {
    return { name: input.globalConfig.profile, source: 'config' };
  }
  return { name: 'default', source: 'default' };
};

export const resolveProfileLocation = (
  input: ResolveProfileLocationInput,
): { profileName: string; profileSource: ProfileSource; profileDir: string; explicitFile?: string } => {
  if (input.flags.config !== undefined) {
    const explicit = path.resolve(expandHomePath(input.flags.config));
    if (!fs.existsSync(explicit)) {
      throw new ConfigError(getMessages(parseLanguage(process.env.NOTION_VAULT_LANGUAGE)).configMissingFile(explicit));
    }
    if (looksLikeCredentialsFile(explicit)) {
      throw new ConfigError(`Refusing to load credentials file as profile config: ${explicit}`);
    }
    const profileDir = path.dirname(explicit);
    return { profileName: path.basename(profileDir), profileSource: 'flag', profileDir, explicitFile: explicit };
  }
  const selected = selectProfile(input);
  const canonicalName = findCanonicalProfileDirName(input.baseDir, selected.name) ?? selected.name;
  const profileDir = path.join(input.baseDir, 'profiles', canonicalName);
  const profileFile = path.join(profileDir, 'profile.json');
  if ((selected.source === 'flag' || selected.source === 'env') && !fs.existsSync(profileFile)) {
    throw new ConfigError(getMessages(parseLanguage(process.env.NOTION_VAULT_LANGUAGE)).configMissingFile(profileFile));
  }
  return { profileName: canonicalName, profileSource: selected.source, profileDir };
};
