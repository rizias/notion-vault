import { type Column, type ColumnDef, type ColumnSizingState, flexRender, useTable } from '@tanstack/react-table';
import {
  AlignLeft,
  ArrowUpDown,
  ArrowUpRight,
  BotOff,
  Calendar,
  CheckSquare,
  CircleChevronDown,
  CircleDot,
  Eye,
  FileText,
  Hash,
  Link2,
  List,
  type LucideIcon,
  User,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { apiAction } from '@web/api/client.ts';
import type { DatabasePayload, DbViewConfig, VaultUser } from '@web/api/schemas.ts';
import { Button } from '@web/components/ui/button.tsx';
import {
  Table,
  TableBody,
  TableCell,
  TableFrame,
  TableHead,
  TableHeader,
  TableRow,
} from '@web/components/ui/table.tsx';
import { cn } from '@web/lib/utils.ts';
import { dataTableFeatures } from '../shared/tableFeatures.ts';
import {
  loadDbColumnSizing,
  loadDbWrapOverride,
  saveDbColumnSizing,
  saveDbWrapOverride,
} from '../state/uiPersistence.ts';
import { MAX_COL_WIDTH, MIN_COL_WIDTH, resolveColumnWidth } from './columnSizing.ts';
import { DbCellValue } from './DatabaseCells.tsx';
import { TablePager, TableToolbar } from './DatabaseTableControls.tsx';
import { RowCommentBadge } from './RowCommentBadge.tsx';
import { type ResolvedColumnSpec, resolveOrderedColumns } from './viewEngine.ts';

type DbRow = DatabasePayload['rows'][number];

interface DatabaseTableProps {
  database: DatabasePayload['database'];
  rows: DbRow[];
  users?: VaultUser[];
  rowPersonIds?: Record<string, Record<string, string[]>>;
  rowCommentCounts?: DatabasePayload['rowCommentCounts'];
  view?: DbViewConfig;
  aiView?: boolean;
  isFullPage?: boolean;
  onOpenPage: (id: string) => void;
  onReload: () => Promise<void>;
  onRefreshPage?: () => Promise<unknown>;
}

const propertyIcons = new Map<string, LucideIcon>([
  ['title', FileText],
  ['select', CircleChevronDown],
  ['status', CircleDot],
  ['multi_select', List],
  ['number', Hash],
  ['date', Calendar],
  ['checkbox', CheckSquare],
  ['person', User],
  ['people', User],
  ['url', Link2],
  ['relation', ArrowUpRight],
]);

function ColumnSortButton({
  column,
  label,
  type,
}: {
  column: Column<typeof dataTableFeatures, DbRow>;
  label: string;
  type: string;
}) {
  const Icon = propertyIcons.get(type) ?? AlignLeft;
  return (
    <Button
      variant="ghost"
      size="xs"
      className="-ml-1 min-w-0 max-w-full justify-start gap-0.5 pl-1 pr-0"
      title={label}
      onClick={column.getToggleSortingHandler()}
    >
      <Icon className="h-3 w-3 shrink-0 opacity-50" />
      <span className="truncate">{label}</span>
      <ArrowUpDown
        className={column.getIsSorted() ? 'shrink-0 opacity-70' : 'shrink-0 opacity-0 group-hover/th:opacity-60'}
      />
    </Button>
  );
}

const cellStr = (getValue: () => unknown): string => {
  const val = getValue();
  return typeof val === 'string' ? val : typeof val === 'number' || typeof val === 'boolean' ? String(val) : '';
};

const makeTitleColumn = (
  database: DatabasePayload['database'],
  rows: readonly DbRow[],
  spec: ResolvedColumnSpec,
  opts: {
    t: (k: string) => string;
    onOpenPage: (id: string) => void;
    rowCommentCounts?: DatabasePayload['rowCommentCounts'];
  },
): ColumnDef<typeof dataTableFeatures, DbRow> => {
  const titleLabel = database.schema[spec.key]?.name ?? opts.t('colPage');
  const linkCls = cn(
    'min-w-0 flex-1 font-medium text-[var(--accent)] hover:underline',
    !spec.wrap && 'truncate whitespace-nowrap',
  );
  return {
    id: 'title',
    size: resolveColumnWidth(spec, database.schema, rows),
    minSize: MIN_COL_WIDTH,
    maxSize: MAX_COL_WIDTH,
    accessorFn: (row) => row.title,
    header: ({ column }) => <ColumnSortButton column={column} label={titleLabel} type="title" />,
    cell: ({ row }) => (
      <div className="flex min-w-0 items-center gap-1.5">
        {row.original.pageId ? (
          <a
            href={`/page/${encodeURIComponent(row.original.pageId)}`}
            title={!spec.wrap ? row.original.title : undefined}
            className={linkCls}
            onClick={(e) => {
              e.preventDefault();
              opts.onOpenPage(row.original.pageId ?? '');
            }}
          >
            {row.original.title}
          </a>
        ) : (
          <span className={cn('min-w-0 flex-1 font-medium', !spec.wrap && 'truncate whitespace-nowrap')}>
            {row.original.title}
          </span>
        )}
        <RowCommentBadge counts={opts.rowCommentCounts?.[row.original.id]} />
      </div>
    ),
  };
};

const buildDbColumns = (
  database: DatabasePayload['database'],
  rows: readonly DbRow[],
  colSpecs: readonly ResolvedColumnSpec[],
  secretSet: ReadonlySet<string>,
  opts: {
    t: (k: string) => string;
    aiView?: boolean;
    onOpenPage: (id: string) => void;
    toggleSecretColumn: (col: string) => void;
    users?: VaultUser[];
    rowPersonIds?: Record<string, Record<string, string[]>>;
    rowCommentCounts?: DatabasePayload['rowCommentCounts'];
    toggleUserSecret: (user: VaultUser) => void;
  },
): ColumnDef<typeof dataTableFeatures, DbRow>[] =>
  colSpecs.map((spec) => {
    if (spec.isTitle) return makeTitleColumn(database, rows, spec, opts);
    const colName = spec.key;
    const property = database.schema[colName];
    const secret = secretSet.has(colName);
    return {
      id: `prop:${colName}`,
      size: resolveColumnWidth(spec, database.schema, rows),
      minSize: MIN_COL_WIDTH,
      maxSize: MAX_COL_WIDTH,
      accessorFn: (row) => row.properties[colName] ?? '',
      header: ({ column }) => (
        <div className="flex min-w-0 items-center justify-between">
          <ColumnSortButton column={column} label={property?.name ?? colName} type={property?.type ?? 'text'} />
          {!opts.aiView && (
            <Button
              variant="ghost"
              size="icon-xs"
              className={cn(
                'shrink-0',
                secret
                  ? 'opacity-100'
                  : 'absolute right-2 group-hover/th:static focus-visible:static ' +
                      'opacity-0 group-hover/th:opacity-60 focus-visible:opacity-100',
              )}
              title={secret ? opts.t('showToAgent') : opts.t('hideFromAgent')}
              onClick={() => opts.toggleSecretColumn(colName)}
            >
              {secret ? <BotOff className="h-3 w-3 text-[var(--secret-fg)]" /> : <Eye className="h-3 w-3" />}
            </Button>
          )}
        </div>
      ),
      cell: ({ getValue, row }) => (
        <DbCellValue
          raw={cellStr(getValue)}
          col={property}
          personIds={opts.rowPersonIds?.[row.original.id]?.[colName]}
          users={opts.users}
          onToggleUserSecret={opts.aiView ? undefined : opts.toggleUserSecret}
          onOpenPage={opts.onOpenPage}
          wrap={spec.wrap}
        />
      ),
    };
  });

const useDbColumnToggles = (
  databaseId: string,
  secretSet: ReadonlySet<string>,
  onReload: () => Promise<void>,
  onRefreshPage?: () => Promise<unknown>,
) => {
  const toggleSecretColumn = async (colName: string) => {
    try {
      await apiAction(`/api/databases/${encodeURIComponent(databaseId)}/secret-columns`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ toggleColumn: colName, secret: !secretSet.has(colName) }),
      });
      await onReload();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };
  const toggleUserSecret = async (user: VaultUser) => {
    try {
      await apiAction(`/api/users/${encodeURIComponent(user.id)}/secret`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isSecret: !user.isSecret }),
      });
      await onReload();
      if (onRefreshPage) await onRefreshPage();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };
  return { toggleSecretColumn, toggleUserSecret };
};

