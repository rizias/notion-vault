import fs from 'node:fs';
import path from 'node:path';
import { getMessages, type Language, parseLanguage } from '../i18n/index.js';
import { isDpapiEncrypted, unprotectSecret } from './dpapi.js';
import {
  bindDirectoryToProfile,
  initProfileFiles,
  listProfiles,
  renameProfile,
  type RenameProfileResult,
  saveServerAuth,
  setActiveProfile,
  unbindDirectory,
  updateProfileDescription,
  updateProfileLanguage,
} from './mutators.js';
import {
  buildPaths,
  ConfigError,
  type ConfigFlags,
  looksLikeCredentialsFile,
  parseJsonSafe,
  type ProfilePaths,
  type ProfileSource,
  ProfileSyncBusyError,
  readGlobalConfig,
  resolveProfileLocation,
  stateDir,
  type ValueSource,
} from './paths.js';
import {
  type CredentialsFile,
  CredentialsFileSchema,
  DEFAULT_ASSET_MAX_BYTES,
  DEFAULT_DOWNLOAD_TIMEOUT_MS,
  isLocalhostHost,
  LanguageSchema,
  type ProfileConfig,
  ProfileConfigSchema,
  type ServerCredentials,
} from './schema.js';
import { buildResolvedServers, resolveInt, resolveString } from './servers.js';

export {
  bindDirectoryToProfile,
  ConfigError,
  initProfileFiles,
  listProfiles,
  ProfileSyncBusyError,
  renameProfile,
  saveServerAuth,
  setActiveProfile,
  unbindDirectory,
  updateProfileDescription,
  updateProfileLanguage,
};
export type { ConfigFlags, RenameProfileResult };

export interface TrackedValue<T> {
  value: T;
  source: ValueSource;
}

export interface ResolvedSecretStatus {
  set: boolean;
  source: ValueSource;
}

export interface ResolvedServer {
  name: string;
  kind: 'session' | 'official-api';
  origin: TrackedValue<string>;
  rateLimitMs: TrackedValue<number>;
  credentials: {
    tokenV2: ResolvedSecretStatus;
    cookie: ResolvedSecretStatus;
    apiToken: ResolvedSecretStatus;
  };
}

export interface ResolvedConfig {
  paths: ProfilePaths;
  explicitConfigFile?: string;
  globalConfigExists: boolean;
  profileFileExists: boolean;
  credentialsFileExists: boolean;
  profileName: string;
  profileSource: ProfileSource;
  description: string;
  bindings: string[];
  language: TrackedValue<Language>;
  ui: { host: TrackedValue<string>; port: TrackedValue<number> };
  limits: {
    requestTimeoutMs: TrackedValue<number>;
    downloadTimeoutMs: TrackedValue<number>;
    lockTimeoutMs: TrackedValue<number>;
    assetMaxBytes: TrackedValue<number>;
    searchLimitDefault: TrackedValue<number>;
  };
  defaultServer: string | undefined;
  servers: ResolvedServer[];
  rawCredentials: Record<string, ServerCredentials>;
}

const decryptSecretField = (
  value: string | undefined,
  filePath: string,
  ignoreUndecryptableDpapi: boolean,
): string | undefined => {
  if (value === undefined) return undefined;
  if (isDpapiEncrypted(value) && process.platform !== 'win32') {
    if (ignoreUndecryptableDpapi) return undefined;
    throw new ConfigError(
      `Credentials in ${filePath} use Windows DPAPI encryption and cannot be read on ${process.platform}. ` +
        'Re-authenticate with "nvault auth set" or sign in via "nvault ui".',
    );
  }
  try {
    return unprotectSecret(value);
  } catch {
    throw new ConfigError(getMessages(parseLanguage(process.env.NOTION_VAULT_LANGUAGE)).secretFileError(filePath));
  }
};

const readCredentials = (
  filePath: string,
  ignoreUndecryptableDpapi = false,
): { creds: CredentialsFile; exists: boolean } => {
  if (!fs.existsSync(filePath)) return { creds: {}, exists: false };
  const parsed = CredentialsFileSchema.safeParse(parseJsonSafe(filePath, true));
  if (!parsed.success) {
    throw new ConfigError(getMessages(parseLanguage(process.env.NOTION_VAULT_LANGUAGE)).secretFileError(filePath));
  }
  const decrypted: CredentialsFile = {};
  for (const [server, fields] of Object.entries(parsed.data)) {
    const tokenV2 = decryptSecretField(fields.tokenV2, filePath, ignoreUndecryptableDpapi);
    const cookie = decryptSecretField(fields.cookie, filePath, ignoreUndecryptableDpapi);
    const apiToken = decryptSecretField(fields.apiToken, filePath, ignoreUndecryptableDpapi);
    decrypted[server] = {
      ...(tokenV2 !== undefined ? { tokenV2 } : {}),
      ...(cookie !== undefined ? { cookie } : {}),
      ...(apiToken !== undefined ? { apiToken } : {}),
    };
  }
  return { creds: decrypted, exists: true };
};

