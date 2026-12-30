import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { withTransaction } from './db.js';
import {
  parseJsonDatabaseSchema,
  parseJsonStringArray,
  readNum,
  readOptStr,
  readStr,
  type SqlRow,
} from './rowParsers.js';
import { aggregateSyncDbRowTargets, type SyncDbRowTarget } from './vaultMeta.js';
import { getPageSummaryRecord } from './vaultPages.js';
import { hasStorageTable } from './vaultPrivacy.js';
import type {
  DatabaseRecord,
  LinkTargetStatus,
  SyncExclusionRecord,
  SyncRunRecord,
  WorkspaceNavMeta,
} from './vaultTypes.js';

export function addExclusionRecord(db: DatabaseSync, pageId: string, reason = 'user'): void {
  db.prepare(
    `INSERT INTO sync_exclusions (page_id, reason, created_at)
     VALUES (?, ?, ?)
     ON CONFLICT(page_id) DO UPDATE SET reason = excluded.reason`,
  ).run(pageId, reason, new Date().toISOString());
}

export function removeExclusionRecord(db: DatabaseSync, pageId: string): boolean {
  return Number(db.prepare('DELETE FROM sync_exclusions WHERE page_id = ?').run(pageId).changes) > 0;
}

export function listExclusionRecords(db: DatabaseSync): SyncExclusionRecord[] {
  return db
    .prepare('SELECT * FROM sync_exclusions ORDER BY created_at DESC')
    .all()
    .map((row) => ({
      pageId: readStr(row, 'page_id'),
      reason: readStr(row, 'reason'),
      createdAt: readStr(row, 'created_at'),
    }));
}

export function isPageEffectivelyExcluded(db: DatabaseSync, pageId: string, ignoredRootId?: string | null): boolean {
  const excludedIds = new Set(listExclusionRecords(db).map((item) => item.pageId));
  if (excludedIds.size === 0) return false;
  if (pageId !== ignoredRootId && excludedIds.has(pageId)) return true;
  if (pageId === ignoredRootId) return false;
  const visited = new Set<string>();
  let current = getPageSummaryRecord(db, pageId);
  while (current && !visited.has(current.id)) {
    visited.add(current.id);
    if (current.id === ignoredRootId) return false;
    if (excludedIds.has(current.id)) return true;
    current = current.parentId ? getPageSummaryRecord(db, current.parentId) : undefined;
  }
  return false;
}

const parseRun = (row: SqlRow): SyncRunRecord => ({
  id: readStr(row, 'id'),
  startedAt: readStr(row, 'started_at'),
  finishedAt: readOptStr(row, 'finished_at'),
  mode: readStr(row, 'mode'),
  syncedCount: readNum(row, 'synced_count'),
  skippedCount: readNum(row, 'skipped_count'),
  divergedCount: readNum(row, 'diverged_count'),
  errorCount: readNum(row, 'error_count'),
});

export function listSyncRunRecords(db: DatabaseSync, limit = 20): SyncRunRecord[] {
  return db.prepare('SELECT * FROM sync_runs ORDER BY started_at DESC, id DESC LIMIT ?').all(limit).map(parseRun);
}

export function getLastCompletedScopeRun(db: DatabaseSync): SyncRunRecord | null {
  const row = db
    .prepare(
      `SELECT * FROM sync_runs WHERE mode = 'scope' AND finished_at IS NOT NULL
     ORDER BY finished_at DESC, started_at DESC, id DESC LIMIT 1`,
    )
    .get();
  return row ? parseRun(row) : null;
}

const mapLinkStatus = (syncStatus: string): LinkTargetStatus['status'] => {
  if (syncStatus === 'inaccessible' || syncStatus === 'deleted') return 'inaccessible';
  return syncStatus === 'error' ? 'error' : 'synced';
};

