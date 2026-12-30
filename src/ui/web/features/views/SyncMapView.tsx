import { useQuery } from '@tanstack/react-query';
import { RefreshCw, Square } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { type SyncMapQuery, RetryAssetsSchema } from '@web/api/endpointSchemas.ts';
import { apiJson, getActiveApiProfile } from '@web/api/client.ts';
import { type SyncMapPayload, SyncMapPayloadSchema, type SyncProgress } from '@web/api/schemas.ts';
import { QueryErrorCard, QueryLoadingCard } from '@web/components/QueryState.tsx';
import { Button } from '@web/components/ui/button.tsx';
import { Card } from '@web/components/ui/card.tsx';
import { Progress } from '@web/components/ui/progress.tsx';
import {
  Table,
  TableBody,
  TableCell,
  TableFrame,
  TableHead,
  TableHeader,
  TableRow,
} from '@web/components/ui/table.tsx';
import { formatClockTime, formatDuration, formatLocalDateTime, formatSyncRateAndEta } from '@web/lib/formatDate.ts';
import { replaceCurrentRouteSearch } from '../state/appRoute.ts';
import { SyncMapTable, parseMapQuery } from './SyncMapTable.tsx';

function SyncProgressCurrent(props: { progress: SyncProgress; onOpenPage: (id: string) => void }) {
  const { t } = useTranslation();
  const p = props.progress;
  const title = p.currentPageTitle || p.currentPageId;
  if (!p.running || !title) return null;
  const currentExists = p.currentPageExists;
  return (
    <span>
      {t('currentlySyncing')}{' '}
      {currentExists && p.currentPageId ? (
        <a
          href={`/page/${encodeURIComponent(p.currentPageId)}`}
          className="text-[var(--accent)] hover:underline"
          onClick={(e) => {
            e.preventDefault();
            props.onOpenPage(p.currentPageId ?? '');
          }}
        >
          {title}
        </a>
      ) : currentExists === false ? (
        `${title} (${t('newPageBadge')})`
      ) : (
        title
      )}
    </span>
  );
}

