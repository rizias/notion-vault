import type { DatabaseSync } from 'node:sqlite';
import { ensureUnicodeLower, withTransaction } from './db.js';
import {
  parseAssetRow,
  parsePageSummaryRow,
  parseSyncStatus,
  parseJsonDatabaseSchema,
  parseJsonStringArray,
  parseJsonStringMap,
  readNum,
  readOptStr,
  readStr,
  type SqlRow,
} from './rowParsers.js';
import { hasStorageTable } from './vaultPrivacy.js';
import type { AssetRecord, DatabaseRecord, DatabaseRowRecord, SyncStatus } from './vaultTypes.js';
import { listDatabaseViewsRecords } from './vaultViews.js';

const mapDatabase = (row: SqlRow): DatabaseRecord => {
  const viewIdsRaw = readOptStr(row, 'view_ids_json');
  return {
    id: readStr(row, 'id'),
    pageId: readOptStr(row, 'page_id'),
    blockId: readOptStr(row, 'block_id'),
    viewIds: viewIdsRaw ? parseJsonStringArray(viewIdsRaw) : undefined,
    title: readStr(row, 'title'),
    schema: parseJsonDatabaseSchema(readStr(row, 'schema_json', '{}')),
    secretColumns: parseJsonStringArray(readStr(row, 'secret_columns_json', '[]')),
    syncedAt: readOptStr(row, 'synced_at'),
    revision: readNum(row, 'revision', 1),
  };
};

const mapDatabaseRow = (row: SqlRow): DatabaseRowRecord => ({
  id: readStr(row, 'id'),
  databaseId: readStr(row, 'database_id'),
  pageId: readStr(row, 'page_id'),
  title: readStr(row, 'title'),
  properties: parseJsonStringMap(readStr(row, 'properties_json', '{}')),
  remoteEditedAt: readOptStr(row, 'remote_edited_at'),
  syncedAt: readOptStr(row, 'synced_at'),
});

interface StoredDbRowDigest {
  dbId: string;
  pageId: string;
  title: string;
  propsJson: string;
  editedAt: string | null;
}

const loadStoredDbRowDigests = (db: DatabaseSync, databaseId: string): Map<string, StoredDbRowDigest> => {
  const existing = new Map<string, StoredDbRowDigest>();
  const rawRows = db
    .prepare(
      'SELECT id, database_id, page_id, title, properties_json, remote_edited_at ' +
        'FROM database_rows WHERE database_id = ?',
    )
    .all(databaseId);
  for (const r of rawRows) {
    existing.set(readStr(r, 'id'), {
      dbId: readStr(r, 'database_id'),
      pageId: readStr(r, 'page_id'),
      title: readStr(r, 'title'),
      propsJson: readStr(r, 'properties_json', '{}'),
      editedAt: readOptStr(r, 'remote_edited_at'),
    });
  }
  return existing;
};

const isSameStoredDbRow = (prev: StoredDbRowDigest, row: DatabaseRowRecord, propsJson: string): boolean =>
  prev.dbId === row.databaseId &&
  prev.pageId === row.pageId &&
  prev.title === row.title &&
  prev.editedAt === (row.remoteEditedAt ?? null) &&
  prev.propsJson === propsJson;

const UPSERT_DB_ROW_SQL = `INSERT INTO database_rows (
  id, database_id, page_id, title, properties_json, remote_edited_at, synced_at
) VALUES (?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(id) DO UPDATE SET
  database_id = excluded.database_id,
  page_id = excluded.page_id,
  title = excluded.title,
  properties_json = excluded.properties_json,
  remote_edited_at = excluded.remote_edited_at,
  synced_at = excluded.synced_at`;

const encodeFlag = (val: boolean | null | undefined): number | null => {
  if (val === true) return 1;
  return val === false ? 0 : null;
};

const decodeFlag = (val: unknown): boolean | undefined => {
  if (val === 1 || val === 1n) return true;
  return val === 0 || val === 0n ? false : undefined;
};

interface StoredRowFlags {
  pageId: string;
  hasBody: number | null;
  hasDisc: number | null;
}

