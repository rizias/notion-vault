import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { withTransaction } from './db.js';
import { parseJsonDatabaseSchema, parseJsonStringArray, readBool, readNum, readOptStr, readStr } from './rowParsers.js';
import { hasStorageTable } from './vaultPrivacy.js';
import type {
  DatabaseRecord,
  DatabaseSchemaColumn,
  DatabaseViewConfig,
  DatabaseViewFilterRule,
  PageLayoutMeta,
} from './vaultTypes.js';

const ViewPropertySchema = z.object({
  property: z.string(),
  visible: z.boolean(),
  width: z.number().positive().optional(),
  wrap: z.boolean().optional(),
});

const ViewSortSchema = z.object({
  property: z.string(),
  direction: z.enum(['ascending', 'descending']),
});

const ViewFilterRuleSchema: z.ZodType<DatabaseViewFilterRule> = z.lazy(() =>
  z.object({
    property: z.string().optional(),
    operator: z.string().optional(),
    value: z.unknown().optional(),
    and: z.array(ViewFilterRuleSchema).optional(),
    or: z.array(ViewFilterRuleSchema).optional(),
  }),
);

const ViewGroupBySchema = z.object({
  property: z.string(),
  hideEmptyGroups: z.boolean().optional(),
  manualOrder: z.array(z.string()).optional(),
  hiddenValues: z.array(z.string()).optional(),
  statusGroupBy: z.enum(['option', 'group']).optional(),
  colorColumns: z.boolean().optional(),
});

const ViewConfigBodySchema = z.object({
  properties: z.array(ViewPropertySchema).catch([]),
  wrapCells: z.boolean().catch(true),
  sorts: z.array(ViewSortSchema).catch([]),
  filter: ViewFilterRuleSchema.nullable().catch(null),
  groupBy: ViewGroupBySchema.nullable().catch(null),
  cardSize: z.enum(['small', 'medium', 'large']).optional(),
  pageSort: z.array(z.string()).optional(),
});

const parseJsonUnknown = (raw: string): unknown => {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
};