export function resolveLinkTargetStatuses(
  db: DatabaseSync,
  ids: readonly string[],
  isLocked: (id: string) => boolean = () => false,
): Record<string, LinkTargetStatus> {
  const result: Record<string, LinkTargetStatus> = {};
  for (const id of new Set(ids)) {
    const page = getPageSummaryRecord(db, id);
    if (!page) {
      result[id] = {
        id,
        status: 'unsynced',
        title: null,
        icon: null,
        parentId: null,
        isSecretLocked: false,
        lastError: null,
      };
      continue;
    }
    result[id] = {
      id,
      status: mapLinkStatus(page.syncStatus),
      title: page.title,
      icon: page.icon,
      parentId: page.parentId,
      isSecretLocked: isLocked(id),
      lastError: page.lastError,
    };
  }
  return result;
}

export function replacePageChildrenRecords(db: DatabaseSync, parentId: string, childIds: readonly string[]): void {
  withTransaction(db, () => {
    db.prepare('DELETE FROM page_children WHERE parent_id = ?').run(parentId);
    const ins = db.prepare('INSERT OR IGNORE INTO page_children (parent_id, child_id, position) VALUES (?, ?, ?)');
    childIds.forEach((childId, idx) => ins.run(parentId, childId, idx));
  });
}

export function pruneStalePageChildEdgesRecords(db: DatabaseSync, childId: string, nextParentId: string | null): void {
  if (nextParentId === null) {
    db.prepare('DELETE FROM page_children WHERE child_id = ?').run(childId);
    return;
  }
  db.prepare('DELETE FROM page_children WHERE child_id = ? AND parent_id <> ?').run(childId, nextParentId);
}