function SyncProgressHeader(props: {
  data: SyncMapPayload;
  liveProgress: SyncProgress | null;
  onOpenPage: (id: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const p = props.liveProgress ?? props.data.progress;
  const totalQueued = Math.max(p.totalQueued, 0);
  const { synced: syncedCount, total } = props.data.pageCounts;
  const pct = p.running
    ? totalQueued > 0
      ? Math.round((p.completed / totalQueued) * 100)
      : 0
    : Math.round((syncedCount / Math.max(1, total)) * 100);
  const etaDone = p.phaseStartedAt ? (p.phaseCompleted ?? p.completed) : p.completed;
  const etaStart = p.phaseStartedAt ?? p.startedAt;
  const remaining = Math.max(0, totalQueued - p.completed);
  const { ratePerMin, etaLabel } = formatSyncRateAndEta(etaDone, etaDone + remaining, etaStart, i18n.language);
  const phaseLabel = p.phase === 'db_rows' ? t('syncPhaseDbRows') : t('syncPhasePages');
  const nextTime = formatClockTime(props.data.nextAutoSyncAt, i18n.language);
  const summary = p.running
    ? `${p.completed} / ${totalQueued} (${pct}%) · ${phaseLabel} · ${t('remaining')}: ${remaining}`
    : `${syncedCount} / ${total} (${pct}%)`;

  return (
    <div className="flex flex-col gap-1.5">
      <div data-progress-meta className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <span className="flex flex-wrap items-center gap-x-2">
          <span>{summary}</span>
          {p.running && ratePerMin !== null && (
            <span className="text-[var(--fg-muted)]">{t('syncRatePerMin', { rate: ratePerMin })}</span>
          )}
          {p.running && etaLabel && <span className="text-[var(--fg-muted)]">{t('syncEta', { eta: etaLabel })}</span>}
          {!p.running && nextTime && (
            <span className="text-[var(--fg-muted)]">{t('autoSyncNextAt', { time: nextTime })}</span>
          )}
        </span>
        <SyncProgressCurrent progress={p} onOpenPage={props.onOpenPage} />
      </div>
      <Progress value={pct} />
    </div>
  );
}

function RecentRunsSection({
  runs,
  highlight,
  onCollapse,
}: {
  runs: SyncMapPayload['recentRuns'];
  highlight: string | null;
  onCollapse: () => void;
}) {
  const { t, i18n } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const showAll = expanded || Boolean(highlight);
  const selected = useRef<HTMLTableRowElement>(null);
  useEffect(() => {
    if (highlight) selected.current?.scrollIntoView({ block: 'center' });
  }, [highlight]);
  if (runs.length === 0) return null;
  const modeMap: Record<string, string> = {
    scope: t('modeScope'),
    'scope:cancelled': t('modeScopeCancelled'),
    page: t('modePage'),
    'page:cancelled': t('modePageCancelled'),
    branch: t('modeBranch'),
    'branch:cancelled': t('modeBranchCancelled'),
  };
  const visibleRuns = showAll ? runs : runs.slice(0, 5);
  return (
    <section id="sync-recent-runs" className="flex flex-col gap-2">
      <h2 className="m-0 text-sm font-semibold">{t('recentRuns')}</h2>
      <p className="m-0 text-[11px] text-[var(--fg-muted)]">{t('recentRunsNote')}</p>
      <TableFrame>
        <Table>
          <TableHeader>
            <TableRow>
              {['colStarted', 'colDuration', 'colMode', 'syncedCountLabel', 'skipped', 'diverged', 'filterErrors'].map(
                (key) => (
                  <TableHead key={key}>{t(key)}</TableHead>
                ),
              )}
            </TableRow>
          </TableHeader>
          <TableBody>
            {visibleRuns.map((run) => (
              <TableRow
                key={run.id}
                data-run-id={run.id}
                ref={run.id === highlight ? selected : undefined}
                aria-selected={run.id === highlight}
                className="aria-selected:bg-[var(--c-blue-bg)]"
              >
                <TableCell>{formatLocalDateTime(run.startedAt, i18n.language)}</TableCell>
                <TableCell>{formatDuration(run.startedAt, run.finishedAt, i18n.language)}</TableCell>
                <TableCell>{modeMap[run.mode] ?? run.mode}</TableCell>
                <TableCell>{run.syncedCount}</TableCell>
                <TableCell>{run.skippedCount}</TableCell>
                <TableCell>{run.divergedCount}</TableCell>
                <TableCell>{run.errorCount}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </TableFrame>
      {runs.length > 5 && (
        <div className="flex justify-center">
          <Button
            size="sm"
            variant="ghost"
            aria-expanded={showAll}
            onClick={() => {
              setExpanded(!showAll);
              onCollapse();
            }}
          >
            {showAll ? t('collapse') : `${t('sidebarViewAll')} (${runs.length})`}
          </Button>
        </div>
      )}
    </section>
  );
}

function runHistory(data: SyncMapPayload, p: SyncProgress, highlight: string | null) {
  const runs = data.recentRuns;
  if (!highlight || runs.some((run) => run.id === highlight)) return runs;
  if (data.skippedRun?.id === highlight) return [...runs.slice(0, 29), data.skippedRun];
  if (!p.running || p.runId !== highlight || !p.startedAt || !p.mode) return runs;
  return [
    {
      id: p.runId,
      mode: p.mode,
      startedAt: p.startedAt,
      finishedAt: null,
      syncedCount: p.synced ?? 0,
      skippedCount: p.skipped,
      divergedCount: p.diverged,
      errorCount: p.errors + (p.inaccessible ?? 0),
    },
    ...runs.slice(0, 29),
  ];
}

interface SyncMapViewProps {
  syncTick: number;
  liveProgress: SyncProgress | null;
  onOpenPage: (id: string) => void;
  onStartSync: (force: boolean) => Promise<void>;
  onStopSync: () => Promise<void>;
  onRefreshState: () => Promise<unknown>;
}

type Drill = Pick<SyncMapQuery, 'tab' | 'kind' | 'status' | 'row'>;
function syncStats({ pageCounts: p, assetCounts: a }: SyncMapPayload): [string, string, number, Drill][] {
  return [
    ['pages', 'pagesCountLabel', p.regularPages, { tab: 'all', kind: 'page', row: 'regular' }],
    ['db-cards', 'dbCardsLabel', p.dbRowPages, { tab: 'all', kind: 'page', row: 'card' }],
    ['synced', 'syncedCountLabel', p.synced, { tab: 'all', kind: 'page', status: 'synced' }],
    ['diverged', 'diverged', p.diverged, { tab: 'changed', kind: 'page', status: 'diverged' }],
    ['inaccessible', 'inaccessible', p.inaccessible, { tab: 'errors', kind: 'page', status: 'inaccessible' }],
    ['assets-saved', 'assetsSaved', a.saved, { tab: 'assets', kind: 'asset', status: 'saved' }],
    ['assets-pending', 'assetsPending', a.pending, { tab: 'assets', kind: 'asset', status: 'pending' }],
    ['assets-errors', 'assetsErrors', a.error, { tab: 'assets', kind: 'asset', status: 'error' }],
  ];
}

function SyncStats({ data, onDrill }: { data: SyncMapPayload; onDrill: (filter: Drill) => void }) {
  const { t } = useTranslation();
  return (
    <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-4">
      {syncStats(data).map(([id, label, count, filter]) => (
        <Card key={label} className="flex min-w-0">
          <Button
            size="auto"
            variant="ghost"
            data-kpi={label}
            data-sync-kpi={id}
            onClick={() => onDrill(filter)}
            className="w-full flex-col items-start gap-0 text-left whitespace-normal"
          >
            <span className="text-xl font-semibold text-[var(--fg)] tabular-nums">{count}</span>
            <span>{t(label)}</span>
          </Button>
        </Card>
      ))}
    </div>
  );
}

function SyncMapHeaderActions(props: {
  running: boolean;
  onRetryAssets: () => void;
  onStartSync: (force: boolean) => void;
  onStopSync: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-wrap gap-2">
      <Button disabled={props.running} onClick={props.onRetryAssets}>
        {t('retryAssets')}
      </Button>
      <Button disabled={props.running} onClick={() => props.onStartSync(true)}>
        {t('forceResync')}
      </Button>
      <Button variant="primary" disabled={props.running} onClick={() => props.onStartSync(false)}>
        <RefreshCw className="h-3.5 w-3.5" />
        {props.running ? t('syncing') : t('syncNow')}
      </Button>
      {props.running && (
        <Button variant="destructive" onClick={props.onStopSync}>
          <Square className="h-3 w-3 fill-current" />
          {t('stopSyncBtn')}
        </Button>
      )}
    </div>
  );
}

const initialQuery = () => parseMapQuery(new URLSearchParams(window.location.search));

function queryString(query: SyncMapQuery) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== '') params.set(key, String(value));
  }
  return params.toString();
}

function useSyncMap(syncTick: number, onRefreshState: SyncMapViewProps['onRefreshState']) {
  const [query, setQuery] = useState(initialQuery);
  const params = queryString(query);
  const profile = getActiveApiProfile();
  const mapQuery = useQuery({
    queryKey: ['sync', 'map', profile, query.view, params, syncTick],
    queryFn: async ({ signal }) => ({
      ...(await apiJson('/api/sync/map?' + params, SyncMapPayloadSchema, { signal })),
      params,
    }),
    placeholderData: (previous, last) =>
      last?.queryKey[2] === profile && last?.queryKey[3] === query.view ? previous : undefined,
    gcTime: 0,
  });
  const change = useCallback((next: SyncMapQuery) => {
    if (window.location.pathname === '/sync-map') replaceCurrentRouteSearch(queryString(next));
  }, []);
  useEffect(() => {
    const reset = () => {
      if (window.location.pathname === '/sync-map') setQuery(initialQuery());
    };
    window.addEventListener('nvault:urlchange', reset);
    window.addEventListener('popstate', reset);
    return () => {
      window.removeEventListener('nvault:urlchange', reset);
      window.removeEventListener('popstate', reset);
    };
  }, []);
  const result = mapQuery.data?.result;
  useEffect(() => {
    if (!result || mapQuery.isPlaceholderData) return;
    const last = Math.max(1, Math.ceil(result.total / result.pageSize));
    if (query.page > last) change({ ...query, page: last });
  }, [change, mapQuery.isPlaceholderData, query, result]);
  const reloadAll = async () => {
    await onRefreshState();
    await mapQuery.refetch();
  };
  return { query, change, mapQuery, reloadAll, loadingResults: mapQuery.data?.params !== params };
}

function RunSummary({ data, p, select }: { data: SyncMapPayload; p: SyncProgress; select: (id: string) => void }) {
  const { t } = useTranslation();
  const metric =
    p.running && p.runId && (p.mode === 'branch' || p.mode === 'scope')
      ? { runId: p.runId, source: 'live', count: p.skipped }
      : data.skippedMetric;
  if (!metric)
    return (
      <span data-sync-kpi="skipped" className="text-xs text-[var(--fg-muted)]">
        {t('syncNoScope')}
      </span>
    );
  return (
    <Button
      id="sync-skipped"
      data-sync-kpi="skipped"
      variant="link"
      size="sm"
      className="self-start"
      aria-controls="sync-recent-runs"
      onClick={() => select(metric.runId)}
    >
      {t('skipped')} {metric.count} · {metric.source === 'live' ? t('syncLive') : t('syncLastScope')}
    </Button>
  );
}

export function SyncMapView(props: SyncMapViewProps) {
  const { t } = useTranslation();
  const { query, change, mapQuery, reloadAll, loadingResults } = useSyncMap(props.syncTick, props.onRefreshState);
  const [highlight, setHighlight] = useState<string | null>(null);
  const retryAssets = async () => {
    try {
      const outcome = await apiJson('/api/assets/retry?async=1', RetryAssetsSchema, { method: 'POST' });
      if ('started' in outcome) toast.info(t('retryAssetsStarted'));
      else {
        const message = t('syncRetryResult', outcome);
        if (outcome.errors) toast.warning(message);
        else toast.success(message);
      }
      await reloadAll();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };
  if (mapQuery.isPending) return <QueryLoadingCard className="mx-auto max-w-6xl p-6" />;
  if (mapQuery.isError)
    return <QueryErrorCard className="mx-auto max-w-6xl p-6" onRetry={() => void mapQuery.refetch()} />;
  const data = mapQuery.data;
  const p = query.view === 'ai' ? data.progress : (props.liveProgress ?? data.progress);
  const selectRun = (id: string) => {
    if (id === highlight)
      document.querySelector('#sync-recent-runs [aria-selected=true]')?.scrollIntoView({ block: 'center' });
    setHighlight(id);
  };
  return (
    <div id="sync-map-view" className="min-h-0 flex-1 overflow-y-auto px-5 py-8 lg:px-10">
      <div className="mx-auto flex max-w-6xl flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h1 className="m-0 text-2xl font-bold tracking-tight">{t('syncMapTitle')}</h1>
          <SyncMapHeaderActions
            running={p.running}
            onRetryAssets={() => void retryAssets()}
            onStartSync={(force) => void props.onStartSync(force)}
            onStopSync={() => void props.onStopSync()}
          />
        </div>
        <p className="m-0 text-xs text-[var(--fg-muted)]">{t('syncMapExplain')}</p>
        <SyncProgressHeader data={data} liveProgress={p} onOpenPage={props.onOpenPage} />
        <SyncStats
          data={data}
          onDrill={(filter) => change({ ...filter, q: '', page: 1, pageSize: query.pageSize, view: query.view })}
        />
        <RunSummary data={data} p={p} select={selectRun} />
        <SyncMapTable
          query={query}
          onChange={change}
          tabCounts={data.tabCounts}
          result={data.result}
          onOpenPage={props.onOpenPage}
          onReload={reloadAll}
          loading={loadingResults}
        />
        <RecentRunsSection
          runs={runHistory(data, p, highlight)}
          highlight={highlight}
          onCollapse={() => setHighlight(null)}
        />
      </div>
    </div>
  );
}
