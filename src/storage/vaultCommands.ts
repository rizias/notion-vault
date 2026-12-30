import type { DatabaseSync } from 'node:sqlite';
import { withTransaction } from './db.js';
import {
  type RefreshDatabaseSnapshotInput,
  refreshDatabaseSnapshotRecord,
  setDatabaseSecretColumnsRecord,
} from './vaultDbCommands.js';
import { getAssetRecord } from './vaultMeta.js';
import type { AssetRecord, AssetStorageZone } from './vaultTypes.js';

export type { RefreshDatabaseSnapshotInput };
export { refreshDatabaseSnapshotRecord, setDatabaseSecretColumnsRecord };

export interface ExpectedAssetState {
  sourceUrl: string;
  originalName: string;
  pageId: string;
  updatedAt: string;
  status: string;
  revision?: number;
}

export interface SeedPendingAssetInput {
  id: string;
  pageId: string;
  blockId: string | null;
  ownerBlockId?: string | null;
  sourceUrl: string;
  originalName: string;
  isSecret: boolean;
  secretOverride: 'hide' | 'show' | null;
  autoSecretReason: string | null;
  updatedAt: string;
}

export interface StagedDownloadMeta {
  mime: string;
  ext: string;
  sha256: string;
  sizeBytes: number;
  fileName: string;
}

export interface CommitAssetDownloadInput {
  assetId: string;
  expected: ExpectedAssetState;
  staged: StagedDownloadMeta;
  classify: (current: AssetRecord) => {
    autoSecretReason: string | null;
    secretOverride: 'hide' | 'show' | null;
    storageZone: AssetStorageZone;
  };
  commitBlob: (zone: AssetStorageZone) => void;
  stagePrivate?: () => void;
  now?: string;
}

export interface RecordAssetErrorInput {
  assetId: string;
  expected: ExpectedAssetState;
  lastError: string;
  now?: string;
}

export interface AssetSecretDecisionInput {
  assetId: string;
  isSecret?: boolean;
  secretOverride: 'hide' | 'show' | null;
  autoSecretReason: string | null;
}

export const isStaleAssetState = (current: AssetRecord | undefined, expected: ExpectedAssetState): boolean => {
  if (!current) return true;
  if (current.sourceUrl !== expected.sourceUrl || current.originalName !== expected.originalName) return true;
  if (current.pageId !== expected.pageId || current.updatedAt !== expected.updatedAt) return true;
  if (expected.revision !== undefined && current.revision !== expected.revision) return true;
  return current.status !== expected.status;
};

const insertFreshPendingAsset = (db: DatabaseSync, input: SeedPendingAssetInput): void => {
  db.prepare(
    `INSERT INTO assets (
      id, page_id, block_id, owner_block_id, source_url, original_name, mime, ext, sha256, size_bytes,
      is_secret, secret_override, auto_secret_reason, status, storage_zone, file_name,
      thumb_name, last_error, updated_at, revision
    ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?, ?, 'pending', NULL, NULL, NULL, NULL, ?, 1)`,
  ).run(
    input.id,
    input.pageId,
    input.blockId,
    input.ownerBlockId ?? input.blockId,
    input.sourceUrl,
    input.originalName,
    input.isSecret ? 1 : 0,
    input.secretOverride,
    input.autoSecretReason,
    input.updatedAt,
  );
};

const computeSeededAssetFields = (prev: AssetRecord, input: SeedPendingAssetInput) => {
  const invalidated = prev.originalName !== input.originalName || prev.sourceUrl !== input.sourceUrl;
  const keepOrNull = (val: string | null | undefined): string | null => (invalidated ? null : (val ?? null));
  const nextOverride = prev.secretOverride === 'hide' ? 'hide' : keepOrNull(prev.secretOverride);
  return {
    status: !invalidated && prev.status === 'saved' ? 'saved' : 'pending',
    auto: keepOrNull(prev.autoSecretReason),
    override: nextOverride,
    zone: prev.storageZone ?? null,
    file: prev.fileName ?? null,
    thumb: prev.thumbName ?? null,
    sha: prev.sha256 ?? null,
    mime: prev.mime ?? null,
    ext: prev.ext ?? null,
    sizeBytes: prev.sizeBytes ?? null,
  };
};

const updateExistingSeededAsset = (db: DatabaseSync, prev: AssetRecord, input: SeedPendingAssetInput): void => {
  const next = computeSeededAssetFields(prev, input);
  db.prepare(
    `UPDATE assets SET
       page_id = ?, block_id = COALESCE(?, block_id), owner_block_id = COALESCE(?, owner_block_id),
       source_url = ?, original_name = ?,
       mime = ?, ext = ?, size_bytes = ?, auto_secret_reason = ?, secret_override = ?,
       storage_zone = ?, file_name = ?, thumb_name = ?, sha256 = ?, status = ?,
       last_error = NULL, updated_at = ?, revision = revision + 1
     WHERE id = ?`,
  ).run(
    input.pageId,
    input.blockId,
    input.ownerBlockId ?? input.blockId,
    input.sourceUrl,
    input.originalName,
    next.mime,
    next.ext,
    next.sizeBytes,
    next.auto,
    next.override,
    next.zone,
    next.file,
    next.thumb,
    next.sha,
    next.status,
    input.updatedAt,
    input.id,
  );
};

