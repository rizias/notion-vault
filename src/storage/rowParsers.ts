import { z } from 'zod';
import {
  type AssetRecord,
  type AssetStorageZone,
  type DatabaseSchemaColumn,
  type DbDepth,
  mapPageRow,
  mapPageSummaryRow,
  type PageRecord,
  type PageSummaryRecord,
  type RawPageRow,
  type RawPageSummaryRow,
  type SecretLock,
  type SyncStatus,
} from './vaultTypes.js';

export type SqlRow = Record<string, unknown>;

export const readStr = (row: SqlRow, key: string, fallback = ''): string => {
  const val = row[key];
  return typeof val === 'string' ? val : fallback;
};

export const readStrictStr = (row: SqlRow, key: string): string | null => {
  const val = row[key];
  return typeof val === 'string' ? val : null;
};

export const readOptStr = (row: SqlRow, key: string): string | null => {
  const val = row[key];
  return typeof val === 'string' ? val : null;
};

export const readNum = (row: SqlRow, key: string, fallback = 0): number => {
  const val = row[key];
  if (typeof val === 'number') return val;
  return typeof val === 'bigint' ? Number(val) : fallback;
};

export const readOptNum = (row: SqlRow, key: string): number | null => {
  const val = row[key];
  if (typeof val === 'number') return val;
  return typeof val === 'bigint' ? Number(val) : null;
};

export const readBool = (row: SqlRow, key: string): boolean => readNum(row, key) === 1;

export const readEnum = <T extends string>(row: SqlRow, key: string, allowed: readonly T[], fallback: T): T => {
  const val = row[key];
  if (typeof val !== 'string') return fallback;
  return allowed.find((item) => item === val) ?? fallback;
};

export const readOptEnum = <T extends string>(row: SqlRow, key: string, allowed: readonly T[]): T | null => {
  const val = row[key];
  if (typeof val !== 'string') return null;
  return allowed.find((item) => item === val) ?? null;
};

const StringArraySchema = z.array(z.string());
const StringMapSchema = z.record(z.string(), z.string());
const SchemaOptionSchema = z.object({
  id: z.string().optional(),
  name: z.string(),
  color: z.string().optional(),
});
const SchemaStatusGroupSchema = z.object({
  id: z.string(),
  name: z.string(),
  color: z.string().optional(),
  optionIds: z.array(z.string()).catch([]),
});
const DatabaseSchemaColumnSchema = z.object({
  name: z.string(),
  type: z.string(),
  options: z.array(SchemaOptionSchema).optional(),
  groups: z.array(SchemaStatusGroupSchema).optional(),
});
const DatabaseSchemaMapSchema = z.record(z.string(), DatabaseSchemaColumnSchema);

const tryParseJson = (raw: string): unknown => {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
};

export const parseJsonStringArray = (raw: string): string[] => {
  const parsed = StringArraySchema.safeParse(tryParseJson(raw));
  return parsed.success ? parsed.data : [];
};

export const parseJsonStringMap = (raw: string): Record<string, string> => {
  const parsed = StringMapSchema.safeParse(tryParseJson(raw));
  return parsed.success ? parsed.data : {};
};

export const parseJsonDatabaseSchema = (raw: string): Record<string, DatabaseSchemaColumn> => {
  const parsed = DatabaseSchemaMapSchema.safeParse(tryParseJson(raw));
  return parsed.success ? parsed.data : {};
};

export const findTitleColumnKey = (schema: Record<string, DatabaseSchemaColumn>): string => {
  for (const [key, col] of Object.entries(schema)) {
    if (col.type === 'title') return key;
  }
  return 'title';
};

export const parseSecretColumnsStrict = (raw: string): string[] | null => {
  const parsed = StringArraySchema.safeParse(tryParseJson(raw));
  return parsed.success ? parsed.data : null;
};

export const parseDatabaseSchemaStrict = (raw: string): Record<string, DatabaseSchemaColumn> | null => {
  const parsed = DatabaseSchemaMapSchema.safeParse(tryParseJson(raw));
  return parsed.success ? parsed.data : null;
};