const loadStoredRowFlags = (db: DatabaseSync, databaseId: string): Map<string, StoredRowFlags> => {
  const map = new Map<string, StoredRowFlags>();
  if (!hasStorageTable(db, 'database_row_flags')) return map;
  const rows = db
    .prepare('SELECT row_id, page_id, has_body_content, has_discussions FROM database_row_flags WHERE database_id = ?')
    .all(databaseId);
  for (const r of rows) {
    const rawBody = r.has_body_content;
    const rawDisc = r.has_discussions;
    map.set(readStr(r, 'row_id'), {
      pageId: readStr(r, 'page_id'),
      hasBody: typeof rawBody === 'number' ? rawBody : typeof rawBody === 'bigint' ? Number(rawBody) : null,
      hasDisc: typeof rawDisc === 'number' ? rawDisc : typeof rawDisc === 'bigint' ? Number(rawDisc) : null,
    });
  }
  return map;
};

const UPSERT_ROW_FLAGS_SQL = `INSERT INTO database_row_flags (
  database_id, row_id, page_id, has_body_content, has_discussions
) VALUES (?, ?, ?, ?, ?)
ON CONFLICT(database_id, row_id) DO UPDATE SET
  page_id = excluded.page_id,
  has_body_content = excluded.has_body_content,
  has_discussions = excluded.has_discussions`;

const syncRowFlagsDelta = (db: DatabaseSync, databaseId: string, rows: DatabaseRowRecord[]): void => {
  if (!hasStorageTable(db, 'database_row_flags')) return;
  const existing = loadStoredRowFlags(db, databaseId);
  const upsert = db.prepare(UPSERT_ROW_FLAGS_SQL);
  const del = db.prepare('DELETE FROM database_row_flags WHERE database_id = ? AND row_id = ?');
  for (const row of rows) {
    const hasBody = encodeFlag(row.hasBodyContent);
    const hasDisc = encodeFlag(row.hasDiscussions);
    const prev = existing.get(row.id);
    if (prev) existing.delete(row.id);
    if (hasBody === null && hasDisc === null) {
      if (prev) del.run(databaseId, row.id);
      continue;
    }
    if (prev && prev.pageId === row.pageId && prev.hasBody === hasBody && prev.hasDisc === hasDisc) continue;
    upsert.run(databaseId, row.id, row.pageId, hasBody, hasDisc);
  }
  for (const removedId of existing.keys()) del.run(databaseId, removedId);
};

export interface SyncDbRowTarget {
  pageId: string;
  databaseId: string;
  remoteEditedAt: string | null;
  hasBodyContent?: boolean;
  hasDiscussions?: boolean;
}

const mergeAggFlag = (prev: boolean | undefined, next: boolean | undefined): boolean | undefined => {
  if (prev === true || next === true) return true;
  if (prev === undefined || next === undefined) return undefined;
  return false;
};

export const aggregateSyncDbRowTargets = (rawRows: readonly SqlRow[]): SyncDbRowTarget[] => {
  const byKey = new Map<string, SyncDbRowTarget>();
  for (const row of rawRows) {
    const databaseId = readStr(row, 'database_id');
    const pageId = readStr(row, 'page_id');
    const remoteEditedAt = readOptStr(row, 'remote_edited_at');
    const hasBodyContent = decodeFlag(row.has_body_content);
    const hasDiscussions = decodeFlag(row.has_discussions);
    const key = `${databaseId}:${pageId}`;
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, { pageId, databaseId, remoteEditedAt, hasBodyContent, hasDiscussions });
      continue;
    }
    const newerEdit =
      prev.remoteEditedAt && remoteEditedAt
        ? prev.remoteEditedAt >= remoteEditedAt
          ? prev.remoteEditedAt
          : remoteEditedAt
        : (prev.remoteEditedAt ?? remoteEditedAt);
    byKey.set(key, {
      pageId,
      databaseId,
      remoteEditedAt: newerEdit,
      hasBodyContent: mergeAggFlag(prev.hasBodyContent, hasBodyContent),
      hasDiscussions: mergeAggFlag(prev.hasDiscussions, hasDiscussions),
    });
  }
  return [...byKey.values()];
};

