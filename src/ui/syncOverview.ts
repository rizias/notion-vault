import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { computeEffectivelyLockedPageIds, isAssetEffectivelySecretDb } from '../secrets/policy.js';
import { loadBulkRedaction } from '../secrets/redactionMetadata.js';
import { withReadTransaction } from '../storage/db.js';
import { countFavoritePages, syncPageWindow } from '../storage/vaultMeta.js';
import type { AssetRecord, PageSummaryRecord, SyncStatus } from '../storage/vaultTypes.js';
import { sanitizeDiagnosticError } from '../sync/download.js';
import type { RunIssue, SyncProgressSnapshot } from '../sync/progress.js';
import { BadRequestError, type RouteContext, summarizePage } from './httpUtils.js';

type Context = Pick<RouteContext, 'vault' | 'progress' | 'config'>;

export function safeSyncError(message: string | null): string | null {
  if (!message) return null;
  const raw = sanitizeDiagnosticError(message);
  if (!raw) return null;
  const status = raw.match(/(?:\bHTTP(?:\/\d(?:\.\d)?)?\s+|^)([1-5]\d{2})\b/i);
  if (status) return `HTTP ${status[1]}`;
  if (/exceeds (?:the )?(?:size )?limit|too large|size limit|oversized/i.test(raw)) return 'File exceeds size limit';
  if (/(?:no|missing) (?:signed |download |source )?url|url (?:is )?missing/i.test(raw)) return 'Missing URL';
  if (/timeout|timed out|ETIMEDOUT/i.test(raw)) return 'Request timed out';
  if (/html instead|invalid (?:file |response )?content|unexpected content/i.test(raw)) return 'Invalid content';
  return 'Sync failed';
}

export function projectAsset(
  db: DatabaseSync,
  asset: AssetRecord,
  pageLocked: boolean,
  redactName?: (asset: AssetRecord) => string,
) {
  const isSecret = isAssetEffectivelySecretDb(db, asset, pageLocked);
  const masked = Boolean(redactName && isSecret);
  return {
    id: asset.id,
    originalName: masked ? '[REDACTED FILE]' : (redactName?.(asset) ?? asset.originalName),
    mime: masked ? null : asset.mime,
    isSecret,
    autoSecretReason: masked ? null : (asset.autoSecretReason ?? null),
    status: asset.status,
    sizeBytes: masked ? null : asset.sizeBytes,
    lastError: masked ? null : safeSyncError(asset.lastError),
  };
}

function skipped(ctx: Context, progress: SyncProgressSnapshot) {
  const { running, runId, mode } = progress;
  if (running && runId && (mode === 'branch' || mode === 'scope')) {
    return { skippedMetric: { source: 'live', runId, mode, count: progress.skipped }, skippedRun: null };
  }
  const run = ctx.vault.getLastCompletedScopeRun();
  const skippedMetric = run ? { source: 'last-scope', runId: run.id, mode: run.mode, count: run.skippedCount } : null;
  return { skippedMetric, skippedRun: run };
}

function independentRunIssues(ctx: Context, aiView: boolean) {
  const issues = ctx.progress.getIssues();
  const persisted = issues.flatMap((i) => (i.storedOutcome && i.pageId ? [i.pageId] : []));
  const pages = ctx.vault.getPageVersionMetas(persisted);
  const assetIds = issues.flatMap((i) => (i.source === 'asset' && i.storedOutcome && i.assetId ? [i.assetId] : []));
  const failedAssets = new Set(
    assetIds.length
      ? ctx.vault.db
          .prepare("SELECT id FROM assets WHERE status = 'error' AND id IN (SELECT value FROM json_each(?))")
          .all(JSON.stringify(assetIds))
          .map((row) => row.id)
      : [],
  );
  return issues
    .filter((i) => {
      if (i.source === 'asset' && i.storedOutcome && i.assetId) return !failedAssets.has(i.assetId);
      if (i.source !== 'page' || !i.storedOutcome || !i.pageId) return true;
      const status = pages.get(i.pageId)?.syncStatus;
      return status !== 'error' && status !== 'inaccessible';
    })
    .map((issue) => ({
      ...issue,
      message: aiView ? 'Sync failed' : (safeSyncError(issue.message) ?? 'Sync failed'),
    }));
}

export function projectProgress(progress: SyncProgressSnapshot, aiView: boolean) {
  return {
    ...progress,
    currentPageTitle: aiView ? null : progress.currentPageTitle,
    recentErrors: progress.recentErrors.map((raw) => (aiView ? 'Sync failed' : (safeSyncError(raw) ?? 'Sync failed'))),
  };
}

