import type { DatabaseSync } from 'node:sqlite';
import { listProfiles, loadConfig } from '../config/loader.js';
import { computeEffectivelyLockedPageIds, isPageEffectivelyLocked } from '../secrets/policy.js';
import { openVaultReadOnly } from '../storage/db.js';
import { extractNotionUrlTitleHint, type ParsedNotionUrlTarget, parseNotionUrlTarget } from '../storage/links.js';
import { readOptStr, readStr } from '../storage/rowParsers.js';
import { getPageSummaryRecord } from '../storage/vaultPages.js';
import type { PageSummaryRecord } from '../storage/vaultTypes.js';
import { type RouteContext, summarizePage } from './httpUtils.js';

export type OfflineUrlMatch = ReturnType<typeof summarizePage> & {
  profile: string;
  origin: string;
  databaseId: string | null;
  matchedByUrl: true;
  viewId?: string;
  blockId?: string;
};

const attachUrlMeta = (
  base: ReturnType<typeof summarizePage>,
  meta: { profile: string; origin: string; databaseId: string | null },
  parsed: ParsedNotionUrlTarget,
): OfflineUrlMatch => ({
  ...base,
  profile: meta.profile,
  origin: meta.origin,
  databaseId: meta.databaseId,
  matchedByUrl: true,
  ...(parsed.viewId ? { viewId: parsed.viewId } : {}),
  ...(parsed.blockId ? { blockId: parsed.blockId } : {}),
});

const makeSyntheticSummaryRecord = (params: {
  id: string;
  parentId: string | null;
  title: string;
  remoteEditedAt: string | null;
  syncedAt: string | null;
  isDatabaseRow: boolean;
  databaseId: string | null;
  origin?: string;
}): PageSummaryRecord => ({
  id: params.id,
  scopeId: null,
  parentId: params.parentId,
  title: params.title,
  isDatabaseRow: params.isDatabaseRow,
  databaseId: params.databaseId,
  isFavorite: false,
  secretLock: 'none',
  isNotionLocked: false,
  agentHint: '',
  remoteVersion: 1,
  remoteCreatedAt: null,
  remoteEditedAt: params.remoteEditedAt,
  createdBy: null,
  lastEditedBy: null,
  syncedAt: params.syncedAt,
  syncStatus: 'synced',
  lastError: null,
  icon: null,
  cover: null,
  origin: params.origin || 'https://www.notion.so',
  position: 0,
  viewedAt: null,
});

const resolveVirtualRowCard = (
  db: DatabaseSync,
  profile: string,
  parsed: ParsedNotionUrlTarget,
): OfflineUrlMatch | null => {
  const row = db
    .prepare(
      `SELECT r.id AS row_id, r.page_id AS page_id, r.database_id AS database_id, r.title AS title,
              r.remote_edited_at AS remote_edited_at, r.synced_at AS synced_at,
              d.page_id AS host_page_id, hp.origin AS host_origin
       FROM database_rows r
       LEFT JOIN databases d ON d.id = r.database_id
       LEFT JOIN pages hp ON hp.id = d.page_id
       WHERE r.page_id = ? OR r.id = ?
       LIMIT 1`,
    )
    .get(parsed.id, parsed.id);
  if (!row) return null;
  const cardId = readOptStr(row, 'page_id') || readStr(row, 'row_id');
  const existing = getPageSummaryRecord(db, cardId);
  if (existing) {
    return attachUrlMeta(
      summarizePage(existing, isPageEffectivelyLocked(db, existing.id), false, profile),
      { profile, origin: existing.origin, databaseId: existing.databaseId },
      parsed,
    );
  }
  const hostId = readOptStr(row, 'host_page_id');
  const databaseId = readOptStr(row, 'database_id');
  const origin = readOptStr(row, 'host_origin') || 'https://www.notion.so';
  const locked = hostId ? isPageEffectivelyLocked(db, hostId) : false;
  const synthetic = makeSyntheticSummaryRecord({
    id: cardId,
    parentId: hostId,
    title: readStr(row, 'title') || cardId,
    remoteEditedAt: readOptStr(row, 'remote_edited_at'),
    syncedAt: readOptStr(row, 'synced_at'),
    isDatabaseRow: true,
    databaseId,
    origin,
  });
  return attachUrlMeta(summarizePage(synthetic, locked, false, profile), { profile, origin, databaseId }, parsed);
};

const resolveDatabaseHostPage = (
  db: DatabaseSync,
  profile: string,
  parsed: ParsedNotionUrlTarget,
): OfflineUrlMatch | null => {
  const dbRow = db.prepare('SELECT id, page_id, title, synced_at FROM databases WHERE id = ? LIMIT 1').get(parsed.id);
  if (!dbRow) return null;
  const hostPageId = readOptStr(dbRow, 'page_id');
  if (!hostPageId) return null;
  const hostPage = getPageSummaryRecord(db, hostPageId);
  if (hostPage) {
    return attachUrlMeta(
      summarizePage(hostPage, isPageEffectivelyLocked(db, hostPage.id), false, profile),
      { profile, origin: hostPage.origin, databaseId: hostPage.databaseId },
      parsed,
    );
  }
  const origin = 'https://www.notion.so';
  const synthetic = makeSyntheticSummaryRecord({
    id: hostPageId,
    parentId: null,
    title: readStr(dbRow, 'title') || hostPageId,
    remoteEditedAt: null,
    syncedAt: readOptStr(dbRow, 'synced_at'),
    isDatabaseRow: false,
    databaseId: null,
    origin,
  });
  return attachUrlMeta(summarizePage(synthetic, false, false, profile), { profile, origin, databaseId: null }, parsed);
};

