import type { DatabaseSync } from 'node:sqlite';
import { withTransaction } from './db.js';
import { readBool, readNum, readOptStr, readStr } from './rowParsers.js';
import { hasStorageTable } from './vaultPrivacy.js';
import type { PageCommentRecord, PageDiscussionRecord } from './vaultTypes.js';

export function replacePageDiscussionsRecords(
  db: DatabaseSync,
  pageId: string,
  discussions: readonly PageDiscussionRecord[],
): void {
  if (!hasStorageTable(db, 'page_discussions') || !hasStorageTable(db, 'page_comments')) return;
  withTransaction(db, () => {
    db.prepare('DELETE FROM page_comments WHERE page_id = ?').run(pageId);
    db.prepare('DELETE FROM page_discussions WHERE page_id = ?').run(pageId);
    const insDisc = db.prepare(
      `INSERT INTO page_discussions (id, page_id, block_id, context, resolved, position)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         block_id = excluded.block_id,
         context = excluded.context,
         resolved = excluded.resolved,
         position = excluded.position
       WHERE page_discussions.page_id = excluded.page_id`,
    );
    const findDiscOwner = db.prepare('SELECT page_id FROM page_discussions WHERE id = ?');
    const insComm = db.prepare(
      `INSERT INTO page_comments (id, discussion_id, page_id, author_id, author_name, markdown, created_at, edited_at,
         position)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         discussion_id = excluded.discussion_id,
         author_id = excluded.author_id,
         author_name = excluded.author_name,
         markdown = excluded.markdown,
         created_at = excluded.created_at,
         edited_at = excluded.edited_at,
         position = excluded.position
       WHERE page_comments.page_id = excluded.page_id`,
    );
    discussions.forEach((disc, dIdx) => {
      if (disc.comments.length === 0) return;
      const existingOwner = findDiscOwner.get(disc.id);
      if (existingOwner && readStr(existingOwner, 'page_id') !== pageId) return;
      insDisc.run(
        disc.id,
        pageId,
        disc.blockId,
        disc.context,
        disc.resolved ? 1 : 0,
        Number.isInteger(disc.position) ? disc.position : dIdx,
      );
      disc.comments.forEach((comment, cIdx) => {
        insComm.run(
          comment.id,
          disc.id,
          pageId,
          comment.authorId,
          comment.authorName,
          comment.markdown,
          comment.createdAt,
          comment.editedAt,
          Number.isInteger(comment.position) ? comment.position : cIdx,
        );
      });
    });
    markPageCommentsSyncedRecord(db, pageId);
  });
}

export function hasSyncedCommentsRecord(db: DatabaseSync, pageId: string): boolean {
  if (!hasStorageTable(db, 'page_comment_sync')) return false;
  return Boolean(
    db.prepare("SELECT 1 FROM page_comment_sync WHERE page_id = ? AND synced_at != 'incomplete'").get(pageId),
  );
}

export function hasIncompleteCommentSyncRecord(db: DatabaseSync, pageId: string): boolean {
  if (!hasStorageTable(db, 'page_comment_sync')) return false;
  return Boolean(
    db.prepare("SELECT 1 FROM page_comment_sync WHERE page_id = ? AND synced_at = 'incomplete'").get(pageId),
  );
}

function setCommentSync(db: DatabaseSync, pageId: string, syncedAt: string): void {
  if (!hasStorageTable(db, 'page_comment_sync')) return;
  db.prepare(
    `INSERT INTO page_comment_sync (page_id, synced_at)
     VALUES (?, ?)
     ON CONFLICT(page_id) DO UPDATE SET synced_at = excluded.synced_at`,
  ).run(pageId, syncedAt);
}

export function markPageCommentsSyncedRecord(db: DatabaseSync, pageId: string): void {
  setCommentSync(db, pageId, new Date().toISOString());
}

export function markPageCommentsIncompleteRecord(db: DatabaseSync, pageId: string): void {
  setCommentSync(db, pageId, 'incomplete');
}

