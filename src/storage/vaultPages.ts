import type { DatabaseSync } from 'node:sqlite';
import { extractDatabaseMarkerIds } from '../markdown/index.js';
import { withTransaction } from './db.js';
import { parsePageRow, parsePageSummaryRow, parseSyncStatus, readNum, readOptStr, readStr } from './rowParsers.js';
import { syncPageDatabaseMarkersRecords } from './vaultMeta.js';
import type { PageRecord, PageSummaryRecord, SyncStatus } from './vaultTypes.js';

const PAGE_JOIN_SQL = `
  SELECT p.*,
    COALESCE(b.remote_markdown, '') AS remote_markdown,
    COALESCE(e.base_markdown, b.remote_markdown, '') AS base_markdown,
    COALESCE(e.local_markdown, b.remote_markdown, '') AS local_markdown
  FROM pages p
  LEFT JOIN page_bodies b ON b.page_id = p.id
  LEFT JOIN page_local_edits e ON e.page_id = p.id
`;

const UPSERT_PAGE_SQL = `
  INSERT INTO pages (
    id, scope_id, parent_id, title, is_database_row, database_id, is_favorite,
    secret_lock, is_notion_locked, agent_hint, remote_version, remote_created_at, remote_edited_at,
    created_by, last_edited_by, synced_at, sync_status, last_error, icon, cover, origin, position, viewed_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
    scope_id = excluded.scope_id, parent_id = excluded.parent_id, title = excluded.title,
    is_database_row = excluded.is_database_row, database_id = excluded.database_id,
    is_favorite = excluded.is_favorite, secret_lock = excluded.secret_lock,
    is_notion_locked = excluded.is_notion_locked, agent_hint = excluded.agent_hint,
    remote_version = excluded.remote_version, remote_created_at = excluded.remote_created_at,
    remote_edited_at = excluded.remote_edited_at, created_by = excluded.created_by,
    last_edited_by = excluded.last_edited_by, synced_at = excluded.synced_at,
    sync_status = excluded.sync_status, last_error = excluded.last_error,
    icon = excluded.icon, cover = excluded.cover, origin = excluded.origin,
    position = excluded.position, viewed_at = excluded.viewed_at
`;

const pageParams = (page: PageRecord) => [
  page.id,
  page.scopeId,
  page.parentId,
  page.title,
  page.isDatabaseRow ? 1 : 0,
  page.databaseId,
  page.isFavorite ? 1 : 0,
  page.secretLock,
  page.isNotionLocked ? 1 : 0,
  page.agentHint ?? '',
  page.remoteVersion,
  page.remoteCreatedAt ?? null,
  page.remoteEditedAt,
  page.createdBy ?? null,
  page.lastEditedBy ?? null,
  page.syncedAt,
  page.syncStatus,
  page.lastError,
  page.icon,
  page.cover,
  page.origin,
  page.position,
  page.viewedAt,
];

