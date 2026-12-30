import type { ResolvedSecretStatus, ResolvedServer, TrackedValue } from './loader.js';
import { ConfigError, normalizeEnvServerName } from './paths.js';
import type { CredentialsFile, ProfileConfig, ServerCredentials } from './schema.js';

export const parsePositiveInt = (raw: string, label: string, max?: number): number => {
  if (!/^\d+$/.test(raw.trim())) throw new ConfigError(`${label} must be a positive decimal integer.`);
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value < 0 || (max !== undefined && value > max)) {
    throw new ConfigError(`${label} is out of range.`);
  }
  return value;
};

export const resolveString = (
  flagVal: string | undefined,
  envKey: string,
  fileVal: string | undefined,
  fallback: string,
): TrackedValue<string> => {
  if (flagVal !== undefined) return { value: flagVal, source: 'flag' };
  const envVal = process.env[envKey];
  if (envVal !== undefined) return { value: envVal, source: 'env' };
  return fileVal !== undefined ? { value: fileVal, source: 'file' } : { value: fallback, source: 'default' };
};

export const resolveInt = (
  flagVal: string | undefined,
  envKey: string,
  fileVal: number | undefined,
  fallback: number,
  max?: number,
): TrackedValue<number> => {
  if (flagVal !== undefined) return { value: parsePositiveInt(flagVal, envKey, max), source: 'flag' };
  const envVal = process.env[envKey];
  if (envVal !== undefined) return { value: parsePositiveInt(envVal, envKey, max), source: 'env' };
  return fileVal !== undefined ? { value: fileVal, source: 'file' } : { value: fallback, source: 'default' };
};

const checkEnvPrefixCollisions = (serverNames: readonly string[]): void => {
  const seen = new Map<string, string>();
  for (const name of serverNames) {
    const normalized = normalizeEnvServerName(name);
    const other = seen.get(normalized);
    if (other !== undefined && other !== name) {
      throw new ConfigError(
        `Servers "${other}" and "${name}" collide on env prefix NOTION_VAULT_SERVER_${normalized}_.`,
      );
    }
    seen.set(normalized, name);
  }
};

const resolveSecretStatus = (envValue: string | undefined, fileValue: string | undefined): ResolvedSecretStatus => {
  if (envValue !== undefined) return { set: true, source: 'env' };
  if (fileValue !== undefined) return { set: true, source: 'file' };
  return { set: false, source: 'default' };
};

export const buildResolvedServers = (
  profileConfig: ProfileConfig,
  creds: CredentialsFile,
  loadCredentials: boolean,
): { servers: ResolvedServer[]; rawCredentials: Record<string, ServerCredentials> } => {
  const serverNames = Object.keys(profileConfig.servers);
  checkEnvPrefixCollisions(serverNames);
  const rawCredentials: Record<string, ServerCredentials> = {};
  const servers: ResolvedServer[] = serverNames.map((name) => {
    const def = profileConfig.servers[name];
    const prefix = `NOTION_VAULT_SERVER_${normalizeEnvServerName(name)}_`;
    const fileCred = loadCredentials ? (creds[name] ?? {}) : {};
    const tokenV2Env = loadCredentials ? process.env[`${prefix}TOKEN_V2`] : undefined;
    const cookieEnv = loadCredentials ? process.env[`${prefix}COOKIE`] : undefined;
    const apiTokenEnv = loadCredentials ? process.env[`${prefix}API_TOKEN`] : undefined;
    if (loadCredentials) {
      rawCredentials[name] = {
        tokenV2: tokenV2Env ?? fileCred.tokenV2,
        cookie: cookieEnv ?? fileCred.cookie,
        apiToken: apiTokenEnv ?? fileCred.apiToken,
      };
    }
    return {
      name,
      kind: def?.kind ?? 'session',
      origin: resolveString(undefined, `${prefix}ORIGIN`, def?.origin, 'https://www.notion.so'),
      rateLimitMs: resolveInt(undefined, `${prefix}RATE_LIMIT_MS`, def?.rateLimitMs, 350, 60_000),
      credentials: {
        tokenV2: resolveSecretStatus(tokenV2Env, fileCred.tokenV2),
        cookie: resolveSecretStatus(cookieEnv, fileCred.cookie),
        apiToken: resolveSecretStatus(apiTokenEnv, fileCred.apiToken),
      },
    };
  });
  return { servers, rawCredentials };
};
