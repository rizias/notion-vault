import type { DatabaseSync } from 'node:sqlite';
import { decodeMarkdownDestination } from '../markdown/index.js';
import { computeEffectiveHiddenUserMap } from '../secrets/personRedaction.js';
import { isAssetEffectivelySecretDb, isDatabaseEffectivelyLocked, isPageEffectivelyLocked } from '../secrets/policy.js';
import { collectSecretAssetIdsForText } from '../secrets/redactionAssets.js';
import {
  applyPageFindingOverrides,
  findTitleColumnKey,
  hasCorruptDatabaseSecrecyMetadata,
  isDatabaseTitleColumnSecret,
  listRowDatabaseIds,
} from '../secrets/redactionCore.js';
import { collectDbHostPhrases } from '../secrets/redactionDb.js';
import { collectAssetLinkSpans } from '../secrets/redactorSpans.js';
import { normalizeNotionId } from '../storage/links.js';
import { parseJsonStringMap, readStr } from '../storage/rowParsers.js';
import { getDatabaseMetaRecord, getDatabaseWithRows, listPageAssets } from '../storage/vaultMeta.js';
import { getPageRecord } from '../storage/vaultPages.js';
import { listDatabaseRowPeopleRecords, listPageUserOverrideRecords } from '../storage/vaultPrivacy.js';
import { listPageFindingRecords, listSecretPhrasesForPageRecords } from '../storage/vaultSecrets.js';
import type {
  DatabaseRecord,
  DatabaseRowRecord,
  DatabaseSchemaColumn,
  PageRecord,
  UserRecord,
} from '../storage/vaultTypes.js';
import {
  type CleanExportContext,
  cleanPlainTextForHtml,
  type HtmlExportMode,
  loadCleanPersonTermsForPage,
  MASK_BULLETS,
  unwrapOriginalMarkdown,
} from './htmlCleanRedactor.js';

export interface CleanHtmlRowProperty {
  key: string;
  name: string;
  col: DatabaseSchemaColumn;
  value: string;
}

export interface CleanHtmlDatabase {
  id: string;
  title: string;
  titleKey: string;
  columns: { key: string; col: DatabaseSchemaColumn }[];
  rows: { id: string; pageId: string; cells: Record<string, string> }[];
}

const cleanPersonCellValue = (
  raw: string,
  ids: readonly string[] | undefined,
  hiddenMap: ReadonlyMap<string, UserRecord>,
  ctx: CleanExportContext,
  textParams: Parameters<typeof cleanPlainTextForHtml>[1],
): string => {
  if (ids && ids.length > 0 && ctx.cleanUsersById.size > 0) {
    const labels = ids.map((id) => {
      const hidden = hiddenMap.get(id);
      if (hidden?.pseudonym) return hidden.pseudonym;
      return ctx.cleanUsersById.get(id)?.name.trim() || id;
    });
    return cleanPlainTextForHtml(labels.join(', '), { ...textParams, personTerms: [] });
  }
  return cleanPlainTextForHtml(raw, textParams);
};

export const isTargetRestrictedInCleanMode = (
  db: DatabaseSync,
  rawPageId: string,
  ctx: CleanExportContext,
): boolean => {
  const norm = normalizeNotionId(rawPageId) ?? rawPageId;
  return ctx.restrictedPageIds.has(norm) || isPageEffectivelyLocked(db, norm);
};

export const isTargetTitleRestrictedInCleanMode = (
  db: DatabaseSync,
  rawPageId: string,
  ctx: CleanExportContext,
): boolean => {
  const norm = normalizeNotionId(rawPageId) ?? rawPageId;
  if (ctx.restrictedTitlePageIds.has(norm) || isTargetRestrictedInCleanMode(db, norm, ctx)) return true;
  const page = getPageRecord(db, norm);
  return listRowDatabaseIds(db, norm, page?.databaseId ?? null).some((dbId) => isDatabaseTitleColumnSecret(db, dbId));
};

const listSecretAssetNamesForPage = (db: DatabaseSync, pageId: string | null | undefined): string[] => {
  if (!pageId) return [];
  return listPageAssets(db, pageId)
    .filter((a) => isAssetEffectivelySecretDb(db, a))
    .map((a) => a.originalName.trim())
    .filter(Boolean);
};

