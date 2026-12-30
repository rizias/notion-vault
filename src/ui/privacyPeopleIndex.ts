import type { DatabaseSync } from 'node:sqlite';
import {
  buildNamesakeCountsMap,
  computeNamesakeNameSet,
  detectPageNamesakeWarningsFromData,
  type NamesakeWarning,
} from '../secrets/personRedaction.js';
import { readNum, readOptStr, readStr } from '../storage/rowParsers.js';
import { hasStorageTable } from '../storage/vaultPrivacy.js';
import type { NamesakeDecisionRecord, PageUserOverrideRecord, UserRecord } from '../storage/vaultTypes.js';
import type { RouteContext } from './httpUtils.js';

export type PersonMentionRole = 'text' | 'email' | 'table' | 'author';

export interface PersonMentionPage {
  id: string;
  title: string;
  roles: PersonMentionRole[];
}

export interface UserPageIndex {
  pageRefs: Map<string, Map<string, PersonMentionPage>>;
  pageTitleMap: Map<string, string>;
}

interface CachedPrivacyState {
  stamp: string;
  userPageIndex?: UserPageIndex;
  namesakeWarnings?: NamesakeWarning[];
}

const cacheByDb = new WeakMap<DatabaseSync, CachedPrivacyState>();

const computePrivacyIndexStamp = (db: DatabaseSync): string => {
  const row = db.prepare('SELECT (SELECT data_version FROM pragma_data_version) AS dv, total_changes() AS tc').get();
  if (!row) return '0:0';
  return `${readNum(row, 'dv')}:${readNum(row, 'tc')}`;
};

const getCacheEntry = (db: DatabaseSync): CachedPrivacyState => {
  const stamp = computePrivacyIndexStamp(db);
  const existing = cacheByDb.get(db);
  if (existing && existing.stamp === stamp) return existing;
  const fresh: CachedPrivacyState = { stamp };
  cacheByDb.set(db, fresh);
  return fresh;
};

const groupByPageId = <T extends { pageId: string }>(items: readonly T[]): Map<string, T[]> => {
  const grouped = new Map<string, T[]>();
  for (const item of items) {
    const list = grouped.get(item.pageId);
    if (list) list.push(item);
    else grouped.set(item.pageId, [item]);
  }
  return grouped;
};

const buildUserMatchers = (users: readonly UserRecord[]) =>
  users.map((user) => {
    const rawTerms = [user.name, ...(user.aliases ?? [])].map((t) => t.trim().toLowerCase()).filter(Boolean);
    return {
      id: user.id,
      textTerms: [...new Set(rawTerms)],
      email: (user.email ?? '').trim().toLowerCase(),
    };
  });

const addPageRole = (
  pageRefs: Map<string, Map<string, PersonMentionPage>>,
  userId: string,
  pageId: string,
  title: string,
  role: PersonMentionRole,
): void => {
  const byPage = pageRefs.get(userId) ?? new Map<string, PersonMentionPage>();
  const existing = byPage.get(pageId);
  if (existing) {
    if (!existing.roles.includes(role)) existing.roles.push(role);
    return;
  }
  byPage.set(pageId, { id: pageId, title, roles: [role] });
  pageRefs.set(userId, byPage);
};

const scanBodyForMatchers = (
  pageRefs: Map<string, Map<string, PersonMentionPage>>,
  pageId: string,
  title: string,
  lowerMd: string,
  matchers: ReturnType<typeof buildUserMatchers>,
): void => {
  for (const matcher of matchers) {
    if (matcher.textTerms.some((term) => lowerMd.includes(term))) {
      addPageRole(pageRefs, matcher.id, pageId, title, 'text');
    }
    if (matcher.email !== '' && lowerMd.includes(matcher.email)) {
      addPageRole(pageRefs, matcher.id, pageId, title, 'email');
    }
  }
};

const indexCommentsAndDiscussions = (
  db: DatabaseSync,
  pageRefs: Map<string, Map<string, PersonMentionPage>>,
  pageTitleMap: ReadonlyMap<string, string>,
  matchers: ReturnType<typeof buildUserMatchers>,
): void => {
  if (hasStorageTable(db, 'page_comments')) {
    const rows = db.prepare('SELECT page_id, author_id, markdown FROM page_comments').all();
    for (const row of rows) {
      const pageId = readStr(row, 'page_id');
      const title = pageTitleMap.get(pageId) ?? pageId;
      const authorId = readOptStr(row, 'author_id');
      if (authorId) addPageRole(pageRefs, authorId, pageId, title, 'author');
      const lowerMd = readStr(row, 'markdown').toLowerCase();
      if (lowerMd !== '') scanBodyForMatchers(pageRefs, pageId, title, lowerMd, matchers);
    }
  }
  if (hasStorageTable(db, 'page_discussions')) {
    const rows = db.prepare('SELECT page_id, context FROM page_discussions WHERE context IS NOT NULL').all();
    for (const row of rows) {
      const pageId = readStr(row, 'page_id');
      const title = pageTitleMap.get(pageId) ?? pageId;
      const lowerCtx = readStr(row, 'context').toLowerCase();
      if (lowerCtx !== '') scanBodyForMatchers(pageRefs, pageId, title, lowerCtx, matchers);
    }
  }
};

