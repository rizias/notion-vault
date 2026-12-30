import { useVirtualizer } from '@tanstack/react-virtual';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { DatabasePayload, DbViewConfig } from '@web/api/schemas.ts';
import { Badge } from '@web/components/ui/badge.tsx';
import { Button } from '@web/components/ui/button.tsx';
import { Card } from '@web/components/ui/card.tsx';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@web/components/ui/collapsible.tsx';
import { cn } from '@web/lib/utils.ts';
import { DbCellValue } from './DatabaseCells.tsx';
import { RowCommentBadge, RowTitleLink } from './RowCommentBadge.tsx';
import { type BoardGroupBucket, buildBoardGroups, resolveOrderedColumns } from './viewEngine.ts';

type DbRow = DatabasePayload['rows'][number];

const GALLERY_PAGE_SIZE = 60;
const LIST_VIRTUAL_THRESHOLD = 80;
const BOARD_VIRTUAL_THRESHOLD = 40;

const ALLOWED_BOARD_COLORS = new Set([
  'gray',
  'light_gray',
  'brown',
  'orange',
  'yellow',
  'green',
  'teal',
  'blue',
  'purple',
  'pink',
  'red',
]);

const COLUMN_WIDTH_BY_SIZE: Record<'small' | 'medium' | 'large', string> = {
  small: 'w-56',
  medium: 'w-64',
  large: 'w-[272px]',
};

const normalizeNotionColor = (color: string | undefined): string => {
  const safe = color && ALLOWED_BOARD_COLORS.has(color) ? color : 'gray';
  return safe.replaceAll('_', '-');
};

interface BoardCardCommonProps {
  cardCols: readonly { key: string; isTitle: boolean; wrap: boolean }[];
  database: DatabasePayload['database'];
  rowPersonIds?: DatabasePayload['rowPersonIds'];
  rowCommentCounts?: DatabasePayload['rowCommentCounts'];
  users?: DatabasePayload['users'];
  onOpenPage: (id: string) => void;
}

function BoardCardItem(props: BoardCardCommonProps & { row: DbRow }) {
  return (
    <Card
      data-board-card-page-id={props.row.pageId || props.row.id}
      className={
        'flex flex-col gap-1.5 border-[var(--border)] bg-[var(--bg)] p-2.5 text-xs shadow-xs ' +
        'transition-colors hover:bg-[var(--bg-elev)]'
      }
    >
      <div className="flex items-start justify-between gap-1.5">
        <RowTitleLink row={props.row} onOpenPage={props.onOpenPage} className="min-w-0 flex-1" />
        <RowCommentBadge counts={props.rowCommentCounts?.[props.row.id]} />
      </div>
      {props.cardCols.map((col) => {
        const val = props.row.properties[col.key] ?? '';
        if (!val) return null;
        return (
          <DbCellValue
            key={col.key}
            raw={val}
            col={props.database.schema[col.key]}
            personIds={props.rowPersonIds?.[props.row.id]?.[col.key]}
            users={props.users}
            onOpenPage={props.onOpenPage}
            wrap={col.wrap}
          />
        );
      })}
    </Card>
  );
}