export function listPagesMissingCommentSyncRecords(
  db: DatabaseSync,
  opts?: { limit?: number; onlyRegularPages?: boolean; onlyDbRows?: boolean; onlyBoardRows?: boolean },
): { id: string; isDatabaseRow: boolean }[] {
  if (!hasStorageTable(db, 'page_comment_sync')) return [];
  const filters: string[] = [];
  if (opts?.onlyRegularPages) filters.push('AND p.is_database_row = 0');
  if (opts?.onlyDbRows) filters.push('AND p.is_database_row = 1');
  if (opts?.onlyBoardRows) {
    filters.push(
      `AND p.is_database_row = 1
       AND EXISTS (SELECT 1 FROM database_views v WHERE v.database_id = p.database_id AND v.type = 'board')`,
    );
  }
  const limitVal =
    opts?.limit !== undefined && Number.isFinite(opts.limit) && opts.limit > 0 ? Math.floor(opts.limit) : null;
  const sql =
    `SELECT p.id, p.is_database_row FROM pages p
     LEFT JOIN page_comment_sync s ON s.page_id = p.id
     WHERE (s.page_id IS NULL OR s.synced_at = 'incomplete')
       AND p.sync_status IN ('synced', 'edited', 'diverged') ${filters.join(' ')}
     ORDER BY p.is_favorite DESC, p.is_database_row ASC, COALESCE(p.remote_edited_at, '') DESC` +
    (limitVal !== null ? ' LIMIT ?' : '');
  const rows = limitVal !== null ? db.prepare(sql).all(limitVal) : db.prepare(sql).all();
  return rows.map((row) => ({ id: readStr(row, 'id'), isDatabaseRow: readBool(row, 'is_database_row') }));
}

export function countCommentsForPagesRecord(
  db: DatabaseSync,
  pageIds: readonly string[],
): Record<string, { open: number; total: number }> {
  if (!hasStorageTable(db, 'page_discussions') || !hasStorageTable(db, 'page_comments')) return {};
  const unique = [...new Set(pageIds.filter(Boolean))];
  if (unique.length === 0) return {};
  const out: Record<string, { open: number; total: number }> = {};
  for (let start = 0; start < unique.length; start += 500) {
    const chunk = unique.slice(start, start + 500);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT d.page_id AS page_id,
                COUNT(c.id) AS total_cnt,
                SUM(CASE WHEN d.resolved = 0 THEN 1 ELSE 0 END) AS open_cnt
         FROM page_discussions d
         JOIN page_comments c ON c.discussion_id = d.id
         WHERE d.page_id IN (${placeholders})
         GROUP BY d.page_id`,
      )
      .all(...chunk);
    for (const row of rows) {
      const total = readNum(row, 'total_cnt');
      if (total <= 0) continue;
      out[readStr(row, 'page_id')] = { open: readNum(row, 'open_cnt'), total };
    }
  }
  return out;
}

export function listPageDiscussionsRecords(db: DatabaseSync, pageId: string): PageDiscussionRecord[] {
  if (!hasStorageTable(db, 'page_discussions') || !hasStorageTable(db, 'page_comments')) return [];
  const discRows = db
    .prepare(
      `SELECT id, page_id, block_id, context, resolved, position
       FROM page_discussions
       WHERE page_id = ?
       ORDER BY position ASC, id ASC`,
    )
    .all(pageId);
  if (discRows.length === 0) return [];
  const commentRows = db
    .prepare(
      `SELECT id, discussion_id, page_id, author_id, author_name, markdown, created_at, edited_at, position
       FROM page_comments
       WHERE page_id = ?
       ORDER BY discussion_id ASC, position ASC, created_at ASC, id ASC`,
    )
    .all(pageId);
  const byDisc = new Map<string, PageCommentRecord[]>();
  for (const row of commentRows) {
    const discId = readStr(row, 'discussion_id');
    const list = byDisc.get(discId) ?? [];
    list.push({
      id: readStr(row, 'id'),
      discussionId: discId,
      pageId: readStr(row, 'page_id'),
      authorId: readOptStr(row, 'author_id'),
      authorName: readOptStr(row, 'author_name'),
      markdown: readStr(row, 'markdown'),
      createdAt: readOptStr(row, 'created_at'),
      editedAt: readOptStr(row, 'edited_at'),
      position: readNum(row, 'position'),
    });
    byDisc.set(discId, list);
  }
  return discRows.map((row) => {
    const id = readStr(row, 'id');
    return {
      id,
      pageId: readStr(row, 'page_id'),
      blockId: readOptStr(row, 'block_id'),
      context: readOptStr(row, 'context'),
      resolved: readBool(row, 'resolved'),
      position: readNum(row, 'position'),
      comments: byDisc.get(id) ?? [],
    };
  });
}
