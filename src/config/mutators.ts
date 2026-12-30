import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Language } from '../i18n/index.js';
import { isDpapiEncrypted, protectSecret } from './dpapi.js';
import { ensurePrivateDir, isLockHeld, withFileLock, writeFileAtomic } from './lock.js';
import type { ResolvedConfig } from './loader.js';
import {
  buildPaths,
  ConfigError,
  findCanonicalProfileDirName,
  looksLikeCredentialsFile,
  normalizeBindDirKey,
  parseJsonSafe,
  type ProfilePaths,
  ProfileSyncBusyError,
  readGlobalConfig,
  stateDir,
} from './paths.js';
import {
  type CredentialsFile,
  CredentialsFileSchema,
  PROFILE_NAME_RE,
  type ProfileConfig,
  ProfileConfigSchema,
  type ServerCredentials,
} from './schema.js';

export interface RenameProfileResult {
  oldProfile: string;
  profile: string;
  description: string;
  active: boolean;
  updatedBindings: string[];
}

const normBindingKey = (value: string): string => normalizeBindDirKey(value);

const ensureExistingProfileConfig = (profileDir: string, canonicalName: string): string => {
  const profileFile = path.join(profileDir, 'profile.json');
  if (fs.existsSync(profileDir) && !fs.existsSync(profileFile)) {
    const defaultDesc = canonicalName === 'default' ? 'Default Notion Vault profile' : canonicalName;
    writeFileAtomic(
      profileFile,
      `${JSON.stringify(ProfileConfigSchema.parse({ description: defaultDesc }), null, 2)}\n`,
      0o600,
    );
  }
  return profileFile;
};

const assertValidProfileName = (profileName: string): void => {
  if (!PROFILE_NAME_RE.test(profileName)) {
    throw new ConfigError(`Invalid profile name "${profileName}".`, 'invalid_profile_name');
  }
};

export function initProfileFiles(profileName = 'default', options?: { description?: string }): ProfilePaths {
  assertValidProfileName(profileName);
  const baseDir = stateDir();
  const existingCanonical = findCanonicalProfileDirName(baseDir, profileName);
  if (existingCanonical !== null && existingCanonical !== profileName) {
    throw new ConfigError(
      `Profile "${profileName}" collides with existing profile "${existingCanonical}".`,
      'profile_exists',
    );
  }
  const profileDir = path.join(baseDir, 'profiles', profileName);
  const paths = buildPaths(baseDir, profileDir);
  ensurePrivateDir(baseDir);
  ensurePrivateDir(path.join(baseDir, 'profiles'));
  ensurePrivateDir(profileDir);
  ensurePrivateDir(paths.privateAssetsDir);
  fs.mkdirSync(paths.publicAssetsDir, { recursive: true });
  withFileLock(`${paths.globalConfigFile}.lock`, { timeoutMs: 5000, pollMs: 20 }, () => {
    if (fs.existsSync(paths.globalConfigFile)) return;
    writeFileAtomic(
      paths.globalConfigFile,
      `${JSON.stringify({ profile: profileName, bindings: {} }, null, 2)}\n`,
      0o600,
    );
  });
  withFileLock(`${paths.profileFile}.lock`, { timeoutMs: 5000, pollMs: 20 }, () => {
    if (fs.existsSync(paths.profileFile)) return;
    const customDesc = options?.description?.trim().slice(0, 200);
    const defaultDesc = profileName === 'default' ? 'Default Notion Vault profile' : profileName;
    const initial: ProfileConfig = ProfileConfigSchema.parse({
      description: customDesc || defaultDesc,
    });
    writeFileAtomic(paths.profileFile, `${JSON.stringify(initial, null, 2)}\n`, 0o600);
  });
  withFileLock(`${paths.credentialsFile}.lock`, { timeoutMs: 5000, pollMs: 20 }, () => {
    if (!fs.existsSync(paths.credentialsFile)) writeFileAtomic(paths.credentialsFile, '{}\n', 0o600);
  });
  return paths;
}

