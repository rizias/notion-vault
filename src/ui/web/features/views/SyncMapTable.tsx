import { ChevronLeft, ChevronRight, ExternalLink, Lock, RefreshCw, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { apiAction, apiJson } from '@web/api/client.ts';
import {
  type SyncFilterTab,
  SyncFilterTabSchema,
  SyncSummarySchema,
  IncludeBranchSchema,
  type SyncMapQuery,
  SyncMapQuerySchema,
} from '@web/api/endpointSchemas.ts';
import type { PageSummary, SyncMapPayload, SyncItem } from '@web/api/schemas.ts';
import { QueryLoadingBox } from '@web/components/QueryState.tsx';
import { Button } from '@web/components/ui/button.tsx';
import { Badge } from '@web/components/ui/badge.tsx';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@web/components/ui/select.tsx';
import { Input } from '@web/components/ui/input.tsx';
import {
  Table,
  TableBody,
  TableCell,
  TableFrame,
  TableHead,
  TableHeader,
  TableRow,
} from '@web/components/ui/table.tsx';
import { Tabs, TabsList, TabsTrigger } from '@web/components/ui/tabs.tsx';
import { formatLocalDateTime } from '@web/lib/formatDate.ts';
import { openExternalUrl } from '../shared/openExternal.ts';
import { StatusBadge } from '../shared/StatusBadge.tsx';

interface SyncMapTableProps {
  query: SyncMapQuery;
  result: SyncMapPayload['result'];
  tabCounts: SyncMapPayload['tabCounts'];
  onChange: (query: SyncMapQuery) => void;
  onOpenPage: (id: string) => void;
  onReload: () => Promise<void>;
  loading: boolean;
}

function SyncMapRowActions(props: { page: PageSummary; onReload: () => Promise<void> }) {
  const { t } = useTranslation();
  const p = props.page;
  const isInacc = p.syncStatus === 'inaccessible';
  const handleRefresh = () => {
    void apiJson(`/api/pages/${encodeURIComponent(p.id)}/sync`, SyncSummarySchema, { method: 'POST' })
      .then(async (s) => {
        await props.onReload();
        if (s.errors > 0) toast.error(s.details[0] || t('syncFailed'));
      })
      .catch((err: unknown) => toast.error(err instanceof Error ? err.message : String(err)));
  };
  const handleToggleExclude = () => {
    const req = p.isExcluded
      ? apiJson(`/api/exclusions/${encodeURIComponent(p.id)}`, IncludeBranchSchema, { method: 'DELETE' }).then(
          (response) => {
            if (response.stillExcluded) toast.info(t('syncStillExcluded'));
          },
        )
      : apiAction('/api/exclusions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pageId: p.id }),
        });
    void req
      .then(() => props.onReload())
      .catch((err: unknown) => toast.error(err instanceof Error ? err.message : String(err)));
  };
  return (
    <div className="flex items-center gap-1">
      {isInacc ? (
        <Button
          size="sm"
          variant="ghost"
          title={t('openNotionTooltip')}
          onClick={() => void openExternalUrl(`https://www.notion.so/${p.id.replace(/-/g, '')}`)}
        >
          <ExternalLink className="h-3 w-3" />
          {t('openNotion')}
        </Button>
      ) : (
        <Button size="sm" onClick={handleRefresh}>
          <RefreshCw className="h-3 w-3" />
          {t('refreshPage')}
        </Button>
      )}
      <Button size="sm" variant="ghost" onClick={handleToggleExclude}>
        {p.isExcluded ? t('includeBranch') : t('excludeBranch')}
      </Button>
    </div>
  );
}

type Status = NonNullable<SyncMapQuery['status']>;
const tabLabels: Record<SyncFilterTab, string> = {
  all: 'filterAll',
  errors: 'filterErrors',
  changed: 'filterChanged',
  excluded: 'filterExcluded',
  assets: 'filterAssets',
};
const statusLabels: Record<Status, string> = {
  synced: 'statusSynced',
  edited: 'statusEdited',
  diverged: 'statusDiverged',
  error: 'statusError',
  inaccessible: 'statusInaccessible',
  deleted: 'statusDeleted',
  saved: 'statusSaved',
  pending: 'statusPending',
};
const sourceLabels: Record<string, string> = {
  page: 'syncPagesAndCards',
  regular: 'syncRegular',
  card: 'dbCardsLabel',
  asset: 'filterAssets',
  event: 'syncEvents',
};

function sourceOptions(tab: SyncFilterTab) {
  if (tab === 'assets') return ['asset'];
  if (tab === 'changed' || tab === 'excluded') return ['page', 'regular', 'card'];
  return ['page', 'regular', 'card', 'asset', 'event'];
}

function statusOptions({ tab, kind, row }: SyncMapQuery): Status[] {
  if (kind === 'event') return ['error'];
  if (tab === 'errors') return kind === 'asset' ? ['error'] : ['error', 'inaccessible'];
  if (tab === 'changed') return ['edited', 'diverged'];
  if (tab === 'assets' || kind === 'asset') return ['saved', 'pending', 'error'];
  const pages: Status[] = ['synced', 'edited', 'diverged', 'error', 'inaccessible', 'deleted'];
  return row || kind === 'page' || tab === 'excluded' ? pages : [...pages, 'saved', 'pending'];
}

