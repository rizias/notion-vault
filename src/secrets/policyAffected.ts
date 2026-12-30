import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { decodeMarkdownDestination } from '../markdown/index.js';

const IdRowSchema = z.object({ id: z.string() });
const PageIdRowSchema = z.object({ page_id: z.string().nullable() });
const FromPageRowSchema = z.object({ from_page_id: z.string() });
const AssetMetaRowSchema = z.object({ page_id: z.string(), sha256: z.string().nullable() });
const AssetSiblingRowSchema = z.object({ id: z.string(), page_id: z.string() });
const PageBodyRowSchema = z.object({ id: z.string(), body: z.string() });

const enqueueUnseen = (ids: readonly { id: string }[], affected: Set<string>, queue: string[]): void => {
  for (const row of ids) {
    if (affected.has(row.id)) continue;
    affected.add(row.id);
    queue.push(row.id);
  }
};

export function collectLockAffectedPages(
  db: DatabaseSync,
  pageId: string,
): { affected: Set<string>; refs: Set<string> } {
  const affected = new Set<string>([pageId]);
  const queue: string[] = [pageId];
  const childStmt = db.prepare('SELECT id FROM pages WHERE parent_id = ?');
  const dbRowsStmt = db.prepare(
    `SELECT DISTINCT dr.page_id AS id FROM database_rows dr
       JOIN databases d ON d.id = dr.database_id WHERE d.page_id = ?
     UNION SELECT DISTINCT p.id FROM pages p
       JOIN databases d ON d.id = p.database_id WHERE d.page_id = ?
     UNION SELECT DISTINCT dr.page_id AS id FROM database_rows dr
       JOIN page_databases pd ON pd.database_id = dr.database_id WHERE pd.page_id = ?
     UNION SELECT DISTINCT p.id FROM pages p
       JOIN page_databases pd ON pd.database_id = p.database_id WHERE pd.page_id = ?`,
  );
  let head = 0;
  while (head < queue.length) {
    const cur = queue[head++];
    if (!cur) continue;
    enqueueUnseen(z.array(IdRowSchema).parse(childStmt.all(cur)), affected, queue);
    enqueueUnseen(z.array(IdRowSchema).parse(dbRowsStmt.all(cur, cur, cur, cur)), affected, queue);
  }
  const refs = new Set<string>();
  const refStmt = db.prepare('SELECT from_page_id FROM page_links WHERE to_page_id = ?');
  const parentStmt = db.prepare('SELECT parent_id AS page_id FROM pages WHERE id = ?');
  for (const id of affected) {
    for (const r of z.array(FromPageRowSchema).parse(refStmt.all(id))) refs.add(r.from_page_id);
    const parentRow = PageIdRowSchema.safeParse(parentStmt.get(id));
    if (parentRow.success && parentRow.data.page_id && !affected.has(parentRow.data.page_id)) {
      refs.add(parentRow.data.page_id);
    }
  }
  return { affected, refs };
}

const decodeAssetRefId = (raw: string): string => {
  try {
    return decodeURIComponent(raw).toLowerCase();
  } catch {
    return raw.toLowerCase();
  }
};

