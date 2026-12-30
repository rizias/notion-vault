import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { withTransaction } from '../storage/db.js';
import {
  parseJsonDatabaseSchema,
  parseJsonStringArray,
  readOptNum,
  readOptStr,
  readStr,
} from '../storage/rowParsers.js';
import { getPageRecord, listPageSummaryRecords } from '../storage/vaultPages.js';
import { getImportPrivacyDefaultsRecord, hasStorageTable } from '../storage/vaultPrivacy.js';
import { replacePageFindingRecords } from '../storage/vaultSecrets.js';
import { listPageBranchIds } from '../storage/vaultSync.js';
import { detectExtraContacts } from './boundaries.js';
import { detectSecrets } from './detector.js';
import { computeEffectivelyLockedPageIds, isDatabaseEffectivelyLocked } from './policy.js';
import {
  hasCorruptDatabaseSecrecyMetadata,
  loadRedactionContext,
  type RedactionContext,
  redactPageForAgentDb,
  type RedactionUiOpts,
} from './redactionCore.js';
import {
  collectDbHostPhrases,
  redactDatabaseForAgentDb,
  redactDatabaseRowForAgentDb,
  sanitizeDatabaseSchema,
} from './redactionDb.js';
import { redactPlainValue } from './redactor.js';

export const normalizeSearchText = (value: string): string =>
  value
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\u0400-\u04FF]+/g, (seg) => seg.normalize('NFD').replace(/\p{M}+/gu, ''));

export const tokenizeSearchTerms = (raw: string): string[] =>
  normalizeSearchText(raw)
    .split(/[^\p{L}\p{N}]+/u)
    .filter((tok) => tok.length > 0);

export const sanitizeFtsQuery = (raw: string): string =>
  tokenizeSearchTerms(raw)
    .map((tok) => `"${tok}"*`)
    .join(' ');

const escRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export const buildSearchTermPatterns = (raw: string): RegExp[] => {
  const chunks = normalizeSearchText(raw).trim().split(/\s+/u).filter(Boolean);
  const patterns: RegExp[] = [];
  for (const chunk of chunks) {
    const parts = chunk.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    if (parts.length === 0) continue;
    if (parts.length === 1) {
      patterns.push(new RegExp(`(?:^|[^\\p{L}\\p{N}])(${escRe(parts[0] ?? '')})`, 'u'));
      continue;
    }
    if (/^person_\d+$/u.test(chunk) && parts.length === 2) {
      patterns.push(
        new RegExp(
          `(?:^|[^\\p{L}\\p{N}])(${escRe(parts[0] ?? '')}_${escRe(parts[1] ?? '')})(?:$|[^\\p{L}\\p{N}])`,
          'u',
        ),
      );
      continue;
    }
    patterns.push(
      new RegExp(
        `(?:^|[^\\p{L}\\p{N}])(${parts.map(escRe).join('[^\\p{L}\\p{N}\\n]{1,3}')})(?:$|[^\\p{L}\\p{N}])`,
        'u',
      ),
    );
  }
  return patterns;
};

const isCyrillicCodePoint = (cp: number): boolean => cp >= 0x0400 && cp <= 0x04ff;
const COMBINING_MARK_RE = /^\p{M}$/u;

const pushFoldedChar = (
  ch: string,
  start: number,
  end: number,
  acc: { parts: string[]; starts: number[]; ends: number[]; lastRawCp: number },
): void => {
  const cp = ch.codePointAt(0) ?? 0;
  if (COMBINING_MARK_RE.test(ch) && acc.parts.length > 0) {
    const prevIdx = acc.parts.length - 1;
    acc.ends[prevIdx] = end;
    const composed = `${acc.parts[prevIdx] ?? ''}${ch}`.normalize('NFC').toLowerCase();
    const composedCp = composed.codePointAt(0) ?? 0;
    if (isCyrillicCodePoint(acc.lastRawCp) && composed.length === 1 && isCyrillicCodePoint(composedCp)) {
      acc.parts[prevIdx] = composed;
      acc.lastRawCp = composedCp;
    }
    return;
  }
  const low = ch.toLowerCase();
  const folded = isCyrillicCodePoint(cp) ? low : low.normalize('NFD').replace(/\p{M}+/gu, '');
  acc.lastRawCp = cp;
  for (let k = 0; k < folded.length; k += 1) {
    acc.parts.push(folded[k] ?? '');
    acc.starts.push(start);
    acc.ends.push(end);
  }
};

