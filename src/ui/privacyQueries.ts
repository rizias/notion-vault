import { computeFindingBoundaries, extractLineContext, resolveBoundarySpan } from '../secrets/boundaries.js';
import { computeNamesakeNameSet } from '../secrets/personRedaction.js';
import { computeEffectivelySecretAssetIds } from '../secrets/policy.js';
import { readStr } from '../storage/rowParsers.js';
import type { FindingBoundaryMode, SecretFindingRecord, UserRecord } from '../storage/vaultTypes.js';
import type { RouteContext } from './httpUtils.js';
import { getCachedNamesakeWarnings, getCachedUserPageIndex, queryPrivacyPersonPages } from './privacyPeopleIndex.js';

export { queryPrivacyPersonPages };

export interface EnrichedFindingItem {
  itemKind: 'finding' | 'namesake';
  id: string;
  pageId: string;
  pageTitle: string;
  kind: string;
  status: 'pending' | 'confirmed' | 'allowed';
  fingerprint: string;
  preview: string;
  lineContext: string;
  lineMatchStart: number;
  lineMatchEnd: number;
  lineNumber: number;
  boundary: FindingBoundaryMode;
  boundaryOptions: { mode: FindingBoundaryMode; value: string }[];
  duplicateCount: number;
  isGlobal?: boolean;
  mentionText?: string;
  userId?: string;
  pseudonym?: string;
  otherNamesakeCount?: number;
}

export const collectAllNamesakeWarnings = (ctx: Pick<RouteContext, 'vault'>, users: readonly UserRecord[]) =>
  getCachedNamesakeWarnings(ctx, users);

const buildFindingItem = (
  f: SecretFindingRecord,
  pageMap: ReadonlyMap<string, { title: string; localMarkdown: string }>,
  boundaryMap: ReadonlyMap<string, FindingBoundaryMode>,
  globalFps: ReadonlySet<string>,
): EnrichedFindingItem => {
  const page = pageMap.get(f.pageId);
  const md = page?.localMarkdown ?? '';
  const mode = boundaryMap.get(f.fingerprint) ?? 'secret_only';
  const options = computeFindingBoundaries(md, f);
  const active = resolveBoundarySpan(md, f, mode);
  const ctx = extractLineContext(md, active.start, active.end);
  return {
    itemKind: 'finding',
    id: f.id,
    pageId: f.pageId,
    pageTitle: page?.title ?? f.pageId,
    kind: f.kind,
    status: f.status,
    fingerprint: f.fingerprint,
    preview: f.preview,
    lineContext: ctx.lineContext,
    lineMatchStart: ctx.lineMatchStart,
    lineMatchEnd: ctx.lineMatchEnd,
    lineNumber: ctx.lineNumber,
    boundary: active.mode,
    boundaryOptions: options.map((o) => ({ mode: o.mode, value: o.value })),
    duplicateCount: 1,
    isGlobal: globalFps.has(f.fingerprint),
  };
};

const buildNamesakeItem = (
  w: ReturnType<typeof collectAllNamesakeWarnings>[number],
  pageMap: ReadonlyMap<string, { title: string; localMarkdown: string }>,
): EnrichedFindingItem => {
  const page = pageMap.get(w.pageId);
  const md = page?.localMarkdown ?? '';
  const idx = md.toLowerCase().indexOf(w.mentionText.toLowerCase());
  const ctx =
    idx >= 0
      ? extractLineContext(md, idx, idx + w.mentionText.length)
      : { lineContext: w.mentionText, lineMatchStart: 0, lineMatchEnd: w.mentionText.length, lineNumber: 1 };
  return {
    itemKind: 'namesake',
    id: `namesake:${w.pageId}:${w.userId}:${w.mentionText}`,
    pageId: w.pageId,
    pageTitle: page?.title ?? w.pageId,
    kind: 'namesake',
    status: 'pending',
    fingerprint: `namesake:${w.userId}:${w.mentionText}`,
    preview: `${w.mentionText} (${w.pseudonym})`,
    lineContext: ctx.lineContext,
    lineMatchStart: ctx.lineMatchStart,
    lineMatchEnd: ctx.lineMatchEnd,
    lineNumber: ctx.lineNumber,
    boundary: 'secret_only',
    boundaryOptions: [{ mode: 'secret_only', value: w.mentionText }],
    duplicateCount: w.count,
    mentionText: w.mentionText,
    userId: w.userId,
    pseudonym: w.pseudonym,
    otherNamesakeCount: w.otherNamesakeCount,
  };
};