export function resolveTargetInVaultDb(
  db: DatabaseSync,
  profile: string,
  parsed: ParsedNotionUrlTarget,
): OfflineUrlMatch | null {
  const direct = getPageSummaryRecord(db, parsed.id);
  if (direct) {
    const locked = isPageEffectivelyLocked(db, direct.id);
    return attachUrlMeta(
      summarizePage(direct, locked, false, profile),
      { profile, origin: direct.origin, databaseId: direct.databaseId },
      parsed,
    );
  }
  const card = resolveVirtualRowCard(db, profile, parsed);
  if (card) return card;
  return resolveDatabaseHostPage(db, profile, parsed);
}

const probeInactiveProfile = (
  profileName: string,
  parsed: ParsedNotionUrlTarget,
  getLoadedDb?: (name: string) => DatabaseSync | undefined,
): OfflineUrlMatch | null => {
  const loaded = getLoadedDb?.(profileName);
  if (loaded) return resolveTargetInVaultDb(loaded, profileName, parsed);
  let roDb: DatabaseSync | null = null;
  try {
    const cfg = loadConfig({ profile: profileName }, process.cwd(), {
      loadCredentials: false,
      ignoreUndecryptableDpapi: true,
    });
    roDb = openVaultReadOnly(cfg.paths.vaultDbFile);
    return roDb ? resolveTargetInVaultDb(roDb, cfg.profileName, parsed) : null;
  } catch {
    return null;
  } finally {
    roDb?.close();
  }
};

export function resolveOfflineNotionUrl(
  input: string,
  options: {
    activeProfile: string;
    activeDb?: DatabaseSync | null;
    explicitConfigFile?: string;
    getLoadedDb?: (name: string) => DatabaseSync | undefined;
  },
): OfflineUrlMatch | null {
  const parsed = parseNotionUrlTarget(input);
  if (!parsed) return null;
  if (options.activeDb) {
    const hit = resolveTargetInVaultDb(options.activeDb, options.activeProfile, parsed);
    if (hit) return hit;
  }
  if (options.explicitConfigFile) return null;
  const activeLower = options.activeProfile.toLowerCase();
  for (const item of listProfiles()) {
    if (item.name.toLowerCase() === activeLower && options.activeDb) continue;
    const hit = probeInactiveProfile(item.name, parsed, options.getLoadedDb);
    if (hit) return hit;
  }
  return null;
}

export interface UnsyncedUrlTarget {
  id: string;
  titleHint: string;
  canFetch: boolean;
  viewId?: string;
  blockId?: string;
}

const hasConfiguredAuth = (ctx: RouteContext): boolean =>
  Boolean(ctx.driverOverride) ||
  ctx.config.servers.some((s) => s.credentials.tokenV2.set || s.credentials.cookie.set || s.credentials.apiToken.set);

export function searchWithOfflineUrlResolution(
  ctx: RouteContext,
  q: string,
  caseSensitive: boolean,
): { results: (OfflineUrlMatch | ReturnType<typeof summarizePage>)[]; unsyncedUrlTarget: UnsyncedUrlTarget | null } {
  const trimmed = q.trim();
  if (trimmed === '') return { results: [], unsyncedUrlTarget: null };
  const activeProfile = ctx.config.profileName;
  const parsed = parseNotionUrlTarget(trimmed);
  const urlHit = resolveOfflineNotionUrl(trimmed, {
    activeProfile,
    activeDb: ctx.vault.db,
    explicitConfigFile: ctx.config.explicitConfigFile,
    getLoadedDb: (name) => ctx.getLoadedVault(name)?.db,
  });
  const lockedIds = computeEffectivelyLockedPageIds(ctx.vault.db);
  const textHits = ctx.vault
    .searchHuman(q, 30, caseSensitive)
    .filter((p) => !(urlHit && urlHit.profile.toLowerCase() === activeProfile.toLowerCase() && p.id === urlHit.id))
    .map((p) => summarizePage(p, lockedIds.has(p.id), false, activeProfile));
  const unsyncedUrlTarget: UnsyncedUrlTarget | null =
    parsed && !urlHit
      ? {
          id: parsed.id,
          titleHint: extractNotionUrlTitleHint(trimmed) ?? parsed.id,
          canFetch: hasConfiguredAuth(ctx),
          ...(parsed.viewId ? { viewId: parsed.viewId } : {}),
          ...(parsed.blockId ? { blockId: parsed.blockId } : {}),
        }
      : null;
  return {
    results: urlHit ? [urlHit, ...textHits] : textHits,
    unsyncedUrlTarget,
  };
}