const buildFoldedIndex = (raw: string): { text: string; starts: number[]; ends: number[] } => {
  const parts: string[] = [];
  const starts: number[] = [];
  const ends: number[] = [];
  const acc = { parts, starts, ends, lastRawCp: 0 };
  let i = 0;
  while (i < raw.length) {
    const cp = raw.codePointAt(i) ?? 0;
    const ch = String.fromCodePoint(cp);
    pushFoldedChar(ch, i, i + ch.length, acc);
    i += ch.length;
  }
  return { text: acc.parts.join(''), starts: acc.starts, ends: acc.ends };
};

const findPatternListMatch = (foldedText: string, patterns: readonly RegExp[]): { idx: number; len: number } => {
  let bestIdx = -1;
  let bestLen = 0;
  for (const re of patterns) {
    const bm = re.exec(foldedText);
    const hit = bm?.[1];
    if (!bm || !hit) continue;
    const rel = bm[0].lastIndexOf(hit);
    const idx = bm.index + (rel === -1 ? 0 : rel);
    if (bestIdx === -1 || idx < bestIdx) {
      bestIdx = idx;
      bestLen = hit.length;
    }
  }
  return { idx: bestIdx, len: bestLen };
};

const findTermMatch = (
  foldedText: string,
  rawQuery: string,
  terms: readonly string[],
): { idx: number; len: number } => {
  const compound = findPatternListMatch(foldedText, buildSearchTermPatterns(rawQuery));
  if (compound.idx !== -1) return compound;
  const singlePatterns = terms.map((term) => new RegExp(`(?:^|[^\\p{L}\\p{N}])(${escRe(term)})`, 'u'));
  const single = findPatternListMatch(foldedText, singlePatterns);
  if (single.idx !== -1) return single;
  let bestIdx = -1;
  let bestLen = 0;
  for (const term of terms) {
    const idx = foldedText.indexOf(term);
    if (idx !== -1 && (bestIdx === -1 || idx < bestIdx)) {
      bestIdx = idx;
      bestLen = term.length;
    }
  }
  return { idx: bestIdx, len: bestLen };
};

export const buildSearchSnippet = (
  view: { isSecretLocked: boolean; agentHint: string; redactedMarkdown: string; title: string },
  query: string,
): string => {
  const source = view.isSecretLocked ? view.agentHint : view.redactedMarkdown;
  const fallback = view.isSecretLocked ? '[HIDDEN FROM AI]' : view.title;
  const hay = source.trim() || fallback;
  const terms = tokenizeSearchTerms(query);
  if (terms.length === 0) return hay.slice(0, 160);
  const folded = buildFoldedIndex(hay);
  const { idx: bestIdx, len: bestLen } = findTermMatch(folded.text, query, terms);
  if (bestIdx === -1) return hay.slice(0, 160);
  const rawStart = folded.starts[bestIdx] ?? 0;
  const rawEnd = folded.ends[bestIdx + bestLen - 1] ?? rawStart + bestLen;
  const start = Math.max(0, rawStart - 60);
  const end = Math.min(hay.length, rawEnd + 90);
  const prefix = start > 0 ? '...' : '';
  const suffix = end < hay.length ? '...' : '';
  const before = hay.slice(start, rawStart);
  const hit = hay.slice(rawStart, rawEnd);
  const after = hay.slice(rawEnd, end);
  return `${prefix}${before}[${hit}]${after}${suffix}`.replace(/\s+/g, ' ');
};