export function setActiveProfile(profileName: string): void {
  const trimmed = profileName.trim();
  assertValidProfileName(trimmed);
  const baseDir = stateDir();
  const canonical = findCanonicalProfileDirName(baseDir, trimmed) ?? trimmed;
  const targetProfileFile = path.join(baseDir, 'profiles', canonical, 'profile.json');
  if (!fs.existsSync(targetProfileFile)) {
    throw new ConfigError(`Profile "${trimmed}" not found at ${targetProfileFile}`, 'profile_not_found');
  }
  const globalFile = path.join(baseDir, 'config.json');
  withFileLock(`${globalFile}.lock`, { timeoutMs: 5000, pollMs: 20 }, () => {
    const { config } = readGlobalConfig(globalFile);
    config.profile = canonical;
    writeFileAtomic(globalFile, `${JSON.stringify(config, null, 2)}\n`, 0o600);
  });
}

const readProfileDescription = (profileFile: string): string => {
  if (!fs.existsSync(profileFile)) return '';
  try {
    if (looksLikeCredentialsFile(profileFile)) throw new ConfigError('credentials file');
    const parsed = ProfileConfigSchema.safeParse(parseJsonSafe(profileFile, false));
    return parsed.success ? parsed.data.description : '';
  } catch {
    return '(invalid profile.json)';
  }
};

const countBoundDirsForProfile = (bindings: Record<string, string>, profileName: string): number => {
  const lower = profileName.toLowerCase();
  let count = 0;
  for (const bound of Object.values(bindings)) {
    if (bound.toLowerCase() === lower) count += 1;
  }
  return count;
};