const syncLocalEditRow = (db: DatabaseSync, page: PageRecord): void => {
  const differs =
    page.baseMarkdown !== page.remoteMarkdown ||
    page.localMarkdown !== page.remoteMarkdown ||
    page.syncStatus === 'edited' ||
    page.syncStatus === 'diverged';
  if (!differs) {
    db.prepare('DELETE FROM page_local_edits WHERE page_id = ?').run(page.id);
    return;
  }
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO page_local_edits (page_id, base_markdown, local_markdown, local_blocks_json, updated_at)
     VALUES (?, ?, ?, NULL, ?)
     ON CONFLICT(page_id) DO UPDATE SET
       base_markdown = excluded.base_markdown,
       local_markdown = excluded.local_markdown,
       updated_at = excluded.updated_at`,
  ).run(page.id, page.baseMarkdown, page.localMarkdown, now);
};

export function upsertPageRecord(db: DatabaseSync, page: PageRecord): void {
  withTransaction(db, () => {
    db.prepare(UPSERT_PAGE_SQL).run(...pageParams(page));
    db.prepare(
      `INSERT INTO page_bodies (page_id, remote_markdown, remote_block_map)
       VALUES (?, ?, NULL)
       ON CONFLICT(page_id) DO UPDATE SET remote_markdown = excluded.remote_markdown`,
    ).run(page.id, page.remoteMarkdown);
    syncLocalEditRow(db, page);
    const dbIds = [
      ...new Set([...extractDatabaseMarkerIds(page.remoteMarkdown), ...extractDatabaseMarkerIds(page.localMarkdown)]),
    ];
    syncPageDatabaseMarkersRecords(db, page.id, dbIds);
  });
}

export function touchPageViewedAtRecord(db: DatabaseSync, pageId: string, viewedAt: string): void {
  db.prepare('UPDATE pages SET viewed_at = ? WHERE id = ?').run(viewedAt, pageId);
}

export function setPageSyncErrorRecord(
  db: DatabaseSync,
  pageId: string,
  update: { status: SyncStatus; lastError: string | null; syncedAt: string },
): void {
  db.prepare('UPDATE pages SET sync_status = ?, last_error = ?, synced_at = ? WHERE id = ?').run(
    update.status,
    update.lastError,
    update.syncedAt,
    pageId,
  );
}

export function hasLocalEditRecord(db: DatabaseSync, pageId: string): boolean {
  return db.prepare('SELECT 1 AS hit FROM page_local_edits WHERE page_id = ?').get(pageId) !== undefined;
}

export interface PageVersionMeta {
  id: string;
  remoteVersion: number;
  syncStatus: SyncStatus;
  createdBy: string | null;
  isDatabaseRow: boolean;
  parentId: string | null;
}

const META_CHUNK_SIZE = 400;

export function getPageVersionMetas(db: DatabaseSync, ids: readonly string[]): Map<string, PageVersionMeta> {
  const result = new Map<string, PageVersionMeta>();
  if (ids.length === 0) return result;
  for (let start = 0; start < ids.length; start += META_CHUNK_SIZE) {
    const chunk = ids.slice(start, start + META_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT id, remote_version, sync_status, created_by, is_database_row, parent_id
         FROM pages WHERE id IN (${placeholders})`,
      )
      .all(...chunk);
    for (const row of rows) {
      const id = readStr(row, 'id');
      result.set(id, {
        id,
        remoteVersion: readNum(row, 'remote_version', 0),
        syncStatus: parseSyncStatus(row, 'sync_status'),
        createdBy: readOptStr(row, 'created_by'),
        isDatabaseRow: readNum(row, 'is_database_row', 0) === 1,
        parentId: readOptStr(row, 'parent_id'),
      });
    }
  }
  return result;
}

