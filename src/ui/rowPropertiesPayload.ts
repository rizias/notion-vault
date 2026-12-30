import { computeNamesakeNameSet } from '../secrets/personRedaction.js';
import {
  computeEffectivelyLockedPageIds,
  isDatabaseEffectivelyLocked,
  isPageEffectivelyLocked,
} from '../secrets/policy.js';
import { collectDbHostPhrases, redactDatabaseRowForAgentDb, sanitizeDatabaseSchema } from '../secrets/redactionDb.js';
import { loadRedactionContext } from '../secrets/redactionCore.js';
import { redactPlainValue } from '../secrets/redactor.js';
import { buildDualLinks } from '../storage/links.js';
import { parseJsonStringMap, readOptStr, readStr } from '../storage/rowParsers.js';
import type { DatabaseRecord, DatabaseSchemaColumn, PageRecord } from '../storage/vaultTypes.js';
import { isImageIcon, type RouteContext } from './httpUtils.js';

export interface RowPropertiesPayload {
  databaseId: string;
  databaseTitle: string;
  databasePageId: string | null;
  schema: Record<string, DatabaseSchemaColumn>;
  properties: Record<string, string>;
  personIds: Record<string, string[]>;
  secretColumns: string[];
  users: { id: string; name: string; isSecret: boolean; pseudonym: string | null; hasNamesake: boolean }[];
}

const findRowRecord = (ctx: RouteContext, databaseId: string, pageId: string) =>
  ctx.vault.db
    .prepare('SELECT id, properties_json FROM database_rows WHERE database_id = ? AND page_id = ? LIMIT 1')
    .get(databaseId, pageId);

const resolveRedactedRowPayload = (
  ctx: RouteContext,
  dbMeta: DatabaseRecord,
  rowPageId: string,
): RowPropertiesPayload | null => {
  if (isDatabaseEffectivelyLocked(ctx.vault.db, dbMeta.id, dbMeta.pageId)) return null;
  const target = redactDatabaseRowForAgentDb(ctx.vault.db, dbMeta.id, rowPageId);
  if (!target) return null;
  const rctx = loadRedactionContext(ctx.vault.db);
  const hostPhrases = collectDbHostPhrases(ctx.vault.db, dbMeta);
  const usePagePersons = rctx.allUsers.length > 0;
  const databaseTitle = redactPlainValue(
    dbMeta.title,
    rctx.confirmedValues,
    rctx.allowedFingerprints,
    hostPhrases,
    usePagePersons ? undefined : rctx.hiddenUserTerms,
    usePagePersons ? rctx.hiddenPersonTerms : undefined,
  );
  const schema = sanitizeDatabaseSchema(dbMeta.schema, dbMeta.secretColumns, rctx, hostPhrases);
  return {
    databaseId: dbMeta.id,
    databaseTitle,
    databasePageId: dbMeta.pageId,
    schema,
    properties: target.properties,
    personIds: {},
    secretColumns: dbMeta.secretColumns,
    users: [],
  };
};

const buildHumanRowPayload = (
  ctx: RouteContext,
  dbMeta: DatabaseRecord,
  rowId: string,
  propsJson: string,
): RowPropertiesPayload => {
  const allUsers = ctx.vault.listUsers();
  const namesakes = computeNamesakeNameSet(allUsers);
  return {
    databaseId: dbMeta.id,
    databaseTitle: dbMeta.title,
    databasePageId: dbMeta.pageId,
    schema: dbMeta.schema,
    properties: parseJsonStringMap(propsJson),
    personIds: ctx.vault.listDatabaseRowPeople(dbMeta.id)[rowId] ?? {},
    secretColumns: dbMeta.secretColumns,
    users: allUsers.map((u) => ({
      id: u.id,
      name: u.name,
      isSecret: u.isSecret,
      pseudonym: u.pseudonym ?? null,
      hasNamesake: namesakes.has(u.name.trim().toLowerCase()),
    })),
  };
};

export function buildRowPropertiesPayload(
  ctx: RouteContext,
  page: PageRecord,
  aiView: boolean,
): RowPropertiesPayload | null {
  if (!page.isDatabaseRow || !page.databaseId) return null;
  const dbMeta = ctx.vault.getDatabaseMeta(page.databaseId);
  if (!dbMeta) return null;
  const rawRow = findRowRecord(ctx, dbMeta.id, page.id);
  if (!rawRow) return null;
  const rowId = readStr(rawRow, 'id');
  return aiView
    ? resolveRedactedRowPayload(ctx, dbMeta, page.id)
    : buildHumanRowPayload(ctx, dbMeta, rowId, readStr(rawRow, 'properties_json', '{}'));
}