export function readSyncOverview(ctx: Context, aiView: boolean) {
  const { vault } = ctx;
  return withReadTransaction(vault.db, () => {
    const progress = projectProgress(ctx.progress.getSnapshot(), aiView);
    const counts = vault.getPageStatusCounts();
    const excludedIds = vault.listExistingPageIds([...vault.computeExcludedPageIds()]);
    const pageCounts = { ...counts, changed: counts.edited + counts.diverged, excluded: excludedIds.size };
    const assetCounts = vault.getAssetCounts();
    const independentIssues = independentRunIssues(ctx, aiView);
    const assets = assetCounts.saved + assetCounts.pending + assetCounts.error;
    const tabCounts = {
      all: counts.total + assets + independentIssues.length,
      errors: counts.error + counts.inaccessible + assetCounts.error + independentIssues.length,
      changed: pageCounts.changed,
      excluded: pageCounts.excluded,
      assets,
    };
    return {
      progress,
      pageCounts,
      assetCounts,
      tabCounts,
      ...skipped(ctx, progress),
      independentIssues,
      excludedIds,
      favorites: countFavoritePages(vault.db),
    };
  });
}

type Overview = ReturnType<typeof readSyncOverview>;

const PageStatuses = z.enum(['synced', 'edited', 'diverged', 'error', 'inaccessible', 'deleted']);
const AssetStatuses = z.enum(['saved', 'pending', 'error']);
const MapQuery = z.strictObject({
  profile: z.string().optional(),
  tab: z.enum(['all', 'errors', 'changed', 'excluded', 'assets']).default('all'),
  kind: z.enum(['page', 'asset', 'event']).optional(),
  row: z.enum(['regular', 'card']).optional(),
  status: z.union([PageStatuses, AssetStatuses]).optional(),
  q: z.string().trim().toLowerCase().default(''),
  page: z
    .string()
    .regex(/^[1-9]\d*$/)
    .transform(Number)
    .pipe(z.int().max(Math.floor(Number.MAX_SAFE_INTEGER / 100)))
    .default(1),
  pageSize: z.enum(['25', '50', '100']).transform(Number).default(50),
  view: z.literal('ai').optional(),
});
type Query = z.infer<typeof MapQuery>;

function pageStatuses({ kind, status, tab }: Query): SyncStatus[] {
  if ((kind && kind !== 'page') || tab === 'assets') return [];
  return PageStatuses.options.filter((value) => {
    if (status && status !== value) return false;
    if (tab === 'errors') return value === 'error' || value === 'inaccessible';
    if (tab === 'changed') return value === 'edited' || value === 'diverged';
    return true;
  });
}

function assetStatuses({ kind, status, tab, row }: Query) {
  if (row || (kind && kind !== 'asset') || tab === 'changed' || tab === 'excluded') return [];
  return AssetStatuses.options.filter(
    (value) => (!status || value === status) && (tab !== 'errors' || value === 'error'),
  );
}

function includeEvents({ kind, status, tab, row }: Query) {
  return !row && (!kind || kind === 'event') && (!status || status === 'error') && (tab === 'errors' || tab === 'all');
}

function projections(ctx: Context, excludedIds: ReadonlySet<string>, aiView: boolean) {
  const { db } = ctx.vault;
  const lockedPageIds = computeEffectivelyLockedPageIds(db);
  const redaction = aiView ? loadBulkRedaction(db, lockedPageIds) : null;
  const titles = new Map<string, string>();
  function title(id: string, original: string | null) {
    if (!redaction) return original ?? id;
    const known = titles.get(id);
    if (known !== undefined) return known;
    const safe = redaction.title(id, original);
    titles.set(id, safe);
    return safe;
  }
  function page(p: PageSummaryRecord) {
    const locked = lockedPageIds.has(p.id);
    const summary = summarizePage(p, locked, excludedIds.has(p.id), ctx.config.profileName);
    return {
      ...summary,
      kind: 'page' as const,
      isDatabaseRow: p.isDatabaseRow,
      databaseId: p.databaseId,
      title: title(p.id, p.title),
      lastError: aiView && locked ? null : safeSyncError(p.lastError),
      ...(aiView && { icon: null, iconUrl: null, createdBy: null, lastEditedBy: null }),
    };
  }
  function asset(a: AssetRecord & { pageTitle: string | null }) {
    return {
      kind: 'asset' as const,
      ...projectAsset(db, a, lockedPageIds.has(a.pageId), redaction?.assetName),
      pageId: a.pageId,
      pageTitle: title(a.pageId, a.pageTitle),
      updatedAt: a.updatedAt,
    };
  }
  function event(issue: RunIssue) {
    return { ...issue, kind: 'event' as const, id: `${issue.runId}:${issue.sequence}`, status: 'error' as const };
  }
  return { page, asset, event };
}