const useDatabaseTablePrefs = (databaseId: string, view: DbViewConfig | undefined) => {
  const viewKey = view?.id ?? 'default';
  const [columnSizing, setColumnSizing] = useState<ColumnSizingState>(() => loadDbColumnSizing(databaseId, viewKey));
  const [wrapOverride, setWrapOverride] = useState<boolean | null>(() => loadDbWrapOverride(databaseId, viewKey));
  useEffect(() => {
    setColumnSizing(loadDbColumnSizing(databaseId, viewKey));
    setWrapOverride(loadDbWrapOverride(databaseId, viewKey));
  }, [databaseId, viewKey]);
  const wrapActive = wrapOverride ?? view?.wrapCells ?? true;
  const toggleWrap = () => {
    const next = !wrapActive;
    setWrapOverride(next);
    saveDbWrapOverride(databaseId, viewKey, next);
  };
  const resetWidths = () => {
    setColumnSizing({});
    saveDbColumnSizing(databaseId, viewKey, {});
  };
  const onColumnSizingChange = (updater: ColumnSizingState | ((prev: ColumnSizingState) => ColumnSizingState)) => {
    setColumnSizing((prev) => {
      const next = typeof updater === 'function' ? updater(prev) : updater;
      saveDbColumnSizing(databaseId, viewKey, next);
      return next;
    });
  };
  return { columnSizing, wrapOverride, wrapActive, toggleWrap, resetWidths, onColumnSizingChange };
};