const buildResolvedLimits = (profileConfig: ProfileConfig, exists: boolean): ResolvedConfig['limits'] => ({
  requestTimeoutMs: resolveInt(
    undefined,
    'NOTION_VAULT_REQUEST_TIMEOUT_MS',
    exists ? profileConfig.limits.requestTimeoutMs : undefined,
    30_000,
  ),
  downloadTimeoutMs: resolveInt(
    undefined,
    'NOTION_VAULT_DOWNLOAD_TIMEOUT_MS',
    exists ? profileConfig.limits.downloadTimeoutMs : undefined,
    DEFAULT_DOWNLOAD_TIMEOUT_MS,
    3_600_000,
  ),
  lockTimeoutMs: resolveInt(
    undefined,
    'NOTION_VAULT_LOCK_TIMEOUT_MS',
    exists ? profileConfig.limits.lockTimeoutMs : undefined,
    5000,
  ),
  assetMaxBytes: resolveInt(
    undefined,
    'NOTION_VAULT_ASSET_MAX_BYTES',
    exists ? profileConfig.limits.assetMaxBytes : undefined,
    DEFAULT_ASSET_MAX_BYTES,
  ),
  searchLimitDefault: resolveInt(
    undefined,
    'NOTION_VAULT_SEARCH_LIMIT_DEFAULT',
    exists ? profileConfig.limits.searchLimitDefault : undefined,
    20,
    200,
  ),
});

const readProfileFile = (profileFile: string): { config: ProfileConfig; exists: boolean } => {
  if (!fs.existsSync(profileFile)) return { config: ProfileConfigSchema.parse({}), exists: false };
  if (looksLikeCredentialsFile(profileFile)) {
    throw new ConfigError(`Refusing to read credentials file as profile config: ${profileFile}`);
  }
  const parsed = ProfileConfigSchema.safeParse(parseJsonSafe(profileFile, false));
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new ConfigError(
      `Invalid profile config ${profileFile} (${issue?.path.join('.') ?? ''}): ${issue?.message ?? 'invalid'}`,
    );
  }
  return { config: parsed.data, exists: true };
};

const resolveLanguageValue = (flags: ConfigFlags, cfg: ProfileConfig, exists: boolean): TrackedValue<Language> => {
  const langVal = resolveString(flags.lang, 'NOTION_VAULT_LANGUAGE', exists ? cfg.language : undefined, 'en');
  const parsed = LanguageSchema.safeParse(langVal.value.trim().toLowerCase());
  if (!parsed.success) throw new ConfigError(`Invalid language "${langVal.value}". Use "en" or "ru".`);
  return { value: parsed.data, source: langVal.source };
};

const buildUiConfig = (flags: ConfigFlags, cfg: ProfileConfig, exists: boolean): ResolvedConfig['ui'] => {
  const host = resolveString(flags.host, 'NOTION_VAULT_UI_HOST', exists ? cfg.ui.host : undefined, '127.0.0.1');
  if (!isLocalhostHost(host.value)) {
    throw new ConfigError(`UI host "${host.value}" must be localhost (127.0.0.1, localhost, or ::1).`);
  }
  return {
    host,
    port: resolveInt(flags.port, 'NOTION_VAULT_UI_PORT', exists ? cfg.ui.port : undefined, 4321, 65_535),
  };
};

export interface LoadConfigOptions {
  loadCredentials?: boolean;
  ignoreUndecryptableDpapi?: boolean;
}

const listBindingsForProfile = (bindings: Record<string, string>, profileName: string): string[] => {
  const lower = profileName.toLowerCase();
  return Object.entries(bindings)
    .filter(([, target]) => target.toLowerCase() === lower)
    .map(([dir]) => dir)
    .sort((a, b) => a.localeCompare(b));
};

export function loadConfig(
  flags: ConfigFlags = {},
  cwd = process.cwd(),
  options: LoadConfigOptions = {},
): ResolvedConfig {
  const baseDir = stateDir();
  const { config: globalConfig, exists: globalExists } = readGlobalConfig(path.join(baseDir, 'config.json'));
  const loc = resolveProfileLocation({ flags, baseDir, globalConfig, globalExists, cwd });
  const paths = buildPaths(baseDir, loc.profileDir);
  if (loc.explicitFile) paths.profileFile = loc.explicitFile;

  const { config: profileConfig, exists: profileExists } = readProfileFile(paths.profileFile);
  const shouldLoadCreds = options.loadCredentials !== false;
  const { creds, exists: credsExists } = shouldLoadCreds
    ? readCredentials(paths.credentialsFile, options.ignoreUndecryptableDpapi === true)
    : { creds: {}, exists: false };
  const { servers, rawCredentials } = buildResolvedServers(profileConfig, creds, shouldLoadCreds);
  const defaultServer = profileConfig.defaultServer ?? (servers.length === 1 ? servers[0]?.name : undefined);

  return {
    paths,
    explicitConfigFile: loc.explicitFile,
    globalConfigExists: globalExists,
    profileFileExists: profileExists,
    credentialsFileExists: credsExists,
    profileName: loc.profileName,
    profileSource: loc.profileSource,
    description: profileConfig.description,
    bindings: listBindingsForProfile(globalConfig.bindings, loc.profileName),
    language: resolveLanguageValue(flags, profileConfig, profileExists),
    ui: buildUiConfig(flags, profileConfig, profileExists),
    limits: buildResolvedLimits(profileConfig, profileExists),
    defaultServer,
    servers,
    rawCredentials,
  };
}