export function seedPendingAssetRecord(db: DatabaseSync, input: SeedPendingAssetInput): void {
  withTransaction(db, () => {
    const existing = getAssetRecord(db, input.id);
    if (!existing) insertFreshPendingAsset(db, input);
    else updateExistingSeededAsset(db, existing, input);
  });
}

export function setAssetBlockIdRecord(db: DatabaseSync, assetId: string, blockId: string): void {
  db.prepare('UPDATE assets SET block_id = ?, revision = revision + 1 WHERE id = ?').run(blockId, assetId);
}

const COMMIT_ASSET_SQL = `UPDATE assets SET
  mime = ?, ext = ?, sha256 = ?, size_bytes = ?,
  secret_override = ?, auto_secret_reason = ?, storage_zone = ?,
  file_name = ?, thumb_name = ?, status = 'saved', last_error = NULL,
  updated_at = ?, revision = revision + 1
WHERE id = ?`;

export function commitAssetDownloadRecord(
  db: DatabaseSync,
  input: CommitAssetDownloadInput,
  runTx: <T>(work: () => T) => T = (work) => withTransaction(db, work),
): { committed: boolean; stale: boolean; pageId: string; prevSha256: string | null; prevFileName: string | null } {
  let pendingZone: AssetStorageZone | null = null;
  const result = runTx(() => {
    const current = getAssetRecord(db, input.assetId);
    if (!current || isStaleAssetState(current, input.expected)) {
      return {
        committed: false,
        stale: true,
        pageId: input.expected.pageId,
        prevSha256: null,
        prevFileName: null,
      };
    }
    const decision = input.classify(current);
    const nextThumbName = current.sha256 === input.staged.sha256 ? (current.thumbName ?? null) : null;
    const storedZone: AssetStorageZone = input.stagePrivate ? 'private' : decision.storageZone;
    if (input.stagePrivate) input.stagePrivate();
    else pendingZone = decision.storageZone;
    db.prepare(COMMIT_ASSET_SQL).run(
      input.staged.mime,
      input.staged.ext,
      input.staged.sha256,
      input.staged.sizeBytes,
      decision.secretOverride,
      decision.autoSecretReason,
      storedZone,
      input.staged.fileName,
      nextThumbName,
      input.now ?? new Date().toISOString(),
      input.assetId,
    );
    return {
      committed: true,
      stale: false,
      pageId: current.pageId,
      prevSha256: current.sha256,
      prevFileName: current.fileName ?? null,
    };
  });
  if (result.committed && pendingZone !== null) input.commitBlob(pendingZone);
  return result;
}

export function recordAssetDownloadErrorRecord(db: DatabaseSync, input: RecordAssetErrorInput): boolean {
  return withTransaction(db, () => {
    const current = getAssetRecord(db, input.assetId);
    if (!current || isStaleAssetState(current, input.expected)) return false;
    db.prepare(
      "UPDATE assets SET status = 'error', last_error = ?, updated_at = ?, revision = revision + 1 WHERE id = ?",
    ).run(input.lastError, input.now ?? new Date().toISOString(), input.assetId);
    return true;
  });
}

export function setAssetSecretDecisionRecord(db: DatabaseSync, input: AssetSecretDecisionInput): boolean {
  const result =
    input.isSecret === undefined
      ? db
          .prepare(
            'UPDATE assets SET secret_override = ?, auto_secret_reason = ?, revision = revision + 1 WHERE id = ?',
          )
          .run(input.secretOverride, input.autoSecretReason, input.assetId)
      : db
          .prepare(
            'UPDATE assets SET is_secret = ?, secret_override = ?, auto_secret_reason = ?, revision = revision + 1' +
              ' WHERE id = ?',
          )
          .run(input.isSecret ? 1 : 0, input.secretOverride, input.autoSecretReason, input.assetId);
  return Number(result.changes) > 0;
}

export function setAssetThumbNameRecord(db: DatabaseSync, assetId: string, sha256: string, thumbName: string): boolean {
  const res = db
    .prepare('UPDATE assets SET thumb_name = ? WHERE id = ? AND sha256 = ?')
    .run(thumbName, assetId, sha256);
  return Number(res.changes) > 0;
}

export function updateAssetBlobTierRecord(
  db: DatabaseSync,
  sha256: string,
  storageZone: AssetStorageZone | null,
  fileName: string,
): void {
  db.prepare('UPDATE assets SET storage_zone = ?, file_name = ? WHERE sha256 = ?').run(storageZone, fileName, sha256);
}