export function DatabaseTable(props: DatabaseTableProps) {
  const { database, rows, users, rowPersonIds, rowCommentCounts, view, aiView, isFullPage } = props;
  const { t } = useTranslation();
  const [globalFilter, setGlobalFilter] = useState('');
  const prefs = useDatabaseTablePrefs(database.id, view);
  const secretSet = useMemo(() => new Set(database.secretColumns), [database.secretColumns]);
  const baseColSpecs = useMemo(() => resolveOrderedColumns(database.schema, view), [database.schema, view]);
  const { wrapOverride } = prefs;
  const colSpecs = useMemo(
    () => (wrapOverride === null ? baseColSpecs : baseColSpecs.map((spec) => ({ ...spec, wrap: wrapOverride }))),
    [baseColSpecs, wrapOverride],
  );
  const { toggleSecretColumn, toggleUserSecret } = useDbColumnToggles(
    database.id,
    secretSet,
    props.onReload,
    props.onRefreshPage,
  );
  const columns = useMemo(
    () =>
      buildDbColumns(database, rows, colSpecs, secretSet, {
        t,
        aiView,
        onOpenPage: props.onOpenPage,
        toggleSecretColumn: (c) => void toggleSecretColumn(c),
        users,
        rowPersonIds,
        rowCommentCounts,
        toggleUserSecret: (u) => void toggleUserSecret(u),
      }),
    [colSpecs, database, rows, secretSet, users, rowPersonIds, rowCommentCounts, aiView, props.onOpenPage, t],
  );
  const table = useTable({
    features: dataTableFeatures,
    data: rows,
    columns,
    enableColumnResizing: true,
    columnResizeMode: 'onChange',
    initialState: { pagination: { pageIndex: 0, pageSize: isFullPage ? 100 : 25 } },
    state: { globalFilter, columnSizing: prefs.columnSizing },
    onGlobalFilterChange: setGlobalFilter,
    onColumnSizingChange: prefs.onColumnSizingChange,
  });
  const emptyMessage = rows.length === 0 && database.syncedAt === null ? t('dbNotSyncedYet') : t('dbEmptyRows');
  return (
    <div className="flex flex-col gap-2">
      <TableToolbar
        globalFilter={globalFilter}
        onFilterChange={setGlobalFilter}
        totalRows={rows.length}
        pageSize={table.state.pagination.pageSize}
        onPageSizeChange={(n) => table.setPageSize(n)}
        wrapActive={prefs.wrapActive}
        onToggleWrap={prefs.toggleWrap}
        onResetWidths={prefs.resetWidths}
      />
      <DataTableView table={table} columnCount={columns.length} emptyMessage={emptyMessage} />
      {table.getPageCount() > 1 && (
        <TablePager
          pageIdx={table.state.pagination.pageIndex}
          pageCount={table.getPageCount()}
          canPrev={table.getCanPreviousPage()}
          canNext={table.getCanNextPage()}
          onPrev={() => table.previousPage()}
          onNext={() => table.nextPage()}
        />
      )}
    </div>
  );
}

