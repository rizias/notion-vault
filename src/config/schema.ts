import { z } from 'zod';

export const LanguageSchema = z.enum(['en', 'ru']);

export const PROFILE_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/i;
export const ProfileNameSchema = z.string().regex(PROFILE_NAME_RE, 'Invalid profile name');

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
export const isLocalhostHost = (host: string): boolean => LOOPBACK_HOSTS.has(host.trim().toLowerCase());
export const formatHostForUrl = (host: string): string =>
  host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;

export const GlobalConfigSchema = z.strictObject({
  profile: ProfileNameSchema.default('default'),
  bindings: z.record(z.string(), ProfileNameSchema).default({}),
});

export const ServerConfigSchema = z.strictObject({
  kind: z.enum(['session', 'official-api']),
  origin: z.url({ protocol: /^https?$/ }).default('https://www.notion.so'),
  rateLimitMs: z.number().int().min(0).max(60_000).default(350),
});

export const UiConfigSchema = z.strictObject({
  host: z
    .string()
    .min(1)
    .refine(isLocalhostHost, { message: 'UI host must be localhost (127.0.0.1, localhost, or ::1)' })
    .default('127.0.0.1'),
  port: z.number().int().min(0).max(65_535).default(4321),
});

export const DEFAULT_DOWNLOAD_TIMEOUT_MS = 600_000;
export const DEFAULT_ASSET_MAX_BYTES = 2_147_483_648;

export const LimitsConfigSchema = z.strictObject({
  requestTimeoutMs: z.number().int().positive().max(300_000).default(30_000),
  downloadTimeoutMs: z.number().int().positive().max(3_600_000).default(DEFAULT_DOWNLOAD_TIMEOUT_MS),
  lockTimeoutMs: z.number().int().positive().max(60_000).default(5000),
  assetMaxBytes: z.number().int().positive().default(DEFAULT_ASSET_MAX_BYTES),
  searchLimitDefault: z.number().int().positive().max(200).default(20),
});

export const ProfileConfigSchema = z.strictObject({
  description: z.string().default(''),
  language: LanguageSchema.default('en'),
  ui: UiConfigSchema.prefault({}),
  limits: LimitsConfigSchema.prefault({}),
  defaultServer: z.string().min(1).optional(),
  servers: z.record(z.string(), ServerConfigSchema).default({}),
});

export const ServerCredentialsSchema = z.strictObject({
  tokenV2: z.string().optional(),
  cookie: z.string().optional(),
  apiToken: z.string().optional(),
});

export const CredentialsFileSchema = z.record(z.string(), ServerCredentialsSchema);

export type GlobalConfig = z.infer<typeof GlobalConfigSchema>;
export type ProfileConfig = z.infer<typeof ProfileConfigSchema>;
export type ServerCredentials = z.infer<typeof ServerCredentialsSchema>;
export type CredentialsFile = z.infer<typeof CredentialsFileSchema>;
