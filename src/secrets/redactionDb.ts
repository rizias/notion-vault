import type { DatabaseSync } from 'node:sqlite';
import { collectMarkdownDefinitions, collectMarkdownLinkSpans, decodeMarkdownDestination } from '../markdown/index.js';
import { normalizeNotionId } from '../storage/links.js';
import {
  parseJsonDatabaseSchema,
  parseJsonStringArray,
  parseJsonStringMap,
  readNum,
  readOptStr,
  readStr,
} from '../storage/rowParsers.js';
import { getDatabaseWithRows } from '../storage/vaultMeta.js';
import {
  hasStorageTable,
  listDatabaseRowPeopleRecords,
  listPageUserOverrideRecords,
  parseStringArrayJson,
} from '../storage/vaultPrivacy.js';
import { listPageFindingRecords, listSecretPhrasesForPageRecords } from '../storage/vaultSecrets.js';
import type { DatabaseRecord, DatabaseRowRecord, DatabaseSchemaColumn, UserRecord } from '../storage/vaultTypes.js';
import { computeEffectiveHiddenUserMap, getUserPlaceholder, loadPersonTermsForPage } from './personRedaction.js';
import { computeEffectivelyLockedPageIds, isDatabaseEffectivelyLocked, isPageEffectivelyLocked } from './policy.js';
import { collectSecretAssetIdsForText } from './redactionAssets.js';
import {
  applyPageFindingOverrides,
  collectLockedLinkTitles,
  findTitleColumnKey,
  hasCorruptDatabaseSecrecyMetadata,
  isDatabaseTitleColumnSecret,
  listRowDatabaseIds,
  loadRedactionContext,
  type RedactionContext,
} from './redactionCore.js';
import { redactMarkdown, redactPersonListValue, redactPlainValue } from './redactor.js';
import { sanitizeDatabaseViews } from './redactionViews.js';

export function sanitizeDatabaseSchema(
  schema: Record<string, DatabaseSchemaColumn>,
  secretColumns: readonly string[],
  rctx: RedactionContext,
  phrases: readonly string[],
): Record<string, DatabaseSchemaColumn> {
  const secretSet = new Set(secretColumns);
  const redactText = (val: string) =>
    redactPlainValue(
      val,
      rctx.confirmedValues,
      rctx.allowedFingerprints,
      phrases,
      rctx.hiddenPersonTerms.length > 0 ? undefined : rctx.hiddenUserTerms,
      rctx.hiddenPersonTerms.length > 0 ? rctx.hiddenPersonTerms : undefined,
    );
  const out: Record<string, DatabaseSchemaColumn> = {};
  for (const [key, col] of Object.entries(schema)) {
    const colName = redactText(col.name);
    if (secretSet.has(key)) {
      const stripped: DatabaseSchemaColumn = { ...col, name: colName };
      if (col.options) stripped.options = [];
      if (col.groups) stripped.groups = [];
      out[key] = stripped;
    } else {
      const nextCol: DatabaseSchemaColumn = { ...col, name: colName };
      if (col.options) nextCol.options = col.options.map((opt) => ({ ...opt, name: redactText(opt.name) }));
      if (col.groups) nextCol.groups = col.groups.map((grp) => ({ ...grp, name: redactText(grp.name) }));
      out[key] = nextCol;
    }
  }
  return out;
}

export const collectDbHostPhrases = (db: DatabaseSync, database: DatabaseRecord): string[] => {
  const ids = new Set<string>();
  if (database.pageId) ids.add(database.pageId);
  const hosts = db.prepare('SELECT page_id FROM page_databases WHERE database_id = ?').all(database.id);
  for (const h of hosts) ids.add(readStr(h, 'page_id'));
  const phrases = new Set<string>();
  for (const p of listSecretPhrasesForPageRecords(db, '')) phrases.add(p.phrase);
  for (const id of ids) {
    for (const p of listSecretPhrasesForPageRecords(db, id)) phrases.add(p.phrase);
  }
  return [...phrases];
};