const collapseDuplicates = (items: EnrichedFindingItem[]): EnrichedFindingItem[] => {
  const grouped = new Map<string, EnrichedFindingItem>();
  for (const item of items) {
    if (item.itemKind !== 'finding') {
      grouped.set(item.id, item);
      continue;
    }
    const existing = grouped.get(item.fingerprint);
    if (!existing) grouped.set(item.fingerprint, { ...item });
    else existing.duplicateCount += 1;
  }
  return [...grouped.values()];
};

const matchesFindingFilter = (item: EnrichedFindingItem, q: string, type: string): boolean => {
  if (type === 'namesake' && item.itemKind !== 'namesake') return false;
  if (type === 'uri' && item.kind !== 'uri_credentials') return false;
  if (type === 'kv' && item.kind !== 'kv_secret') return false;
  if (
    type === 'other' &&
    (item.itemKind === 'namesake' || item.kind === 'uri_credentials' || item.kind === 'kv_secret')
  )
    return false;
  if (!q) return true;
  const hay = `${item.pageTitle} ${item.kind} ${item.lineContext} ${item.preview}`.toLowerCase();
  return hay.includes(q);
};

const loadPageBodiesBatched = (
  ctx: Pick<RouteContext, 'vault'>,
  ids: Iterable<string>,
): Map<string, { title: string; localMarkdown: string }> => {
  const unique = [...new Set(ids)];
  const out = new Map<string, { title: string; localMarkdown: string }>();
  for (let i = 0; i < unique.length; i += 400) {
    const chunk = unique.slice(i, i + 400);
    const placeholders = chunk.map(() => '?').join(',');
    const rows = ctx.vault.db
      .prepare(
        `SELECT p.id, p.title, COALESCE(e.local_markdown, b.remote_markdown, '') AS body
         FROM pages p
         LEFT JOIN page_bodies b ON b.page_id = p.id
         LEFT JOIN page_local_edits e ON e.page_id = p.id
         WHERE p.id IN (${placeholders})`,
      )
      .all(...chunk);
    for (const row of rows) {
      out.set(readStr(row, 'id'), { title: readStr(row, 'title'), localMarkdown: readStr(row, 'body') });
    }
  }
  return out;
};

const matchesRawFindingType = (kind: string, type: string): boolean => {
  if (type === 'namesake') return false;
  if (type === 'uri') return kind === 'uri_credentials';
  if (type === 'kv') return kind === 'kv_secret';
  if (type === 'other') return kind !== 'uri_credentials' && kind !== 'kv_secret';
  return true;
};

type RawCandidate =
  | { tag: 'namesake'; item: ReturnType<typeof collectAllNamesakeWarnings>[number] }
  | { tag: 'finding'; item: SecretFindingRecord; duplicateCount: number };

const collapseRawCandidates = (
  namesakes: readonly ReturnType<typeof collectAllNamesakeWarnings>[number][],
  findings: readonly SecretFindingRecord[],
  groupDuplicates: boolean,
): RawCandidate[] => {
  const out: RawCandidate[] = namesakes.map((item) => ({ tag: 'namesake', item }));
  if (!groupDuplicates) {
    for (const item of findings) out.push({ tag: 'finding', item, duplicateCount: 1 });
    return out;
  }
  const byFp = new Map<string, { tag: 'finding'; item: SecretFindingRecord; duplicateCount: number }>();
  for (const item of findings) {
    const prev = byFp.get(item.fingerprint);
    if (!prev) byFp.set(item.fingerprint, { tag: 'finding', item, duplicateCount: 1 });
    else prev.duplicateCount += 1;
  }
  out.push(...byFp.values());
  return out;
};

