import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { withTransaction } from './db.js';
import { readEnum, readNum, readOptStr, readStr, type SqlRow } from './rowParsers.js';
import type { PageRevisionRecord } from './vaultTypes.js';

const REVISION_SOURCES = ['sync', 'local-edit'] as const;
const MAX_REVISIONS_PER_PAGE = 50;

const mapRevision = (row: SqlRow): PageRevisionRecord => ({
  id: readStr(row, 'id'),
  pageId: readStr(row, 'page_id'),
  source: readEnum(row, 'source', REVISION_SOURCES, 'sync'),
  remoteVersion: readNum(row, 'remote_version'),
  author: readOptStr(row, 'author'),
  markdown: readStr(row, 'markdown'),
  createdAt: readStr(row, 'created_at'),
});

export interface RecordRevisionInput extends Omit<PageRevisionRecord, 'id'> {
  id?: string;
  prevMarkdown?: string;
  prevVersion?: number;
  prevAuthor?: string | null;
  prevCreatedAt?: string | null;
}

const isDuplicateRevision = (
  latest: { markdown: string; source: string } | null,
  entry: RecordRevisionInput,
): boolean => {
  if (latest === null && entry.prevMarkdown === undefined) return true;
  if (entry.source === 'local-edit' && entry.prevMarkdown !== undefined) {
    if (latest !== null && latest.source === 'local-edit' && latest.markdown === entry.markdown) return true;
    return entry.prevMarkdown === entry.markdown;
  }
  return latest !== null ? latest.markdown === entry.markdown : entry.prevMarkdown === entry.markdown;
};

export function recordPageRevision(db: DatabaseSync, entry: RecordRevisionInput): PageRevisionRecord | null {
  return withTransaction(db, () => {
    const latestRow = db
      .prepare(
        'SELECT markdown, source FROM page_revisions WHERE page_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1',
      )
      .get(entry.pageId);
    const latest = latestRow
      ? { markdown: readStr(latestRow, 'markdown'), source: readStr(latestRow, 'source') }
      : null;
    const latestMd = latest ? latest.markdown : null;
    if (isDuplicateRevision(latest, entry)) return null;

    if (latestMd === null && entry.prevMarkdown !== undefined) {
      db.prepare(
        `INSERT INTO page_revisions (id, page_id, source, remote_version, author, markdown, created_at)
         VALUES (?, ?, 'sync', ?, ?, ?, ?)`,
      ).run(
        randomUUID(),
        entry.pageId,
        entry.prevVersion ?? 0,
        entry.prevAuthor ?? null,
        entry.prevMarkdown,
        entry.prevCreatedAt ?? entry.createdAt,
      );
    }

    const id = entry.id ?? randomUUID();
    db.prepare(
      `INSERT INTO page_revisions (id, page_id, source, remote_version, author, markdown, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, entry.pageId, entry.source, entry.remoteVersion, entry.author, entry.markdown, entry.createdAt);
    db.prepare(
      `DELETE FROM page_revisions
       WHERE page_id = ? AND id NOT IN (
         SELECT id FROM page_revisions WHERE page_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?
       )`,
    ).run(entry.pageId, entry.pageId, MAX_REVISIONS_PER_PAGE);
    return {
      id,
      pageId: entry.pageId,
      source: entry.source,
      remoteVersion: entry.remoteVersion,
      author: entry.author,
      markdown: entry.markdown,
      createdAt: entry.createdAt,
    };
  });
}

export function listPageRevisionRecords(
  db: DatabaseSync,
  pageId: string,
  limit = MAX_REVISIONS_PER_PAGE,
): PageRevisionRecord[] {
  return db
    .prepare('SELECT * FROM page_revisions WHERE page_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?')
    .all(pageId, limit)
    .map(mapRevision);
}