const isPageTitleRestricted = (db: DatabaseSync, pageId: string, knownDbId?: string | null): boolean =>
  isPageEffectivelyLocked(db, pageId) ||
  listRowDatabaseIds(db, pageId, knownDbId).some((dbId) => isDatabaseTitleColumnSecret(db, dbId));

const addTitleIfNonEmpty = (locked: Set<string>, raw: string): void => {
  const title = raw.trim();
  if (title) locked.add(title.toLowerCase());
};

const collectLockedRelationTitles = (db: DatabaseSync, rctx?: RedactionContext): readonly string[] => {
  if (rctx?.lockedRelationTitles !== undefined) return rctx.lockedRelationTitles;
  const lockedPageIds = rctx?.lockedPageIds ?? computeEffectivelyLockedPageIds(db);
  const secretTitleDbIds = db
    .prepare('SELECT id FROM databases')
    .all()
    .map((r) => readStr(r, 'id'))
    .filter((id) => isDatabaseTitleColumnSecret(db, id));
  if (lockedPageIds.size === 0 && secretTitleDbIds.length === 0) {
    if (rctx) rctx.lockedRelationTitles = [];
    return [];
  }
  const locked = new Set<string>();
  const pageById = db.prepare('SELECT title FROM pages WHERE id = ?');
  const rowByPage = db.prepare('SELECT title FROM database_rows WHERE page_id = ?');
  for (const id of lockedPageIds) {
    const p = pageById.get(id);
    if (p) addTitleIfNonEmpty(locked, readStr(p, 'title'));
    for (const r of rowByPage.all(id)) addTitleIfNonEmpty(locked, readStr(r, 'title'));
  }
  const pagesByDb = db.prepare('SELECT title FROM pages WHERE database_id = ?');
  const rowsByDb = db.prepare('SELECT title FROM database_rows WHERE database_id = ?');
  for (const dbId of secretTitleDbIds) {
    for (const p of pagesByDb.all(dbId)) addTitleIfNonEmpty(locked, readStr(p, 'title'));
    for (const r of rowsByDb.all(dbId)) addTitleIfNonEmpty(locked, readStr(r, 'title'));
  }
  const result = [...locked].sort((a, b) => b.length - a.length);
  if (rctx) rctx.lockedRelationTitles = result;
  return result;
};

const REL_UUID_RE = /[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}/gi;

const isBoundaryChar = (ch: string | undefined): boolean => ch === undefined || ch === ',' || /\s/.test(ch);

const matchLockedTitleAt = (
  withIds: string,
  lower: string,
  i: number,
  lockedTitlesLower: readonly string[],
): string | undefined => {
  const atStart = i === 0 || withIds[i - 1] === ',' || /\s/.test(withIds[i - 1] ?? '');
  if (!atStart) return undefined;
  return lockedTitlesLower.find((title) => lower.startsWith(title, i) && isBoundaryChar(withIds[i + title.length]));
};

const nextTokenEnd = (text: string, start: number): number => {
  let end = start;
  while (end < text.length && text[end] !== ',' && !/\s/.test(text[end] ?? '')) end += 1;
  return end > start ? end : start + 1;
};

const collectDestSpans = (value: string): { start: number; end: number }[] => {
  const spans: { start: number; end: number }[] = [];
  for (const link of collectMarkdownLinkSpans(value)) {
    if (link.destSpan) spans.push(link.destSpan);
  }
  for (const def of collectMarkdownDefinitions(value)) {
    if (def.destSpan) spans.push(def.destSpan);
  }
  return spans;
};

const isOffsetInside = (offset: number, spans: readonly { start: number; end: number }[]): boolean =>
  spans.some((s) => offset >= s.start && offset < s.end);