const enrichCandidates = (
  candidates: readonly RawCandidate[],
  pageMap: ReadonlyMap<string, { title: string; localMarkdown: string }>,
  boundaries: ReadonlyMap<string, FindingBoundaryMode>,
  globalFps: ReadonlySet<string>,
): EnrichedFindingItem[] =>
  candidates.map((entry) =>
    entry.tag === 'namesake'
      ? buildNamesakeItem(entry.item, pageMap)
      : { ...buildFindingItem(entry.item, pageMap, boundaries, globalFps), duplicateCount: entry.duplicateCount },
  );

export const queryPrivacyFindings = (
  ctx: Pick<RouteContext, 'vault'>,
  params: {
    q: string;
    type: string;
    status?: 'pending' | 'confirmed' | 'allowed' | 'all';
    groupDuplicates: boolean;
    page: number;
    pageSize: number;
  },
) => {
  const status = params.status ?? 'pending';
  const boundaries = new Map(ctx.vault.listFindingBoundaries().map((b) => [b.fingerprint, b.boundary]));
  const globalFps = new Set(ctx.vault.listSecretRules().map((r) => r.fingerprint));
  const rawFindings = status === 'all' ? ctx.vault.listFindings() : ctx.vault.listFindings(status);
  const includeNamesakes = status === 'pending' || status === 'all';
  const rawNamesakes = includeNamesakes ? collectAllNamesakeWarnings(ctx, ctx.vault.listUsers()) : [];
  const rawTotal = rawNamesakes.length + rawFindings.length;
  const typedNamesakes = params.type === 'all' || params.type === 'namesake' ? rawNamesakes : [];
  const typedFindings = rawFindings.filter((f) => matchesRawFindingType(f.kind, params.type));
  const q = params.q.trim().toLowerCase();
  const start = (params.page - 1) * params.pageSize;
  if (!q) {
    const collapsed = collapseRawCandidates(typedNamesakes, typedFindings, params.groupDuplicates);
    const slice = collapsed.slice(start, start + params.pageSize);
    const pageMap = loadPageBodiesBatched(
      ctx,
      slice.map((c) => c.item.pageId),
    );
    return {
      items: enrichCandidates(slice, pageMap, boundaries, globalFps),
      total: collapsed.length,
      rawTotal,
      namesakeCount: rawNamesakes.length,
      page: params.page,
      pageSize: params.pageSize,
    };
  }
  const allCandidates: RawCandidate[] = [
    ...typedNamesakes.map((item): RawCandidate => ({ tag: 'namesake', item })),
    ...typedFindings.map((item): RawCandidate => ({ tag: 'finding', item, duplicateCount: 1 })),
  ];
  const pageMap = loadPageBodiesBatched(
    ctx,
    allCandidates.map((c) => c.item.pageId),
  );
  const enriched = enrichCandidates(allCandidates, pageMap, boundaries, globalFps);
  const filtered = enriched.filter((item) => matchesFindingFilter(item, q, params.type));
  const finalList = params.groupDuplicates ? collapseDuplicates(filtered) : filtered;
  return {
    items: finalList.slice(start, start + params.pageSize),
    total: finalList.length,
    rawTotal,
    namesakeCount: rawNamesakes.length,
    page: params.page,
    pageSize: params.pageSize,
  };
};

