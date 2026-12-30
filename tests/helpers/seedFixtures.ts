import { onTestFinished, vi } from 'vitest';
import { initProfileFiles, loadConfig, type ResolvedConfig } from '../../src/config/loader.js';
import { VaultStore } from '../../src/storage/vaultStore.js';
import type { AssetRecord, DatabaseRecord, PageRecord } from '../../src/storage/vaultTypes.js';
import { cleanupTempDir, makeTempDir } from './temp.js';

export const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

export function makeTempHome(prefix = 'nvault-test-'): string {
  const dir = makeTempDir(prefix);
  vi.stubEnv('NOTION_VAULT_HOME', dir);
  vi.stubEnv('NOTION_VAULT_PROFILE', undefined);
  vi.stubEnv('NOTION_VAULT_LANGUAGE', undefined);
  onTestFinished(() => {
    vi.unstubAllEnvs();
    cleanupTempDir(dir);
  });
  return dir;
}

export function openTestVault(profile = 'default'): { config: ResolvedConfig; vault: VaultStore } {
  initProfileFiles(profile);
  const config = loadConfig({ profile });
  const vault = new VaultStore(config.paths.vaultDbFile);
  onTestFinished(() => vault.close());
  return { config, vault };
}

export function makeSeedPage(overrides: Partial<PageRecord> & Pick<PageRecord, 'id' | 'title'>): PageRecord {
  const md = overrides.localMarkdown ?? overrides.baseMarkdown ?? `# ${overrides.title}\n\nSample body.`;
  return {
    scopeId: 's1',
    parentId: null,
    isDatabaseRow: false,
    databaseId: null,
    isFavorite: false,
    secretLock: 'none',
    remoteVersion: 1,
    remoteEditedAt: '2026-12-20T10:00:00.000Z',
    syncedAt: '2026-12-22T12:00:00.000Z',
    syncStatus: 'synced',
    lastError: null,
    baseMarkdown: md,
    localMarkdown: md,
    remoteMarkdown: md,
    icon: '📘',
    cover: null,
    origin: 'https://www.notion.so',
    position: 0,
    viewedAt: null,
    ...overrides,
  };
}

export function seedDatabaseFixture(vault: VaultStore, database: DatabaseRecord): void {
  vault.refreshDatabaseSnapshot({
    id: database.id,
    pageId: database.pageId,
    blockId: database.blockId,
    viewIds: database.viewIds,
    title: database.title,
    schema: database.schema,
    syncedAt: database.syncedAt,
  });
  vault.setDatabaseSecretColumns(database.id, database.secretColumns);
}

export function seedAssetFixture(vault: VaultStore, asset: AssetRecord): void {
  vault.db
    .prepare(
      `INSERT INTO assets (
        id, page_id, block_id, source_url, original_name, mime, ext, sha256, size_bytes,
        is_secret, secret_override, auto_secret_reason, status, storage_zone, file_name,
        thumb_name, last_error, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        page_id = excluded.page_id,
        block_id = COALESCE(excluded.block_id, assets.block_id),
        source_url = excluded.source_url,
        original_name = excluded.original_name,
        mime = excluded.mime,
        ext = excluded.ext,
        sha256 = excluded.sha256,
        size_bytes = excluded.size_bytes,
        is_secret = excluded.is_secret,
        secret_override = excluded.secret_override,
        auto_secret_reason = excluded.auto_secret_reason,
        status = excluded.status,
        storage_zone = excluded.storage_zone,
        file_name = excluded.file_name,
        thumb_name = excluded.thumb_name,
        last_error = excluded.last_error,
        updated_at = excluded.updated_at`,
    )
    .run(
      asset.id,
      asset.pageId,
      asset.blockId ?? null,
      asset.sourceUrl,
      asset.originalName,
      asset.mime,
      asset.ext,
      asset.sha256,
      asset.sizeBytes,
      Number(asset.isSecret),
      asset.secretOverride ?? null,
      asset.autoSecretReason ?? null,
      asset.status,
      asset.storageZone ?? null,
      asset.fileName ?? null,
      asset.thumbName ?? null,
      asset.lastError,
      asset.updatedAt,
    );
}
