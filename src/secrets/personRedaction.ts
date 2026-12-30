import type { DatabaseSync } from 'node:sqlite';
import { listNamesakeDecisionRecords, listPageUserOverrideRecords } from '../storage/vaultPrivacy.js';
import { listUserRecords } from '../storage/vaultUsers.js';
import type { NamesakeDecisionRecord, PageUserOverrideRecord, UserRecord } from '../storage/vaultTypes.js';

export interface PersonReplacementTerm {
  term: string;
  placeholder: string;
  userId: string;
}

export interface NamesakeWarning {
  pageId: string;
  mentionText: string;
  userId: string;
  userName: string;
  pseudonym: string;
  otherNamesakeCount: number;
  count: number;
}

export const getUserPlaceholder = (user: Pick<UserRecord, 'pseudonym'>): string =>
  user.pseudonym && user.pseudonym.trim() !== '' ? user.pseudonym.trim() : '[REDACTED:person]';

export const computeNamesakeNameSet = (users: readonly UserRecord[]): Set<string> => {
  const counts = new Map<string, number>();
  for (const user of users) {
    const key = user.name.trim().toLowerCase();
    if (!key) continue;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const namesakes = new Set<string>();
  for (const [key, count] of counts) {
    if (count >= 2) namesakes.add(key);
  }
  return namesakes;
};

export const computeEffectiveHiddenUserMap = (
  users: readonly UserRecord[],
  pageOverrides?: readonly PageUserOverrideRecord[],
): Map<string, UserRecord> => {
  const overrideMap = new Map<string, 'show' | 'hide'>();
  for (const ov of pageOverrides ?? []) overrideMap.set(ov.userId, ov.mode);
  const hidden = new Map<string, UserRecord>();
  for (const user of users) {
    const ov = overrideMap.get(user.id);
    const effective = ov === 'show' ? false : ov === 'hide' ? true : user.isSecret;
    if (effective) hidden.set(user.id, user);
  }
  return hidden;
};

const addUniqueIdTerms = (user: UserRecord, placeholder: string, map: Map<string, PersonReplacementTerm>): void => {
  const add = (term: string) => {
    const clean = term.trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (!map.has(key)) map.set(key, { term: clean, placeholder, userId: user.id });
  };
  const email = user.email?.trim() ?? '';
  if (email) add(email);
  const id = user.id.trim();
  if (id) {
    add(id);
    const compact = id.replaceAll('-', '');
    if (compact.length === 32 && /^[0-9a-f]{32}$/i.test(compact)) add(compact.toLowerCase());
  }
};

const collectAliasOwnerCounts = (users: readonly UserRecord[]): Map<string, number> => {
  const counts = new Map<string, number>();
  for (const user of users) {
    const seen = new Set<string>();
    for (const raw of [user.name, ...(user.aliases ?? [])]) {
      const key = raw.trim().toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return counts;
};

const addNameAndAliasTerms = (
  user: UserRecord,
  placeholder: string,
  ctx: {
    namesakes: ReadonlySet<string>;
    aliasCounts: ReadonlyMap<string, number>;
    decisions: ReadonlyMap<string, 'hide' | 'allow'>;
  },
  map: Map<string, PersonReplacementTerm>,
): void => {
  const add = (term: string) => {
    const clean = term.trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (!map.has(key)) map.set(key, { term: clean, placeholder, userId: user.id });
  };
  const name = user.name.trim();
  if (name) {
    const nameKey = name.toLowerCase();
    add(`@${name}`);
    const decision = ctx.decisions.get(`${nameKey}::${user.id}`);
    if (!ctx.namesakes.has(nameKey) || decision === 'hide') add(name);
  }
  for (const rawAlias of user.aliases ?? []) {
    const alias = rawAlias.trim();
    if (!alias) continue;
    const aliasKey = alias.toLowerCase();
    const isUnique = (ctx.aliasCounts.get(aliasKey) ?? 0) <= 1;
    const decision = ctx.decisions.get(`${aliasKey}::${user.id}`);
    if (isUnique || decision === 'hide') add(alias);
  }
};

const buildDecisionMap = (decisions: readonly NamesakeDecisionRecord[]): Map<string, 'hide' | 'allow'> => {
  const out = new Map<string, 'hide' | 'allow'>();
  for (const d of decisions) out.set(`${d.mentionText.trim().toLowerCase()}::${d.userId}`, d.decision);
  return out;
};

export const buildPersonReplacementTerms = (
  allUsers: readonly UserRecord[],
  opts?: {
    pageOverrides?: readonly PageUserOverrideRecord[];
    namesakeDecisions?: readonly NamesakeDecisionRecord[];
  },
): PersonReplacementTerm[] => {
  const hiddenMap = computeEffectiveHiddenUserMap(allUsers, opts?.pageOverrides);
  if (hiddenMap.size === 0) return [];
  const namesakes = computeNamesakeNameSet(allUsers);
  const aliasCounts = collectAliasOwnerCounts(allUsers);
  const decisions = buildDecisionMap(opts?.namesakeDecisions ?? []);
  const byTerm = new Map<string, PersonReplacementTerm>();
  for (const user of hiddenMap.values()) {
    const placeholder = getUserPlaceholder(user);
    addUniqueIdTerms(user, placeholder, byTerm);
    addNameAndAliasTerms(user, placeholder, { namesakes, aliasCounts, decisions }, byTerm);
  }
  return [...byTerm.values()].sort((a, b) => b.term.length - a.term.length);
};

export const loadPersonTermsForPage = (
  db: DatabaseSync,
  pageId: string,
  allUsers?: readonly UserRecord[],
): PersonReplacementTerm[] => {
  const users = allUsers ?? listUserRecords(db);
  const overrides = listPageUserOverrideRecords(db, pageId);
  const decisions = listNamesakeDecisionRecords(db, pageId);
  return buildPersonReplacementTerms(users, { pageOverrides: overrides, namesakeDecisions: decisions });
};

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const countBareMentions = (text: string, name: string): number => {
  const re = new RegExp(`(?<!@)${escapeRegExp(name)}`, 'giu');
  let count = 0;
  let match = re.exec(text);
  while (match !== null) {
    count += 1;
    const step = Array.from(match[0])[0]?.length ?? 1;
    re.lastIndex = match.index + step;
    match = re.exec(text);
  }
  return count;
};

export interface NamesakeScanContext {
  users: readonly UserRecord[];
  namesakes: ReadonlySet<string>;
  countsByName: ReadonlyMap<string, number>;
  pageOverrides: readonly PageUserOverrideRecord[];
  namesakeDecisions: readonly NamesakeDecisionRecord[];
}

export const buildNamesakeCountsMap = (
  users: readonly UserRecord[],
  namesakes: ReadonlySet<string>,
): Map<string, number> => {
  const countsByName = new Map<string, number>();
  for (const user of users) {
    const k = user.name.trim().toLowerCase();
    if (namesakes.has(k)) countsByName.set(k, (countsByName.get(k) ?? 0) + 1);
  }
  return countsByName;
};

export const detectPageNamesakeWarningsFromData = (
  pageId: string,
  text: string,
  ctx: NamesakeScanContext,
): NamesakeWarning[] => {
  if (ctx.namesakes.size === 0 || text.trim() === '') return [];
  const hiddenMap = computeEffectiveHiddenUserMap(ctx.users, ctx.pageOverrides);
  const decisions = buildDecisionMap(ctx.namesakeDecisions);
  const warnings: NamesakeWarning[] = [];
  for (const user of hiddenMap.values()) {
    const name = user.name.trim();
    const key = name.toLowerCase();
    if (!ctx.namesakes.has(key) || decisions.has(`${key}::${user.id}`)) continue;
    const count = countBareMentions(text, name);
    if (count === 0) continue;
    warnings.push({
      pageId,
      mentionText: name,
      userId: user.id,
      userName: name,
      pseudonym: getUserPlaceholder(user),
      otherNamesakeCount: Math.max(0, (ctx.countsByName.get(key) ?? 2) - 1),
      count,
    });
  }
  return warnings;
};

export const detectPageNamesakeWarnings = (
  db: DatabaseSync,
  pageId: string,
  text: string,
  allUsers?: readonly UserRecord[],
): NamesakeWarning[] => {
  const users = allUsers ?? listUserRecords(db);
  if (users.length < 2 || text.trim() === '') return [];
  const namesakes = computeNamesakeNameSet(users);
  if (namesakes.size === 0) return [];
  return detectPageNamesakeWarningsFromData(pageId, text, {
    users,
    namesakes,
    countsByName: buildNamesakeCountsMap(users, namesakes),
    pageOverrides: listPageUserOverrideRecords(db, pageId),
    namesakeDecisions: listNamesakeDecisionRecords(db, pageId),
  });
};