function VirtualizedBoardCards(props: BoardCardCommonProps & { items: DbRow[] }) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const virtualizer = useVirtualizer({
    count: props.items.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 88,
    overscan: 8,
    useFlushSync: false,
  });
  return (
    <div ref={scrollRef} className="max-h-[70vh] overflow-y-auto pr-0.5">
      <div className="relative w-full" style={{ height: `${virtualizer.getTotalSize()}px` }}>
        {virtualizer.getVirtualItems().map((vRow) => {
          const row = props.items[vRow.index];
          if (!row) return null;
          return (
            <div
              key={row.id}
              data-index={vRow.index}
              ref={virtualizer.measureElement}
              className="absolute left-0 right-0 top-0 pb-2"
              style={{ transform: `translateY(${vRow.start}px)` }}
            >
              <BoardCardItem
                row={row}
                cardCols={props.cardCols}
                database={props.database}
                rowPersonIds={props.rowPersonIds}
                rowCommentCounts={props.rowCommentCounts}
                users={props.users}
                onOpenPage={props.onOpenPage}
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}

interface BoardLaneSharedProps extends BoardCardCommonProps {
  widthClass: string;
  colorColumns: boolean;
  isStatusCol: boolean;
}

function BoardColumnLane(props: BoardLaneSharedProps & { bucket: BoardGroupBucket }) {
  const colorSlug = normalizeNotionColor(props.bucket.color);
  const laneCls = cn(
    'flex shrink-0 flex-col gap-2 rounded-lg border border-transparent p-2',
    props.widthClass,
    props.colorColumns ? `nv-color-${colorSlug}-background` : 'bg-[var(--bg-side)]',
  );
  const pillCls = cn(
    'max-w-[85%] rounded-full gap-1.5 px-2',
    props.colorColumns
      ? `bg-[var(--bg)]/80 nv-color-${colorSlug} border border-current/15`
      : `border-0 nv-color-${colorSlug}-background nv-color-${colorSlug}`,
  );
  return (
    <div className={laneCls} data-board-column={props.bucket.label}>
      <div className="flex items-center gap-1.5 px-0.5 py-0.5 text-xs">
        <Badge size="sm" className={pillCls} title={props.bucket.label}>
          {props.isStatusCol && <span className="h-2 w-2 shrink-0 rounded-full bg-current" />}
          <span className="truncate">{props.bucket.label}</span>
        </Badge>
        <span className="text-[11px] font-medium tabular-nums text-[var(--fg-muted)]">{props.bucket.items.length}</span>
      </div>
      {props.bucket.items.length > BOARD_VIRTUAL_THRESHOLD ? (
        <VirtualizedBoardCards
          items={props.bucket.items}
          cardCols={props.cardCols}
          database={props.database}
          rowPersonIds={props.rowPersonIds}
          rowCommentCounts={props.rowCommentCounts}
          users={props.users}
          onOpenPage={props.onOpenPage}
        />
      ) : (
        <div className="flex flex-col gap-2">
          {props.bucket.items.map((row) => (
            <BoardCardItem
              key={row.id}
              row={row}
              cardCols={props.cardCols}
              database={props.database}
              rowPersonIds={props.rowPersonIds}
              rowCommentCounts={props.rowCommentCounts}
              users={props.users}
              onOpenPage={props.onOpenPage}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function HiddenColumnsDrawer(props: BoardLaneSharedProps & { buckets: readonly BoardGroupBucket[] }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  if (props.buckets.length === 0) return null;
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="shrink-0" data-board-hidden-columns>
      <CollapsibleTrigger asChild>
        <Button variant="ghost" size="sm" className="gap-1.5 whitespace-nowrap text-[var(--fg-muted)]">
          {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
          <span>{t('dbHiddenColumns', { count: props.buckets.length })}</span>
          <Badge variant="outline">{props.buckets.reduce((sum, b) => sum + b.items.length, 0)}</Badge>
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent className="mt-2 flex gap-3">
        {props.buckets.map((bucket) => (
          <BoardColumnLane
            key={`hidden:${bucket.key}`}
            bucket={bucket}
            widthClass={props.widthClass}
            colorColumns={props.colorColumns}
            isStatusCol={props.isStatusCol}
            cardCols={props.cardCols}
            database={props.database}
            rowPersonIds={props.rowPersonIds}
            rowCommentCounts={props.rowCommentCounts}
            users={props.users}
            onOpenPage={props.onOpenPage}
          />
        ))}
      </CollapsibleContent>
    </Collapsible>
  );
}

export function DatabaseBoardView(props: {
  database: DatabasePayload['database'];
  rows: DbRow[];
  users?: DatabasePayload['users'];
  rowPersonIds?: DatabasePayload['rowPersonIds'];
  rowCommentCounts?: DatabasePayload['rowCommentCounts'];
  view?: DbViewConfig;
  onOpenPage: (id: string) => void;
}) {
  const { t } = useTranslation();
  const unassignedLabel = t('dbUnassigned');
  const { groupCol, buckets, hiddenBuckets } = useMemo(
    () => buildBoardGroups(props.rows, props.database.schema, props.view, unassignedLabel),
    [props.rows, props.database.schema, props.view, unassignedLabel],
  );
  const cardCols = useMemo(
    () => resolveOrderedColumns(props.database.schema, props.view).filter((c) => !c.isTitle && c.key !== groupCol),
    [props.database.schema, props.view, groupCol],
  );
  const widthClass = COLUMN_WIDTH_BY_SIZE[props.view?.cardSize ?? 'medium'];
  const colorColumns = props.view?.groupBy?.colorColumns !== false;
  const isStatusCol = Boolean(groupCol && props.database.schema[groupCol]?.type === 'status');
  const emptyMessage =
    props.rows.length === 0 && props.database.syncedAt === null ? t('dbNotSyncedYet') : t('dbEmptyRows');
  if (buckets.length === 0 && hiddenBuckets.length === 0) {
    return (
      <div
        className={
          'rounded-lg border border-dashed border-[var(--border-strong)] ' +
          'px-4 py-8 text-center text-xs text-[var(--fg-muted)]'
        }
      >
        {emptyMessage}
      </div>
    );
  }
  return (
    <div className="flex items-start gap-3 overflow-x-auto pb-2">
      {buckets.length === 0 && (
        <div
          className={
            'rounded-lg border border-dashed border-[var(--border)] ' + 'px-4 py-6 text-xs text-[var(--fg-muted)]'
          }
        >
          {emptyMessage}
        </div>
      )}
      {buckets.map((bucket) => (
        <BoardColumnLane
          key={bucket.key || '__unassigned__'}
          bucket={bucket}
          widthClass={widthClass}
          colorColumns={colorColumns}
          isStatusCol={isStatusCol}
          cardCols={cardCols}
          database={props.database}
          rowPersonIds={props.rowPersonIds}
          rowCommentCounts={props.rowCommentCounts}
          users={props.users}
          onOpenPage={props.onOpenPage}
        />
      ))}
      <HiddenColumnsDrawer
        buckets={hiddenBuckets}
        widthClass={widthClass}
        colorColumns={colorColumns}
        isStatusCol={isStatusCol}
        cardCols={cardCols}
        database={props.database}
        rowPersonIds={props.rowPersonIds}
        rowCommentCounts={props.rowCommentCounts}
        users={props.users}
        onOpenPage={props.onOpenPage}
      />
    </div>
  );
}

interface ListSharedProps {
  shownCols: { key: string; isTitle: boolean; wrap: boolean }[];
  database: DatabasePayload['database'];
  rowPersonIds?: DatabasePayload['rowPersonIds'];
  rowCommentCounts?: DatabasePayload['rowCommentCounts'];
  users?: DatabasePayload['users'];
  onOpenPage: (id: string) => void;
}

function ListItemRow({
  row,
  shownCols,
  database,
  rowPersonIds,
  rowCommentCounts,
  users,
  onOpenPage,
}: ListSharedProps & { row: DbRow }) {
  return (
    <div
      data-list-row-page-id={row.pageId || row.id}
      className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
    >
      <div className="flex min-w-0 items-center gap-1.5 text-[var(--accent)]">
        <RowTitleLink row={row} onOpenPage={onOpenPage} />
        <RowCommentBadge counts={rowCommentCounts?.[row.id]} />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {shownCols.map((col) => {
          const raw = row.properties[col.key] ?? '';
          if (!raw) return null;
          return (
            <DbCellValue
              key={col.key}
              raw={raw}
              col={database.schema[col.key]}
              personIds={rowPersonIds?.[row.id]?.[col.key]}
              users={users}
              onOpenPage={onOpenPage}
              wrap={col.wrap}
            />
          );
        })}
      </div>
    </div>
  );
}

function VirtualizedListRows(props: ListSharedProps & { rows: DbRow[] }) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const virtualizer = useVirtualizer({
    count: props.rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 38,
    overscan: 12,
    useFlushSync: false,
  });
  return (
    <div ref={scrollRef} className="max-h-[65vh] overflow-y-auto rounded-md border border-[var(--border)]">
      <div className="relative w-full" style={{ height: `${virtualizer.getTotalSize()}px` }}>
        {virtualizer.getVirtualItems().map((vRow) => {
          const row = props.rows[vRow.index];
          if (!row) return null;
          return (
            <div
              key={row.id}
              data-index={vRow.index}
              ref={virtualizer.measureElement}
              className="absolute left-0 right-0 top-0 border-b border-[var(--border)]"
              style={{ transform: `translateY(${vRow.start}px)` }}
            >
              <ListItemRow
                row={row}
                shownCols={props.shownCols}
                database={props.database}
                rowPersonIds={props.rowPersonIds}
                rowCommentCounts={props.rowCommentCounts}
                users={props.users}
                onOpenPage={props.onOpenPage}
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function DatabaseListView(props: {
  database: DatabasePayload['database'];
  rows: DbRow[];
  users?: DatabasePayload['users'];
  rowPersonIds?: DatabasePayload['rowPersonIds'];
  rowCommentCounts?: DatabasePayload['rowCommentCounts'];
  view?: DbViewConfig;
  groupCol?: string;
  onOpenPage: (id: string) => void;
}) {
  const shownCols = useMemo(() => {
    const cols = resolveOrderedColumns(props.database.schema, props.view).filter((c) => !c.isTitle);
    return cols.length > 0 ? cols : props.groupCol ? [{ key: props.groupCol, isTitle: false, wrap: false }] : [];
  }, [props.database.schema, props.view, props.groupCol]);
  if (props.rows.length > LIST_VIRTUAL_THRESHOLD) {
    return (
      <VirtualizedListRows
        rows={props.rows}
        shownCols={shownCols}
        database={props.database}
        rowPersonIds={props.rowPersonIds}
        rowCommentCounts={props.rowCommentCounts}
        users={props.users}
        onOpenPage={props.onOpenPage}
      />
    );
  }
  return (
    <div className="flex flex-col divide-y divide-[var(--border)] rounded-md border border-[var(--border)]">
      {props.rows.map((row) => (
        <ListItemRow
          key={row.id}
          row={row}
          shownCols={shownCols}
          database={props.database}
          rowPersonIds={props.rowPersonIds}
          rowCommentCounts={props.rowCommentCounts}
          users={props.users}
          onOpenPage={props.onOpenPage}
        />
      ))}
    </div>
  );
}

export function DatabaseGalleryView(props: {
  database: DatabasePayload['database'];
  rows: DbRow[];
  users?: DatabasePayload['users'];
  rowPersonIds?: DatabasePayload['rowPersonIds'];
  rowCommentCounts?: DatabasePayload['rowCommentCounts'];
  view?: DbViewConfig;
  onOpenPage: (id: string) => void;
}) {
  const { t } = useTranslation();
  const [visibleLimit, setVisibleLimit] = useState(GALLERY_PAGE_SIZE);
  const cols = useMemo(
    () => resolveOrderedColumns(props.database.schema, props.view).filter((c) => !c.isTitle),
    [props.database.schema, props.view],
  );
  const visible = props.rows.slice(0, visibleLimit);
  return (
    <div className="flex flex-col gap-3">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
        {visible.map((row) => (
          <Card
            key={row.id}
            data-gallery-card-page-id={row.pageId || row.id}
            className="flex flex-col gap-1.5 p-3 text-xs"
          >
            <div className="flex items-start justify-between gap-1.5">
              <RowTitleLink row={row} onOpenPage={props.onOpenPage} className="min-w-0 flex-1" />
              <RowCommentBadge counts={props.rowCommentCounts?.[row.id]} />
            </div>
            {cols.map((col) => {
              const raw = row.properties[col.key] ?? '';
              if (!raw) return null;
              return (
                <div key={col.key} className="text-[11px] text-[var(--fg-muted)]">
                  <DbCellValue
                    raw={raw}
                    col={props.database.schema[col.key]}
                    personIds={props.rowPersonIds?.[row.id]?.[col.key]}
                    users={props.users}
                    onOpenPage={props.onOpenPage}
                    wrap={col.wrap}
                  />
                </div>
              );
            })}
          </Card>
        ))}
      </div>
      {props.rows.length > visibleLimit && (
        <div className="flex justify-center">
          <Button size="sm" variant="ghost" onClick={() => setVisibleLimit((n) => n + GALLERY_PAGE_SIZE)}>
            {t('dbShowAll')} ({props.rows.length - visibleLimit})
          </Button>
        </div>
      )}
    </div>
  );
}