const redactRelationCell = (db: DatabaseSync, value: string, lockedTitlesLower: readonly string[]): string => {
  const destSpans = collectDestSpans(value);
  const withIds = value.replace(REL_UUID_RE, (raw, offset: number, full: string) => {
    if (isOffsetInside(offset, destSpans)) return raw;
    const prev = full.slice(Math.max(0, offset - 12), offset).toLowerCase();
    if (prev.endsWith('notion-page:')) return raw;
    const norm = normalizeNotionId(raw);
    return norm && isPageTitleRestricted(db, norm) ? '[SECRET PAGE]' : raw;
  });
  if (lockedTitlesLower.length === 0) return withIds;
  const lower = withIds.toLowerCase();
  const out: string[] = [];
  let i = 0;
  while (i < withIds.length) {
    if (withIds[i] === ',' || /\s/.test(withIds[i] ?? '')) {
      out.push(withIds[i] ?? '');
      i += 1;
      continue;
    }
    const hit = matchLockedTitleAt(withIds, lower, i, lockedTitlesLower);
    if (hit) {
      out.push('[SECRET PAGE]');
      i += hit.length;
      continue;
    }
    const tokEnd = nextTokenEnd(withIds, i);
    out.push(withIds.slice(i, tokEnd));
    i = tokEnd;
  }
  return out.join('');
};

const REL_LIKE_TYPES = new Set(['relation', 'rollup', 'formula']);

const redactCellRichLinks = (
  db: DatabaseSync,
  val: string,
  rowPageId: string,
  rctx: Pick<RedactionContext, 'confirmedValues' | 'allowedFingerprints' | 'hiddenUserTerms' | 'hiddenPersonTerms'>,
  phrases: readonly string[],
): string => {
  const decodedLower = decodeMarkdownDestination(val).toLowerCase();
  const hasNotionLink = decodedLower.includes('notion-page:');
  const hasAssetRef = decodedLower.includes('nvault-asset:');
  const lockedLinkTitles = hasNotionLink ? collectLockedLinkTitles(db, val) : undefined;
  const secretAssetIds = hasAssetRef ? collectSecretAssetIdsForText(db, rowPageId, false, val) : new Set<string>();
  const usePersons = rctx.hiddenPersonTerms.length > 0;
  if ((!lockedLinkTitles || lockedLinkTitles.size === 0) && secretAssetIds.size === 0) {
    return redactPlainValue(
      val,
      rctx.confirmedValues,
      rctx.allowedFingerprints,
      phrases,
      usePersons ? undefined : rctx.hiddenUserTerms,
      usePersons ? rctx.hiddenPersonTerms : undefined,
    );
  }
  return redactMarkdown({
    pageId: rowPageId,
    markdown: val,
    uiHost: '127.0.0.1',
    uiPort: 0,
    origin: 'https://www.notion.so',
    secretAssetIds,
    blockedFindings: [],
    confirmedValues: rctx.confirmedValues,
    allowedFingerprints: rctx.allowedFingerprints,
    manualPhrases: phrases,
    hiddenUserTerms: usePersons ? undefined : rctx.hiddenUserTerms,
    hiddenPersonTerms: usePersons ? rctx.hiddenPersonTerms : undefined,
    lockedLinkTitles,
  }).redactedMarkdown;
};

const redactPersonCellByIds = (
  ids: readonly string[],
  usersById: ReadonlyMap<string, UserRecord>,
  hiddenMap: ReadonlyMap<string, UserRecord>,
  meta: {
    raw: string;
    confirmedValues: RedactionContext['confirmedValues'];
    allowedFingerprints: RedactionContext['allowedFingerprints'];
    phrases: readonly string[];
  },
): string => {
  const fullPhraseHit = redactPlainValue(meta.raw, meta.confirmedValues, meta.allowedFingerprints, meta.phrases);
  if (fullPhraseHit === '[REDACTED:secret]') return fullPhraseHit;
  const labels = ids.map((id) => {
    const user = usersById.get(id);
    const hidden = hiddenMap.get(id);
    if (hidden) return getUserPlaceholder(hidden);
    return user?.name.trim() || id;
  });
  return redactPlainValue(labels.join(', '), meta.confirmedValues, meta.allowedFingerprints, meta.phrases);
};

