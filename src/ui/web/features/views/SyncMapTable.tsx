import { type ColumnDef, flexRender, useTable } from '@tanstack/react-table';
import { ChevronLeft, ChevronRight, ExternalLink, Lock, RefreshCw } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { apiAction, apiJson } from '@web/api/client.ts';
import { type SyncFilterTab, SyncFilterTabSchema, SyncSummarySchema } from '@web/api/endpointSchemas.ts';
import type { PageSummary } from '@web/api/schemas.ts';
import { Button } from '@web/components/ui/button.tsx';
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
import { dataTableFeatures } from '../shared/tableFeatures.ts';

const matches = (p: PageSummary, filter: SyncFilterTab): boolean => {
  if (filter === 'errors') return p.syncStatus === 'error' || p.syncStatus === 'inaccessible';
  if (filter === 'changed') return p.syncStatus === 'edited' || p.syncStatus === 'diverged';
  if (filter === 'excluded') return Boolean(p.isExcluded);
  return true;
};

interface SyncMapTableProps {
  pages: PageSummary[];
  onOpenPage: (id: string) => void;
  onReload: () => Promise<void>;
}

const dateCellText = (getValue: () => unknown): string | null => {
  const val = getValue();
  return typeof val === 'string' && val !== '' ? val : null;
};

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
      ? apiAction(`/api/exclusions/${encodeURIComponent(p.id)}`, { method: 'DELETE' })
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

const buildSyncMapColumns = (
  t: (k: string) => string,
  lang: string,
  onOpenPage: (id: string) => void,
  onReload: () => Promise<void>,
): ColumnDef<typeof dataTableFeatures, PageSummary>[] => [
  {
    id: 'title',
    accessorFn: (p) => p.title,
    header: t('colPage'),
    cell: ({ row }) => {
      const p = row.original;
      const isInacc = p.syncStatus === 'inaccessible';
      return (
        <a
          href={`/page/${encodeURIComponent(p.id)}`}
          title={isInacc ? p.lastError || t('linkInaccessible') : undefined}
          className="inline-flex items-center gap-1 font-medium text-[var(--accent)] hover:underline"
          onClick={(e) => {
            e.preventDefault();
            onOpenPage(p.id);
          }}
        >
          {p.isSecretLocked && <Lock className="h-3 w-3 text-[var(--secret-fg)]" />}
          {isInacc ? t('unavailableInNotion') : p.title}
        </a>
      );
    },
  },
  {
    id: 'status',
    accessorFn: (p) => p.syncStatus,
    header: t('colStatus'),
    cell: ({ row }) => <StatusBadge syncStatus={row.original.syncStatus} isExcluded={row.original.isExcluded} />,
  },
  {
    id: 'created',
    accessorFn: (p) => p.remoteCreatedAt ?? '',
    header: t('colCreated'),
    cell: ({ getValue }) => (
      <span className="whitespace-nowrap text-[var(--fg-muted)]">
        {formatLocalDateTime(dateCellText(getValue), lang)}
      </span>
    ),
  },
  {
    id: 'notion',
    accessorFn: (p) => p.remoteEditedAt ?? '',
    header: t('colNotion'),
    cell: ({ getValue }) => (
      <span className="whitespace-nowrap text-[var(--fg-muted)]">
        {formatLocalDateTime(dateCellText(getValue), lang)}
      </span>
    ),
  },
  {
    id: 'synced',
    accessorFn: (p) => p.syncedAt ?? '',
    header: t('colSynced'),
    cell: ({ getValue }) => (
      <span className="whitespace-nowrap text-[var(--fg-muted)]">
        {formatLocalDateTime(dateCellText(getValue), lang)}
      </span>
    ),
  },
  {
    id: 'actions',
    header: t('colActions'),
    cell: ({ row }) => <SyncMapRowActions page={row.original} onReload={onReload} />,
  },
];

function SyncMapDataTable({ table }: { table: ReturnType<typeof useTable<typeof dataTableFeatures, PageSummary>> }) {
  return (
    <TableFrame>
      <Table>
        <TableHeader>
          {table.getHeaderGroups().map((hg) => (
            <TableRow key={hg.id}>
              {hg.headers.map((header) => (
                <TableHead key={header.id}>
                  {header.isPlaceholder ? null : flexRender(header.column.columnDef.header, header.getContext())}
                </TableHead>
              ))}
            </TableRow>
          ))}
        </TableHeader>
        <TableBody>
          {table.getRowModel().rows.map((row) => (
            <TableRow key={row.id}>
              {row.getAllCells().map((cell) => (
                <TableCell key={cell.id}>{flexRender(cell.column.columnDef.cell, cell.getContext())}</TableCell>
              ))}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </TableFrame>
  );
}

export function SyncMapTable({ pages, onOpenPage, onReload }: SyncMapTableProps) {
  const { t, i18n } = useTranslation();
  const [filter, setFilter] = useState<SyncFilterTab>('all');
  const [query, setQuery] = useState('');

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return pages.filter((p) => {
      if (!matches(p, filter)) return false;
      if (!q) return true;
      return p.title.toLowerCase().includes(q) || p.id.toLowerCase().includes(q);
    });
  }, [pages, filter, query]);

  const columns = useMemo(
    () => buildSyncMapColumns(t, i18n.language, onOpenPage, onReload),
    [t, i18n.language, onOpenPage, onReload],
  );

  const table = useTable({
    features: dataTableFeatures,
    data: filtered,
    columns,
    initialState: { pagination: { pageIndex: 0, pageSize: 50 } },
  });

  const pageCount = table.getPageCount();
  const pageIdx = table.state.pagination.pageIndex;

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Tabs
          value={filter}
          onValueChange={(v) => {
            const parsed = SyncFilterTabSchema.safeParse(v);
            if (parsed.success) setFilter(parsed.data);
          }}
        >
          <TabsList>
            <TabsTrigger value="all">
              {t('filterAll')} ({pages.length})
            </TabsTrigger>
            <TabsTrigger value="errors">
              {t('filterErrors')} ({pages.filter((p) => matches(p, 'errors')).length})
            </TabsTrigger>
            <TabsTrigger value="changed">
              {t('filterChanged')} ({pages.filter((p) => matches(p, 'changed')).length})
            </TabsTrigger>
            <TabsTrigger value="excluded">
              {t('filterExcluded')} ({pages.filter((p) => matches(p, 'excluded')).length})
            </TabsTrigger>
          </TabsList>
        </Tabs>
        <Input
          id="sync-map-search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t('syncSearchPlaceholder')}
          className="max-w-xs"
        />
      </div>

      <SyncMapDataTable table={table} />

      {filtered.length === 0 && (
        <div className="py-6 text-center text-xs text-[var(--fg-muted)]">{t('noMatchingPages')}</div>
      )}

      {pageCount > 1 && (
        <div className="flex items-center justify-end gap-2 text-xs text-[var(--fg-muted)]">
          <Button size="sm" disabled={!table.getCanPreviousPage()} onClick={() => table.previousPage()}>
            <ChevronLeft className="h-3 w-3" />
            {t('prevPage')}
          </Button>
          <span>
            {pageIdx + 1} / {pageCount}
          </span>
          <Button size="sm" disabled={!table.getCanNextPage()} onClick={() => table.nextPage()}>
            {t('nextPage')}
            <ChevronRight className="h-3 w-3" />
          </Button>
        </div>
      )}
    </div>
  );
}
