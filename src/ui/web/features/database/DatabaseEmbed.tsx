import { useInfiniteQuery } from '@tanstack/react-query';
import {
  BarChart3,
  Calendar,
  ChevronDown,
  ChevronRight,
  ClipboardList,
  GanttChart,
  KanbanSquare,
  Layers,
  LayoutGrid,
  List,
  Loader2,
  MapPin,
  Maximize2,
  Minimize2,
  Rss,
  Table2,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { apiJson } from '@web/api/client.ts';
import { type DatabasePayload, DatabasePayloadSchema, type DbViewConfig } from '@web/api/schemas.ts';
import { QueryErrorCard, QueryLoadingCard } from '@web/components/QueryState.tsx';
import { Badge } from '@web/components/ui/badge.tsx';
import { Button } from '@web/components/ui/button.tsx';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@web/components/ui/collapsible.tsx';
import { Tabs, TabsList, TabsTrigger } from '@web/components/ui/tabs.tsx';
import { isUntitledDatabaseTitle } from './columnSizing.ts';
import { replaceCurrentRouteSearch } from '../state/appRoute.ts';
import { DatabaseCalendar } from './DatabaseCalendar.tsx';
import { DatabaseTable } from './DatabaseTable.tsx';
import { DatabaseBoardView, DatabaseGalleryView, DatabaseListView } from './DatabaseViews.tsx';
import {
  applyViewFilter,
  applyViewSorts,
  isSupportedDbViewType,
  type SupportedDbViewType,
  viewTypeLabelKey,
} from './viewEngine.ts';

export { isUntitledDatabaseTitle };

interface DatabaseEmbedProps {
  dbId: string;
  aiView?: boolean;
  refreshKey?: string;
  isFullPageDb?: boolean;
  isExpandedWidth?: boolean;
  onToggleExpandedWidth?: () => void;
  onOpenPage: (id: string) => void;
  onRefreshPage?: () => Promise<unknown>;
}

const readUrlViewId = (): string | null => new URLSearchParams(window.location.search).get('v');

const writeUrlViewId = (viewId: string): void => {
  const url = new URL(window.location.href);
  if (url.searchParams.get('v') === viewId) return;
  replaceCurrentRouteSearch(new URLSearchParams({ v: viewId }).toString());
};

const ViewTypeIcon = ({ type }: { type: string }) => {
  if (type === 'table') return <Table2 className="h-3.5 w-3.5" />;
  if (type === 'board') return <KanbanSquare className="h-3.5 w-3.5" />;
  if (type === 'list') return <List className="h-3.5 w-3.5" />;
  if (type === 'calendar') return <Calendar className="h-3.5 w-3.5" />;
  if (type === 'gallery') return <LayoutGrid className="h-3.5 w-3.5" />;
  if (type === 'timeline') return <GanttChart className="h-3.5 w-3.5" />;
  if (type === 'chart') return <BarChart3 className="h-3.5 w-3.5" />;
  if (type === 'form' || type === 'form_editor') return <ClipboardList className="h-3.5 w-3.5" />;
  if (type === 'feed') return <Rss className="h-3.5 w-3.5" />;
  if (type === 'map') return <MapPin className="h-3.5 w-3.5" />;
  return <Layers className="h-3.5 w-3.5" />;
};

function UnsupportedDatabaseView(props: {
  view: DbViewConfig;
  aiView?: boolean;
  data: DatabasePayload;
  rows: DatabasePayload['rows'];
  isFullPageDb?: boolean;
  onOpenPage: (id: string) => void;
  onReload: () => Promise<void>;
  onRefreshPage?: () => Promise<unknown>;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const labelKey = viewTypeLabelKey(props.view.type);
  const typeLabel = labelKey ? t(labelKey) : props.view.type;
  return (
    <div
      role="status"
      data-unsupported-view-type={props.view.type}
      className={
        'flex flex-col gap-3 rounded-lg border border-dashed ' + 'border-[var(--border-strong)] bg-[var(--bg-side)] p-4'
      }
    >
      <div className="flex flex-wrap items-center gap-2 text-sm font-medium text-[var(--fg)]">
        <ViewTypeIcon type={props.view.type} />
        <span>{t('dbUnsupportedViewTitle', { type: typeLabel })}</span>
        <Badge variant="outline">{props.view.type}</Badge>
      </div>
      <p className="m-0 text-xs text-[var(--fg-muted)]">{t('dbUnsupportedViewHint')}</p>
      <Collapsible open={open} onOpenChange={setOpen}>
        <CollapsibleTrigger asChild>
          <Button variant="default" size="sm" data-unsupported-raw-toggle="1">
            {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
            {open ? t('dbHideRawRecords') : t('dbShowRawRecords', { count: props.rows.length })}
          </Button>
        </CollapsibleTrigger>
        <CollapsibleContent className="mt-3">
          {open && (
            <DatabaseTable
              key={`raw:${props.view.id}`}
              database={props.data.database}
              rows={props.rows}
              users={props.data.users}
              rowPersonIds={props.data.rowPersonIds}
              rowCommentCounts={props.data.rowCommentCounts}
              view={props.view}
              aiView={props.aiView}
              isFullPage={props.isFullPageDb}
              onOpenPage={props.onOpenPage}
              onReload={props.onReload}
              onRefreshPage={props.onRefreshPage}
            />
          )}
        </CollapsibleContent>
      </Collapsible>
    </div>
  );
}

function SupportedDatabaseView(props: {
  viewType: SupportedDbViewType;
  aiView?: boolean;
  activeView: DbViewConfig;
  data: DatabasePayload;
  rows: DatabasePayload['rows'];
  isFullPageDb?: boolean;
  onOpenPage: (id: string) => void;
  onReload: () => Promise<void>;
  onRefreshPage?: () => Promise<unknown>;
}) {
  const common = {
    database: props.data.database,
    rows: props.rows,
    users: props.data.users,
    rowPersonIds: props.data.rowPersonIds,
    rowCommentCounts: props.data.rowCommentCounts,
    view: props.activeView,
    onOpenPage: props.onOpenPage,
  };
  const groupCol = Object.keys(props.data.database.schema).find((c) => {
    const type = props.data.database.schema[c]?.type;
    return type === 'select' || type === 'status';
  });
  switch (props.viewType) {
    case 'board':
      return <DatabaseBoardView {...common} />;
    case 'list':
      return <DatabaseListView {...common} groupCol={groupCol} />;
    case 'calendar':
      return <DatabaseCalendar database={props.data.database} rows={props.rows} onOpenPage={props.onOpenPage} />;
    case 'gallery':
      return <DatabaseGalleryView {...common} />;
    case 'table':
      return (
        <DatabaseTable
          key={props.activeView.id}
          {...common}
          aiView={props.aiView}
          isFullPage={props.isFullPageDb}
          onReload={props.onReload}
          onRefreshPage={props.onRefreshPage}
        />
      );
  }
}

function DatabaseViewContent(props: {
  aiView?: boolean;
  activeView?: DbViewConfig;
  data: DatabasePayload;
  rows: DatabasePayload['rows'];
  isFullPageDb?: boolean;
  onOpenPage: (id: string) => void;
  onReload: () => Promise<void>;
  onRefreshPage?: () => Promise<unknown>;
}) {
  if (!props.activeView) {
    return (
      <DatabaseTable
        key="unsynced-default"
        database={props.data.database}
        rows={props.rows}
        users={props.data.users}
        rowPersonIds={props.data.rowPersonIds}
        rowCommentCounts={props.data.rowCommentCounts}
        aiView={props.aiView}
        isFullPage={props.isFullPageDb}
        onOpenPage={props.onOpenPage}
        onReload={props.onReload}
        onRefreshPage={props.onRefreshPage}
      />
    );
  }
  if (!isSupportedDbViewType(props.activeView.type)) {
    return <UnsupportedDatabaseView {...props} view={props.activeView} />;
  }
  return <SupportedDatabaseView {...props} activeView={props.activeView} viewType={props.activeView.type} />;
}

function DatabaseHeaderBar(props: {
  dbId: string;
  title: string;
  rowCount: number;
  totalRows?: number;
  fetching?: boolean;
  isFullPageDb?: boolean;
  isExpandedWidth?: boolean;
  onToggleExpandedWidth?: () => void;
  views: readonly DbViewConfig[];
  activeView?: DbViewConfig;
  onSelectView: (id: string) => void;
}) {
  const { t } = useTranslation();
  const countText =
    props.totalRows !== undefined && props.totalRows > props.rowCount
      ? `${props.rowCount} / ${props.totalRows}`
      : t('dbRowsCount', { count: props.rowCount });
  return (
    <div
      className={
        'mb-2 flex min-w-0 flex-wrap items-center justify-between gap-1.5 border-b border-[var(--border)] pb-1.5'
      }
    >
      <div className="flex min-w-0 max-w-full flex-1 flex-wrap items-center gap-1.5">
        {!props.isFullPageDb && !isUntitledDatabaseTitle(props.title, props.dbId) && (
          <strong className="shrink-0 text-sm">{props.title}</strong>
        )}
        {props.views.length > 0 ? (
          <div className="min-w-0 max-w-full overflow-x-auto pb-0.5">
            <Tabs value={props.activeView?.id ?? ''} onValueChange={props.onSelectView} className="max-w-full">
              <TabsList className="w-max">
                {props.views.map((view) => {
                  const labelKey = viewTypeLabelKey(view.type);
                  const label = view.name || (labelKey ? t(labelKey) : view.type);
                  return (
                    <TabsTrigger
                      key={view.id}
                      value={view.id}
                      data-view-id={view.id}
                      data-view-type={view.type}
                      className="shrink-0"
                    >
                      <ViewTypeIcon type={view.type} />
                      {label}
                    </TabsTrigger>
                  );
                })}
              </TabsList>
            </Tabs>
          </div>
        ) : (
          <Badge variant="outline" data-db-views-unsynced="1">
            {t('dbViewsNotSynced')}
          </Badge>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {!props.isFullPageDb && props.onToggleExpandedWidth && (
          <Button
            size="sm"
            variant="ghost"
            data-db-expand-width="1"
            aria-pressed={Boolean(props.isExpandedWidth)}
            onClick={props.onToggleExpandedWidth}
          >
            {props.isExpandedWidth ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
            {props.isExpandedWidth ? t('dbRestoreWidth') : t('dbExpandWidth')}
          </Button>
        )}
        {props.fetching && <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--fg-muted)]" />}
        <span className="shrink-0 text-xs text-[var(--fg-muted)]">{countText}</span>
      </div>
    </div>
  );
}

const DB_PAGE_SIZE = 2000;

const mergeDatabasePages = (pages: readonly DatabasePayload[]): DatabasePayload | null => {
  const first = pages[0];
  if (!first) return null;
  if (pages.length === 1) return first;
  const seenIds = new Set<string>();
  const rows: DatabasePayload['rows'] = [];
  const rowPersonIds: Record<string, Record<string, string[]>> = {};
  const rowCommentCounts: Record<string, { open: number; total: number }> = {};
  for (const page of pages) {
    for (const row of page.rows) {
      if (seenIds.has(row.id)) continue;
      seenIds.add(row.id);
      rows.push(row);
    }
    Object.assign(rowPersonIds, page.rowPersonIds ?? {});
    Object.assign(rowCommentCounts, page.rowCommentCounts ?? {});
  }
  const last = pages[pages.length - 1] ?? first;
  return {
    ...last,
    database: first.database,
    rows,
    totalRows: last.totalRows ?? rows.length,
    rowPersonIds,
    rowCommentCounts,
  };
};

const useDatabaseQuery = (dbId: string, aiView: boolean | undefined, refreshKey?: string) =>
  useInfiniteQuery({
    queryKey: ['database', dbId, Boolean(aiView), refreshKey ?? ''],
    initialPageParam: 0,
    queryFn: ({ pageParam, signal }) => {
      const qs = new URLSearchParams({ limit: String(DB_PAGE_SIZE), offset: String(pageParam) });
      if (aiView) qs.set('view', 'ai');
      return apiJson(`/api/databases/${encodeURIComponent(dbId)}?${qs.toString()}`, DatabasePayloadSchema, { signal });
    },
    getNextPageParam: (lastPage, allPages) => {
      const loaded = allPages.reduce((sum, p) => sum + p.rows.length, 0);
      const total = lastPage.totalRows ?? loaded;
      return lastPage.rows.length === 0 || loaded >= total ? undefined : loaded;
    },
  });

function DatabaseEmbedFooter(props: {
  remaining: number;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  onFetchNextPage: () => void;
}) {
  const { t } = useTranslation();
  if (props.remaining <= 0 || !props.hasNextPage) return null;
  return (
    <div className="mt-2 flex justify-center">
      <Button size="sm" variant="ghost" disabled={props.isFetchingNextPage} onClick={props.onFetchNextPage}>
        {props.isFetchingNextPage && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
        {t('dbShowAll')} ({props.remaining})
      </Button>
    </div>
  );
}

const useSelectedDatabaseView = (views: readonly DbViewConfig[]) => {
  const [selectedViewId, setSelectedViewId] = useState<string | null>(() => readUrlViewId());
  useEffect(() => {
    let previous = readUrlViewId();
    const syncFromLocation = () => {
      const current = readUrlViewId();
      if (current !== previous) setSelectedViewId(current);
      previous = current;
    };
    window.addEventListener('nvault:urlchange', syncFromLocation);
    window.addEventListener('popstate', syncFromLocation);
    return () => {
      window.removeEventListener('nvault:urlchange', syncFromLocation);
      window.removeEventListener('popstate', syncFromLocation);
    };
  }, []);
  const activeView = views.length > 0 ? (views.find((v) => v.id === selectedViewId) ?? views[0]) : undefined;
  return { activeView, setSelectedViewId };
};

export function DatabaseEmbed({
  dbId,
  aiView,
  refreshKey,
  isFullPageDb,
  isExpandedWidth,
  onToggleExpandedWidth,
  onOpenPage,
  onRefreshPage,
}: DatabaseEmbedProps) {
  const { t } = useTranslation();
  const query = useDatabaseQuery(dbId, aiView, refreshKey);
  const data = useMemo(() => mergeDatabasePages(query.data?.pages ?? []), [query.data]);
  const reload = useCallback(async () => {
    await query.refetch();
  }, [query]);
  const views = useMemo(() => data?.database.views ?? [], [data]);
  const { activeView, setSelectedViewId } = useSelectedDatabaseView(views);
  const visibleRows = useMemo(() => {
    if (!data) return [];
    const filtered = applyViewFilter(data.rows, activeView?.filter, data.database.schema);
    return applyViewSorts(filtered, activeView?.sorts, data.database.schema);
  }, [data, activeView]);
  if (query.isError) {
    const errMsg = query.error instanceof Error ? query.error.message : t('databaseUnavailable');
    return <QueryErrorCard message={errMsg} onRetry={() => void query.refetch()} className="not-prose my-3" />;
  }
  if (!data) return <QueryLoadingCard className="not-prose my-3" />;
  const totalRows = data.totalRows ?? data.rows.length;
  const remaining = Math.max(0, totalRows - data.rows.length);
  const body = (
    <>
      <DatabaseHeaderBar
        dbId={dbId}
        title={data.database.title}
        rowCount={visibleRows.length}
        totalRows={remaining > 0 ? totalRows : undefined}
        fetching={query.isFetching}
        isFullPageDb={isFullPageDb}
        isExpandedWidth={isExpandedWidth}
        onToggleExpandedWidth={onToggleExpandedWidth}
        views={views}
        activeView={activeView}
        onSelectView={(nextId) => {
          setSelectedViewId(nextId);
          if (isFullPageDb) writeUrlViewId(nextId);
        }}
      />
      {Boolean(activeView?.filter) && remaining > 0 && (
        <div className="mb-2 flex items-center gap-2">
          <Badge variant="outline">{t('dbPartialFilterNote', { loaded: data.rows.length, total: totalRows })}</Badge>
        </div>
      )}
      <DatabaseViewContent
        aiView={aiView}
        activeView={activeView}
        data={data}
        rows={visibleRows}
        isFullPageDb={isFullPageDb}
        onOpenPage={onOpenPage}
        onReload={reload}
        onRefreshPage={onRefreshPage}
      />
      <DatabaseEmbedFooter
        remaining={remaining}
        hasNextPage={query.hasNextPage}
        isFetchingNextPage={query.isFetchingNextPage}
        onFetchNextPage={() => void query.fetchNextPage()}
      />
    </>
  );
  return isFullPageDb ? (
    <div className="not-prose my-2 min-w-0 w-full">{body}</div>
  ) : (
    <div className="not-prose my-4 min-w-0">{body}</div>
  );
}