const cleanFileCellList = (
  raw: string,
  hostSecretFiles: readonly string[],
  rowSecretFiles: readonly string[],
  textParams: Parameters<typeof cleanPlainTextForHtml>[1],
): string =>
  raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '' && !hostSecretFiles.includes(s) && !rowSecretFiles.includes(s))
    .map((s) => cleanPlainTextForHtml(s, textParams))
    .filter((s) => s !== '' && s !== MASK_BULLETS)
    .join(', ');

const REL_LIKE_TYPES = new Set(['relation', 'rollup', 'formula']);
const REL_UUID_RE = /[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}/gi;

const stripSecretAssetsFromCell = (db: DatabaseSync, rowPageId: string, raw: string): string => {
  if (!decodeMarkdownDestination(raw).toLowerCase().includes('nvault-asset:')) return raw;
  const secIds = collectSecretAssetIdsForText(db, rowPageId, false, raw);
  if (secIds.size === 0) return raw;
  const spans = collectAssetLinkSpans(raw, secIds).sort((a, b) => a.start - b.start || b.end - a.end);
  if (spans.length === 0) return raw;
  const parts: string[] = [];
  let cursor = 0;
  for (const sp of spans) {
    if (sp.start < cursor) continue;
    parts.push(raw.slice(cursor, sp.start));
    cursor = sp.end;
  }
  parts.push(raw.slice(cursor));
  return parts
    .join('')
    .replace(/(?:^\s*,\s*|\s*,\s*(?=,|$))/g, '')
    .trim();
};

const maskRestrictedRelationTokens = (
  db: DatabaseSync,
  value: string,
  restrictedTitlesLower: readonly string[],
  ctx: CleanExportContext,
): string => {
  if (value === '') return value;
  const withUuids = value.replace(REL_UUID_RE, (raw, offset: number, full: string) => {
    const prev = full.slice(Math.max(0, offset - 18), offset).toLowerCase();
    if (prev.endsWith('notion-page:') || prev.endsWith('notion-page&colon;')) return raw;
    const norm = normalizeNotionId(raw);
    return norm && isTargetTitleRestrictedInCleanMode(db, norm, ctx) ? MASK_BULLETS : raw;
  });
  if (restrictedTitlesLower.length === 0) return withUuids;
  const lower = withUuids.toLowerCase();
  const isBound = (ch: string | undefined) => ch === undefined || ch === ',' || /\s/.test(ch);
  const out: string[] = [];
  let i = 0;
  while (i < withUuids.length) {
    if (withUuids[i] === ',' || /\s/.test(withUuids[i] ?? '')) {
      out.push(withUuids[i] ?? '');
      i += 1;
      continue;
    }
    const atStart = i === 0 || isBound(withUuids[i - 1]);
    const hit = atStart
      ? restrictedTitlesLower.find((t) => lower.startsWith(t, i) && isBound(withUuids[i + t.length]))
      : undefined;
    if (hit) {
      out.push(MASK_BULLETS);
      i += hit.length;
      continue;
    }
    let end = i + 1;
    while (end < withUuids.length && !isBound(withUuids[end])) end += 1;
    out.push(withUuids.slice(i, end));
    i = end;
  }
  return out.join('');
};

const cleanSchemaColumn = (
  col: DatabaseSchemaColumn,
  textParams: Parameters<typeof cleanPlainTextForHtml>[1],
): DatabaseSchemaColumn => ({
  ...col,
  name: cleanPlainTextForHtml(col.name, textParams),
  ...(col.options
    ? { options: col.options.map((opt) => ({ ...opt, name: cleanPlainTextForHtml(opt.name, textParams) })) }
    : {}),
  ...(col.groups
    ? { groups: col.groups.map((grp) => ({ ...grp, name: cleanPlainTextForHtml(grp.name, textParams) })) }
    : {}),
});