const bodyReferencesAnyAsset = (body: string, needleIdsLower: ReadonlySet<string>): boolean => {
  const decoded = decodeMarkdownDestination(body);
  for (const match of decoded.matchAll(/nvault-asset:\/\/([^)\s?#"'<>]+)/gi)) {
    if (match[1] && needleIdsLower.has(decodeAssetRefId(match[1]))) return true;
  }
  return false;
};

export function collectAssetAffectedPages(db: DatabaseSync, assetId: string): Set<string> {
  const parsed = AssetMetaRowSchema.safeParse(
    db.prepare('SELECT page_id, sha256 FROM assets WHERE id = ?').get(assetId),
  );
  const affectedAssetIds = new Set<string>([assetId.toLowerCase()]);
  const affectedPages = new Set<string>();
  if (!parsed.success) return affectedPages;
  affectedPages.add(parsed.data.page_id);
  if (parsed.data.sha256) {
    const siblings = z
      .array(AssetSiblingRowSchema)
      .parse(db.prepare('SELECT id, page_id FROM assets WHERE sha256 = ?').all(parsed.data.sha256));
    for (const sib of siblings) {
      affectedAssetIds.add(sib.id.toLowerCase());
      affectedPages.add(sib.page_id);
    }
  }
  const refRows = z.array(PageBodyRowSchema).parse(
    db
      .prepare(
        `SELECT p.id, COALESCE(e.local_markdown, b.remote_markdown, '') AS body
           FROM pages p
           LEFT JOIN page_bodies b ON b.page_id = p.id
           LEFT JOIN page_local_edits e ON e.page_id = p.id
           WHERE instr(lower(COALESCE(e.local_markdown, b.remote_markdown, '')), 'nvault-asset') > 0
              OR instr(COALESCE(e.local_markdown, b.remote_markdown, ''), '&') > 0`,
      )
      .all(),
  );
  for (const row of refRows) {
    if (bodyReferencesAnyAsset(row.body, affectedAssetIds)) affectedPages.add(row.id);
  }
  return affectedPages;
}

const unionAssetsForPages = (db: DatabaseSync, pageIds: ReadonlySet<string>, target: Set<string>): void => {
  const stmt = db.prepare('SELECT id FROM assets WHERE page_id = ?');
  for (const pid of pageIds) {
    for (const asset of z.array(IdRowSchema).parse(stmt.all(pid))) {
      for (const hit of collectAssetAffectedPages(db, asset.id)) target.add(hit);
    }
  }
};

export function collectHiddenBlockAffectedPages(db: DatabaseSync, pageId: string, blockId: string): Set<string> {
  const affected = new Set<string>([pageId]);
  const blockAssets = z
    .array(IdRowSchema)
    .parse(
      db
        .prepare('SELECT id FROM assets WHERE page_id = ? AND (block_id = ? OR owner_block_id = ?)')
        .all(pageId, blockId, blockId),
    );
  for (const asset of blockAssets) {
    for (const pid of collectAssetAffectedPages(db, asset.id)) affected.add(pid);
  }
  const dbRows = z.array(IdRowSchema).parse(
    db
      .prepare(
        `SELECT id FROM databases WHERE page_id = ? AND block_id = ?
           UNION SELECT database_id AS id FROM page_databases WHERE page_id = ? AND block_id = ?`,
      )
      .all(pageId, blockId, pageId, blockId),
  );
  for (const row of dbRows) {
    const dbPages = collectDatabaseAffectedPages(db, row.id);
    for (const pid of dbPages) {
      affected.add(pid);
      const lockPages = collectLockAffectedPages(db, pid);
      for (const id of lockPages.affected) affected.add(id);
      for (const id of lockPages.refs) affected.add(id);
      unionAssetsForPages(db, lockPages.affected, affected);
    }
  }
  return affected;
}

export function collectDatabaseAffectedPages(db: DatabaseSync, databaseId: string): Set<string> {
  const rowPageIds = z
    .array(IdRowSchema)
    .parse(
      db
        .prepare(
          `SELECT id FROM pages WHERE database_id = ?
           UNION SELECT page_id AS id FROM database_rows WHERE database_id = ?`,
        )
        .all(databaseId, databaseId),
    )
    .map((r) => r.id);
  const affected = new Set<string>(rowPageIds);
  const refs = z.array(FromPageRowSchema).parse(
    db
      .prepare(
        `SELECT DISTINCT from_page_id FROM page_links
           WHERE to_page_id IN (
             SELECT id FROM pages WHERE database_id = ?
             UNION SELECT page_id FROM database_rows WHERE database_id = ?
           )`,
      )
      .all(databaseId, databaseId),
  );
  for (const r of refs) affected.add(r.from_page_id);
  return affected;
}

export function collectExistingDatabaseAffectedPages(db: DatabaseSync, databaseId: string): Set<string> {
  const affected = new Set<string>(
    z
      .array(IdRowSchema)
      .parse(
        db
          .prepare(
            `SELECT id FROM pages WHERE database_id = ?
             UNION SELECT r.page_id AS id FROM database_rows r
             JOIN pages p ON p.id = r.page_id
             WHERE r.database_id = ?`,
          )
          .all(databaseId, databaseId),
      )
      .map((r) => r.id),
  );
  const refs = z.array(FromPageRowSchema).parse(
    db
      .prepare(
        `SELECT DISTINCT from_page_id FROM page_links
           WHERE to_page_id IN (
             SELECT id FROM pages WHERE database_id = ?
             UNION SELECT page_id FROM database_rows WHERE database_id = ?
           )`,
      )
      .all(databaseId, databaseId),
  );
  for (const r of refs) affected.add(r.from_page_id);
  return affected;
}