interface DbCellRedactionOpts {
  secretSet: ReadonlySet<string>;
  lockedTitles: readonly string[];
  rowPersonIds: Record<string, Record<string, string[]>>;
  usersById: ReadonlyMap<string, UserRecord>;
  usePagePersons: boolean;
  rowId: string;
  rowPageId: string;
  cellCtx: Pick<RedactionContext, 'confirmedValues' | 'allowedFingerprints' | 'hiddenUserTerms' | 'hiddenPersonTerms'>;
  hiddenMap: ReadonlyMap<string, UserRecord>;
  phrases: readonly string[];
}

const redactSingleDbCell = (
  db: DatabaseSync,
  database: DatabaseRecord,
  key: string,
  val: string,
  opts: DbCellRedactionOpts,
): string => {
  if (opts.secretSet.has(key) || (opts.secretSet.size > 0 && !Object.hasOwn(database.schema, key))) {
    return '[REDACTED:column]';
  }
  const colType = database.schema[key]?.type ?? '';
  if (colType === 'person' || colType === 'people') {
    const ids = opts.rowPersonIds[opts.rowId]?.[key];
    if (ids && ids.length > 0 && opts.usersById.size > 0) {
      return redactPersonCellByIds(ids, opts.usersById, opts.hiddenMap, {
        raw: val,
        confirmedValues: opts.cellCtx.confirmedValues,
        allowedFingerprints: opts.cellCtx.allowedFingerprints,
        phrases: opts.phrases,
      });
    }
    return redactPersonListValue(
      val,
      opts.cellCtx.confirmedValues,
      opts.cellCtx.allowedFingerprints,
      opts.phrases,
      opts.usePagePersons ? undefined : opts.cellCtx.hiddenUserTerms,
      opts.usePagePersons ? opts.cellCtx.hiddenPersonTerms : undefined,
    );
  }
  const rich = redactCellRichLinks(db, val, opts.rowPageId, opts.cellCtx, opts.phrases);
  return REL_LIKE_TYPES.has(colType) ? redactRelationCell(db, rich, opts.lockedTitles) : rich;
};

const loadSingleDatabaseRowPeople = (
  db: DatabaseSync,
  databaseId: string,
  rowId: string,
): Record<string, Record<string, string[]>> => {
  if (!hasStorageTable(db, 'database_row_people')) return {};
  const rows = db
    .prepare('SELECT column_key, user_ids_json FROM database_row_people WHERE database_id = ? AND row_id = ?')
    .all(databaseId, rowId);
  const bucket: Record<string, string[]> = {};
  for (const row of rows) {
    const colKey = readStr(row, 'column_key');
    const ids = parseStringArrayJson(readStr(row, 'user_ids_json', '[]'));
    if (colKey && ids.length > 0) bucket[colKey] = ids;
  }
  return Object.keys(bucket).length > 0 ? { [rowId]: bucket } : {};
};

const redactSingleRowRecord = (
  db: DatabaseSync,
  database: DatabaseRecord,
  row: DatabaseRowRecord,
  shared: {
    rctx: RedactionContext;
    secretSet: ReadonlySet<string>;
    titleKey: string;
    lockedTitles: readonly string[];
    hostPhrases: readonly string[];
    rowPersonIds: Record<string, Record<string, string[]>>;
    usersById: ReadonlyMap<string, UserRecord>;
    usePagePersons: boolean;
    hostOverrides: ReturnType<typeof listPageUserOverrideRecords>;
  },
): DatabaseRowRecord => {
  const rowCtx = applyPageFindingOverrides(
    shared.rctx.allowedFingerprints,
    shared.rctx.confirmedValues,
    listPageFindingRecords(db, row.pageId),
  );
  const phrases = [
    ...new Set([...shared.hostPhrases, ...listSecretPhrasesForPageRecords(db, row.pageId).map((p) => p.phrase)]),
  ];
  const cellOpts: DbCellRedactionOpts = {
    secretSet: shared.secretSet,
    lockedTitles: shared.lockedTitles,
    rowPersonIds: shared.rowPersonIds,
    usersById: shared.usersById,
    usePagePersons: shared.usePagePersons,
    rowId: row.id,
    rowPageId: row.pageId,
    cellCtx: {
      ...rowCtx,
      hiddenUserTerms: shared.rctx.hiddenUserTerms,
      hiddenPersonTerms: loadPersonTermsForPage(db, row.pageId, shared.rctx.allUsers),
    },
    hiddenMap: computeEffectiveHiddenUserMap(shared.rctx.allUsers, [
      ...shared.hostOverrides,
      ...listPageUserOverrideRecords(db, row.pageId),
    ]),
    phrases,
  };
  const props: Record<string, string> = {};
  for (const [k, v] of Object.entries(row.properties)) props[k] = redactSingleDbCell(db, database, k, v, cellOpts);
  return { ...row, title: redactSingleDbCell(db, database, shared.titleKey, row.title, cellOpts), properties: props };
};

