import { useQuery } from '@tanstack/react-query';
import type { TFunction } from 'i18next';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { apiJson } from '@web/api/client.ts';
import {
  type DiffLine,
  type HistoryPayload,
  HistoryPayloadSchema,
  type HistoryTab,
  HistoryTabSchema,
  type LocalDiffMode,
  LocalDiffModeSchema,
  type LocalEntry,
  type RemoteEntry,
} from '@web/api/endpointSchemas.ts';
import { QueryErrorBox } from '@web/components/QueryState.tsx';
import { Button } from '@web/components/ui/button.tsx';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@web/components/ui/dialog.tsx';
import { MergeDiffPane } from '@web/components/ui/merge-view.tsx';
import { ScrollArea } from '@web/components/ui/scroll-area.tsx';
import { Tabs, TabsList, TabsTrigger } from '@web/components/ui/tabs.tsx';
import { formatLocalDateTime } from '@web/lib/formatDate.ts';
import { cn } from '@web/lib/utils.ts';

type TaggedHistoryEntry = { kind: 'remote'; entry: RemoteEntry } | { kind: 'local'; entry: LocalEntry };

const linesToPair = (lines: DiffLine[]): { original: string; modified: string } => {
  const orig: string[] = [];
  const mod: string[] = [];
  for (const line of lines) {
    if (line.kind !== 'add') orig.push(line.text);
    if (line.kind !== 'remove') mod.push(line.text);
  }
  return { original: orig.join('\n'), modified: mod.join('\n') };
};

const formatEntryMeta = (item: TaggedHistoryEntry, t: TFunction): string => {
  if (item.kind === 'remote') {
    const who = item.entry.authors.length ? item.entry.authors.join(', ') : t('unknownAuthor');
    const kindLabel = t(`historyType_${item.entry.type}`, { defaultValue: item.entry.type });
    return `${who} · ${kindLabel}`;
  }
  const src = item.entry.source === 'local-edit' ? t('historySourceLocal') : t('historySourceSync');
  return `${src} (v${item.entry.remoteVersion})`;
};

function HistoryEntryList(props: {
  loading: boolean;
  error: boolean;
  onRetry: () => void;
  entries: TaggedHistoryEntry[];
  selectedIdx: number;
  onSelect: (idx: number) => void;
}) {
  const { t, i18n } = useTranslation();
  return (
    <ScrollArea className="h-[52vh] rounded-md border border-[var(--border)] p-1.5">
      {props.loading && <div className="p-3 text-xs text-[var(--fg-muted)]">{t('historyLoading')}</div>}
      {!props.loading && props.error && <QueryErrorBox className="p-3" onRetry={props.onRetry} />}
      {!props.loading && !props.error && props.entries.length === 0 && (
        <div className="p-3 text-xs text-[var(--fg-muted)]">{t('historyEmpty')}</div>
      )}
      <div className="flex flex-col gap-1">
        {props.entries.map((item, idx) => {
          const iso = item.kind === 'remote' ? item.entry.timestamp : item.entry.createdAt;
          const stamp = formatLocalDateTime(iso, i18n.language);
          return (
            <Button
              key={`${stamp}-${idx}`}
              variant="ghost"
              size="auto"
              className={cn(
                'w-full flex-col items-start gap-0.5 text-left font-normal',
                idx === props.selectedIdx
                  ? 'bg-[var(--bg-active)] font-medium text-[var(--fg)]'
                  : 'text-[var(--fg-muted)]',
              )}
              onClick={() => props.onSelect(idx)}
            >
              <span>{stamp}</span>
              <span className="text-[11px] opacity-80">{formatEntryMeta(item, t)}</span>
            </Button>
          );
        })}
      </div>
    </ScrollArea>
  );
}

interface HistoryDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  pageId: string | null;
  dark: boolean;
}

const useHistoryData = (open: boolean, pageId: string | null) => {
  const [selectedIdx, setSelectedIdx] = useState(0);
  useEffect(() => {
    setSelectedIdx(0);
  }, [pageId]);
  const query = useQuery({
    queryKey: ['page', 'history', pageId],
    queryFn: ({ signal }) =>
      apiJson(`/api/pages/${encodeURIComponent(pageId ?? '')}/history`, HistoryPayloadSchema, { signal }),
    enabled: open && Boolean(pageId),
  });
  return {
    data: query.data ?? null,
    loading: query.isPending && open && Boolean(pageId),
    error: query.isError,
    retry: () => void query.refetch(),
    selectedIdx,
    setSelectedIdx,
  };
};