export function replaceRowsForDatabase(db: DatabaseSync, databaseId: string, rows: DatabaseRowRecord[]): void {
  withTransaction(db, () => {
    const existing = loadStoredDbRowDigests(db, databaseId);
    const upsert = db.prepare(UPSERT_DB_ROW_SQL);
    for (const row of rows) {
      const propsJson = JSON.stringify(row.properties);
      const prev = existing.get(row.id);
      if (prev) existing.delete(row.id);
      if (prev && isSameStoredDbRow(prev, row, propsJson)) continue;
      upsert.run(row.id, row.databaseId, row.pageId, row.title, propsJson, row.remoteEditedAt, row.syncedAt);
    }
    if (existing.size > 0) {
      const del = db.prepare('DELETE FROM database_rows WHERE database_id = ? AND id = ?');
      for (const removedId of existing.keys()) del.run(databaseId, removedId);
    }
    syncRowFlagsDelta(db, databaseId, rows);
  });
}

export function listDatabaseRowTargetsRecord(db: DatabaseSync, databaseId: string): SyncDbRowTarget[] {
  const withFlags = hasStorageTable(db, 'database_row_flags');
  const sql = withFlags
    ? `SELECT r.database_id, r.page_id, r.remote_edited_at, f.has_body_content, f.has_discussions
       FROM database_rows r
       LEFT JOIN database_row_flags f ON f.database_id = r.database_id AND f.row_id = r.id
       WHERE r.database_id = ?`
    : 'SELECT database_id, page_id, remote_edited_at FROM database_rows WHERE database_id = ?';
  return aggregateSyncDbRowTargets(db.prepare(sql).all(databaseId));
}

export function listDatabaseRecords(db: DatabaseSync): DatabaseRecord[] {
  return db.prepare('SELECT * FROM databases ORDER BY title ASC').all().map(mapDatabase);
}

export function getDatabaseMetaRecord(db: DatabaseSync, id: string): DatabaseRecord | undefined {
  const rawDb = db.prepare('SELECT * FROM databases WHERE id = ?').get(id);
  if (!rawDb) return undefined;
  const views = hasStorageTable(db, 'database_views') ? listDatabaseViewsRecords(db, id) : [];
  return { ...mapDatabase(rawDb), views };
}

export function getDatabaseWithRows(
  db: DatabaseSync,
  id: string,
  opts?: { limit?: number; offset?: number },
): { database: DatabaseRecord; rows: DatabaseRowRecord[]; totalRows: number } | undefined {
  const database = getDatabaseMetaRecord(db, id);
  if (!database) return undefined;
  const countRow = db.prepare('SELECT COUNT(1) AS total FROM database_rows WHERE database_id = ?').get(id);
  const totalRows = countRow ? readNum(countRow, 'total', 0) : 0;
  const rawRows =
    opts?.limit !== undefined
      ? db
          .prepare('SELECT * FROM database_rows WHERE database_id = ? ORDER BY title ASC LIMIT ? OFFSET ?')
          .all(id, Math.max(0, opts.limit), Math.max(0, opts.offset ?? 0))
      : db.prepare('SELECT * FROM database_rows WHERE database_id = ? ORDER BY title ASC').all(id);
  return { database, rows: rawRows.map(mapDatabaseRow), totalRows };
}

export function countDatabaseRowsRecord(db: DatabaseSync, databaseId: string): number {
  const row = db.prepare('SELECT COUNT(1) AS total FROM database_rows WHERE database_id = ?').get(databaseId);
  return row ? readNum(row, 'total', 0) : 0;
}

export function listSyncedRowPageIdsForDatabaseRecord(db: DatabaseSync, databaseId: string): Set<string> {
  const rows = db.prepare('SELECT id FROM pages WHERE database_id = ? AND is_database_row = 1').all(databaseId);
  return new Set(rows.map((r) => readStr(r, 'id')).filter(Boolean));
}

