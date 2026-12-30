import type { DatabaseSync } from 'node:sqlite';
import { isDatabaseTitleColumnSecret } from '../secrets/redactionCore.js';
import type { LockedStateSnapshot } from '../secrets/policy.js';
import { readStr } from '../storage/rowParsers.js';
import { listHiddenBlockIdSet, listPageBlockRecords, listRemotePageBlockRecords } from '../storage/vaultBlocks.js';
import { getPageRecord } from '../storage/vaultPages.js';
import { hasStorageTable } from '../storage/vaultPrivacy.js';

export interface PrecomputedCleanRestrictions {
  restrictedPageIds: Set<string>;
  restrictedTitlePageIds: Set<string>;
  restrictedTitles: string[];
  restrictedTitlesLower: string[];
}

const hasMissingOrEmptyHidden = (
  hiddenIds: ReadonlySet<string>,
  blocks: readonly { blockId: string; markdown: string }[],
): boolean => {
  const byId = new Map(blocks.map((b) => [b.blockId, b.markdown.replace(/\r\n/g, '\n').trim()]));
  for (const id of hiddenIds) {
    const md = byId.get(id);
    if (md === undefined || md === '') return true;
  }
  return false;
};

const blocksCoverHiddenIds = (
  hiddenIds: ReadonlySet<string>,
  blocks: readonly { blockId: string; markdown: string }[],
  normText: string,
): boolean => {
  if (blocks.length === 0 || hasMissingOrEmptyHidden(hiddenIds, blocks)) return false;
  const joined = blocks.map((b) => b.markdown.replace(/\r\n/g, '\n')).join('\n\n');
  if (normText === joined) return true;
  return [...hiddenIds].every((id) => {
    const hit = blocks.find((b) => b.blockId === id);
    const trimmed = hit ? hit.markdown.replace(/\r\n/g, '\n').trim() : '';
    return trimmed !== '' && normText.includes(trimmed);
  });
};

export const hasUnresolvedCleanHiddenBlocks = (db: DatabaseSync, pageId: string, normText: string): boolean => {
  const hiddenIds = listHiddenBlockIdSet(db, pageId);
  if (hiddenIds.size === 0) return false;
  const local = listPageBlockRecords(db, pageId);
  if (local.length > 0) return !blocksCoverHiddenIds(hiddenIds, local, normText);
  const remote = listRemotePageBlockRecords(db, pageId);
  return !blocksCoverHiddenIds(hiddenIds, remote, normText);
};

const collectUnresolvedHiddenBlockPages = (db: DatabaseSync, target: Set<string>): void => {
  if (!hasStorageTable(db, 'hidden_blocks')) return;
  for (const row of db.prepare('SELECT DISTINCT page_id FROM hidden_blocks').all()) {
    const pid = readStr(row, 'page_id');
    if (!pid || target.has(pid)) continue;
    const page = getPageRecord(db, pid);
    if (page && hasUnresolvedCleanHiddenBlocks(db, pid, page.localMarkdown.replace(/\r\n/g, '\n'))) {
      target.add(pid);
    }
  }
};

export function precomputeCleanRestrictions(
  db: DatabaseSync,
  lockedState: LockedStateSnapshot,
): PrecomputedCleanRestrictions {
  const restrictedPageIds = new Set<string>(lockedState.lockedPages);
  collectUnresolvedHiddenBlockPages(db, restrictedPageIds);
  const restrictedTitlePageIds = new Set<string>(restrictedPageIds);
  const titles = new Set<string>();
  const addTitle = (raw: string) => {
    const trimmed = raw.trim();
    if (trimmed) titles.add(trimmed);
  };
  const pageTitleStmt = db.prepare('SELECT title FROM pages WHERE id = ?');
  const rowTitleByPageStmt = db.prepare('SELECT title FROM database_rows WHERE page_id = ?');
  for (const pid of restrictedPageIds) {
    const p = pageTitleStmt.get(pid);
    if (p) addTitle(readStr(p, 'title'));
    for (const r of rowTitleByPageStmt.all(pid)) addTitle(readStr(r, 'title'));
  }
  const secretTitleDbs = db
    .prepare('SELECT id FROM databases')
    .all()
    .map((r) => readStr(r, 'id'))
    .filter((id) => isDatabaseTitleColumnSecret(db, id));
  const pagesByDbStmt = db.prepare('SELECT id, title FROM pages WHERE database_id = ?');
  const rowsByDbStmt = db.prepare('SELECT page_id, title FROM database_rows WHERE database_id = ?');
  for (const dbId of secretTitleDbs) {
    for (const p of pagesByDbStmt.all(dbId)) {
      const pid = readStr(p, 'id');
      if (pid) restrictedTitlePageIds.add(pid);
      addTitle(readStr(p, 'title'));
    }
    for (const r of rowsByDbStmt.all(dbId)) {
      const pid = readStr(r, 'page_id');
      if (pid) restrictedTitlePageIds.add(pid);
      addTitle(readStr(r, 'title'));
    }
  }
  const restrictedTitles = [...titles];
  const restrictedTitlesLower = restrictedTitles.map((t) => t.toLowerCase()).sort((a, b) => b.length - a.length);
  return { restrictedPageIds, restrictedTitlePageIds, restrictedTitles, restrictedTitlesLower };
}
