import { type ColumnDef, flexRender, useTable } from '@tanstack/react-table';
import type { TFunction } from 'i18next';
import { ArrowUpDown, ChevronDown, ChevronLeft, ChevronRight, Lock, RefreshCw } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { apiAction } from '@web/api/client.ts';
import { type LibraryTab, LibraryTabSchema } from '@web/api/endpointSchemas.ts';
import type { PageSummary, WorkspaceNav } from '@web/api/schemas.ts';
import { Badge } from '@web/components/ui/badge.tsx';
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
import { formatRelativeDate } from '@web/lib/formatDate.ts';
import { PageIcon } from '../shared/PageIcon.tsx';
import { dataTableFeatures } from '../shared/tableFeatures.ts';
import { getOrderedFavoritePages, orderPagesByIds } from '../sidebar/PageTree.tsx';

interface LibRow extends PageSummary {
  subRows?: LibRow[];
}

interface LibraryViewProps {
  pages: PageSummary[];
  workspaceNav: WorkspaceNav;
  onOpenPage: (id: string) => void;
  onRefreshState: () => Promise<unknown>;
}

const cellText = (getValue: () => unknown): string => {
  const val = getValue();
  return typeof val === 'string' ? val : '';
};

const AuthorCell = ({ name }: { name: string }) => {
  if (!name) return <span className="text-[var(--fg-faint)]">—</span>;
  const avatarCls =
    'inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full ' +
    'bg-[var(--bg-hover)] text-[10px] font-semibold';
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-[var(--fg-muted)]">
      <span className={avatarCls}>{name.trim().charAt(0).toUpperCase()}</span>
      <span className="truncate">{name}</span>
    </span>
  );
};

function LibraryTitleCell(props: {
  page: LibRow;
  depth: number;
  canExpand: boolean;
  isExpanded: boolean;
  onToggleExpand: (e: unknown) => void;
  onOpenPage: (id: string) => void;
}) {
  const { t } = useTranslation();
  const subCount = props.page.subRows?.length ?? 0;
  const icon = props.isExpanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />;
  return (
    <div className="flex min-w-0 items-center gap-1.5" style={{ paddingLeft: `${props.depth * 18}px` }}>
      <Button
        variant="ghost"
        size="icon-xs"
        disabled={!props.canExpand}
        aria-label={props.isExpanded ? t('collapse') : t('expand')}
        className="shrink-0 text-[var(--fg-faint)]"
        onClick={props.onToggleExpand}
      >
        {props.canExpand ? icon : null}
      </Button>
      <a
        href={`/page/${encodeURIComponent(props.page.id)}`}
        className="flex min-w-0 items-center gap-1.5 font-medium hover:underline"
        onClick={(e) => {
          e.preventDefault();
          props.onOpenPage(props.page.id);
        }}
      >
        <PageIcon icon={props.page.icon} iconUrl={props.page.iconUrl} />
        <span className="truncate">{props.page.title}</span>
        {props.page.isSecretLocked && <Lock className="h-3 w-3 shrink-0 text-[var(--secret-fg)]" />}
      </a>
      {subCount > 0 && (
        <Badge variant="outline" className="ml-1 shrink-0 font-normal normal-case tracking-normal">
          {t('librarySubpagesBadge', { count: subCount })}
        </Badge>
      )}
    </div>
  );
}