export function replaceDatabaseViewsRecords(
  db: DatabaseSync,
  databaseId: string,
  views: readonly DatabaseViewConfig[],
): void {
  if (!hasStorageTable(db, 'database_views')) return;
  withTransaction(db, () => {
    db.prepare('DELETE FROM database_views WHERE database_id = ?').run(databaseId);
    const ins = db.prepare(
      `INSERT INTO database_views (database_id, view_id, position, name, type, config_json)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    views.forEach((view, idx) => {
      const configBody = {
        properties: view.properties,
        wrapCells: view.wrapCells,
        sorts: view.sorts,
        filter: view.filter,
        groupBy: view.groupBy,
        ...(view.cardSize ? { cardSize: view.cardSize } : {}),
        ...(view.pageSort && view.pageSort.length > 0 ? { pageSort: view.pageSort } : {}),
      };
      ins.run(
        databaseId,
        view.id,
        Number.isInteger(view.position) ? view.position : idx,
        view.name,
        view.type,
        JSON.stringify(configBody),
      );
    });
  });
}

export function listDatabaseViewsRecords(db: DatabaseSync, databaseId: string): DatabaseViewConfig[] {
  if (!hasStorageTable(db, 'database_views')) return [];
  const rows = db
    .prepare(
      `SELECT view_id, position, name, type, config_json
       FROM database_views
       WHERE database_id = ?
       ORDER BY position ASC, view_id ASC`,
    )
    .all(databaseId);
  return rows.map((row) => {
    const parsed = ViewConfigBodySchema.parse(parseJsonUnknown(readStr(row, 'config_json', '{}')) ?? {});
    return {
      id: readStr(row, 'view_id'),
      position: readNum(row, 'position'),
      name: readStr(row, 'name'),
      type: readStr(row, 'type', 'table'),
      ...parsed,
    };
  });
}

export function upsertPageLayoutRecord(db: DatabaseSync, pageId: string, layout: PageLayoutMeta): void {
  if (!hasStorageTable(db, 'page_layouts')) return;
  db.prepare(
    `INSERT INTO page_layouts (page_id, page_type, is_full_width)
     VALUES (?, ?, ?)
     ON CONFLICT(page_id) DO UPDATE SET
       page_type = excluded.page_type,
       is_full_width = excluded.is_full_width`,
  ).run(pageId, layout.pageType, layout.isFullWidth ? 1 : 0);
}

export function getPageLayoutRecord(db: DatabaseSync, pageId: string): PageLayoutMeta | undefined {
  if (!hasStorageTable(db, 'page_layouts')) return undefined;
  const row = db.prepare('SELECT page_type, is_full_width FROM page_layouts WHERE page_id = ?').get(pageId);
  if (!row) return undefined;
  const rawType = readStr(row, 'page_type', 'page');
  return {
    pageType: rawType === 'collection_view_page' ? 'collection_view_page' : 'page',
    isFullWidth: readBool(row, 'is_full_width'),
  };
}

export function listDbRowDescendantIds(db: DatabaseSync): Set<string> {
  const rows = db
    .prepare(
      `WITH RECURSIVE under_row(id) AS (
         SELECT id FROM pages WHERE is_database_row = 1
         UNION
         SELECT p.id FROM pages p JOIN under_row u ON p.parent_id = u.id
       )
       SELECT id FROM under_row`,
    )
    .all();
  return new Set(rows.map((row) => readStr(row, 'id')).filter(Boolean));
}

export function listScopeRootIds(db: DatabaseSync): Set<string> {
  const rows = db.prepare('SELECT root_page_id FROM scopes').all();
  return new Set(rows.map((row) => readStr(row, 'root_page_id')).filter(Boolean));
}

export function listDatabasesMissingViewsRecords(db: DatabaseSync): DatabaseRecord[] {
  if (!hasStorageTable(db, 'database_views')) return [];
  const rows = db
    .prepare(
      `SELECT d.id, d.page_id, d.block_id, d.view_ids_json, d.title, d.schema_json, d.secret_columns_json,
              d.synced_at, d.revision,
              (SELECT pd.block_id FROM page_databases pd
               WHERE pd.database_id = d.id AND pd.block_id <> '' LIMIT 1) AS fallback_block_id,
              (SELECT pd.view_ids_json FROM page_databases pd
               WHERE pd.database_id = d.id AND pd.view_ids_json IS NOT NULL AND pd.view_ids_json NOT IN ('', '[]')
               LIMIT 1) AS fallback_view_ids_json
       FROM databases d
       LEFT JOIN (SELECT DISTINCT database_id FROM database_views) v ON v.database_id = d.id
       WHERE v.database_id IS NULL
       ORDER BY d.id ASC`,
    )
    .all();
  return rows.map((row) => {
    const dbViewIds = readOptStr(row, 'view_ids_json');
    const fbViewIds = readOptStr(row, 'fallback_view_ids_json');
    const effectiveViewIds = dbViewIds && dbViewIds !== '[]' ? dbViewIds : fbViewIds;
    const dbBlockId = readOptStr(row, 'block_id');
    const effectiveBlockId = dbBlockId && dbBlockId !== '' ? dbBlockId : readOptStr(row, 'fallback_block_id');
    return {
      id: readStr(row, 'id'),
      pageId: readOptStr(row, 'page_id'),
      blockId: effectiveBlockId,
      viewIds: effectiveViewIds ? parseJsonStringArray(effectiveViewIds) : [],
      title: readStr(row, 'title'),
      schema: parseJsonDatabaseSchema(readStr(row, 'schema_json', '{}')),
      secretColumns: parseJsonStringArray(readStr(row, 'secret_columns_json', '[]')),
      syncedAt: readOptStr(row, 'synced_at'),
      revision: readNum(row, 'revision', 1),
    };
  });
}

export function updateDatabaseSchemaAndViewsRecord(
  db: DatabaseSync,
  databaseId: string,
  schema: Record<string, DatabaseSchemaColumn>,
  views: readonly DatabaseViewConfig[],
  viewIds?: readonly string[],
): void {
  if (!hasStorageTable(db, 'database_views')) return;
  withTransaction(db, () => {
    if (viewIds && viewIds.length > 0) {
      db.prepare('UPDATE databases SET schema_json = ?, view_ids_json = ? WHERE id = ?').run(
        JSON.stringify(schema),
        JSON.stringify(viewIds),
        databaseId,
      );
    } else {
      db.prepare('UPDATE databases SET schema_json = ? WHERE id = ?').run(JSON.stringify(schema), databaseId);
    }
    replaceDatabaseViewsRecords(db, databaseId, views);
  });
}