export const queryPrivacyPeople = (
  ctx: RouteContext,
  params: { q: string; filter: string; page: number; pageSize: number },
) => {
  const users = ctx.vault.listUsers();
  const namesakes = computeNamesakeNameSet(users);
  const { pageRefs, pageTitleMap } = getCachedUserPageIndex(ctx, users);
  const overridesByUser = new Map<string, { pageId: string; pageTitle: string; mode: 'show' | 'hide' }[]>();
  for (const ov of ctx.vault.listPageUserOverrides()) {
    const list = overridesByUser.get(ov.userId) ?? [];
    list.push({ pageId: ov.pageId, pageTitle: pageTitleMap.get(ov.pageId) ?? ov.pageId, mode: ov.mode });
    overridesByUser.set(ov.userId, list);
  }
  const q = params.q.trim().toLowerCase();
  const enriched = users.map((u) => {
    const allPages = [...(pageRefs.get(u.id)?.values() ?? [])];
    return {
      id: u.id,
      name: u.name,
      email: u.email,
      isSecret: u.isSecret,
      pseudonym: u.pseudonym ?? null,
      aliases: u.aliases ?? [],
      hasNamesake: namesakes.has(u.name.trim().toLowerCase()),
      mentionCount: allPages.length,
      pages: allPages.slice(0, 20).map(({ id, title }) => ({ id, title })),
      localOverrides: overridesByUser.get(u.id) ?? [],
    };
  });
  const filtered = enriched.filter((u) => {
    if (params.filter === 'hidden' && !u.isSecret) return false;
    if (params.filter === 'mentioned' && u.mentionCount === 0) return false;
    if (!q) return true;
    const hay = `${u.name} ${u.email ?? ''} ${u.pseudonym ?? ''} ${u.aliases.join(' ')}`.toLowerCase();
    return hay.includes(q);
  });
  const start = (params.page - 1) * params.pageSize;
  return {
    users: filtered.slice(start, start + params.pageSize),
    total: filtered.length,
    allTotal: enriched.length,
    hiddenTotal: enriched.filter((u) => u.isSecret).length,
    page: params.page,
    pageSize: params.pageSize,
  };
};

export const queryPagesAndBlocks = (ctx: RouteContext) => {
  const summaries = ctx.vault.listPageSummaries(true);
  const titleMap = new Map(summaries.map((p) => [p.id, p.title]));
  const lockedPages = summaries
    .filter((p) => p.secretLock !== 'none')
    .map((p) => ({ id: p.id, title: p.title, lock: p.secretLock }));
  const blockRows = ctx.vault.db
    .prepare('SELECT page_id, block_id, created_at FROM hidden_blocks ORDER BY created_at DESC')
    .all();
  const hiddenBlocks = blockRows.map((row) => ({
    pageId: readStr(row, 'page_id'),
    pageTitle: titleMap.get(readStr(row, 'page_id')) ?? readStr(row, 'page_id'),
    blockId: readStr(row, 'block_id'),
    createdAt: readStr(row, 'created_at'),
  }));
  const phrases = ctx.vault.listSecretPhrases().map((p) => ({
    ...p,
    pageTitle: p.pageId ? (titleMap.get(p.pageId) ?? p.pageId) : null,
  }));
  const usersById = new Map(ctx.vault.listUsers().map((u) => [u.id, u]));
  const overrides = ctx.vault.listPageUserOverrides().map((ov) => ({
    ...ov,
    pageTitle: titleMap.get(ov.pageId) ?? ov.pageId,
    userName: usersById.get(ov.userId)?.name ?? ov.userId,
    pseudonym: usersById.get(ov.userId)?.pseudonym ?? null,
  }));
  return { lockedPages, hiddenBlocks, phrases, overrides };
};

export const queryTablesAndFiles = (ctx: RouteContext) => {
  const summaries = ctx.vault.listPageSummaries(true);
  const titleMap = new Map(summaries.map((p) => [p.id, p.title]));
  const secretDatabases = ctx.vault
    .listDatabases()
    .filter((d) => d.secretColumns.length > 0)
    .map((d) => ({
      id: d.id,
      title: d.title,
      pageId: d.pageId,
      pageTitle: d.pageId ? (titleMap.get(d.pageId) ?? d.title) : d.title,
      secretColumns: d.secretColumns.map((colKey) => ({ key: colKey, name: d.schema[colKey]?.name ?? colKey })),
    }));
  const secretAssetIds = computeEffectivelySecretAssetIds(ctx.vault.db);
  const privateAssets = ctx.vault
    .listAllAssets()
    .filter((a) => secretAssetIds.has(a.id))
    .map((a) => ({
      id: a.id,
      pageId: a.pageId,
      pageTitle: titleMap.get(a.pageId) ?? a.pageId,
      originalName: a.originalName,
      autoSecretReason: a.autoSecretReason,
      storageZone: a.storageZone,
    }));
  return { secretDatabases, privateAssets };
};
