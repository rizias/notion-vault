import type { DatabaseSync } from 'node:sqlite';
import { buildDiffBundle, type DiffLine, type DiffMode } from '../diff/merge3.js';
import { readStr } from '../storage/rowParsers.js';
import { listHiddenBlockIdSet, listPageBlockRecords, listRemotePageBlockRecords } from '../storage/vaultBlocks.js';
import { getPageRecord } from '../storage/vaultPages.js';
import type { PageRecord } from '../storage/vaultTypes.js';
import { computeEffectivelyLockedPageIds, isPageEffectivelyLocked } from './policy.js';
import {
  type AgentPageView,
  loadRedactionContext,
  type RedactionContext,
  redactPageForAgentDb,
  redactTextForPageDb,
  type RedactionUiOpts,
} from './redactionCore.js';
import {
  buildSearchSnippet,
  buildSearchTermPatterns,
  collectPageDatabaseSearchText,
  normalizeSearchText,
} from './searchIndex.js';

export interface AgentDiffResult {
  id: string;
  isSecretLocked: boolean;
  syncStatus: string;
  mode: DiffMode;
  redacted: boolean;
  lines: DiffLine[];
  hasConflicts: boolean;
  origin: string;
  syncedAt: string | null;
  remoteEditedAt: string | null;
}

const joinBlocks = (blocks: readonly { markdown: string }[]): string =>
  blocks.map((b) => b.markdown.replace(/\r\n/g, '\n')).join('\n\n');

const matchesJoin = (text: string, localJ: string | null, remoteJ: string | null): boolean =>
  (localJ !== null && text === localJ) || (remoteJ !== null && text === remoteJ);

const shouldRedactWholeDiff = (db: DatabaseSync, page: PageRecord, mode: DiffMode): boolean => {
  if (isPageEffectivelyLocked(db, page.id)) return true;
  if (listHiddenBlockIdSet(db, page.id).size === 0) return false;
  const localBlocks = listPageBlockRecords(db, page.id);
  const remoteBlocks = listRemotePageBlockRecords(db, page.id);
  if (localBlocks.length === 0 && remoteBlocks.length === 0) return true;
  const localJ = localBlocks.length > 0 ? joinBlocks(localBlocks) : null;
  const remoteJ = remoteBlocks.length > 0 ? joinBlocks(remoteBlocks) : null;
  const normLocal = page.localMarkdown.replace(/\r\n/g, '\n');
  const normRemote = page.remoteMarkdown.replace(/\r\n/g, '\n');
  if (!matchesJoin(normLocal, localJ, remoteJ) || !matchesJoin(normRemote, localJ, remoteJ)) return true;
  return mode !== 'local-remote' && !matchesJoin(page.baseMarkdown.replace(/\r\n/g, '\n'), localJ, remoteJ);
};

const matchesAllSearchTerms = (page: AgentPageView, dbText: string, termRes: readonly RegExp[]): boolean => {
  if (termRes.length === 0) return true;
  const cleanTitle = page.isSecretLocked ? '' : page.title;
  const rawVisible = normalizeSearchText(
    `${cleanTitle}\n${page.agentHint}\n${page.redactedMarkdown}\n${dbText}`
      .replace(/\[SECRET PAGE\]/g, ' ')
      .replace(/\[REDACTED:[^\]]*\]/g, ' '),
  );
  return termRes.every((re) => re.test(rawVisible));
};

const buildDiffResult = (
  page: PageRecord,
  mode: DiffMode,
  data: { isSecretLocked: boolean; redacted: boolean; lines: DiffLine[]; hasConflicts: boolean },
): AgentDiffResult => ({
  id: page.id,
  syncStatus: page.syncStatus,
  mode,
  origin: page.origin,
  syncedAt: page.syncedAt,
  remoteEditedAt: page.remoteEditedAt,
  ...data,
});