const buildLibraryColumns = (
  t: TFunction,
  lang: string,
  onOpenPage: (id: string) => void,
): ColumnDef<typeof dataTableFeatures, LibRow>[] => [
  {
    id: 'title',
    accessorFn: (row) => row.title,
    header: ({ column }) => (
      <Button variant="ghost" size="sm" className="-ml-2 px-2" onClick={column.getToggleSortingHandler()}>
        {t('libraryColPage')}
        <ArrowUpDown className="opacity-50" />
      </Button>
    ),
    cell: ({ row }) => (
      <LibraryTitleCell
        page={row.original}
        depth={row.depth}
        canExpand={row.getCanExpand()}
        isExpanded={row.getIsExpanded()}
        onToggleExpand={row.getToggleExpandedHandler()}
        onOpenPage={onOpenPage}
      />
    ),
  },
  {
    id: 'author',
    accessorFn: (row) => row.createdBy ?? '',
    header: t('libraryColAuthor'),
    cell: ({ getValue }) => <AuthorCell name={cellText(getValue)} />,
  },
  {
    id: 'editedBy',
    accessorFn: (row) => row.lastEditedBy ?? '',
    header: t('libraryColEditedBy'),
    cell: ({ getValue }) => <AuthorCell name={cellText(getValue)} />,
  },
  {
    id: 'edited',
    accessorFn: (row) => row.remoteEditedAt ?? '',
    header: ({ column }) => (
      <Button variant="ghost" size="sm" className="-ml-2 px-2" onClick={column.getToggleSortingHandler()}>
        {t('libraryColEdited')}
        <ArrowUpDown className="opacity-50" />
      </Button>
    ),
    cell: ({ getValue }) => (
      <span className="whitespace-nowrap text-[var(--fg-muted)]">
        {formatRelativeDate(cellText(getValue) || null, lang)}
      </span>
    ),
  },
];