const buildUserPageIndex = (ctx: RouteContext, users: readonly UserRecord[]): UserPageIndex => {
  const pageRefs = new Map<string, Map<string, PersonMentionPage>>();
  const matchers = buildUserMatchers(users);
  const authorsByPage = new Map(ctx.vault.listAllPageAuthors().map((a) => [a.pageId, a]));
  const pageTitleMap = new Map<string, string>();
  for (const row of ctx.vault.listAllPageBodies()) {
    const pageId = row.id;
    const title = row.title;
    const lowerMd = row.body.toLowerCase();
    pageTitleMap.set(pageId, title);
    const authors = authorsByPage.get(pageId);
    if (authors?.createdById) addPageRole(pageRefs, authors.createdById, pageId, title, 'author');
    if (authors?.lastEditedById) addPageRole(pageRefs, authors.lastEditedById, pageId, title, 'author');
    if (lowerMd !== '') scanBodyForMatchers(pageRefs, pageId, title, lowerMd, matchers);
  }
  for (const entry of ctx.vault.listAllDatabaseHostPeople()) {
    const hostTitle = pageTitleMap.get(entry.pageId) ?? entry.title;
    for (const uid of entry.userIds) addPageRole(pageRefs, uid, entry.pageId, hostTitle, 'table');
  }
  indexCommentsAndDiscussions(ctx.vault.db, pageRefs, pageTitleMap, matchers);
  return { pageRefs, pageTitleMap };
};

export const getCachedUserPageIndex = (ctx: RouteContext, users: readonly UserRecord[]): UserPageIndex => {
  const entry = getCacheEntry(ctx.vault.db);
  if (entry.userPageIndex) return entry.userPageIndex;
  const built = buildUserPageIndex(ctx, users);
  entry.userPageIndex = built;
  return built;
};

type VaultCtx = Pick<RouteContext, 'vault'>;

const computeNamesakeWarnings = (ctx: VaultCtx, users: readonly UserRecord[]): NamesakeWarning[] => {
  if (users.length < 2) return [];
  const namesakes = computeNamesakeNameSet(users);
  if (namesakes.size === 0) return [];
  const allOverrides = ctx.vault.listPageUserOverrides();
  const hasHideOverride = (userId: string) => allOverrides.some((ov) => ov.userId === userId && ov.mode === 'hide');
  const hasHiddenNamesake = users.some(
    (u) => namesakes.has(u.name.trim().toLowerCase()) && (u.isSecret || hasHideOverride(u.id)),
  );
  if (!hasHiddenNamesake) return [];
  const countsByName = buildNamesakeCountsMap(users, namesakes);
  const overridesByPage = groupByPageId<PageUserOverrideRecord>(allOverrides);
  const decisionsByPage = groupByPageId<NamesakeDecisionRecord>(ctx.vault.listNamesakeDecisions());
  const warnings: NamesakeWarning[] = [];
  for (const row of ctx.vault.listAllPageBodies()) {
    const pageId = row.id;
    const body = row.body;
    if (!pageId || body === '') continue;
    warnings.push(
      ...detectPageNamesakeWarningsFromData(pageId, body, {
        users,
        namesakes,
        countsByName,
        pageOverrides: overridesByPage.get(pageId) ?? [],
        namesakeDecisions: decisionsByPage.get(pageId) ?? [],
      }),
    );
  }
  return warnings;
};

export const getCachedNamesakeWarnings = (ctx: VaultCtx, users: readonly UserRecord[]): NamesakeWarning[] => {
  const entry = getCacheEntry(ctx.vault.db);
  if (entry.namesakeWarnings) return entry.namesakeWarnings;
  const built = computeNamesakeWarnings(ctx, users);
  entry.namesakeWarnings = built;
  return built;
};

const isMentionRole = (raw: string): raw is PersonMentionRole =>
  raw === 'text' || raw === 'email' || raw === 'table' || raw === 'author';

export const queryPrivacyPersonPages = (
  ctx: RouteContext,
  userId: string,
  params: { q: string; role: string; page: number; pageSize: number },
) => {
  const users = ctx.vault.listUsers();
  const index = getCachedUserPageIndex(ctx, users);
  const all = [...(index.pageRefs.get(userId)?.values() ?? [])];
  const q = params.q.trim().toLowerCase();
  const roleFilter = isMentionRole(params.role) ? params.role : null;
  const filtered = all
    .filter((item) => (!roleFilter || item.roles.includes(roleFilter)) && (!q || item.title.toLowerCase().includes(q)))
    .sort((a, b) => a.title.localeCompare(b.title));
  const start = (params.page - 1) * params.pageSize;
  return {
    items: filtered.slice(start, start + params.pageSize),
    total: filtered.length,
    page: params.page,
    pageSize: params.pageSize,
  };
};