const readDbMetaRow = (db: DatabaseSync, databaseId: string): DatabaseRecord | undefined => {
  const rawDb = db.prepare('SELECT * FROM databases WHERE id = ?').get(databaseId);
  if (!rawDb) return undefined;
  const viewIdsRaw = readOptStr(rawDb, 'view_ids_json');
  return {
    id: readStr(rawDb, 'id'),
    pageId: readOptStr(rawDb, 'page_id'),
    blockId: readOptStr(rawDb, 'block_id'),
    viewIds: viewIdsRaw ? parseJsonStringArray(viewIdsRaw) : undefined,
    title: readStr(rawDb, 'title'),
    schema: parseJsonDatabaseSchema(readStr(rawDb, 'schema_json', '{}')),
    secretColumns: parseJsonStringArray(readStr(rawDb, 'secret_columns_json', '[]')),
    syncedAt: readOptStr(rawDb, 'synced_at'),
    revision: readNum(rawDb, 'revision', 1),
  };
};

export function redactDatabaseRowForAgentDb(
  db: DatabaseSync,
  databaseId: string,
  rowPageId: string,
  ctx?: RedactionContext,
): DatabaseRowRecord | undefined {
  const database = readDbMetaRow(db, databaseId);
  if (!database || isDatabaseEffectivelyLocked(db, database.id, database.pageId)) return undefined;
  if (hasCorruptDatabaseSecrecyMetadata(db, database.id)) return undefined;
  const rctx = ctx ?? loadRedactionContext(db);
  const locked = rctx.lockedPageIds ? rctx.lockedPageIds.has(rowPageId) : isPageEffectivelyLocked(db, rowPageId);
  if (locked) return undefined;
  const rawRow = db
    .prepare('SELECT * FROM database_rows WHERE database_id = ? AND page_id = ? LIMIT 1')
    .get(databaseId, rowPageId);
  if (!rawRow) return undefined;
  const row: DatabaseRowRecord = {
    id: readStr(rawRow, 'id'),
    databaseId: readStr(rawRow, 'database_id'),
    pageId: readStr(rawRow, 'page_id'),
    title: readStr(rawRow, 'title'),
    properties: parseJsonStringMap(readStr(rawRow, 'properties_json', '{}')),
    remoteEditedAt: readOptStr(rawRow, 'remote_edited_at'),
    syncedAt: readOptStr(rawRow, 'synced_at'),
  };
  const hasRelLike = Object.values(database.schema).some((col) => REL_LIKE_TYPES.has(col.type));
  return redactSingleRowRecord(db, database, row, {
    rctx,
    secretSet: new Set(database.secretColumns),
    titleKey: findTitleColumnKey(database.schema),
    lockedTitles: hasRelLike ? collectLockedRelationTitles(db, rctx) : [],
    hostPhrases: collectDbHostPhrases(db, database),
    rowPersonIds: loadSingleDatabaseRowPeople(db, database.id, row.id),
    usersById: new Map(rctx.allUsers.map((u) => [u.id, u])),
    usePagePersons: rctx.allUsers.length > 0,
    hostOverrides: database.pageId ? listPageUserOverrideRecords(db, database.pageId) : [],
  });
}