const pickCanonicalBinding = (db: DatabaseSync, dbId: string, preferredPageId: string | null) => {
  if (preferredPageId) {
    const onHost = db
      .prepare(
        `SELECT page_id, block_id, view_ids_json FROM page_databases
         WHERE database_id = ? AND page_id = ?
         ORDER BY CASE WHEN view_ids_json IS NOT NULL AND view_ids_json <> '[]' THEN 0 ELSE 1 END,
                  CASE WHEN block_id <> '' THEN 0 ELSE 1 END
         LIMIT 1`,
      )
      .get(dbId, preferredPageId);
    if (onHost) return onHost;
  }
  return db
    .prepare(
      `SELECT page_id, block_id, view_ids_json FROM page_databases
       WHERE database_id = ?
       ORDER BY CASE WHEN view_ids_json IS NOT NULL AND view_ids_json <> '[]' THEN 0 ELSE 1 END,
                CASE WHEN block_id <> '' THEN 0 ELSE 1 END
       LIMIT 1`,
    )
    .get(dbId);
};

const syncCanonicalDatabaseHost = (db: DatabaseSync, pageId: string, dbId: string): void => {
  const cur = db.prepare('SELECT page_id FROM databases WHERE id = ?').get(dbId);
  if (!cur || readOptStr(cur, 'page_id') !== pageId) return;
  const chosen = pickCanonicalBinding(db, dbId, pageId);
  const nextPageId = chosen ? readOptStr(chosen, 'page_id') : null;
  const nextBlockId = chosen ? readOptStr(chosen, 'block_id') || null : null;
  const nextViewIds = chosen ? readOptStr(chosen, 'view_ids_json') : null;
  db.prepare('UPDATE databases SET page_id = ?, block_id = ?, view_ids_json = ? WHERE id = ?').run(
    nextPageId,
    nextBlockId,
    nextViewIds,
    dbId,
  );
};

export interface PageDatabaseBindingInput {
  databaseId: string;
  blockId?: string | null;
  ownerBlockId?: string | null;
  viewIds?: string[] | null;
}

export function replacePageDatabasesRecords(
  db: DatabaseSync,
  pageId: string,
  databaseEntries: readonly (string | PageDatabaseBindingInput)[],
): void {
  withTransaction(db, () => {
    const prevDbIds = new Set(
      db
        .prepare('SELECT DISTINCT database_id FROM page_databases WHERE page_id = ?')
        .all(pageId)
        .map((row) => readStr(row, 'database_id')),
    );
    db.prepare('DELETE FROM page_databases WHERE page_id = ?').run(pageId);
    const stmt = db.prepare(
      'INSERT OR IGNORE INTO page_databases (page_id, database_id, block_id, owner_block_id, view_ids_json) ' +
        'VALUES (?, ?, ?, ?, ?)',
    );
    const nextDbIds = new Set<string>();
    for (const entry of databaseEntries) {
      const dbId = typeof entry === 'string' ? entry : entry.databaseId;
      const blockId = typeof entry === 'string' ? '' : (entry.blockId ?? '');
      const ownerBlockId = typeof entry === 'string' ? '' : (entry.ownerBlockId ?? blockId);
      const viewIdsJson =
        typeof entry !== 'string' && entry.viewIds && entry.viewIds.length > 0 ? JSON.stringify(entry.viewIds) : null;
      nextDbIds.add(dbId);
      stmt.run(pageId, dbId, blockId, ownerBlockId, viewIdsJson);
    }
    for (const touchedDbId of new Set([...prevDbIds, ...nextDbIds])) {
      syncCanonicalDatabaseHost(db, pageId, touchedDbId);
    }
  });
}