const orderDatabaseColumns = (
  database: DatabaseRecord,
  omittedKeys: ReadonlySet<string>,
): { key: string; col: DatabaseSchemaColumn }[] => {
  const titleKey = findTitleColumnKey(database.schema);
  const firstViewOrder = database.views?.[0]?.properties.filter((p) => p.visible).map((p) => p.property) ?? [];
  const orderedKeys = [...new Set([titleKey, ...firstViewOrder, ...Object.keys(database.schema)])];
  return orderedKeys
    .filter((key) => !omittedKeys.has(key) && Object.hasOwn(database.schema, key))
    .map((key) => ({ key, col: database.schema[key] ?? { name: key, type: 'rich_text' } }));
};

const buildCleanDbRow = (
  db: DatabaseSync,
  row: DatabaseRowRecord,
  columns: readonly { key: string; col: DatabaseSchemaColumn }[],
  titleKey: string,
  shared: {
    ctx: CleanExportContext;
    hostPhrases: readonly string[];
    hostSecretFiles: readonly string[];
    hostOverrides: ReturnType<typeof listPageUserOverrideRecords>;
    rowPersonIds: Record<string, Record<string, string[]>>;
  },
): { id: string; pageId: string; cells: Record<string, string> } => {
  const rowFindings = applyPageFindingOverrides(
    shared.ctx.allowedFingerprints,
    shared.ctx.confirmedValues,
    listPageFindingRecords(db, row.pageId),
  );
  const rowSecretFiles = listSecretAssetNamesForPage(db, row.pageId);
  const phrases = [
    ...new Set([
      ...shared.hostPhrases,
      ...shared.ctx.restrictedTitles,
      ...shared.hostSecretFiles,
      ...rowSecretFiles,
      ...listSecretPhrasesForPageRecords(db, row.pageId).map((p) => p.phrase),
    ]),
  ];
  const personTerms = loadCleanPersonTermsForPage(db, row.pageId, shared.ctx, shared.hostOverrides);
  const hiddenMap = computeEffectiveHiddenUserMap(shared.ctx.cleanUsers, [
    ...shared.hostOverrides,
    ...listPageUserOverrideRecords(db, row.pageId),
  ]);
  const textParams = {
    confirmedValues: rowFindings.confirmedValues,
    allowedFingerprints: rowFindings.allowedFingerprints,
    findingBoundaries: shared.ctx.findingBoundaries,
    phrases,
    personTerms,
  };
  const cells: Record<string, string> = {};
  for (const { key, col } of columns) {
    const rawVal = key === titleKey ? row.title || (row.properties[key] ?? '') : (row.properties[key] ?? '');
    const raw = stripSecretAssetsFromCell(db, row.pageId, rawVal);
    if (col.type === 'person' || col.type === 'people') {
      cells[key] = cleanPersonCellValue(raw, shared.rowPersonIds[row.id]?.[key], hiddenMap, shared.ctx, textParams);
    } else if (col.type === 'file' || col.type === 'files') {
      cells[key] = cleanFileCellList(raw, shared.hostSecretFiles, rowSecretFiles, textParams);
    } else {
      const cleaned = cleanPlainTextForHtml(raw, textParams);
      cells[key] = REL_LIKE_TYPES.has(col.type)
        ? maskRestrictedRelationTokens(db, cleaned, shared.ctx.restrictedTitlesLower, shared.ctx)
        : cleaned;
    }
  }
  return { id: row.id, pageId: row.pageId, cells };
};

