import type { DatabaseSync } from 'node:sqlite';
import { withTransaction } from './db.js';
import { readNum } from './rowParsers.js';
import { replaceRowsForDatabase } from './vaultMeta.js';
import type { DatabaseRowRecord, DatabaseSchemaColumn } from './vaultTypes.js';

export interface RefreshDatabaseSnapshotInput {
  id: string;
  pageId: string | null;
  blockId?: string | null;
  viewIds?: string[];
  title: string;
  schema: Record<string, DatabaseSchemaColumn>;
  syncedAt: string | null;
  rows?: DatabaseRowRecord[];
  expectedRevision?: number | null;
}

const readDatabaseRevision = (db: DatabaseSync, id: string): number | undefined => {
  const row = db.prepare('SELECT revision FROM databases WHERE id = ?').get(id);
  return row ? readNum(row, 'revision', 1) : undefined;
};

const UPSERT_DATABASE_SQL = `INSERT INTO databases (
  id, page_id, block_id, view_ids_json, title, schema_json, secret_columns_json, synced_at, revision
) VALUES (?, ?, ?, ?, ?, ?, '[]', ?, 1)
ON CONFLICT(id) DO UPDATE SET
  page_id = COALESCE(databases.page_id, excluded.page_id),
  block_id = CASE
    WHEN databases.page_id IS NULL OR databases.page_id = excluded.page_id OR databases.block_id IS NULL
    THEN CASE
      WHEN excluded.block_id IS NOT NULL THEN excluded.block_id
      ELSE databases.block_id
    END
    ELSE databases.block_id
  END,
  view_ids_json = CASE
    WHEN databases.page_id IS NULL OR databases.page_id = excluded.page_id OR databases.block_id IS NULL
    THEN CASE
      WHEN excluded.block_id IS NOT NULL THEN excluded.view_ids_json
      WHEN excluded.view_ids_json IS NOT NULL AND excluded.view_ids_json <> '[]' THEN excluded.view_ids_json
      ELSE databases.view_ids_json
    END
    ELSE databases.view_ids_json
  END,
  title = excluded.title,
  schema_json = excluded.schema_json,
  synced_at = COALESCE(excluded.synced_at, databases.synced_at),
  revision = databases.revision + 1`;

export function refreshDatabaseSnapshotRecord(
  db: DatabaseSync,
  input: RefreshDatabaseSnapshotInput,
): { applied: boolean; stale: boolean } {
  return withTransaction(db, () => {
    const existingRev = readDatabaseRevision(db, input.id);
    if (input.expectedRevision === null && existingRev !== undefined) {
      return { applied: false, stale: true };
    }
    if (
      typeof input.expectedRevision === 'number' &&
      existingRev !== undefined &&
      existingRev !== input.expectedRevision
    ) {
      return { applied: false, stale: true };
    }
    db.prepare(UPSERT_DATABASE_SQL).run(
      input.id,
      input.pageId,
      input.blockId ?? null,
      input.viewIds ? JSON.stringify(input.viewIds) : null,
      input.title,
      JSON.stringify(input.schema),
      input.syncedAt,
    );
    if (input.rows) replaceRowsForDatabase(db, input.id, input.rows);
    return { applied: true, stale: false };
  });
}

export function setDatabaseSecretColumnsRecord(
  db: DatabaseSync,
  databaseId: string,
  secretColumns: readonly string[],
): boolean {
  const res = db
    .prepare('UPDATE databases SET secret_columns_json = ?, revision = revision + 1 WHERE id = ?')
    .run(JSON.stringify(secretColumns), databaseId);
  return Number(res.changes) > 0;
}