export function syncPageDatabaseMarkersRecords(db: DatabaseSync, pageId: string, markerDbIds: readonly string[]): void {
  withTransaction(db, () => {
    const desired = new Set(markerDbIds);
    const rows = db.prepare('SELECT database_id, block_id FROM page_databases WHERE page_id = ?').all(pageId);
    const realDbIds = new Set<string>();
    const existingMarkerIds = new Set<string>();
    for (const row of rows) {
      const dbId = readStr(row, 'database_id');
      if (readStr(row, 'block_id') === '') existingMarkerIds.add(dbId);
      else realDbIds.add(dbId);
    }
    for (const oldId of existingMarkerIds) {
      if (!desired.has(oldId)) {
        db.prepare("DELETE FROM page_databases WHERE page_id = ? AND database_id = ? AND block_id = ''").run(
          pageId,
          oldId,
        );
        if (!realDbIds.has(oldId)) syncCanonicalDatabaseHost(db, pageId, oldId);
      }
    }
    const ins = db.prepare(
      'INSERT OR IGNORE INTO page_databases (page_id, database_id, block_id, owner_block_id, view_ids_json) ' +
        "VALUES (?, ?, '', '', NULL)",
    );
    for (const dbId of desired) {
      if (!realDbIds.has(dbId) && !existingMarkerIds.has(dbId)) ins.run(pageId, dbId);
    }
  });
}

export function listPageDatabaseBindingsRecords(
  db: DatabaseSync,
  pageId: string,
): { databaseId: string; blockId: string; ownerBlockId: string }[] {
  return db
    .prepare(
      'SELECT database_id, block_id, owner_block_id FROM page_databases ' +
        'WHERE page_id = ? ORDER BY database_id ASC, block_id ASC',
    )
    .all(pageId)
    .map((row) => ({
      databaseId: readStr(row, 'database_id'),
      blockId: readStr(row, 'block_id'),
      ownerBlockId: readStr(row, 'owner_block_id'),
    }));
}

export function getAssetRecord(db: DatabaseSync, id: string): AssetRecord | undefined {
  const row = db.prepare('SELECT * FROM assets WHERE id = ?').get(id);
  return row ? parseAssetRow(row) : undefined;
}

export function listPageAssets(db: DatabaseSync, pageId: string): AssetRecord[] {
  return db.prepare('SELECT * FROM assets WHERE page_id = ?').all(pageId).map(parseAssetRow);
}

export function listAssetsBySha256Records(db: DatabaseSync, sha256: string): AssetRecord[] {
  return db.prepare('SELECT * FROM assets WHERE sha256 = ?').all(sha256).map(parseAssetRow);
}

export function listAllAssetRecords(db: DatabaseSync, status?: 'pending' | 'saved' | 'error'): AssetRecord[] {
  const rows = status
    ? db.prepare('SELECT * FROM assets WHERE status = ? ORDER BY updated_at DESC').all(status)
    : db.prepare('SELECT * FROM assets ORDER BY updated_at DESC').all();
  return rows.map(parseAssetRow);
}

export function getAssetStatusCounts(db: DatabaseSync): { saved: number; pending: number; error: number } {
  const rows = db.prepare('SELECT status, COUNT(*) as n FROM assets GROUP BY status').all();
  const counts = { saved: 0, pending: 0, error: 0 };
  for (const row of rows) {
    const status = readStr(row, 'status');
    const n = readNum(row, 'n');
    if (status === 'saved') counts.saved = n;
    else if (status === 'pending') counts.pending = n;
    else if (status === 'error') counts.error = n;
  }
  return counts;
}

export interface DiagnosticAssetItem extends Pick<
  AssetRecord,
  'id' | 'pageId' | 'originalName' | 'lastError' | 'updatedAt'
> {
  pageTitle: string;
  status: 'error' | 'pending';
}

