import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { RefreshCw, Square } from 'lucide-react';
import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { apiAction, apiJson } from '@web/api/client.ts';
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
import { SyncMapTable } from './SyncMapTable.tsx';

function SyncProgressCurrent(props: {
  progress: SyncProgress;
  pages: SyncMapPayload['pages'];
  onOpenPage: (id: string) => void;
}) {
  const { t } = useTranslation();
  const p = props.progress;
  const title = p.currentPageTitle || p.currentPageId;
  if (!p.running || !title) return null;
  const currentExists = Boolean(p.currentPageId && props.pages.some((pg) => pg.id === p.currentPageId));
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
      ) : (
        `${title} (${t('newPageBadge')})`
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
  const syncedCount = props.data.pages.filter((pg) => pg.syncStatus === 'synced').length;
  const pct = p.running
    ? totalQueued > 0
      ? Math.round((p.completed / totalQueued) * 100)
      : 0
    : Math.round((syncedCount / Math.max(1, props.data.pages.length)) * 100);
  const { remaining, ratePerMin, etaLabel } = formatSyncRateAndEta(
    p.completed,
    totalQueued,
    p.startedAt,
    i18n.language,
  );
  const phaseLabel = p.phase === 'db_rows' ? t('syncPhaseDbRows') : t('syncPhasePages');
  const nextTime = formatClockTime(props.data.nextAutoSyncAt, i18n.language);
  const summary = p.running
    ? `${p.completed} / ${totalQueued} (${pct}%) · ${phaseLabel} · ${t('remaining')}: ${remaining}`
    : `${syncedCount} / ${props.data.pages.length} (${pct}%)`;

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
        <SyncProgressCurrent progress={p} pages={props.data.pages} onOpenPage={props.onOpenPage} />
      </div>
      <Progress value={pct} />
    </div>
  );
}