export function prepareDatabaseForHtml(
  db: DatabaseSync,
  databaseId: string,
  hostPageId: string,
  mode: HtmlExportMode,
  ctx: CleanExportContext | null,
): CleanHtmlDatabase | null {
  const found = getDatabaseWithRows(db, databaseId);
  if (!found) return null;
  const { database, rows } = found;
  const titleKey = findTitleColumnKey(database.schema);
  if (mode === 'original' || !ctx) {
    const columns = orderDatabaseColumns(database, new Set());
    const mappedRows = rows.map((row) => {
      const cells: Record<string, string> = {};
      for (const { key } of columns) {
        const rawCell = key === titleKey ? row.title || (row.properties[key] ?? '') : (row.properties[key] ?? '');
        cells[key] = unwrapOriginalMarkdown(rawCell);
      }
      return { id: row.id, pageId: row.pageId, cells };
    });
    return {
      id: database.id,
      title: unwrapOriginalMarkdown(database.title),
      titleKey,
      columns,
      rows: mappedRows,
    };
  }
  if (
    isDatabaseEffectivelyLocked(db, database.id, database.pageId ?? hostPageId) ||
    hasCorruptDatabaseSecrecyMetadata(db, database.id)
  ) {
    return null;
  }
  const secretSet = new Set(database.secretColumns);
  const hostId = database.pageId ?? hostPageId;
  const hostOverrideIds = [...new Set([hostPageId, database.pageId].filter((x): x is string => Boolean(x)))];
  const hostSecretFiles = [...new Set(hostOverrideIds.flatMap((id) => listSecretAssetNamesForPage(db, id)))];
  const hostPhrases = collectDbHostPhrases(db, database);
  const hostTextParams = {
    confirmedValues: ctx.confirmedValues,
    allowedFingerprints: ctx.allowedFingerprints,
    findingBoundaries: ctx.findingBoundaries,
    phrases: [...new Set([...hostPhrases, ...ctx.restrictedTitles])],
    personTerms: loadCleanPersonTermsForPage(db, hostId, ctx),
  };
  const columns = orderDatabaseColumns(database, secretSet).map(({ key, col }) => ({
    key,
    col: cleanSchemaColumn(col, hostTextParams),
  }));
  if (columns.length === 0) return null;
  const rowPersonIds = listDatabaseRowPeopleRecords(db, database.id);
  const hostOverrides = hostOverrideIds.flatMap((id) => listPageUserOverrideRecords(db, id));
  const visibleRows = rows
    .filter((row) => !isTargetRestrictedInCleanMode(db, row.pageId, ctx))
    .map((row) =>
      buildCleanDbRow(db, row, columns, titleKey, {
        ctx,
        hostPhrases,
        hostSecretFiles,
        hostOverrides,
        rowPersonIds,
      }),
    );
  return {
    id: database.id,
    title: cleanPlainTextForHtml(database.title, hostTextParams),
    titleKey,
    columns,
    rows: visibleRows,
  };
}

interface CleanRowDbCache {
  dbMeta: DatabaseRecord;
  lockedOrCorrupt: boolean;
  secretSet: Set<string>;
  hostSecretFiles: string[];
  hostPhrases: string[];
  hostOverrides: ReturnType<typeof listPageUserOverrideRecords>;
  rowPeopleByRowId: ReturnType<typeof listDatabaseRowPeopleRecords>;
}

const rowDbCacheByCtx = new WeakMap<CleanExportContext, Map<string, CleanRowDbCache | null>>();

const loadCleanRowDbCache = (db: DatabaseSync, databaseId: string, ctx: CleanExportContext): CleanRowDbCache | null => {
  let byDb = rowDbCacheByCtx.get(ctx);
  if (!byDb) {
    byDb = new Map();
    rowDbCacheByCtx.set(ctx, byDb);
  }
  if (byDb.has(databaseId)) return byDb.get(databaseId) ?? null;
  const dbMeta = getDatabaseMetaRecord(db, databaseId);
  if (!dbMeta) {
    byDb.set(databaseId, null);
    return null;
  }
  const lockedOrCorrupt =
    isDatabaseEffectivelyLocked(db, dbMeta.id, dbMeta.pageId) || hasCorruptDatabaseSecrecyMetadata(db, dbMeta.id);
  const entry: CleanRowDbCache = lockedOrCorrupt
    ? {
        dbMeta,
        lockedOrCorrupt: true,
        secretSet: new Set(),
        hostSecretFiles: [],
        hostPhrases: [],
        hostOverrides: [],
        rowPeopleByRowId: {},
      }
    : {
        dbMeta,
        lockedOrCorrupt: false,
        secretSet: new Set(dbMeta.secretColumns),
        hostSecretFiles: listSecretAssetNamesForPage(db, dbMeta.pageId),
        hostPhrases: collectDbHostPhrases(db, dbMeta),
        hostOverrides: dbMeta.pageId ? listPageUserOverrideRecords(db, dbMeta.pageId) : [],
        rowPeopleByRowId: listDatabaseRowPeopleRecords(db, dbMeta.id),
      };
  byDb.set(databaseId, entry);
  return entry;
};