const SEARCH_FTS_SQL = `SELECT p.id, bm25(agent_search_fts, 5.0, 1.0) AS rank
  FROM agent_search_fts JOIN pages p ON p.doc_id = agent_search_fts.rowid
  WHERE agent_search_fts MATCH ? ORDER BY rank ASC LIMIT ? OFFSET ?`;

const appendSearchBatch = (
  db: DatabaseSync,
  rows: readonly Record<string, unknown>[],
  opts: {
    query: string;
    uiOpts: RedactionUiOpts;
    termRes: readonly RegExp[];
    limit: number;
    rctx: RedactionContext;
    dbTextCache: Map<string, string>;
  },
  results: { page: AgentPageView; snippet: string }[],
): void => {
  for (const row of rows) {
    if (results.length >= opts.limit) break;
    const page = redactPageForAgentDb(db, readStr(row, 'id'), opts.uiOpts, opts.rctx);
    if (!page || (page.isSecretLocked && page.agentHint.trim() === '')) continue;
    const dbText = collectPageDatabaseSearchText(db, page, opts.rctx, opts.dbTextCache);
    if (!matchesAllSearchTerms(page, dbText, opts.termRes)) continue;
    const snippetSource = dbText ? `${page.redactedMarkdown}\n${dbText}` : page.redactedMarkdown;
    results.push({ page, snippet: buildSearchSnippet({ ...page, redactedMarkdown: snippetSource }, opts.query) });
  }
};

export const runBatchedSearch = (
  db: DatabaseSync,
  query: string,
  opts: { ftsQuery: string; limit: number; uiOpts: RedactionUiOpts },
): { page: AgentPageView; snippet: string }[] => {
  const termRes = buildSearchTermPatterns(query);
  const stmt = db.prepare(SEARCH_FTS_SQL);
  const batchSize = Math.max(opts.limit * 3, 50);
  const results: { page: AgentPageView; snippet: string }[] = [];
  const rctx: RedactionContext = { ...loadRedactionContext(db), lockedPageIds: computeEffectivelyLockedPageIds(db) };
  const dbTextCache = new Map<string, string>();
  const batchOpts = { query, uiOpts: opts.uiOpts, termRes, limit: opts.limit, rctx, dbTextCache };
  for (let offset = 0; offset < 500 && results.length < opts.limit; offset += batchSize) {
    const rows = stmt.all(opts.ftsQuery, batchSize, offset);
    appendSearchBatch(db, rows, batchOpts, results);
    if (rows.length < batchSize) break;
  }
  return results;
};

export const buildAgentDiff = (
  db: DatabaseSync,
  pageId: string,
  mode: DiffMode,
  uiOpts: RedactionUiOpts,
): AgentDiffResult | undefined => {
  const page = getPageRecord(db, pageId);
  if (!page) return undefined;
  if (shouldRedactWholeDiff(db, page, mode)) {
    return buildDiffResult(page, mode, { isSecretLocked: true, redacted: true, lines: [], hasConflicts: false });
  }
  const rctx = loadRedactionContext(db);
  const base = redactTextForPageDb(db, { page, text: page.baseMarkdown, uiOpts, ctx: rctx });
  const local = redactTextForPageDb(db, { page, text: page.localMarkdown, uiOpts, ctx: rctx });
  const remote = redactTextForPageDb(db, { page, text: page.remoteMarkdown, uiOpts, ctx: rctx });
  const bundle = buildDiffBundle(base.redactedMarkdown, local.redactedMarkdown, remote.redactedMarkdown);
  const lines =
    mode === 'base-local' ? bundle.baseLocal : mode === 'base-remote' ? bundle.baseRemote : bundle.localRemote;
  const redacted = base.redactions.length + local.redactions.length + remote.redactions.length > 0;
  return buildDiffResult(page, mode, {
    isSecretLocked: false,
    redacted,
    lines,
    hasConflicts: bundle.merge.hasConflicts,
  });
};
