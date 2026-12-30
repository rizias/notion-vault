import { useQuery } from '@tanstack/react-query';
import { Download, Loader2, Lock } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { apiJson } from '@web/api/client.ts';
import { SearchPayloadSchema, SyncSummarySchema, type UnsyncedUrlTarget } from '@web/api/endpointSchemas.ts';
import type { PageSummary } from '@web/api/schemas.ts';
import { QueryErrorBox } from '@web/components/QueryState.tsx';
import { Badge } from '@web/components/ui/badge.tsx';
import { Checkbox } from '@web/components/ui/checkbox.tsx';
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@web/components/ui/command.tsx';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@web/components/ui/dialog.tsx';
import { Label } from '@web/components/ui/label.tsx';
import { PageIcon } from '../shared/PageIcon.tsx';
import type { ResolvedPageTarget } from '../state/urlDeepLink.ts';

interface SearchCommandDialogProps {
  open: boolean;
  activeProfile?: string;
  onOpenChange: (open: boolean) => void;
  onSelectResult: (item: ResolvedPageTarget) => void;
  onRefreshState?: () => Promise<unknown>;
}

const looksLikeInstantUrlOrId = (raw: string): boolean =>
  /^(?:https?:\/\/|notion:\/\/|notion-page:|\/|[a-f0-9-]{32,36}(?:[?#]|$))/i.test(raw) ||
  /[/-][a-f0-9]{32}(?:[?#]|$)/i.test(raw);

const useDebounced = <T,>(value: T, delayMs: number): T => {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    if (delayMs <= 0) {
      setDebounced(value);
      return;
    }
    const timer = window.setTimeout(() => setDebounced(value), delayMs);
    return () => window.clearTimeout(timer);
  }, [value, delayMs]);
  return debounced;
};

function SearchHitRow(props: { item: PageSummary; activeProfile?: string; onPick: (item: PageSummary) => void }) {
  const { t } = useTranslation();
  const { item } = props;
  const crossProfile =
    Boolean(item.profile && props.activeProfile) && item.profile?.toLowerCase() !== props.activeProfile?.toLowerCase();
  return (
    <CommandItem
      key={`${item.profile ?? ''}:${item.id}`}
      value={`${item.profile ?? ''}:${item.id}`}
      onSelect={() => props.onPick(item)}
    >
      <PageIcon icon={item.icon} iconUrl={item.iconUrl} />
      <span className="min-w-0 flex-1 truncate">{item.title}</span>
      {item.matchedByUrl && <Badge variant="outline">{t('searchUrlMatchBadge')}</Badge>}
      {crossProfile && item.profile && <Badge variant="default">{item.profile}</Badge>}
      {item.isSecretLocked && <Lock className="h-3 w-3 shrink-0 text-[var(--secret-fg)]" />}
    </CommandItem>
  );
}

function UnsyncedUrlActionRow(props: {
  target: UnsyncedUrlTarget;
  fetching: boolean;
  onFetchAndOpen: (target: UnsyncedUrlTarget) => void;
}) {
  const { t } = useTranslation();
  const { target, fetching } = props;
  if (!target.canFetch) {
    return <div className="p-4 text-center text-xs text-[var(--fg-muted)]">{t('notionUrlNotFoundOffline')}</div>;
  }
  return (
    <CommandGroup>
      <CommandItem
        id="search-fetch-unsynced-url"
        value={`fetch-unsynced:${target.id}`}
        disabled={fetching}
        onSelect={() => props.onFetchAndOpen(target)}
      >
        {fetching ? (
          <Loader2 className="h-4 w-4 shrink-0 animate-spin text-[var(--accent)]" />
        ) : (
          <Download className="h-4 w-4 shrink-0 text-[var(--accent)]" />
        )}
        <span className="min-w-0 flex-1 truncate font-medium">
          {fetching ? t('searchFetchingNotionPage') : t('searchFetchAndOpenUrl', { title: target.titleHint })}
        </span>
        <Badge variant="outline">{t('searchUnsyncedUrlBadge')}</Badge>
      </CommandItem>
    </CommandGroup>
  );
}

function SearchResultsBody(props: {
  waiting: boolean;
  isError: boolean;
  hasQuery: boolean;
  results: PageSummary[];
  unsyncedUrlTarget: UnsyncedUrlTarget | null;
  fetchingUrl: boolean;
  activeProfile?: string;
  onRetry: () => void;
  onSelect: (picked: PageSummary) => void;
  onFetchAndOpen: (target: UnsyncedUrlTarget) => void;
}) {
  const { t } = useTranslation();
  const showEmpty =
    !props.waiting && !props.isError && props.hasQuery && props.results.length === 0 && !props.unsyncedUrlTarget;
  return (
    <CommandList>
      {props.waiting && <div className="p-4 text-center text-xs text-[var(--fg-muted)]">{t('privacyLoading')}</div>}
      {!props.waiting && props.isError && <QueryErrorBox className="p-4" onRetry={props.onRetry} />}
      {!props.waiting && !props.isError && props.unsyncedUrlTarget && (
        <UnsyncedUrlActionRow
          target={props.unsyncedUrlTarget}
          fetching={props.fetchingUrl}
          onFetchAndOpen={props.onFetchAndOpen}
        />
      )}
      {showEmpty && <CommandEmpty>{t('searchNoResults')}</CommandEmpty>}
      {props.results.length > 0 && (
        <CommandGroup>
          {props.results.map((p) => (
            <SearchHitRow
              key={`${p.profile ?? ''}:${p.id}`}
              item={p}
              activeProfile={props.activeProfile}
              onPick={props.onSelect}
            />
          ))}
        </CommandGroup>
      )}
    </CommandList>
  );
}

const useFetchUnsyncedTarget = (
  onOpenChange: (open: boolean) => void,
  onSelectResult: (item: ResolvedPageTarget) => void,
  onRefreshState?: () => Promise<unknown>,
) => {
  const { t } = useTranslation();
  const [fetchingUrl, setFetchingUrl] = useState(false);
  const fetchAndOpenTarget = async (target: UnsyncedUrlTarget) => {
    if (fetchingUrl) return;
    setFetchingUrl(true);
    try {
      const summary = await apiJson(`/api/pages/${encodeURIComponent(target.id)}/sync`, SyncSummarySchema, {
        method: 'POST',
      });
      if (summary.errors > 0) {
        toast.error(summary.details[0] || t('searchFetchNotionFailed'));
        return;
      }
      await onRefreshState?.();
      onOpenChange(false);
      onSelectResult(target);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('searchFetchNotionFailed'));
    } finally {
      setFetchingUrl(false);
    }
  };
  return { fetchingUrl, fetchAndOpenTarget };
};

export function SearchCommandDialog({
  open,
  activeProfile,
  onOpenChange,
  onSelectResult,
  onRefreshState,
}: SearchCommandDialogProps) {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const { fetchingUrl, fetchAndOpenTarget } = useFetchUnsyncedTarget(onOpenChange, onSelectResult, onRefreshState);
  const trimmed = query.trim();
  const debouncedQuery = useDebounced(trimmed, looksLikeInstantUrlOrId(trimmed) ? 0 : 200);
  const searchQuery = useQuery({
    queryKey: ['search', debouncedQuery, caseSensitive],
    queryFn: ({ signal }) => {
      const caseFlag = caseSensitive ? '1' : '0';
      return apiJson(
        `/api/search?q=${encodeURIComponent(debouncedQuery)}&caseSensitive=${caseFlag}`,
        SearchPayloadSchema,
        { signal },
      );
    },
    enabled: open && debouncedQuery !== '',
  });
  const results = searchQuery.data?.results ?? [];
  const unsyncedUrlTarget = searchQuery.data?.unsyncedUrlTarget ?? null;
  const waiting = open && trimmed !== '' && (debouncedQuery !== trimmed || searchQuery.isFetching);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent id="search-modal" className="p-0 overflow-hidden gap-0">
        <DialogTitle className="sr-only">{t('searchPlaceholder')}</DialogTitle>
        <DialogDescription className="sr-only">{t('searchPlaceholder')}</DialogDescription>
        <Command shouldFilter={false}>
          <div className="flex items-center gap-3 border-b border-[var(--border)] px-3 pr-10">
            <CommandInput
              value={query}
              onValueChange={setQuery}
              placeholder={t('searchPlaceholder')}
              className="flex-1"
            />
            <div className="flex shrink-0 items-center gap-1.5">
              <Checkbox
                id="search-case-toggle"
                checked={caseSensitive}
                onCheckedChange={(checked) => setCaseSensitive(checked === true)}
              />
              <Label htmlFor="search-case-toggle" className="cursor-pointer whitespace-nowrap text-[var(--fg-muted)]">
                {t('searchMatchCase')}
              </Label>
            </div>
          </div>
          <SearchResultsBody
            waiting={waiting}
            isError={searchQuery.isError}
            hasQuery={debouncedQuery !== ''}
            results={results}
            unsyncedUrlTarget={unsyncedUrlTarget}
            fetchingUrl={fetchingUrl}
            activeProfile={activeProfile}
            onRetry={() => void searchQuery.refetch()}
            onSelect={(picked) => {
              onOpenChange(false);
              onSelectResult(picked);
            }}
            onFetchAndOpen={(target) => void fetchAndOpenTarget(target)}
          />
        </Command>
      </DialogContent>
    </Dialog>
  );
}