const hasAnyLockedRow = (db: DatabaseSync, databaseId: string, lockedPageIds: ReadonlySet<string>): boolean => {
  if (lockedPageIds.size === 0) return false;
  const rows = db.prepare('SELECT page_id FROM database_rows WHERE database_id = ?').all(databaseId);
  return rows.some((r) => lockedPageIds.has(readStr(r, 'page_id')));
};

const loadVisibleDbForAgent = (
  db: DatabaseSync,
  databaseId: string,
  lockedPageIds: ReadonlySet<string>,
  opts?: { limit?: number; offset?: number },
) => {
  if (!opts || !hasAnyLockedRow(db, databaseId, lockedPageIds)) return getDatabaseWithRows(db, databaseId, opts);
  const full = getDatabaseWithRows(db, databaseId);
  if (!full) return undefined;
  const visible = full.rows.filter((row) => !lockedPageIds.has(row.pageId));
  const offset = Math.max(0, opts.offset ?? 0);
  const limit = opts.limit !== undefined ? Math.max(0, opts.limit) : visible.length;
  return { database: full.database, rows: visible.slice(offset, offset + limit), totalRows: visible.length };
};

export function redactDatabaseForAgentDb(
  db: DatabaseSync,
  databaseId: string,
  ctx?: RedactionContext,
  opts?: { limit?: number; offset?: number },
): { database: DatabaseRecord; rows: DatabaseRowRecord[]; totalRows: number } | undefined {
  const rctx = ctx ?? loadRedactionContext(db);
  const lockedPageIds = rctx.lockedPageIds ?? computeEffectivelyLockedPageIds(db);
  const found = loadVisibleDbForAgent(db, databaseId, lockedPageIds, opts);
  if (!found) return undefined;
  const { database, rows, totalRows } = found;
  if (isDatabaseEffectivelyLocked(db, database.id, database.pageId)) return undefined;
  if (hasCorruptDatabaseSecrecyMetadata(db, database.id)) return undefined;
  const effCtx = !rctx.lockedPageIds ? { ...rctx, lockedPageIds } : rctx;
  const secretSet = new Set(database.secretColumns);
  const titleKey = findTitleColumnKey(database.schema);
  const hasRelLike = Object.values(database.schema).some((col) => REL_LIKE_TYPES.has(col.type));
  const lockedTitles = hasRelLike ? collectLockedRelationTitles(db, effCtx) : [];
  const hostPhrases = collectDbHostPhrases(db, database);
  const rowPersonIds = listDatabaseRowPeopleRecords(db, database.id);
  const usersById = new Map(effCtx.allUsers.map((u) => [u.id, u]));
  const usePagePersons = effCtx.allUsers.length > 0;
  const hostOverrides = database.pageId ? listPageUserOverrideRecords(db, database.pageId) : [];
  const title = redactPlainValue(
    database.title,
    effCtx.confirmedValues,
    effCtx.allowedFingerprints,
    hostPhrases,
    usePagePersons ? undefined : effCtx.hiddenUserTerms,
    usePagePersons ? effCtx.hiddenPersonTerms : undefined,
  );
  const schema = sanitizeDatabaseSchema(database.schema, database.secretColumns, effCtx, hostPhrases);
  const views = sanitizeDatabaseViews(database.views, database.secretColumns, effCtx, hostPhrases);
  const shared = {
    rctx: effCtx,
    secretSet,
    titleKey,
    lockedTitles,
    hostPhrases,
    rowPersonIds,
    usersById,
    usePagePersons,
    hostOverrides,
  };
  const visibleRows = rows
    .filter((row) => !lockedPageIds.has(row.pageId))
    .map((row) => redactSingleRowRecord(db, database, row, shared));
  return { database: { ...database, title, schema, views }, rows: visibleRows, totalRows };
}
