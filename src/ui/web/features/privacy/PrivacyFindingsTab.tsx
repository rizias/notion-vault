import { useQuery } from '@tanstack/react-query';
import { ArrowUpRight, ChevronLeft, ChevronRight, Loader2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { apiAction, apiJson } from '@web/api/client.ts';
import { type PrivacyFindingItem, PrivacyFindingsPayloadSchema } from '@web/api/privacySchemas.ts';
import { Badge } from '@web/components/ui/badge.tsx';
import { Button } from '@web/components/ui/button.tsx';
import { Checkbox } from '@web/components/ui/checkbox.tsx';
import { Input } from '@web/components/ui/input.tsx';
import { Label } from '@web/components/ui/label.tsx';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@web/components/ui/select.tsx';
import {
  Table,
  TableBody,
  TableCell,
  TableFrame,
  TableHead,
  TableHeader,
  TableRow,
} from '@web/components/ui/table.tsx';
import {
  boundaryLabel,
  FINDING_STATUS_META,
  PrivacyErrorBanner,
  PrivacyTableStatusRow,
  useDebouncedValue,
} from './PrivacyTableState.tsx';

export interface FindingsFilterState {
  q: string;
  type: string;
  status: 'pending' | 'confirmed' | 'allowed' | 'all';
  groupDuplicates: boolean;
  page: number;
  pageSize: number;
}

function HighlightedLine({ item }: { item: PrivacyFindingItem }) {
  const { t } = useTranslation();
  const before = item.lineContext.slice(0, item.lineMatchStart);
  const active = item.lineContext.slice(item.lineMatchStart, item.lineMatchEnd);
  const after = item.lineContext.slice(item.lineMatchEnd);
  return (
    <span className="block break-all font-mono text-[11px] leading-snug">
      {item.lineNumber !== undefined && (
        <span className="mr-1.5 text-[var(--fg-faint)]">{t('lineNumberLabel', { line: item.lineNumber })}</span>
      )}
      <span className="text-[var(--fg-muted)]">{before}</span>
      <mark className="rounded bg-[var(--secret-bg)] px-0.5 text-[var(--secret-fg)]">{active}</mark>
      <span className="text-[var(--fg-muted)]">{after}</span>
    </span>
  );
}

const parseStatusValue = (v: string): FindingsFilterState['status'] =>
  v === 'confirmed' || v === 'allowed' || v === 'all' ? v : 'pending';

function FindingsToolbar(props: {
  filter: FindingsFilterState;
  selectedCount: number;
  busy: boolean;
  onFilterChange: (next: FindingsFilterState) => void;
  onBulkResolve: (action: 'confirm' | 'allow' | 'reset') => void;
}) {
  const { t } = useTranslation();
  const { filter } = props;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Input
        id="privacy-findings-search"
        className="max-w-xs"
        value={filter.q}
        placeholder={t('privacySearchFindings')}
        onChange={(e) => props.onFilterChange({ ...filter, q: e.target.value, page: 1 })}
      />
      <Select
        value={filter.status}
        onValueChange={(v) => props.onFilterChange({ ...filter, status: parseStatusValue(v), page: 1 })}
      >
        <SelectTrigger id="privacy-findings-status" className="w-44">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="pending">{t('privacyStatusPending')}</SelectItem>
          <SelectItem value="confirmed">{t('privacyStatusConfirmed')}</SelectItem>
          <SelectItem value="allowed">{t('privacyStatusAllowed')}</SelectItem>
          <SelectItem value="all">{t('privacyStatusAll')}</SelectItem>
        </SelectContent>
      </Select>
      <Select value={filter.type} onValueChange={(v) => props.onFilterChange({ ...filter, type: v, page: 1 })}>
        <SelectTrigger id="privacy-findings-type" className="w-44">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="all">{t('privacyTypeAll')}</SelectItem>
          <SelectItem value="kv">{t('privacyTypeKv')}</SelectItem>
          <SelectItem value="uri">{t('privacyTypeUri')}</SelectItem>
          <SelectItem value="namesake">{t('privacyTypeNamesake')}</SelectItem>
          <SelectItem value="other">{t('privacyTypeOther')}</SelectItem>
        </SelectContent>
      </Select>
      <div className="flex items-center gap-1.5 text-xs">
        <Checkbox
          id="privacy-collapse-dupes"
          checked={filter.groupDuplicates}
          onCheckedChange={(checked) => props.onFilterChange({ ...filter, groupDuplicates: checked === true, page: 1 })}
        />
        <Label htmlFor="privacy-collapse-dupes" className="cursor-pointer font-normal">
          {t('privacyCollapseDupes')}
        </Label>
      </div>
      {props.busy && <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--fg-muted)]" />}
      {props.selectedCount > 0 && (
        <div className="ml-auto flex items-center gap-1.5">
          {filter.status !== 'confirmed' && (
            <Button size="sm" variant="primary" onClick={() => props.onBulkResolve('confirm')}>
              {t('privacyBulkHide')} ({props.selectedCount})
            </Button>
          )}
          {filter.status !== 'allowed' && (
            <Button size="sm" onClick={() => props.onBulkResolve('allow')}>
              {t('privacyBulkAllow')} ({props.selectedCount})
            </Button>
          )}
          {filter.status !== 'pending' && (
            <Button size="sm" variant="ghost" onClick={() => props.onBulkResolve('reset')}>
              {t('privacyBulkReset')} ({props.selectedCount})
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

function FindingRowActions(props: {
  item: PrivacyFindingItem;
  onResolveFinding: (action: 'confirm' | 'allow' | 'reset') => void;
  onResolveNamesake: (decision: 'hide' | 'allow') => void;
  onOpenPage: () => void;
}) {
  const { t } = useTranslation();
  const { item } = props;
  if (item.itemKind === 'namesake') {
    return (
      <div className="flex items-center justify-end gap-1 whitespace-nowrap">
        <Button size="sm" onClick={() => props.onResolveNamesake('hide')}>
          {t('privacyHideAsPseudonym', { pseudonym: item.pseudonym ?? 'PERSON' })}
        </Button>
        <Button size="sm" variant="ghost" onClick={() => props.onResolveNamesake('allow')}>
          {t('privacyKeepVisible')}
        </Button>
        <Button size="icon-xs" variant="ghost" data-jump-page={item.pageId} onClick={props.onOpenPage}>
          <ArrowUpRight className="h-3.5 w-3.5" />
        </Button>
      </div>
    );
  }
  return (
    <div className="flex items-center justify-end gap-1 whitespace-nowrap">
      {item.status === 'pending' ? (
        <>
          <Button size="sm" onClick={() => props.onResolveFinding('confirm')}>
            {t('privacyActionHide')}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => props.onResolveFinding('allow')}>
            {t('privacyActionAllow')}
          </Button>
        </>
      ) : (
        <Button size="sm" variant="ghost" onClick={() => props.onResolveFinding('reset')}>
          {t('privacyActionReset')}
        </Button>
      )}
      <Button size="icon-xs" variant="ghost" data-jump-page={item.pageId} onClick={props.onOpenPage}>
        <ArrowUpRight className="h-3.5 w-3.5" />
      </Button>
    </div>
  );
}

function FindingRow(props: {
  item: PrivacyFindingItem;
  checked: boolean;
  onToggle: (checked: boolean) => void;
  onChangeBoundary: (boundary: string) => void;
  onResolveFinding: (action: 'confirm' | 'allow' | 'reset') => void;
  onResolveNamesake: (decision: 'hide' | 'allow') => void;
  onOpenPage: () => void;
}) {
  const { t } = useTranslation();
  const { item } = props;
  const statusMeta = FINDING_STATUS_META[item.status];
  return (
    <TableRow>
      <TableCell>
        {item.itemKind === 'finding' && (
          <Checkbox checked={props.checked} onCheckedChange={(checked) => props.onToggle(checked === true)} />
        )}
      </TableCell>
      <TableCell className="max-w-[180px] text-xs">
        <div className="flex flex-col gap-1">
          <span className="truncate font-medium">{item.pageTitle}</span>
          <div className="flex flex-wrap items-center gap-1">
            <Badge variant="outline">{item.kind}</Badge>
            <Badge variant={statusMeta.variant}>{t(statusMeta.labelKey)}</Badge>
            {item.duplicateCount > 1 && (
              <Badge variant="default">{t('privacyDuplicateBadge', { count: item.duplicateCount })}</Badge>
            )}
          </div>
        </div>
      </TableCell>
      <TableCell className="max-w-[420px]">
        <HighlightedLine item={item} />
      </TableCell>
      <TableCell>
        {item.itemKind === 'finding' && item.boundaryOptions.length > 1 ? (
          <Select value={item.boundary} onValueChange={props.onChangeBoundary}>
            <SelectTrigger data-boundary-select={item.id} className="w-40">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {item.boundaryOptions.map((opt) => (
                <SelectItem key={opt.mode} value={opt.mode}>
                  {boundaryLabel(t, opt.mode)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : (
          <Badge variant="outline">
            {item.itemKind === 'namesake' ? item.pseudonym : boundaryLabel(t, item.boundary)}
          </Badge>
        )}
      </TableCell>
      <TableCell className="text-right">
        <FindingRowActions
          item={item}
          onResolveFinding={props.onResolveFinding}
          onResolveNamesake={props.onResolveNamesake}
          onOpenPage={props.onOpenPage}
        />
      </TableCell>
    </TableRow>
  );
}

function FindingsPager(props: {
  filter: FindingsFilterState;
  total: number;
  loading: boolean;
  error: boolean;
  onFilterChange: (next: FindingsFilterState) => void;
}) {
  const { t } = useTranslation();
  const { filter, total, loading, error } = props;
  const from = total === 0 ? 0 : (filter.page - 1) * filter.pageSize + 1;
  const to = Math.min(total, filter.page * filter.pageSize);
  const maxPage = Math.max(1, Math.ceil(total / filter.pageSize));
  const summary =
    loading && total === 0
      ? t('privacyLoading')
      : error && total === 0
        ? t('privacyLoadError')
        : t('privacyShowingRange', { from, to, total });
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--fg-muted)]">
      <span>{summary}</span>
      <div className="flex items-center gap-2">
        <Select
          value={String(filter.pageSize)}
          onValueChange={(v) => props.onFilterChange({ ...filter, pageSize: Number(v), page: 1 })}
        >
          <SelectTrigger className="w-20">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="25">25</SelectItem>
            <SelectItem value="50">50</SelectItem>
            <SelectItem value="100">100</SelectItem>
          </SelectContent>
        </Select>
        <Button
          size="sm"
          variant="ghost"
          disabled={filter.page <= 1}
          onClick={() => props.onFilterChange({ ...filter, page: Math.max(1, filter.page - 1) })}
        >
          <ChevronLeft className="h-3.5 w-3.5" />
          {t('privacyPagePrev')}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={filter.page >= maxPage}
          onClick={() => props.onFilterChange({ ...filter, page: Math.min(maxPage, filter.page + 1) })}
        >
          {t('privacyPageNext')}
          <ChevronRight className="h-3.5 w-3.5" />
        </Button>
      </div>
    </div>
  );
}

const useFindingsActions = (load: () => Promise<void>, onChanged: () => Promise<unknown>) => {
  const [busy, setBusy] = useState(false);
  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    try {
      await work();
      await load();
      await onChanged();
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  return {
    busy,
    changeBoundary: (fingerprint: string, boundary: string) =>
      run(() =>
        apiAction('/api/privacy/findings/boundary', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ fingerprint, boundary }),
        }),
      ),
    resolveNamesake: (item: PrivacyFindingItem, decision: 'hide' | 'allow') =>
      run(() =>
        apiAction('/api/privacy/namesakes', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pageId: item.pageId, mentionText: item.mentionText, userId: item.userId, decision }),
        }),
      ),
    resolveFinding: (item: PrivacyFindingItem, action: 'confirm' | 'allow' | 'reset') =>
      run(() =>
        apiAction(`/api/findings/${encodeURIComponent(item.id)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action,
            scope: action === 'reset' ? (item.isGlobal ? 'global' : 'page') : 'global',
          }),
        }),
      ),
    bulkResolve: (ids: string[], action: 'confirm' | 'allow' | 'reset') =>
      run(() =>
        apiAction('/api/secret-findings/bulk', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ids, action, scope: 'global' }),
        }),
      ),
  };
};

function FindingsTable(props: {
  items: PrivacyFindingItem[];
  loading: boolean;
  error: string | null;
  selected: ReadonlySet<string>;
  onRetry: () => void;
  onToggle: (id: string, checked: boolean) => void;
  onChangeBoundary: (fingerprint: string, boundary: string) => void;
  onResolveFinding: (item: PrivacyFindingItem, action: 'confirm' | 'allow' | 'reset') => void;
  onResolveNamesake: (item: PrivacyFindingItem, decision: 'hide' | 'allow') => void;
  onOpenPage: (pageId: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <TableFrame>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead className="w-9" />
            <TableHead>{t('privacyColLocation')}</TableHead>
            <TableHead>{t('privacyColContext')}</TableHead>
            <TableHead className="w-44">{t('privacyColBoundary')}</TableHead>
            <TableHead className="w-44 text-right">{t('privacyColActions')}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {props.items.map((item) => (
            <FindingRow
              key={item.id}
              item={item}
              checked={props.selected.has(item.id)}
              onToggle={(checked) => props.onToggle(item.id, checked)}
              onChangeBoundary={(b) => props.onChangeBoundary(item.fingerprint, b)}
              onResolveFinding={(a) => props.onResolveFinding(item, a)}
              onResolveNamesake={(d) => props.onResolveNamesake(item, d)}
              onOpenPage={() => props.onOpenPage(item.pageId)}
            />
          ))}
          {props.items.length === 0 && (
            <PrivacyTableStatusRow
              colSpan={5}
              loading={props.loading}
              error={props.error}
              emptyLabel={t('privacyNoFindings')}
              onRetry={props.onRetry}
            />
          )}
        </TableBody>
      </Table>
    </TableFrame>
  );
}

const useFindingsQuery = (filter: FindingsFilterState) => {
  const debouncedQ = useDebouncedValue(filter.q, 250);
  const query = useQuery({
    queryKey: [
      'privacy',
      'findings',
      debouncedQ,
      filter.type,
      filter.status,
      filter.groupDuplicates,
      filter.page,
      filter.pageSize,
    ],
    queryFn: ({ signal }) => {
      const qs = new URLSearchParams({
        q: debouncedQ,
        type: filter.type,
        status: filter.status,
        groupDuplicates: filter.groupDuplicates ? '1' : '0',
        page: String(filter.page),
        pageSize: String(filter.pageSize),
      });
      return apiJson(`/api/privacy/findings?${qs.toString()}`, PrivacyFindingsPayloadSchema, { signal });
    },
  });
  return { query, debouncedQ };
};

export function PrivacyFindingsTab({
  filter,
  onFilterChange,
  onOpenPage,
  onChanged,
}: {
  filter: FindingsFilterState;
  onFilterChange: (next: FindingsFilterState) => void;
  onOpenPage: (pageId: string) => void;
  onChanged: () => Promise<unknown>;
}) {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const { query, debouncedQ } = useFindingsQuery(filter);
  useEffect(() => {
    setSelected(new Set());
  }, [debouncedQ, filter.type, filter.status, filter.groupDuplicates, filter.page, filter.pageSize]);
  const items = query.data?.items ?? [];
  const total = query.data?.total ?? 0;
  const errorMsg = query.isError ? (query.error instanceof Error ? query.error.message : String(query.error)) : null;
  const reload = async () => {
    await query.refetch();
  };
  const actions = useFindingsActions(reload, onChanged);
  const toggleRow = (id: string, checked: boolean) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });

  return (
    <div id="privacy-findings-tab" className="flex flex-col gap-3">
      <FindingsToolbar
        filter={filter}
        selectedCount={selected.size}
        busy={(query.isFetching && items.length > 0) || actions.busy}
        onFilterChange={onFilterChange}
        onBulkResolve={(action) => {
          const ids = items.filter((i) => i.itemKind === 'finding' && selected.has(i.id)).map((i) => i.id);
          if (ids.length === 0) return;
          setSelected(new Set());
          void actions.bulkResolve(ids, action);
        }}
      />
      {errorMsg !== null && items.length > 0 && <PrivacyErrorBanner error={errorMsg} onRetry={() => void reload()} />}
      <FindingsTable
        items={items}
        loading={query.isPending}
        error={errorMsg}
        selected={selected}
        onRetry={() => void reload()}
        onToggle={toggleRow}
        onChangeBoundary={(fp, b) => void actions.changeBoundary(fp, b)}
        onResolveFinding={(item, a) => void actions.resolveFinding(item, a)}
        onResolveNamesake={(item, d) => void actions.resolveNamesake(item, d)}
        onOpenPage={onOpenPage}
      />
      <FindingsPager
        filter={filter}
        total={total}
        loading={query.isPending}
        error={query.isError}
        onFilterChange={onFilterChange}
      />
    </div>
  );
}