const ASSET_STATUSES = ['pending', 'saved', 'error'] as const;
const SECRET_OVERRIDES = ['hide', 'show'] as const;
const STORAGE_ZONES: readonly AssetStorageZone[] = ['public', 'private'];
const SECRET_LOCKS: readonly SecretLock[] = ['none', 'page', 'branch'];
const SYNC_STATUSES: readonly SyncStatus[] = ['synced', 'edited', 'diverged', 'error', 'deleted', 'inaccessible'];
const DB_DEPTHS: readonly DbDepth[] = ['all', 'smart', 'table_only', 'recent_days'];

export const parseDbDepth = (row: SqlRow, key: string): DbDepth => readEnum(row, key, DB_DEPTHS, 'all');
export const parseSyncStatus = (row: SqlRow, key: string): SyncStatus => readEnum(row, key, SYNC_STATUSES, 'synced');

export const parseAssetRow = (row: SqlRow): AssetRecord => ({
  id: readStr(row, 'id'),
  pageId: readStr(row, 'page_id'),
  blockId: readOptStr(row, 'block_id'),
  ownerBlockId: readOptStr(row, 'owner_block_id'),
  sourceUrl: readStr(row, 'source_url'),
  originalName: readStr(row, 'original_name'),
  mime: readOptStr(row, 'mime'),
  ext: readOptStr(row, 'ext'),
  sha256: readOptStr(row, 'sha256'),
  sizeBytes: readOptNum(row, 'size_bytes'),
  isSecret: readBool(row, 'is_secret'),
  secretOverride: readOptEnum(row, 'secret_override', SECRET_OVERRIDES),
  autoSecretReason: readOptStr(row, 'auto_secret_reason'),
  status: readEnum(row, 'status', ASSET_STATUSES, 'pending'),
  storageZone: readOptEnum(row, 'storage_zone', STORAGE_ZONES),
  fileName: readOptStr(row, 'file_name'),
  thumbName: readOptStr(row, 'thumb_name'),
  lastError: readOptStr(row, 'last_error'),
  updatedAt: readStr(row, 'updated_at'),
  revision: readNum(row, 'revision', 1),
});

const toRawPageSummary = (row: SqlRow): RawPageSummaryRow => ({
  doc_id: readOptNum(row, 'doc_id') ?? undefined,
  id: readStr(row, 'id'),
  scope_id: readOptStr(row, 'scope_id'),
  parent_id: readOptStr(row, 'parent_id'),
  title: readStr(row, 'title'),
  is_database_row: readNum(row, 'is_database_row'),
  database_id: readOptStr(row, 'database_id'),
  is_favorite: readNum(row, 'is_favorite'),
  secret_lock: readEnum(row, 'secret_lock', SECRET_LOCKS, 'none'),
  is_notion_locked: readNum(row, 'is_notion_locked'),
  agent_hint: readStr(row, 'agent_hint'),
  remote_version: readNum(row, 'remote_version'),
  remote_created_at: readOptStr(row, 'remote_created_at'),
  remote_edited_at: readOptStr(row, 'remote_edited_at'),
  created_by: readOptStr(row, 'created_by'),
  last_edited_by: readOptStr(row, 'last_edited_by'),
  synced_at: readOptStr(row, 'synced_at'),
  sync_status: readEnum(row, 'sync_status', SYNC_STATUSES, 'synced'),
  last_error: readOptStr(row, 'last_error'),
  icon: readOptStr(row, 'icon'),
  cover: readOptStr(row, 'cover'),
  origin: readStr(row, 'origin'),
  position: readNum(row, 'position'),
  viewed_at: readOptStr(row, 'viewed_at'),
});

export const parsePageSummaryRow = (row: SqlRow): PageSummaryRecord => mapPageSummaryRow(toRawPageSummary(row));

export const parsePageRow = (row: SqlRow): PageRecord => {
  const raw: RawPageRow = {
    ...toRawPageSummary(row),
    base_markdown: readStr(row, 'base_markdown'),
    local_markdown: readStr(row, 'local_markdown'),
    remote_markdown: readStr(row, 'remote_markdown'),
  };
  return mapPageRow(raw);
};