export function parseMapQuery(params: URLSearchParams) {
  const query = SyncMapQuerySchema.parse(Object.fromEntries(params));
  const sources = sourceOptions(query.tab);
  if (query.kind && !sources.includes(query.kind)) query.kind = undefined;
  if (query.tab === 'assets') {
    query.row = undefined;
    query.kind = undefined;
  }
  if (query.kind && query.kind !== 'page') query.row = undefined;
  if (query.status && !statusOptions(query).includes(query.status)) query.status = undefined;
  return query;
}

function FilterSelect(props: {
  value: string;
  label: string;
  entries: string[];
  labels?: Record<string, string>;
  onChange: (value: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <Select value={props.value} onValueChange={props.onChange}>
      <SelectTrigger aria-label={props.label}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {props.entries.map((value) => (
          <SelectItem key={value} value={value}>
            {value === 'all' ? props.label : props.labels ? t(props.labels[value] ?? value) : value}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function useMapSearch(query: SyncMapQuery, onChange: SyncMapTableProps['onChange']) {
  const [value, setValue] = useState(query.q);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => {
    setValue(query.q);
    return () => window.clearTimeout(timer.current);
  }, [query]);
  function change(q: string, immediate = false) {
    window.clearTimeout(timer.current);
    setValue(q);
    if (q === query.q) return;
    const submit = () => onChange({ ...query, q, page: 1 });
    if (immediate || !q) submit();
    else timer.current = window.setTimeout(submit, 150);
  }
  return { value, change };
}

function FilterBar({ query, tabCounts, onChange }: SyncMapTableProps) {
  const { t } = useTranslation();
  const search = useMapSearch(query, onChange);
  const sources = sourceOptions(query.tab);
  const source = query.row ?? query.kind ?? 'all';
  const reset = (tab: SyncFilterTab) => onChange({ tab, pageSize: query.pageSize, q: '', page: 1, view: query.view });
  const update = (patch: Partial<SyncMapQuery>) => onChange({ ...query, ...patch, page: 1 });
  const changeSource = (value: string) => {
    const row = value === 'regular' || value === 'card' ? value : undefined;
    const kind = value === 'event' || value === 'asset' ? value : value === 'all' ? undefined : 'page';
    update({ kind, row, status: undefined });
  };
  const labels = [sourceLabels[source], query.status && statusLabels[query.status]].filter(Boolean);
  return (
    <>
      <Tabs
        value={query.tab}
        onValueChange={(value) => reset(SyncFilterTabSchema.parse(value))}
        className="overflow-x-auto"
      >
        <TabsList aria-label={t('syncMapTitle')}>
          {SyncFilterTabSchema.options.map((tab) => (
            <TabsTrigger key={tab} value={tab}>
              {t(tabLabels[tab])} ({tabCounts[tab]})
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>
      <div className="flex flex-wrap items-center gap-2">
        {sources.length > 1 && (
          <FilterSelect
            value={source}
            label={t('syncAllSources')}
            entries={['all', ...sources]}
            labels={sourceLabels}
            onChange={changeSource}
          />
        )}
        <FilterSelect
          value={query.status ?? 'all'}
          label={t('syncAllStatuses')}
          entries={['all', ...statusOptions(query)]}
          labels={statusLabels}
          onChange={(value) => update({ status: SyncMapQuerySchema.shape.status.parse(value) })}
        />
        <Input
          id="sync-map-search"
          value={search.value}
          onChange={(e) => search.change(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) search.change(e.currentTarget.value, true);
          }}
          placeholder={t('syncSearchPlaceholder')}
          aria-label={t('syncSearchPlaceholder')}
          className="min-w-40 flex-1"
        />
        {labels.length > 0 && (
          <Button variant="ghost" size="sm" onClick={() => reset('all')} aria-label={t('syncClearFilters')}>
            <Badge size="chip" variant="outline">
              {labels.map((key) => t(key ?? '')).join(' · ')} <X />
            </Badge>
          </Button>
        )}
      </div>
    </>
  );
}

function ItemName({ item, onOpenPage }: { item: SyncItem; onOpenPage: (id: string) => void }) {
  const { t } = useTranslation();
  if (item.kind === 'event') {
    const labels = { page: 'colPage', database: 'syncDatabase', asset: 'filterAssets', runtime: 'syncRuntime' };
    return (
      <>
        <div>{t(labels[item.source])}</div>
        <span className="text-[var(--fg-muted)]">{item.assetId ?? item.databaseId ?? item.pageId ?? item.runId}</span>
      </>
    );
  }
  const id = item.kind === 'page' ? item.id : item.pageId;
  const title = item.kind === 'page' ? item.title : item.pageTitle;
  const locked = item.kind === 'page' ? item.isSecretLocked : item.isSecret;
  return (
    <>
      {item.kind === 'asset' && <div className="font-medium">{item.originalName || item.id}</div>}
      <a
        href={`/page/${encodeURIComponent(id)}`}
        className="font-medium text-[var(--accent)] hover:underline"
        onClick={(e) => {
          e.preventDefault();
          onOpenPage(id);
        }}
      >
        {locked && <Lock className="mr-1 inline h-3 w-3 text-[var(--secret-fg)]" />}
        {title || id}
      </a>
    </>
  );
}

function ItemDates({ item }: { item: SyncItem }) {
  const { t, i18n } = useTranslation();
  const page = item.kind === 'page' ? item : null;
  const syncedAt = item.kind === 'asset' ? item.updatedAt : page?.syncedAt;
  return (
    <TableCell className="text-[var(--fg-muted)]">
      {page?.remoteCreatedAt && (
        <div>
          {t('colCreated')} · {formatLocalDateTime(page.remoteCreatedAt, i18n.language)}
        </div>
      )}
      {page?.remoteEditedAt && (
        <div>
          {t('colNotion')} · {formatLocalDateTime(page.remoteEditedAt, i18n.language)}
        </div>
      )}
      {syncedAt && (
        <div>
          {t(item.kind === 'asset' ? 'syncFileUpdated' : 'colSynced')} · {formatLocalDateTime(syncedAt, i18n.language)}
        </div>
      )}
    </TableCell>
  );
}

function ItemRow({
  item,
  onOpenPage,
  onReload,
}: Pick<SyncMapTableProps, 'onOpenPage' | 'onReload'> & { item: SyncItem }) {
  const { t } = useTranslation();
  const page = item.kind === 'page' ? item : null;
  const status = item.kind === 'page' ? item.syncStatus : item.status;
  const error = item.kind === 'event' ? item.message : item.lastError;
  const source = page ? (page.isDatabaseRow ? 'card' : 'regular') : item.kind;
  return (
    <TableRow data-kind={item.kind} data-item-id={item.id}>
      <TableCell className="min-w-44 max-w-80 whitespace-normal [overflow-wrap:anywhere]">
        <ItemName item={item} onOpenPage={onOpenPage} />
        {error && (
          <div className="mt-1 text-[var(--c-red-fg)]">{error === 'Sync failed' ? t('syncFailed') : error}</div>
        )}
      </TableCell>
      <TableCell>{t(sourceLabels[source] ?? 'colPage')}</TableCell>
      <TableCell>
        <div className="flex flex-wrap gap-1">
          <StatusBadge syncStatus={status} isExcluded={page?.isExcluded} />
        </div>
      </TableCell>
      <ItemDates item={item} />
      <TableCell>{page && <SyncMapRowActions page={page} onReload={onReload} />}</TableCell>
    </TableRow>
  );
}

function Pagination({ result, query, onChange }: SyncMapTableProps) {
  const { t } = useTranslation();
  const { total, page, pageSize, items } = result;
  const offset = (page - 1) * pageSize;
  const from = items.length ? offset + 1 : 0;
  const to = items.length ? offset + items.length : 0;
  return (
    <div className="flex flex-wrap items-center justify-end gap-2 text-xs text-[var(--fg-muted)]">
      <span className="mr-auto" aria-live="polite">
        {t('syncRange', { from, to, total })}
      </span>
      <span>{t('syncPerPage')}</span>
      <FilterSelect
        label={t('syncPerPage')}
        value={query.pageSize}
        entries={['25', '50', '100']}
        onChange={(value) => onChange({ ...query, page: 1, pageSize: SyncMapQuerySchema.shape.pageSize.parse(value) })}
      />
      <Button size="sm" disabled={page <= 1} onClick={() => onChange({ ...query, page: page - 1 })}>
        <ChevronLeft />
        {t('prevPage')}
      </Button>
      <Button size="sm" disabled={offset + pageSize >= total} onClick={() => onChange({ ...query, page: page + 1 })}>
        {t('nextPage')}
        <ChevronRight />
      </Button>
    </div>
  );
}

export function SyncMapTable(props: SyncMapTableProps) {
  return (
    <section className="flex flex-col gap-3" aria-busy={props.loading}>
      <FilterBar {...props} />
      {props.loading ? <QueryLoadingBox className="min-h-48" /> : <SyncResults {...props} />}
    </section>
  );
}

function SyncResults(props: SyncMapTableProps) {
  const { t } = useTranslation();
  const { items } = props.result;
  return (
    <>
      <Pagination {...props} />
      <TableFrame>
        <Table>
          <TableHeader>
            <TableRow>
              {['colItem', 'colSource', 'colStatus', 'syncDates', 'colActions'].map((key) => (
                <TableHead key={key}>{t(key)}</TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {items.map((item) => (
              <ItemRow key={item.kind + item.id} item={item} onOpenPage={props.onOpenPage} onReload={props.onReload} />
            ))}
          </TableBody>
        </Table>
      </TableFrame>
      {items.length === 0 && <div className="py-6 text-center text-xs text-[var(--fg-muted)]">{t('syncEmpty')}</div>}
    </>
  );
}