const selectActiveHistoryDiff = (
  data: HistoryPayload | null,
  tab: HistoryTab,
  localMode: LocalDiffMode,
  selectedIdx: number,
) => {
  const entries: TaggedHistoryEntry[] = !data
    ? []
    : tab === 'remote'
      ? data.remote.map((entry) => ({ kind: 'remote', entry }))
      : data.local.map((entry) => ({ kind: 'local', entry }));
  const activeItem = entries[selectedIdx] ?? entries[0];
  const diffLines: DiffLine[] = !activeItem
    ? []
    : activeItem.kind === 'remote'
      ? activeItem.entry.diffLines
      : localMode === 'current'
        ? activeItem.entry.diffVsCurrent
        : activeItem.entry.diffVsPrev;
  return { entries, diffLines, pair: linesToPair(diffLines) };
};

function HistoryDiffPane(props: {
  loading: boolean;
  error: boolean;
  diffLines: DiffLine[];
  pair: { original: string; modified: string };
  dark: boolean;
}) {
  const { t } = useTranslation();
  if (props.loading || props.error || props.diffLines.length === 0) {
    return (
      <div
        className={
          'flex h-[52vh] items-center justify-center rounded-md border ' +
          'border-[var(--border)] text-xs text-[var(--fg-muted)]'
        }
      >
        {props.loading ? t('historyLoading') : props.error ? t('privacyLoadError') : t('historyNoLineChanges')}
      </div>
    );
  }
  return <MergeDiffPane original={props.pair.original} modified={props.pair.modified} dark={props.dark} />;
}

export function HistoryDialog({ open, onOpenChange, pageId, dark }: HistoryDialogProps) {
  const { t } = useTranslation();
  const [tab, setTab] = useState<HistoryTab>('remote');
  const [localMode, setLocalMode] = useState<LocalDiffMode>('prev');
  const { data, loading, error, retry, selectedIdx, setSelectedIdx } = useHistoryData(open, pageId);
  const { entries, diffLines, pair } = selectActiveHistoryDiff(data, tab, localMode, selectedIdx);
  const showRemoteWarn = tab === 'remote' && Boolean(data && (!data.remoteSupported || data.remoteError));

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent id="history-modal" className="w-[min(960px,95vw)]">
        <div className="flex flex-wrap items-center justify-between gap-2 pr-6">
          <DialogTitle>{t('historyTitle')}</DialogTitle>
          <DialogDescription className="sr-only">{t('historyTooltip')}</DialogDescription>
          <Tabs
            value={tab}
            onValueChange={(v) => {
              const parsed = HistoryTabSchema.safeParse(v);
              if (parsed.success) {
                setTab(parsed.data);
                setSelectedIdx(0);
              }
            }}
          >
            <TabsList>
              <TabsTrigger value="remote" data-history-tab="remote">
                {t('historyTabNotion')}
              </TabsTrigger>
              <TabsTrigger value="local" data-history-tab="local">
                {t('historyTabLocal')}
              </TabsTrigger>
            </TabsList>
          </Tabs>
        </div>
        {showRemoteWarn && (
          <div className="rounded-md bg-[var(--warn-bg)] px-3 py-2 text-xs text-[var(--warn-fg)]">
            {data?.remoteError || t('historyRemoteUnsupported')}
          </div>
        )}
        {tab === 'local' && (
          <Tabs
            value={localMode}
            onValueChange={(v) => {
              const parsed = LocalDiffModeSchema.safeParse(v);
              if (parsed.success) setLocalMode(parsed.data);
            }}
          >
            <TabsList>
              <TabsTrigger value="prev">{t('historyVsPrev')}</TabsTrigger>
              <TabsTrigger value="current">{t('historyVsCurrent')}</TabsTrigger>
            </TabsList>
          </Tabs>
        )}
        <div className="grid gap-3 md:grid-cols-[260px_1fr]">
          <HistoryEntryList
            loading={loading}
            error={error}
            onRetry={retry}
            entries={entries}
            selectedIdx={selectedIdx}
            onSelect={setSelectedIdx}
          />
          <div id="history-diff" className="min-w-0">
            <HistoryDiffPane loading={loading} error={error} diffLines={diffLines} pair={pair} dark={dark} />
          </div>
        </div>
        <div className="flex justify-end">
          <Button id="history-close" variant="ghost" onClick={() => onOpenChange(false)}>
            {t('close')}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