export function runSecretDetectionForPageDb(db: DatabaseSync, pageId: string): void {
  const page = getPageRecord(db, pageId);
  if (!page) return;
  const normalized = page.localMarkdown.replace(/\r\n/g, '\n');
  const defaults = getImportPrivacyDefaultsRecord(db);
  const baseDetected = defaults.hideSecretsValueOnly ? detectSecrets(normalized) : [];
  const detected = defaults.hideExtraContacts ? [...baseDetected, ...detectExtraContacts(normalized)] : baseDetected;
  const now = new Date().toISOString();
  replacePageFindingRecords(
    db,
    pageId,
    detected.map((hit) => ({
      id: randomUUID(),
      pageId,
      kind: hit.kind,
      fingerprint: hit.fingerprint,
      preview: hit.preview,
      secretValue: hit.match,
      startOffset: hit.start,
      endOffset: hit.end,
      createdAt: now,
    })),
  );
}

export const MAX_EMBEDDED_DB_INDEX_ROWS = 500;

const readLargeDbHeaderText = (db: DatabaseSync, dbId: string, ctx?: RedactionContext): string => {
  const row = db
    .prepare('SELECT id, page_id, title, schema_json, secret_columns_json FROM databases WHERE id = ?')
    .get(dbId);
  if (!row) return '';
  const pageId = readOptStr(row, 'page_id');
  if (isDatabaseEffectivelyLocked(db, dbId, pageId) || hasCorruptDatabaseSecrecyMetadata(db, dbId)) return '';
  const rctx = ctx ?? loadRedactionContext(db);
  const schema = parseJsonDatabaseSchema(readStr(row, 'schema_json', '{}'));
  const secretColumns = parseJsonStringArray(readStr(row, 'secret_columns_json', '[]'));
  const hostPhrases = collectDbHostPhrases(db, {
    id: dbId,
    pageId,
    title: readStr(row, 'title'),
    schema,
    secretColumns,
    syncedAt: null,
    revision: 1,
  });
  const usePersons = rctx.hiddenPersonTerms.length > 0;
  const title = redactPlainValue(
    readStr(row, 'title'),
    rctx.confirmedValues,
    rctx.allowedFingerprints,
    hostPhrases,
    usePersons ? undefined : rctx.hiddenUserTerms,
    usePersons ? rctx.hiddenPersonTerms : undefined,
  );
  const safeSchema = sanitizeDatabaseSchema(schema, secretColumns, rctx, hostPhrases);
  const colNames = Object.values(safeSchema)
    .map((c) => c.name)
    .filter(Boolean);
  return [title, ...colNames].filter(Boolean).join(' ');
};

const collectSingleEmbeddedDbText = (
  db: DatabaseSync,
  dbId: string,
  ctx?: RedactionContext,
  dbTextCache?: Map<string, string>,
): string => {
  const cached = dbTextCache?.get(dbId);
  if (cached !== undefined) return cached;
  const countRow = db.prepare('SELECT COUNT(*) AS c FROM database_rows WHERE database_id = ?').get(dbId);
  const rowCount = countRow ? (readOptNum(countRow, 'c') ?? 0) : 0;
  let text = '';
  if (rowCount > MAX_EMBEDDED_DB_INDEX_ROWS) {
    text = readLargeDbHeaderText(db, dbId, ctx);
  } else {
    const redacted = redactDatabaseForAgentDb(db, dbId, ctx);
    if (redacted) {
      const parts = [redacted.database.title];
      for (const r of redacted.rows) parts.push(r.title, ...Object.values(r.properties));
      text = parts.filter(Boolean).join(' ');
    }
  }
  dbTextCache?.set(dbId, text);
  return text;
};

const collectEmbeddedDbSearchText = (
  db: DatabaseSync,
  pageId: string,
  ctx?: RedactionContext,
  dbTextCache?: Map<string, string>,
): string => {
  if (!hasStorageTable(db, 'page_databases')) return '';
  const bindings = db.prepare('SELECT DISTINCT database_id FROM page_databases WHERE page_id = ?').all(pageId);
  const chunks: string[] = [];
  for (const row of bindings) {
    const dbId = typeof row.database_id === 'string' ? row.database_id : '';
    if (!dbId) continue;
    const text = collectSingleEmbeddedDbText(db, dbId, ctx, dbTextCache);
    if (text) chunks.push(text);
  }
  return chunks.join(' ');
};