export function listExistingPageIds(db: DatabaseSync, ids: readonly string[]): Set<string> {
  const found = new Set<string>();
  if (ids.length === 0) return found;
  for (let start = 0; start < ids.length; start += META_CHUNK_SIZE) {
    const chunk = ids.slice(start, start + META_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = db.prepare(`SELECT id FROM pages WHERE id IN (${placeholders})`).all(...chunk);
    for (const row of rows) found.add(readStr(row, 'id'));
  }
  return found;
}

export function getPageSummaryRecord(db: DatabaseSync, id: string): PageSummaryRecord | undefined {
  const row = db.prepare('SELECT * FROM pages WHERE id = ?').get(id);
  return row ? parsePageSummaryRow(row) : undefined;
}

export function listPageSummaryRecords(db: DatabaseSync, includeRows = false): PageSummaryRecord[] {
  const sql = includeRows
    ? 'SELECT * FROM pages ORDER BY position ASC, title ASC'
    : 'SELECT * FROM pages WHERE is_database_row = 0 ORDER BY position ASC, title ASC';
  return db.prepare(sql).all().map(parsePageSummaryRow);
}

export function getPageRecord(db: DatabaseSync, id: string): PageRecord | undefined {
  const row = db.prepare(`${PAGE_JOIN_SQL} WHERE p.id = ?`).get(id);
  return row ? parsePageRow(row) : undefined;
}

export function listPageRecords(db: DatabaseSync, includeRows = false): PageRecord[] {
  const sql = includeRows
    ? `${PAGE_JOIN_SQL} ORDER BY p.position ASC, p.title ASC`
    : `${PAGE_JOIN_SQL} WHERE p.is_database_row = 0 ORDER BY p.position ASC, p.title ASC`;
  return db.prepare(sql).all().map(parsePageRow);
}

export function updatePageAgentHintRecord(db: DatabaseSync, pageId: string, agentHint: string): boolean {
  return Number(db.prepare('UPDATE pages SET agent_hint = ? WHERE id = ?').run(agentHint, pageId).changes) > 0;
}

export function updatePageSecretLockRecord(
  db: DatabaseSync,
  pageId: string,
  lock: 'none' | 'page' | 'branch',
): boolean {
  return Number(db.prepare('UPDATE pages SET secret_lock = ? WHERE id = ?').run(lock, pageId).changes) > 0;
}

export function updatePageFavoriteRecord(db: DatabaseSync, pageId: string, isFavorite: boolean): boolean {
  return (
    Number(db.prepare('UPDATE pages SET is_favorite = ? WHERE id = ?').run(isFavorite ? 1 : 0, pageId).changes) > 0
  );
}

export function getPageBacklinks(db: DatabaseSync, pageId: string): { id: string; title: string }[] {
  return db
    .prepare(
      `SELECT p.id, p.title FROM page_links l JOIN pages p ON p.id = l.from_page_id
       WHERE l.to_page_id = ? AND l.from_page_id != COALESCE((SELECT parent_id FROM pages WHERE id = ?), '')
       ORDER BY p.title ASC`,
    )
    .all(pageId, pageId)
    .map((row) => ({ id: readStr(row, 'id'), title: readStr(row, 'title') }));
}

export function getPageBreadcrumbs(
  db: DatabaseSync,
  pageId: string,
): { id: string; title: string; icon: string | null }[] {
  const chain: { id: string; title: string; icon: string | null }[] = [];
  const seen = new Set<string>();
  let current = getPageSummaryRecord(db, pageId);
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    chain.unshift({ id: current.id, title: current.title, icon: current.icon });
    current = current.parentId ? getPageSummaryRecord(db, current.parentId) : undefined;
  }
  return chain;
}

const matchesCaseInsensitive = (row: Record<string, unknown>, needle: string): boolean =>
  readStr(row, 'title').toLowerCase().includes(needle) || readStr(row, 'local_markdown').toLowerCase().includes(needle);

export function searchHumanPages(db: DatabaseSync, query: string, limit = 30, caseSensitive = false): PageRecord[] {
  const trimmed = query.trim();
  if (trimmed === '') return [];
  if (caseSensitive) {
    const sql =
      `${PAGE_JOIN_SQL} WHERE instr(p.title, ?) > 0` +
      " OR instr(COALESCE(e.local_markdown, b.remote_markdown, ''), ?) > 0" +
      ' ORDER BY p.is_database_row ASC, p.title ASC LIMIT ?';
    return db.prepare(sql).all(trimmed, trimmed, limit).map(parsePageRow);
  }
  const needle = trimmed.toLowerCase();
  const stmt = db.prepare(
    `SELECT p.id, p.title, COALESCE(e.local_markdown, b.remote_markdown, '') AS local_markdown
     FROM pages p
     LEFT JOIN page_bodies b ON b.page_id = p.id
     LEFT JOIN page_local_edits e ON e.page_id = p.id
     ORDER BY p.is_database_row ASC, p.title ASC`,
  );
  const matchedIds: string[] = [];
  for (const raw of stmt.iterate()) {
    if (!matchesCaseInsensitive(raw, needle)) continue;
    matchedIds.push(readStr(raw, 'id'));
    if (matchedIds.length >= limit) break;
  }
  return matchedIds.map((id) => getPageRecord(db, id)).filter((p): p is PageRecord => p !== undefined);
}