type Projections = ReturnType<typeof projections>;
type Item = ReturnType<Projections[keyof Projections]>;

function matches(item: Item, q: string): boolean {
  const fields =
    item.kind === 'page'
      ? [item.title, item.lastError, item.databaseId]
      : item.kind === 'asset'
        ? [item.pageTitle, item.pageId, item.originalName, item.lastError, item.mime]
        : [item.runId, item.source, item.assetId, item.databaseId, item.pageId, item.message];
  return [item.id, ...fields].some((field) => field?.toLowerCase().includes(q));
}

interface Source {
  total: number;
  batchSize?: number;
  list(limit: number, offset: number): Item[];
}

function sources(ctx: Context, query: Query, overview: Overview): Source[] {
  const pages = pageStatuses(query);
  const assets = assetStatuses(query);
  const events = includeEvents(query);
  if (!pages.length && !assets.length && !events) throw new BadRequestError('invalid_json', 'Invalid sync filters');
  const project = projections(ctx, overview.excludedIds, query.view === 'ai');
  const results: Source[] = [];
  if (pages.length) {
    const window = syncPageWindow(ctx.vault.db, {
      statuses: pages,
      row: query.row,
      excludedIds: query.tab === 'excluded' ? overview.excludedIds : undefined,
    });
    results.push({ total: window.total, list: (limit, offset) => window.list(limit, offset).map(project.page) });
  }
  if (assets.length) {
    const status = assets.length === 1 ? assets[0] : undefined;
    results.push({
      total: status ? overview.assetCounts[status] : overview.tabCounts.assets,
      list: (limit, offset) => ctx.vault.listAssetWindow({ limit, offset, status }).map(project.asset),
    });
  }
  if (events) {
    const issues = overview.independentIssues;
    results.push({
      total: issues.length,
      list: (limit, offset) => issues.slice(offset, offset + limit).map(project.event),
    });
  }
  return results;
}

function paginate(sources: Source[], start: number, pageSize: number, q: string) {
  const items: Item[] = [];
  let total = 0;
  for (const source of sources) {
    if (!q) {
      const offset = Math.max(0, start - total);
      if (offset < source.total && items.length < pageSize) items.push(...source.list(pageSize - items.length, offset));
      total += source.total;
      continue;
    }
    const batchSize = source.batchSize ?? 1000;
    for (let offset = 0; offset < source.total; offset += batchSize) {
      const hits = source.list(batchSize, offset).filter((item) => matches(item, q));
      const from = Math.max(0, start - total);
      items.push(...hits.slice(from, from + pageSize - items.length));
      total += hits.length;
    }
  }
  return { items, total };
}

export function querySyncMap(ctx: Context, params: URLSearchParams) {
  const parsed = MapQuery.safeParse(Object.fromEntries(params));
  if (!parsed.success || new Set(params.keys()).size !== params.size) {
    throw new BadRequestError('invalid_json', 'Invalid sync map query');
  }
  const query = parsed.data;
  return withReadTransaction(ctx.vault.db, () => {
    const overview = readSyncOverview(ctx, query.view === 'ai');
    const { progress, pageCounts, assetCounts, tabCounts, skippedMetric, skippedRun } = overview;
    const { page, pageSize, q } = query;
    const window = paginate(sources(ctx, query, overview), (page - 1) * pageSize, pageSize, q);
    const result = { ...window, page, pageSize };
    return { progress, pageCounts, assetCounts, tabCounts, skippedMetric, skippedRun, result };
  });
}

export function queryAiDiagnostics(
  ctx: Context,
  selection: { statuses: SyncStatus[] } | { status: 'pending' | 'error' },
  { offset, limit, q }: { offset: number; limit: number; q: string },
) {
  const { vault } = ctx;
  return withReadTransaction(vault.db, () => {
    const pages = 'statuses' in selection;
    const project = projections(ctx, pages ? vault.computeExcludedPageIds() : new Set(), true);
    const source: Source = pages
      ? {
          total: vault.listPagesByStatusPage(selection.statuses, { limit: 1 }).total,
          batchSize: 200,
          list: (limit, offset) =>
            vault.listPagesByStatusPage(selection.statuses, { limit, offset }).items.map(project.page),
        }
      : {
          total: vault.getAssetCounts()[selection.status],
          list: (limit, offset) =>
            vault.listAssetWindow({ status: selection.status, limit, offset }).map(project.asset),
        };
    return paginate([source], offset, limit, q.toLowerCase());
  });
}