function DataTableView({
  table,
  columnCount,
  emptyMessage,
}: {
  table: ReturnType<typeof useTable<typeof dataTableFeatures, DbRow>>;
  columnCount: number;
  emptyMessage: string;
}) {
  const { t } = useTranslation();
  const visibleRows = table.getRowModel().rows;
  const flatHeaders = table.getFlatHeaders();
  const totalWidth = table.getTotalSize();
  const cellBorderCls = 'border-r border-[var(--border)] last:border-r-0';
  return (
    <TableFrame className="w-fit max-w-full">
      <Table className="table-fixed" style={{ width: `${totalWidth}px` }}>
        <colgroup>
          {flatHeaders.map((header) => (
            <col key={header.id} style={{ width: `${header.getSize()}px` }} />
          ))}
        </colgroup>
        <TableHeader>
          {table.getHeaderGroups().map((hg) => (
            <TableRow key={hg.id}>
              {hg.headers.map((header) => (
                <TableHead key={header.id} className={cn('group/th relative select-none pl-1.5 pr-2', cellBorderCls)}>
                  {header.isPlaceholder ? null : flexRender(header.column.columnDef.header, header.getContext())}
                  <div
                    role="separator"
                    aria-orientation="vertical"
                    data-col-resize-handle={header.id}
                    title={t('dbResizeColumnHint')}
                    onMouseDown={header.getResizeHandler()}
                    onTouchStart={header.getResizeHandler()}
                    onDoubleClick={() => header.column.resetSize()}
                    className={cn(
                      'absolute right-0 top-0 z-10 h-full w-2 cursor-col-resize touch-none select-none ' +
                        'after:absolute after:bottom-1 after:right-0 after:top-1 after:w-0.5 ' +
                        'after:transition-colors hover:after:bg-[var(--accent)]',
                      header.column.getIsResizing() && 'after:bg-[var(--accent)]',
                    )}
                  />
                </TableHead>
              ))}
            </TableRow>
          ))}
        </TableHeader>
        <TableBody>
          {visibleRows.length === 0 ? (
            <TableRow>
              <TableCell colSpan={columnCount} className="py-6 text-center text-xs text-[var(--fg-muted)]">
                {emptyMessage}
              </TableCell>
            </TableRow>
          ) : (
            visibleRows.map((row) => (
              <TableRow key={row.id} data-table-row-page-id={row.original.pageId || row.original.id}>
                {row.getAllCells().map((cell) => (
                  <TableCell key={cell.id} className={cn('align-top', cellBorderCls)}>
                    {flexRender(cell.column.columnDef.cell, cell.getContext())}
                  </TableCell>
                ))}
              </TableRow>
            ))
          )}
        </TableBody>
      </Table>
    </TableFrame>
  );
}