export function listProfiles(): { name: string; description: string; active: boolean; boundDirs: number }[] {
  const baseDir = stateDir();
  const { config } = readGlobalConfig(path.join(baseDir, 'config.json'));
  const profilesDir = path.join(baseDir, 'profiles');
  if (!fs.existsSync(profilesDir)) return [];
  const activeLower = config.profile.toLowerCase();
  return fs
    .readdirSync(profilesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && PROFILE_NAME_RE.test(entry.name))
    .map((entry) => ({
      name: entry.name,
      description: readProfileDescription(path.join(profilesDir, entry.name, 'profile.json')),
      active: entry.name.toLowerCase() === activeLower,
      boundDirs: countBoundDirsForProfile(config.bindings, entry.name),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function updateProfileDescription(
  profileName: string,
  description: string,
): { profile: string; description: string } {
  const rawName = profileName.trim();
  assertValidProfileName(rawName);
  const baseDir = stateDir();
  const canonical = findCanonicalProfileDirName(baseDir, rawName);
  const profileFile = canonical
    ? ensureExistingProfileConfig(path.join(baseDir, 'profiles', canonical), canonical)
    : '';
  if (!canonical || !fs.existsSync(profileFile)) {
    throw new ConfigError(`Profile "${rawName}" not found.`, 'profile_not_found');
  }
  if (looksLikeCredentialsFile(profileFile)) {
    throw new ConfigError(`Refusing to read credentials file as profile config: ${profileFile}`);
  }
  const nextDesc = description.trim().slice(0, 200);
  ensurePrivateDir(path.dirname(profileFile));
  withFileLock(`${profileFile}.lock`, { timeoutMs: 5000, pollMs: 20 }, () => {
    const parsed = ProfileConfigSchema.parse(parseJsonSafe(profileFile, false));
    parsed.description = nextDesc;
    writeFileAtomic(profileFile, `${JSON.stringify(parsed, null, 2)}\n`, 0o600);
  });
  return { profile: canonical, description: nextDesc };
}

const hasActiveProfileSyncLock = (profileDir: string): boolean => {
  if (!fs.existsSync(profileDir)) return false;
  for (const name of fs.readdirSync(profileDir)) {
    const isSyncLock = name === 'sync.lock' || (name.startsWith('sync-page-') && name.endsWith('.lock'));
    if (isSyncLock && isLockHeld(path.join(profileDir, name))) return true;
  }
  return false;
};

const assertNoTargetProfileCollision = (profilesDir: string, canonicalOld: string, newName: string): void => {
  if (!fs.existsSync(profilesDir)) return;
  const targetLower = newName.toLowerCase();
  const hit = fs
    .readdirSync(profilesDir, { withFileTypes: true })
    .find((ent) => ent.isDirectory() && ent.name !== canonicalOld && ent.name.toLowerCase() === targetLower);
  if (hit) {
    throw new ConfigError(`Profile "${newName}" already exists.`, 'profile_exists');
  }
};

const wrapRenameFsError = (error: unknown, profileName: string): Error => {
  if (error instanceof Error && 'code' in error) {
    const code = String(error.code);
    if (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') {
      return new ConfigError(
        `Cannot rename profile "${profileName}" while its database is open in another process ` +
          '(rename it from the running Web UI or stop "nvault ui" first).',
        'profile_in_use',
      );
    }
  }
  return error instanceof Error ? error : new Error(String(error));
};

const renameProfileDirSync = (profilesDir: string, oldName: string, newName: string): void => {
  const oldDir = path.join(profilesDir, oldName);
  const newDir = path.join(profilesDir, newName);
  if (oldName.toLowerCase() !== newName.toLowerCase()) {
    try {
      fs.renameSync(oldDir, newDir);
    } catch (error) {
      throw wrapRenameFsError(error, oldName);
    }
    return;
  }
  const tempDir = path.join(profilesDir, `.nvault-rename-${randomUUID()}`);
  try {
    fs.renameSync(oldDir, tempDir);
  } catch (error) {
    throw wrapRenameFsError(error, oldName);
  }
  try {
    fs.renameSync(tempDir, newDir);
  } catch (error) {
    try {
      fs.renameSync(tempDir, oldDir);
    } catch {
      void 0;
    }
    throw wrapRenameFsError(error, oldName);
  }
};

const computeRenamedDescription = (
  oldConfig: ProfileConfig,
  canonicalOld: string,
  newName: string,
  override?: string,
): string => {
  if (override !== undefined) return override.trim().slice(0, 200);
  if (oldConfig.description === 'Default Notion Vault profile' || oldConfig.description === canonicalOld) {
    return newName;
  }
  return oldConfig.description;
};

const persistRenamedProfileState = (params: {
  profilesDir: string;
  globalFile: string;
  canonicalOld: string;
  newName: string;
  oldProfileConfig: ProfileConfig;
  nextDescription: string;
}): RenameProfileResult => {
  const { profilesDir, globalFile, canonicalOld, newName, oldProfileConfig, nextDescription } = params;
  const newDir = path.join(profilesDir, newName);
  ensurePrivateDir(newDir);
  if (nextDescription !== oldProfileConfig.description) {
    const updated: ProfileConfig = { ...oldProfileConfig, description: nextDescription };
    writeFileAtomic(path.join(newDir, 'profile.json'), `${JSON.stringify(updated, null, 2)}\n`, 0o600);
  }
  const { config: globalConfig, exists: globalExists } = readGlobalConfig(globalFile);
  const oldLower = canonicalOld.toLowerCase();
  const wasActive = globalExists ? globalConfig.profile.toLowerCase() === oldLower : oldLower === 'default';
  if (wasActive) globalConfig.profile = newName;
  const updatedBindings: string[] = [];
  for (const [dirKey, boundProfile] of Object.entries(globalConfig.bindings)) {
    if (boundProfile.toLowerCase() === oldLower) {
      globalConfig.bindings[dirKey] = newName;
      updatedBindings.push(dirKey);
    }
  }
  writeFileAtomic(globalFile, `${JSON.stringify(globalConfig, null, 2)}\n`, 0o600);
  return {
    oldProfile: canonicalOld,
    profile: newName,
    description: nextDescription,
    active: globalConfig.profile.toLowerCase() === newName.toLowerCase(),
    updatedBindings,
  };
};

export function renameProfile(
  oldName: string,
  newName: string,
  options?: { description?: string },
): RenameProfileResult {
  const rawOld = oldName.trim();
  const rawNew = newName.trim();
  assertValidProfileName(rawOld);
  assertValidProfileName(rawNew);
  const baseDir = stateDir();
  const profilesDir = path.join(baseDir, 'profiles');
  const globalFile = path.join(baseDir, 'config.json');
  ensurePrivateDir(baseDir);
  return withFileLock(`${globalFile}.lock`, { timeoutMs: 5000, pollMs: 20 }, () => {
    const canonicalOld = findCanonicalProfileDirName(baseDir, rawOld);
    const oldDir = canonicalOld ? path.join(profilesDir, canonicalOld) : '';
    const oldProfileFile = canonicalOld ? ensureExistingProfileConfig(oldDir, canonicalOld) : '';
    if (!canonicalOld || !fs.existsSync(oldProfileFile)) {
      throw new ConfigError(`Profile "${rawOld}" not found.`, 'profile_not_found');
    }
    if (looksLikeCredentialsFile(oldProfileFile)) {
      throw new ConfigError(`Refusing to read credentials file as profile config: ${oldProfileFile}`);
    }
    if (hasActiveProfileSyncLock(oldDir)) throw new ProfileSyncBusyError(canonicalOld);
    assertNoTargetProfileCollision(profilesDir, canonicalOld, rawNew);
    const oldProfileConfig = ProfileConfigSchema.parse(parseJsonSafe(oldProfileFile, false));
    const nextDescription = computeRenamedDescription(oldProfileConfig, canonicalOld, rawNew, options?.description);
    if (canonicalOld === rawNew) {
      if (nextDescription !== oldProfileConfig.description) {
        const updated: ProfileConfig = { ...oldProfileConfig, description: nextDescription };
        writeFileAtomic(oldProfileFile, `${JSON.stringify(updated, null, 2)}\n`, 0o600);
      }
      const { config: globalConfig, exists: globalExists } = readGlobalConfig(globalFile);
      const active = globalExists
        ? globalConfig.profile.toLowerCase() === canonicalOld.toLowerCase()
        : canonicalOld.toLowerCase() === 'default';
      return { oldProfile: canonicalOld, profile: rawNew, description: nextDescription, active, updatedBindings: [] };
    }
    renameProfileDirSync(profilesDir, canonicalOld, rawNew);
    try {
      return persistRenamedProfileState({
        profilesDir,
        globalFile,
        canonicalOld,
        newName: rawNew,
        oldProfileConfig,
        nextDescription,
      });
    } catch (error) {
      try {
        renameProfileDirSync(profilesDir, rawNew, canonicalOld);
      } catch {
        void 0;
      }
      throw error;
    }
  });
}

const buildNextServerCredentials = (
  kind: 'session' | 'official-api',
  creds: ServerCredentials,
  prevEntry: ServerCredentials | undefined,
): ServerCredentials => {
  const nextEntry: ServerCredentials = {};
  if (kind === 'official-api') {
    const prevUsable =
      prevEntry?.apiToken !== undefined && !(process.platform !== 'win32' && isDpapiEncrypted(prevEntry.apiToken))
        ? prevEntry.apiToken
        : undefined;
    const apiToken = creds.apiToken ?? prevUsable;
    if (apiToken !== undefined) nextEntry.apiToken = protectSecret(apiToken);
    return nextEntry;
  }
  if (creds.tokenV2 !== undefined) nextEntry.tokenV2 = protectSecret(creds.tokenV2);
  if (creds.cookie !== undefined) nextEntry.cookie = protectSecret(creds.cookie);
  return nextEntry;
};

export interface SaveServerAuthInput {
  serverName: string;
  kind: 'session' | 'official-api';
  creds: ServerCredentials;
  origin?: string;
}

const readProfileForWrite = (profileFile: string): ProfileConfig =>
  fs.existsSync(profileFile)
    ? ProfileConfigSchema.parse(parseJsonSafe(profileFile, false))
    : ProfileConfigSchema.parse({});

const readCredsForWrite = (credsFile: string): CredentialsFile =>
  fs.existsSync(credsFile) ? CredentialsFileSchema.parse(parseJsonSafe(credsFile, true)) : {};

const withPairLocks = (firstLock: string, secondLock: string, timeoutMs: number, work: () => void): void => {
  const opts = { timeoutMs, pollMs: 20 };
  if (path.resolve(firstLock) === path.resolve(secondLock)) {
    withFileLock(firstLock, opts, work);
    return;
  }
  withFileLock(firstLock, opts, () => withFileLock(secondLock, opts, work));
};

export function saveServerAuth(config: ResolvedConfig, input: SaveServerAuthInput): void {
  ensurePrivateDir(path.dirname(config.paths.profileFile));
  withPairLocks(
    `${config.paths.profileFile}.lock`,
    `${config.paths.credentialsFile}.lock`,
    config.limits.lockTimeoutMs.value,
    () => {
      const profile = readProfileForWrite(config.paths.profileFile);
      const existingServer = Object.hasOwn(profile.servers, input.serverName)
        ? profile.servers[input.serverName]
        : undefined;
      profile.servers[input.serverName] = {
        kind: input.kind,
        origin: input.origin ?? existingServer?.origin ?? 'https://www.notion.so',
        rateLimitMs: existingServer?.rateLimitMs ?? 350,
      };
      if (!profile.defaultServer) profile.defaultServer = input.serverName;
      const nextProfile = ProfileConfigSchema.parse(profile);
      const existingCreds = readCredsForWrite(config.paths.credentialsFile);
      const prevEntry = Object.hasOwn(existingCreds, input.serverName) ? existingCreds[input.serverName] : undefined;
      existingCreds[input.serverName] = buildNextServerCredentials(input.kind, input.creds, prevEntry);
      const nextCreds = CredentialsFileSchema.parse(existingCreds);
      writeFileAtomic(config.paths.credentialsFile, `${JSON.stringify(nextCreds, null, 2)}\n`, 0o600);
      writeFileAtomic(config.paths.profileFile, `${JSON.stringify(nextProfile, null, 2)}\n`, 0o600);
    },
  );
}

export function updateProfileLanguage(config: ResolvedConfig, language: Language): void {
  ensurePrivateDir(path.dirname(config.paths.profileFile));
  withFileLock(`${config.paths.profileFile}.lock`, { timeoutMs: config.limits.lockTimeoutMs.value, pollMs: 20 }, () => {
    const profile: ProfileConfig = fs.existsSync(config.paths.profileFile)
      ? ProfileConfigSchema.parse(parseJsonSafe(config.paths.profileFile, false))
      : ProfileConfigSchema.parse({});
    profile.language = language;
    writeFileAtomic(config.paths.profileFile, `${JSON.stringify(profile, null, 2)}\n`, 0o600);
  });
}

const deleteMatchingBindings = (bindings: Record<string, string>, targetNorm: string): boolean => {
  let removed = false;
  for (const key of Object.keys(bindings)) {
    if (normBindingKey(key) !== targetNorm) continue;
    delete bindings[key];
    removed = true;
  }
  return removed;
};

export function bindDirectoryToProfile(dir: string, profileName: string): string {
  const trimmed = profileName.trim();
  assertValidProfileName(trimmed);
  const baseDir = stateDir();
  const canonical = findCanonicalProfileDirName(baseDir, trimmed) ?? trimmed;
  const targetProfileFile = path.join(baseDir, 'profiles', canonical, 'profile.json');
  if (!fs.existsSync(targetProfileFile)) {
    throw new ConfigError(`Profile "${trimmed}" not found at ${targetProfileFile}`, 'profile_not_found');
  }
  const resolved = path.resolve(dir);
  const globalFile = path.join(baseDir, 'config.json');
  withFileLock(`${globalFile}.lock`, { timeoutMs: 5000, pollMs: 20 }, () => {
    const { config } = readGlobalConfig(globalFile);
    deleteMatchingBindings(config.bindings, normBindingKey(resolved));
    config.bindings[resolved] = canonical;
    writeFileAtomic(globalFile, `${JSON.stringify(config, null, 2)}\n`, 0o600);
  });
  return resolved;
}

export function unbindDirectory(dir: string): { resolved: string; removed: boolean } {
  const baseDir = stateDir();
  const resolved = path.resolve(dir);
  const globalFile = path.join(baseDir, 'config.json');
  let removed = false;
  withFileLock(`${globalFile}.lock`, { timeoutMs: 5000, pollMs: 20 }, () => {
    const { config } = readGlobalConfig(globalFile);
    removed = deleteMatchingBindings(config.bindings, normBindingKey(resolved));
    if (removed) writeFileAtomic(globalFile, `${JSON.stringify(config, null, 2)}\n`, 0o600);
  });
  return { resolved, removed };
}
