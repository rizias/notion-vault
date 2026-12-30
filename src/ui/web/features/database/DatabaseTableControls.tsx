import { ChevronLeft, ChevronRight, RotateCcw, Search, WrapText } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@web/components/ui/button.tsx';
import { Input } from '@web/components/ui/input.tsx';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@web/components/ui/select.tsx';

const STANDARD_PAGE_SIZES = new Set([25, 50, 100]);

export function TableToolbar(props: {
  globalFilter: string;
  onFilterChange: (next: string) => void;
  totalRows: number;
  pageSize: number;
  onPageSizeChange: (next: number) => void;
  wrapActive: boolean;
  onToggleWrap: () => void;
  onResetWidths: () => void;
}) {
  const { t } = useTranslation();
  const [filterOpen, setFilterOpen] = useState(false);
  const selectValue = STANDARD_PAGE_SIZES.has(props.pageSize) ? String(props.pageSize) : 'all';
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      {props.totalRows <= 5 && props.globalFilter === '' && !filterOpen ? (
        <Button
          size="sm"
          variant="ghost"
          data-table-filter-toggle="1"
          aria-label={t('dbFilterPlaceholder')}
          title={t('dbFilterPlaceholder')}
          onClick={() => setFilterOpen(true)}
        >
          <Search className="h-3.5 w-3.5" />
        </Button>
      ) : (
        <Input
          autoFocus={filterOpen && props.totalRows <= 5}
          value={props.globalFilter}
          onChange={(e) => props.onFilterChange(e.target.value)}
          placeholder={t('dbFilterPlaceholder')}
          className="max-w-xs"
        />
      )}
      <div className="flex flex-wrap items-center gap-1.5">
        <Button
          size="sm"
          variant={props.wrapActive ? 'default' : 'ghost'}
          data-table-wrap-toggle="1"
          aria-pressed={props.wrapActive}
          onClick={props.onToggleWrap}
        >
          <WrapText className="h-3.5 w-3.5" />
          {props.wrapActive ? t('dbWrapCellsOn') : t('dbWrapCellsOff')}
        </Button>
        <Button size="sm" variant="ghost" data-table-reset-widths="1" onClick={props.onResetWidths}>
          <RotateCcw className="h-3.5 w-3.5" />
          {t('dbResetColumnWidths')}
        </Button>
        {props.totalRows > 25 && (
          <Select
            value={selectValue}
            onValueChange={(v) => props.onPageSizeChange(v === 'all' ? props.totalRows : Number(v))}
          >
            <SelectTrigger className="w-[140px]" aria-label={t('dbPageSizeLabel')}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="25">25</SelectItem>
              <SelectItem value="50">50</SelectItem>
              <SelectItem value="100">100</SelectItem>
              <SelectItem value="all">
                {t('dbShowAllRows')} ({props.totalRows})
              </SelectItem>
            </SelectContent>
          </Select>
        )}
      </div>
    </div>
  );
}

export function TablePager(props: {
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