const collectDbRowSearchText = (
  db: DatabaseSync,
  view: { id: string; isDatabaseRow: boolean; databaseId: string | null },
  ctx?: RedactionContext,
): string => {
  if (!view.isDatabaseRow || !view.databaseId) return '';
  const row = redactDatabaseRowForAgentDb(db, view.databaseId, view.id, ctx);
  return row ? [row.title, ...Object.values(row.properties)].filter(Boolean).join(' ') : '';
};

export const collectPageDatabaseSearchText = (
  db: DatabaseSync,
  view: { id: string; isDatabaseRow: boolean; databaseId: string | null; isSecretLocked: boolean },
  ctx?: RedactionContext,
  dbTextCache?: Map<string, string>,
): string => {
  if (view.isSecretLocked) return '';
  return [collectEmbeddedDbSearchText(db, view.id, ctx, dbTextCache), collectDbRowSearchText(db, view, ctx)]
    .filter(Boolean)
    .join('\n');
};

const insertFtsEntry = (
  db: DatabaseSync,
  docId: number,
  view: {
    id: string;
    isDatabaseRow: boolean;
    databaseId: string | null;
    isSecretLocked: boolean;
    agentHint: string;
    redactedMarkdown: string;
    title: string;
  },
  ctx?: RedactionContext,
  dbTextCache?: Map<string, string>,
): void => {
  if (!view.isSecretLocked) {
    const dbText = collectPageDatabaseSearchText(db, view, ctx, dbTextCache);
    const parts = [view.agentHint, view.redactedMarkdown, dbText].filter((s) => s !== '');
    const indexedBody = parts.join('\n').normalize('NFC');
    db.prepare('INSERT INTO agent_search_fts (rowid, title, body) VALUES (?, ?, ?)').run(
      docId,
      view.title.normalize('NFC'),
      indexedBody,
    );
    return;
  }
  if (view.agentHint !== '') {
    db.prepare('INSERT INTO agent_search_fts (rowid, title, body) VALUES (?, ?, ?)').run(
      docId,
      '',
      view.agentHint.normalize('NFC'),
    );
  }
};

export function syncSearchIndexForPage(
  db: DatabaseSync,
  pageId: string,
  uiOpts: RedactionUiOpts,
  ctx?: RedactionContext,
  dbTextCache?: Map<string, string>,
): void {
  withTransaction(db, () => {
    const row = db.prepare('SELECT doc_id FROM pages WHERE id = ?').get(pageId);
    const docId = row ? readOptNum(row, 'doc_id') : null;
    if (docId === null) return;
    const view = redactPageForAgentDb(db, pageId, uiOpts, ctx);
    db.prepare('DELETE FROM agent_search_fts WHERE rowid = ?').run(docId);
    if (view) insertFtsEntry(db, docId, view, ctx, dbTextCache);
  });
}

export function syncSearchIndexForPages(db: DatabaseSync, pageIds: readonly string[], uiOpts: RedactionUiOpts): void {
  if (pageIds.length === 0) return;
  withTransaction(db, () => {
    const ctx: RedactionContext = {
      ...loadRedactionContext(db),
      lockedPageIds: computeEffectivelyLockedPageIds(db),
    };
    const dbTextCache = new Map<string, string>();
    for (const pageId of new Set(pageIds)) {
      syncSearchIndexForPage(db, pageId, uiOpts, ctx, dbTextCache);
    }
  });
}

export function syncSearchIndexForBranch(db: DatabaseSync, rootId: string, uiOpts: RedactionUiOpts): void {
  const branchIds = listPageBranchIds(db, rootId);
  syncSearchIndexForPages(db, branchIds, uiOpts);
}

export function syncSearchIndexForAll(db: DatabaseSync, uiOpts: RedactionUiOpts): void {
  withTransaction(db, () => {
    db.exec('DELETE FROM agent_search_fts;');
    const ctx: RedactionContext = {
      ...loadRedactionContext(db),
      lockedPageIds: computeEffectivelyLockedPageIds(db),
    };
    const dbTextCache = new Map<string, string>();
    const pages = listPageSummaryRecords(db, true);
    for (const page of pages) {
      if (page.docId === undefined) continue;
      const view = redactPageForAgentDb(db, page.id, uiOpts, ctx);
      if (view) insertFtsEntry(db, page.docId, view, ctx, dbTextCache);
    }
  });
}