export function listDirectChildPageIds(db: DatabaseSync, parentId: string): string[] {
  const rows = db
    .prepare(
      `SELECT id FROM (
         SELECT id, position FROM pages WHERE parent_id = ? AND is_database_row = 0
         UNION
         SELECT child_id AS id, position FROM page_children WHERE parent_id = ?
       ) ORDER BY position ASC, id ASC`,
    )
    .all(parentId, parentId);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const row of rows) {
    const id = readStr(row, 'id');
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

const mapHostDatabase = (row: SqlRow, hostPageId: string): DatabaseRecord => {
  const bindBlockId = readOptStr(row, 'bind_block_id');
  const bindViewIds = readOptStr(row, 'bind_view_ids_json');
  const dbPageId = readOptStr(row, 'page_id');
  const dbBlockId = readOptStr(row, 'block_id');
  const dbViewIds = readOptStr(row, 'view_ids_json');
  const canFallbackView = dbPageId === hostPageId && (!dbBlockId || !bindBlockId || dbBlockId === bindBlockId);
  const viewIdsRaw = bindViewIds && bindViewIds !== '[]' ? bindViewIds : canFallbackView ? dbViewIds : null;
  return {
    id: readStr(row, 'id'),
    pageId: dbPageId,
    blockId: bindBlockId && bindBlockId !== '' ? bindBlockId : dbBlockId,
    viewIds: viewIdsRaw ? parseJsonStringArray(viewIdsRaw) : undefined,
    title: readStr(row, 'title'),
    schema: parseJsonDatabaseSchema(readStr(row, 'schema_json', '{}')),
    secretColumns: parseJsonStringArray(readStr(row, 'secret_columns_json', '[]')),
    syncedAt: readOptStr(row, 'synced_at'),
    revision: readNum(row, 'revision', 1),
  };
};

export function listDatabasesForHostPage(db: DatabaseSync, hostPageId: string): DatabaseRecord[] {
  return db
    .prepare(
      `SELECT d.*, pd.block_id AS bind_block_id, pd.view_ids_json AS bind_view_ids_json
       FROM databases d
       LEFT JOIN page_databases pd ON pd.database_id = d.id AND pd.page_id = ?
       WHERE d.id IN (
         SELECT id FROM databases WHERE page_id = ?
         UNION
         SELECT database_id FROM page_databases WHERE page_id = ?
       )
       ORDER BY d.title ASC, pd.block_id ASC`,
    )
    .all(hostPageId, hostPageId, hostPageId)
    .map((row) => mapHostDatabase(row, hostPageId));
}

export function listDatabaseRowIdsForHostPage(db: DatabaseSync, hostPageId: string): SyncDbRowTarget[] {
  const withFlags = hasStorageTable(db, 'database_row_flags');
  const flagCols = withFlags ? ', f.has_body_content, f.has_discussions' : '';
  const flagJoin = withFlags
    ? 'LEFT JOIN database_row_flags f ON f.database_id = r.database_id AND f.row_id = r.id'
    : '';
  const rows = db
    .prepare(
      `SELECT r.page_id, r.database_id, r.remote_edited_at${flagCols}
       FROM database_rows r
       ${flagJoin}
       WHERE r.database_id IN (
         SELECT id FROM databases WHERE page_id = ?
         UNION
         SELECT database_id FROM page_databases WHERE page_id = ?
       )`,
    )
    .all(hostPageId, hostPageId);
  return aggregateSyncDbRowTargets(rows);
}

const EMPTY_NAV: WorkspaceNavMeta = { favoriteIds: [], sharedRootIds: [], privateRootIds: [] };

const WorkspaceNavSchema = z.object({
  favoriteIds: z.array(z.string()).catch([]),
  sharedRootIds: z.array(z.string()).catch([]),
  privateRootIds: z.array(z.string()).catch([]),
});

export function getWorkspaceNavMeta(db: DatabaseSync): WorkspaceNavMeta {
  const row = db.prepare("SELECT value_json FROM workspace_meta WHERE key = 'nav'").get();
  if (!row) return { favoriteIds: [], sharedRootIds: [], privateRootIds: [] };
  try {
    const parsed: unknown = JSON.parse(readStr(row, 'value_json', '{}'));
    const result = WorkspaceNavSchema.safeParse(parsed);
    return result.success ? result.data : EMPTY_NAV;
  } catch {
    return EMPTY_NAV;
  }
}

export function listPageBranchIds(db: DatabaseSync, rootId: string): string[] {
  return db
    .prepare(
      `WITH RECURSIVE branch(id) AS (SELECT ? UNION SELECT p.id FROM pages p JOIN branch b ON p.parent_id = b.id)
       SELECT id FROM branch`,
    )
    .all(rootId)
    .map((row) => readStr(row, 'id'));
}

export function replaceLinksForPage(db: DatabaseSync, fromPageId: string, targets: readonly string[]): void {
  withTransaction(db, () => {
    db.prepare('DELETE FROM page_links WHERE from_page_id = ?').run(fromPageId);
    const stmt = db.prepare('INSERT OR IGNORE INTO page_links (from_page_id, to_page_id) VALUES (?, ?)');
    for (const target of targets) {
      if (target !== fromPageId) stmt.run(fromPageId, target);
    }
  });
}

export function computeExcludedPageIds(db: DatabaseSync): Set<string> {
  const excludedSeeds = new Set(listExclusionRecords(db).map((item) => item.pageId));
  if (excludedSeeds.size === 0) return new Set();
  const parentById = new Map<string, string | null>();
  for (const row of db.prepare('SELECT id, parent_id FROM pages').all()) {
    parentById.set(readStr(row, 'id'), readOptStr(row, 'parent_id'));
  }
  const excluded = new Set<string>(excludedSeeds);
  for (const startId of parentById.keys()) {
    const visited = new Set<string>();
    let current: string | null | undefined = startId;
    while (current && !visited.has(current)) {
      if (excluded.has(current)) {
        excluded.add(startId);
        break;
      }
      visited.add(current);
      current = parentById.get(current);
    }
  }
  return excluded;
}

export function setWorkspaceNavMeta(db: DatabaseSync, nav: WorkspaceNavMeta): void {
  db.prepare(
    `INSERT INTO workspace_meta (key, value_json, updated_at)
     VALUES ('nav', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
  ).run(JSON.stringify(nav), new Date().toISOString());
}