export function listAssetsPageByStatus(
  db: DatabaseSync,
  status: 'error' | 'pending',
  opts: { offset?: number; limit?: number; q?: string } = {},
): { items: DiagnosticAssetItem[]; total: number } {
  ensureUnicodeLower(db);
  const q = opts.q?.trim().toLowerCase() ?? '';
  const like = `%${q.replace(/[%_\\]/g, '\\$&')}%`;
  const textMatch =
    "(nv_lower(a.original_name) LIKE ? ESCAPE '\\' OR nv_lower(COALESCE(p.title, '')) LIKE ? ESCAPE '\\'" +
    " OR nv_lower(COALESCE(a.last_error, '')) LIKE ? ESCAPE '\\' OR nv_lower(a.id) LIKE ? ESCAPE '\\')";
  const where = q ? `a.status = ? AND ${textMatch}` : 'a.status = ?';
  const params = q ? [status, like, like, like, like] : [status];
  const countRow = db
    .prepare(`SELECT COUNT(*) AS total FROM assets a LEFT JOIN pages p ON p.id = a.page_id WHERE ${where}`)
    .get(...params);
  const total = countRow ? readNum(countRow, 'total', 0) : 0;
  const limit = Math.min(Math.max(1, Math.floor(opts.limit ?? 50)), 200);
  const offset = Math.max(0, Math.floor(opts.offset ?? 0));
  const rows = db
    .prepare(
      `SELECT a.id, a.page_id, COALESCE(p.title, a.page_id) AS page_title, a.original_name,
              a.status, a.last_error, a.updated_at
       FROM assets a LEFT JOIN pages p ON p.id = a.page_id
       WHERE ${where}
       ORDER BY a.updated_at DESC, a.id ASC
       LIMIT ? OFFSET ?`,
    )
    .all(...params, limit, offset);
  return {
    items: rows.map((row) => ({
      id: readStr(row, 'id'),
      pageId: readStr(row, 'page_id'),
      pageTitle: readStr(row, 'page_title'),
      originalName: readStr(row, 'original_name'),
      status,
      lastError: readOptStr(row, 'last_error'),
      updatedAt: readStr(row, 'updated_at'),
    })),
    total,
  };
}

export function getPageStatusCounts(db: DatabaseSync) {
  const groups = db
    .prepare('SELECT is_database_row, sync_status, COUNT(*) AS n FROM pages GROUP BY is_database_row, sync_status')
    .all();
  const counts = {
    total: 0,
    regularPages: 0,
    dbRowPages: 0,
    synced: 0,
    edited: 0,
    diverged: 0,
    error: 0,
    inaccessible: 0,
    deleted: 0,
  };
  for (const group of groups) {
    const n = readNum(group, 'n');
    counts.total += n;
    counts[readNum(group, 'is_database_row') ? 'dbRowPages' : 'regularPages'] += n;
    counts[parseSyncStatus(group, 'sync_status')] += n;
  }
  return counts;
}

export function listAssetWindow(
  db: DatabaseSync,
  query: { limit: number; offset: number; status?: AssetRecord['status'] },
) {
  const rows = db
    .prepare(
      `SELECT a.*, p.title AS page_title FROM assets a LEFT JOIN pages p ON p.id = a.page_id
     WHERE (? IS NULL OR a.status = ?) ORDER BY a.updated_at DESC, a.id ASC LIMIT ? OFFSET ?`,
    )
    .all(query.status ?? null, query.status ?? null, Math.max(0, query.limit), Math.max(0, query.offset));
  return rows.map((row) => ({ ...parseAssetRow(row), pageTitle: readOptStr(row, 'page_title') }));
}

export function syncPageWindow(
  db: DatabaseSync,
  query: {
    statuses: readonly SyncStatus[];
    row?: 'regular' | 'card';
    excludedIds?: ReadonlySet<string>;
  },
) {
  const where = `WHERE sync_status IN (SELECT value FROM json_each(?))
    AND (? IS NULL OR is_database_row = ?)
    AND (? IS NULL OR id IN (SELECT value FROM json_each(?)))`;
  const row = query.row ? Number(query.row === 'card') : null;
  const ids = query.excludedIds ? JSON.stringify([...query.excludedIds]) : null;
  const args = [JSON.stringify(query.statuses), row, row, ids, ids];
  const count = db.prepare(`SELECT COUNT(*) AS n FROM pages ${where}`).get(...args);
  const statement = db.prepare(`SELECT * FROM pages ${where} ORDER BY id ASC LIMIT ? OFFSET ?`);
  return {
    total: count ? readNum(count, 'n') : 0,
    list: (limit: number, offset: number) => statement.all(...args, limit, offset).map(parsePageSummaryRow),
  };
}

export function countFavoritePages(db: DatabaseSync): number {
  const row = db.prepare('SELECT COUNT(*) AS n FROM pages WHERE is_favorite = 1 AND is_database_row = 0').get();
  return row ? readNum(row, 'n') : 0;
}