export function prepareRowPropertiesForHtml(
  db: DatabaseSync,
  page: PageRecord,
  mode: HtmlExportMode,
  ctx: CleanExportContext | null,
): CleanHtmlRowProperty[] {
  if (!page.isDatabaseRow || !page.databaseId) return [];
  if (mode === 'original' || !ctx) {
    const dbMeta = getDatabaseMetaRecord(db, page.databaseId);
    if (!dbMeta) return [];
    const rawRow = db
      .prepare('SELECT properties_json FROM database_rows WHERE database_id = ? AND page_id = ? LIMIT 1')
      .get(dbMeta.id, page.id);
    if (!rawRow) return [];
    const rawProps = parseJsonStringMap(readStr(rawRow, 'properties_json', '{}'));
    return Object.entries(dbMeta.schema)
      .filter(([key, col]) => col.type !== 'title' && (rawProps[key] ?? '').trim() !== '')
      .map(([key, col]) => ({ key, name: col.name, col, value: unwrapOriginalMarkdown(rawProps[key] ?? '') }));
  }
  const cached = loadCleanRowDbCache(db, page.databaseId, ctx);
  if (!cached || cached.lockedOrCorrupt) return [];
  const { dbMeta, secretSet, hostSecretFiles, hostPhrases, hostOverrides, rowPeopleByRowId } = cached;
  const rawRow = db
    .prepare('SELECT id, properties_json FROM database_rows WHERE database_id = ? AND page_id = ? LIMIT 1')
    .get(dbMeta.id, page.id);
  if (!rawRow) return [];
  const rowId = readStr(rawRow, 'id');
  const rawProps = parseJsonStringMap(readStr(rawRow, 'properties_json', '{}'));
  const rowSecretFiles = listSecretAssetNamesForPage(db, page.id);
  const rowFindings = applyPageFindingOverrides(
    ctx.allowedFingerprints,
    ctx.confirmedValues,
    listPageFindingRecords(db, page.id),
  );
  const phrases = [
    ...new Set([
      ...hostPhrases,
      ...ctx.restrictedTitles,
      ...hostSecretFiles,
      ...rowSecretFiles,
      ...listSecretPhrasesForPageRecords(db, page.id).map((p) => p.phrase),
    ]),
  ];
  const textParams = {
    confirmedValues: rowFindings.confirmedValues,
    allowedFingerprints: rowFindings.allowedFingerprints,
    findingBoundaries: ctx.findingBoundaries,
    phrases,
    personTerms: loadCleanPersonTermsForPage(db, page.id, ctx, hostOverrides),
  };
  const hiddenMap = computeEffectiveHiddenUserMap(ctx.cleanUsers, [
    ...hostOverrides,
    ...listPageUserOverrideRecords(db, page.id),
  ]);
  const personIdsByCol = rowPeopleByRowId[rowId] ?? {};
  return Object.entries(dbMeta.schema)
    .filter(([key, col]) => col.type !== 'title' && !secretSet.has(key) && (rawProps[key] ?? '').trim() !== '')
    .map(([key, col]) => {
      const cleanedCol = cleanSchemaColumn(col, textParams);
      const rawVal = stripSecretAssetsFromCell(db, page.id, rawProps[key] ?? '');
      const value =
        col.type === 'person' || col.type === 'people'
          ? cleanPersonCellValue(rawVal, personIdsByCol[key], hiddenMap, ctx, textParams)
          : col.type === 'file' || col.type === 'files'
            ? cleanFileCellList(rawVal, hostSecretFiles, rowSecretFiles, textParams)
            : REL_LIKE_TYPES.has(col.type)
              ? maskRestrictedRelationTokens(
                  db,
                  cleanPlainTextForHtml(rawVal, textParams),
                  ctx.restrictedTitlesLower,
                  ctx,
                )
              : cleanPlainTextForHtml(rawVal, textParams);
      return { key, name: cleanedCol.name, col: cleanedCol, value };
    })
    .filter((item) => item.value.trim() !== '');
}