function LibraryTable({ table }: { table: ReturnType<typeof useTable<typeof dataTableFeatures, LibRow>> }) {
  return (
    <TableFrame>
      <Table className="table-fixed">
        <colgroup>
          <col style={{ width: '46%' }} />
          <col style={{ width: '18%' }} />
          <col style={{ width: '18%' }} />
          <col style={{ width: '18%' }} />
        </colgroup>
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

const useLibraryRows = (pages: PageSummary[], workspaceNav: WorkspaceNav, tab: LibraryTab, query: string) =>
  useMemo<LibRow[]>(() => {
    const byId = new Map(pages.map((p) => [p.id, p]));
    const kids = new Map<string, PageSummary[]>();
    for (const p of pages) {
      if (p.parentId && byId.has(p.parentId)) {
        const list = kids.get(p.parentId) ?? [];
        list.push(p);
        kids.set(p.parentId, list);
      }
    }
    const q = query.trim().toLowerCase();
    if (q) return pages.filter((p) => p.title.toLowerCase().includes(q));
    if (tab === 'favorites') return getOrderedFavoritePages(pages, workspaceNav);
    if (tab === 'all') return [...pages].sort((a, b) => a.title.localeCompare(b.title));
    const toTree = (p: PageSummary): LibRow => ({ ...p, subRows: (kids.get(p.id) ?? []).map(toTree) });
    const sharedSet = new Set(workspaceNav.sharedRootIds);
    const matchedShared = pages.filter((p) => sharedSet.has(p.id));
    const sharedRoots =
      matchedShared.length > 0
        ? orderPagesByIds(matchedShared, workspaceNav.sharedRootIds)
        : pages.filter((p) => p.parentId === null);
    return sharedRoots.map(toTree);
  }, [pages, workspaceNav, tab, query]);

const tabSubtitleKey = (tab: LibraryTab): string =>
  tab === 'favorites' ? 'librarySubtitleFavorites' : tab === 'all' ? 'librarySubtitleAll' : 'librarySubtitleShared';

function LibraryHeader(props: {
  tab: LibraryTab;
  count: number;
  syncedSharedCount: number;
  totalNotionSharedCount: number;
  onRefreshNav: () => void;
}) {
  const { t } = useTranslation();
  const showSharedHint =
    props.tab === 'shared' &&
    props.totalNotionSharedCount > props.syncedSharedCount &&
    props.totalNotionSharedCount > 0;
  return (
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="flex flex-col gap-1">
        <div className="flex items-center gap-2.5">
          <h1 className="m-0 text-3xl font-bold tracking-tight">{t('libraryTitle')}</h1>
          <Badge variant="outline">{t('libraryPagesCount', { count: props.count })}</Badge>
        </div>
        <p className="m-0 text-xs text-[var(--fg-muted)]">{t(tabSubtitleKey(props.tab))}</p>
        {showSharedHint && (
          <p id="library-shared-scope-hint" className="m-0 text-[11px] text-[var(--fg-faint)]">
            {t('librarySharedScopeHint', {
              synced: props.syncedSharedCount,
              total: props.totalNotionSharedCount,
            })}
          </p>
        )}
      </div>
      <Button onClick={props.onRefreshNav}>
        <RefreshCw className="h-3.5 w-3.5" />
        {t('libraryRefreshNav')}
      </Button>
    </div>
  );
}

function LibraryControls(props: {
  tab: LibraryTab;
  query: string;
  onTabChange: (next: LibraryTab) => void;
  onQueryChange: (next: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <Tabs
        value={props.tab}
        onValueChange={(v) => {
          const parsed = LibraryTabSchema.safeParse(v);
          if (parsed.success) props.onTabChange(parsed.data);
        }}
      >
        <TabsList>
          <TabsTrigger value="shared">{t('libraryTabShared')}</TabsTrigger>
          <TabsTrigger value="favorites">{t('libraryTabFavorites')}</TabsTrigger>
          <TabsTrigger value="all">{t('libraryTabAll')}</TabsTrigger>
        </TabsList>
      </Tabs>
      <Input
        value={props.query}
        onChange={(e) => props.onQueryChange(e.target.value)}
        placeholder={t('librarySearchPlaceholder')}
        className="max-w-xs"
      />
    </div>
  );
}

function LibraryPager(props: {
  pageIdx: number;
  pageCount: number;
  canPrev: boolean;
  canNext: boolean;
  onPrev: () => void;
  onNext: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex items-center justify-end gap-2 text-xs text-[var(--fg-muted)]">
      <Button size="sm" disabled={!props.canPrev} onClick={props.onPrev}>
        <ChevronLeft className="h-3 w-3" />
        {t('prevPage')}
      </Button>
      <span>
        {props.pageIdx + 1} / {props.pageCount}
      </span>
      <Button size="sm" disabled={!props.canNext} onClick={props.onNext}>
        {t('nextPage')}
        <ChevronRight className="h-3 w-3" />
      </Button>
    </div>
  );
}

export function LibraryView({ pages, workspaceNav, onOpenPage, onRefreshState }: LibraryViewProps) {
  const { t, i18n } = useTranslation();
  const [tab, setTab] = useState<LibraryTab>('shared');
  const [query, setQuery] = useState('');
  const rowsData = useLibraryRows(pages, workspaceNav, tab, query);
  const sharedSet = useMemo(() => new Set(workspaceNav.sharedRootIds), [workspaceNav.sharedRootIds]);
  const syncedSharedCount = useMemo(() => pages.filter((p) => sharedSet.has(p.id)).length, [pages, sharedSet]);
  const columns = useMemo(() => buildLibraryColumns(t, i18n.language, onOpenPage), [t, i18n.language, onOpenPage]);
  const table = useTable({
    features: dataTableFeatures,
    data: rowsData,
    columns,
    initialState: { pagination: { pageIndex: 0, pageSize: 100 } },
    getSubRows: (row) => row.subRows,
  });
  const refreshNav = async () => {
    try {
      await apiAction('/api/workspace-nav/refresh', { method: 'POST' });
      await onRefreshState();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };
  const emptyCls =
    'rounded-lg border border-dashed border-[var(--border)] py-12 text-center text-sm text-[var(--fg-muted)]';
  return (
    <div id="library-view" className="min-h-0 flex-1 overflow-y-auto px-10 py-8">
      <div className="mx-auto flex max-w-6xl flex-col gap-4">
        <LibraryHeader
          tab={tab}
          count={rowsData.length}
          syncedSharedCount={syncedSharedCount}
          totalNotionSharedCount={workspaceNav.sharedRootIds.length}
          onRefreshNav={() => void refreshNav()}
        />
        <LibraryControls
          tab={tab}
          query={query}
          onTabChange={(next) => {
            setTab(next);
            table.setPageIndex(0);
          }}
          onQueryChange={(next) => {
            setQuery(next);
            table.setPageIndex(0);
          }}
        />
        {rowsData.length === 0 ? (
          <div className={emptyCls}>{t('libraryEmpty')}</div>
        ) : (
          <>
            <LibraryTable table={table} />
            {table.getPageCount() > 1 && (
              <LibraryPager
                pageIdx={table.state.pagination.pageIndex}
                pageCount={table.getPageCount()}
                canPrev={table.getCanPreviousPage()}
                canNext={table.getCanNextPage()}
                onPrev={() => table.previousPage()}
                onNext={() => table.nextPage()}
              />
            )}
          </>
        )}
      </div>
    </div>
  );
}