function RecentRunsSection({ runs }: { runs: SyncMapPayload['recentRuns'] }) {
  const { t, i18n } = useTranslation();
  const [showAll, setShowAll] = useState(false);
  if (runs.length === 0) return null;
  const modeMap: Record<string, string> = {
    scope: t('modeScope'),
    'scope:cancelled': t('modeScopeCancelled'),
    page: t('modePage'),
    'page:cancelled': t('modePageCancelled'),
    branch: t('modeBranch'),
    'branch:cancelled': t('modeBranchCancelled'),
  };
  const visibleRuns = showAll ? runs : runs.slice(0, 15);
  return (
    <section className="flex flex-col gap-2">
      <h2 className="m-0 text-sm font-semibold">{t('recentRuns')}</h2>
      <p className="m-0 text-[11px] text-[var(--fg-muted)]">{t('recentRunsNote')}</p>
      <TableFrame>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t('colStarted')}</TableHead>
              <TableHead>{t('colDuration')}</TableHead>
              <TableHead>{t('colMode')}</TableHead>
              <TableHead>{t('statusSynced')}</TableHead>
              <TableHead>{t('skipped')}</TableHead>
              <TableHead>{t('diverged')}</TableHead>
              <TableHead>{t('filterErrors')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {visibleRuns.map((run) => (
              <TableRow key={run.id}>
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
      {runs.length > 15 && (
        <div className="flex justify-center">
          <Button size="sm" variant="ghost" onClick={() => setShowAll((prev) => !prev)}>
            {showAll ? t('collapse') : `${t('sidebarViewAll')} (${runs.length})`}
          </Button>
        </div>
      )}
    </section>
  );
}

function DiagnosticsSection(props: { assetErrors: SyncMapPayload['assetErrors']; onOpenPage: (id: string) => void }) {
  const { t } = useTranslation();
  return (
    <section id="sync-diagnostics" className="flex flex-col gap-2">
      <h2 className="m-0 text-sm font-semibold">{t('diagnostics')}</h2>
      {props.assetErrors.length === 0 ? (
        <div className="text-xs text-[var(--fg-muted)]">{t('noErrorsYet')}</div>
      ) : (
        <TableFrame>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('colPage')}</TableHead>
                <TableHead>{t('colItem')}</TableHead>
                <TableHead>{t('colError')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {props.assetErrors.map((err) => (
                <TableRow key={err.id}>
                  <TableCell>
                    <a
                      href={`/page/${encodeURIComponent(err.pageId)}`}
                      className="text-[var(--accent)] hover:underline"
                      onClick={(e) => {
                        e.preventDefault();
                        props.onOpenPage(err.pageId);
                      }}
                    >
                      {err.pageTitle}
                    </a>
                  </TableCell>
                  <TableCell>{err.originalName || err.id}</TableCell>
                  <TableCell className="text-[var(--c-red-fg)]">{err.lastError || t('syncFailed')}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </TableFrame>
      )}
    </section>
  );
}

interface SyncMapViewProps {
  syncTick: number;
  liveProgress: SyncProgress | null;
  onOpenPage: (id: string) => void;
  onStartSync: (force: boolean) => Promise<void>;
  onStopSync: () => Promise<void>;
  onRefreshState: () => Promise<unknown>;
}

const buildSyncStats = (data: SyncMapPayload, p: SyncProgress, t: (k: string) => string): [string, number][] => [
  [t('pagesCountLabel'), data.pages.length],
  [t('dbCardsLabel'), data.dbRowPages ?? 0],
  [t('statusSynced'), data.pages.filter((pg) => pg.syncStatus === 'synced').length],
  [t('skipped'), p.skipped],
  [t('diverged'), data.pages.filter((pg) => pg.syncStatus === 'diverged').length],
  [t('inaccessible'), data.pages.filter((pg) => pg.syncStatus === 'inaccessible').length],
  [t('assetsSaved'), data.assetCounts.saved],
  [t('assetsPending'), data.assetCounts.pending],
  [t('assetsErrors'), data.assetCounts.error],
];

function SyncMapHeaderActions(props: {
  running: boolean;
  onRetryAssets: () => void;
  onStartSync: (force: boolean) => void;
  onStopSync: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-wrap gap-2">
      <Button onClick={props.onRetryAssets}>{t('retryAssets')}</Button>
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

export function SyncMapView({
  syncTick,
  liveProgress,
  onOpenPage,
  onStartSync,
  onStopSync,
  onRefreshState,
}: SyncMapViewProps) {
  const { t } = useTranslation();
  const mapQuery = useQuery({
    queryKey: ['sync', 'map', syncTick],
    queryFn: ({ signal }) => apiJson('/api/sync/map', SyncMapPayloadSchema, { signal }),
    placeholderData: keepPreviousData,
  });

  const reloadAll = useCallback(async () => {
    await onRefreshState();
    await mapQuery.refetch();
  }, [mapQuery, onRefreshState]);

  if (mapQuery.isPending) {
    return (
      <div id="sync-map-view" className="min-h-0 flex-1 overflow-y-auto px-10 py-8">
        <QueryLoadingCard className="mx-auto max-w-6xl p-6" />
      </div>
    );
  }
  if (mapQuery.isError) {
    return (
      <div id="sync-map-view" className="min-h-0 flex-1 overflow-y-auto px-10 py-8">
        <QueryErrorCard className="mx-auto max-w-6xl p-6" onRetry={() => void mapQuery.refetch()} />
      </div>
    );
  }
  const data = mapQuery.data;
  const p = liveProgress ?? data.progress;
  const stats = buildSyncStats(data, p, t);
  const retryAssets = async () => {
    try {
      await apiAction('/api/assets/retry', { method: 'POST' });
      await reloadAll();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div id="sync-map-view" className="min-h-0 flex-1 overflow-y-auto px-10 py-8">
      <div className="mx-auto flex max-w-6xl flex-col gap-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h1 className="m-0 text-2xl font-bold tracking-tight">{t('syncMapTitle')}</h1>
          <SyncMapHeaderActions
            running={p.running}
            onRetryAssets={() => void retryAssets()}
            onStartSync={(force) => void onStartSync(force)}
            onStopSync={() => void onStopSync()}
          />
        </div>
        <p className="m-0 text-xs text-[var(--fg-muted)]">{t('syncMapExplain')}</p>
        <SyncProgressHeader data={data} liveProgress={liveProgress} onOpenPage={onOpenPage} />
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-5">
          {stats.map(([label, val]) => (
            <Card key={label} className="p-3">
              <div className="text-xl font-semibold tabular-nums">{val}</div>
              <div className="text-[11px] text-[var(--fg-muted)]">{label}</div>
            </Card>
          ))}
        </div>
        <SyncMapTable pages={data.pages} onOpenPage={onOpenPage} onReload={reloadAll} />
        <DiagnosticsSection assetErrors={data.assetErrors} onOpenPage={onOpenPage} />
        <RecentRunsSection runs={data.recentRuns} />
      </div>
    </div>
  );
}