const buildVirtualPageObj = (params: {
  pageId: string;
  parentId: string | null;
  title: string;
  pageLocked: boolean;
  isExcluded: boolean;
  aiView: boolean;
  syncedAt: string | null;
  remoteEditedAt: string | null;
  localUrl: string;
  notionUrl: string;
}) => ({
  id: params.pageId,
  parentId: params.parentId,
  title: params.title,
  icon: null,
  iconUrl: null,
  isFavorite: false,
  secretLock: 'none' as const,
  isSecretLocked: params.pageLocked,
  isNotionLocked: false,
  pageType: 'page' as const,
  isFullWidth: false,
  agentHint: '',
  isExcluded: params.isExcluded,
  needsOnDemandSync: !params.aiView,
  syncStatus: 'synced',
  syncedAt: params.syncedAt,
  remoteCreatedAt: null,
  remoteEditedAt: params.remoteEditedAt,
  createdBy: null,
  createdBySecret: false,
  lastEditedBy: null,
  lastEditedBySecret: false,
  viewedAt: new Date().toISOString(),
  lastError: null,
  localMarkdown: '',
  baseMarkdown: '',
  remoteMarkdown: '',
  localUrl: params.localUrl,
  notionUrl: params.notionUrl,
  cover: null,
  coverUrl: null,
});

const buildVirtualBreadcrumbs = (
  ctx: RouteContext,
  dbMeta: DatabaseRecord,
  pageId: string,
  title: string,
  lockedIds?: ReadonlySet<string>,
) => {
  const profileQuery = `?profile=${encodeURIComponent(ctx.config.profileName)}`;
  const parentCrumbs = dbMeta.pageId
    ? ctx.vault.getBreadcrumbs(dbMeta.pageId).map((c) => {
        if (lockedIds?.has(c.id)) return { ...c, title: '[SECRET PAGE]', icon: null, iconUrl: null };
        return {
          ...c,
          iconUrl: isImageIcon(c.icon) ? `/api/pages/${encodeURIComponent(c.id)}/icon${profileQuery}` : null,
        };
      })
    : [];
  return [...parentCrumbs, { id: pageId, title, icon: null, iconUrl: null }];
};

const resolveVirtualRowTitle = (
  schema: DatabaseRecord['schema'],
  rawTitle: string,
  rowProperties: RowPropertiesPayload | null,
  pageLocked: boolean,
  aiView: boolean,
): string => {
  if (!aiView) return rawTitle;
  if (pageLocked || !rowProperties) return '[SECRET PAGE]';
  const titleKey = Object.keys(schema).find((k) => schema[k]?.type === 'title') ?? 'title';
  return rowProperties.properties[titleKey] ?? '[SECRET PAGE]';
};

const resolveVirtualHostOrigin = (ctx: RouteContext, hostPageId: string | null): string =>
  hostPageId ? (ctx.vault.getPageSummary(hostPageId)?.origin ?? 'https://www.notion.so') : 'https://www.notion.so';

export function buildVirtualDatabaseRowDetail(ctx: RouteContext, pageId: string, aiView: boolean) {
  const row = ctx.vault.db
    .prepare(
      'SELECT id, database_id, page_id, title, properties_json, remote_edited_at, synced_at ' +
        'FROM database_rows WHERE page_id = ? LIMIT 1',
    )
    .get(pageId);
  if (!row) return null;
  const dbId = readStr(row, 'database_id');
  const rowId = readStr(row, 'id');
  const dbMeta = ctx.vault.getDatabaseMeta(dbId);
  if (!dbMeta) return null;
  const hostOrigin = resolveVirtualHostOrigin(ctx, dbMeta.pageId);
  const pageLocked = isDatabaseEffectivelyLocked(ctx.vault.db, dbId) || isPageEffectivelyLocked(ctx.vault.db, pageId);
  const links = buildDualLinks(pageId, ctx.host, ctx.getPort(), hostOrigin);
  const rowProperties = aiView
    ? resolveRedactedRowPayload(ctx, dbMeta, pageId)
    : buildHumanRowPayload(ctx, dbMeta, rowId, readStr(row, 'properties_json', '{}'));
  const title = resolveVirtualRowTitle(dbMeta.schema, readStr(row, 'title', pageId), rowProperties, pageLocked, aiView);
  const lockedIds = aiView ? computeEffectivelyLockedPageIds(ctx.vault.db) : undefined;
  const rawBacklinks = ctx.vault.getBacklinks(pageId);
  const backlinks = lockedIds ? rawBacklinks.filter((b) => !lockedIds.has(b.id)) : rawBacklinks;
  const syncedAt = readOptStr(row, 'synced_at') ?? dbMeta.syncedAt;
  return {
    profile: ctx.config.profileName,
    revisionStamp: `virtual:${dbId}:${rowId}:${syncedAt ?? ''}`,
    aiView,
    page: buildVirtualPageObj({
      pageId,
      parentId: dbMeta.pageId,
      title,
      pageLocked,
      isExcluded: ctx.vault.isExcluded(pageId),
      aiView,
      syncedAt,
      remoteEditedAt: readOptStr(row, 'remote_edited_at'),
      localUrl: links.localUrl,
      notionUrl: links.notionUrl,
    }),
    html: '',
    toc: [],
    breadcrumbs: buildVirtualBreadcrumbs(ctx, dbMeta, pageId, title, lockedIds),
    backlinks,
    findings: [],
    secretPhrases: [],
    pageUsers: [],
    namesakeWarnings: [],
    assets: [],
    orphanAssets: [],
    rowProperties,
    discussions: [],
  };
}
