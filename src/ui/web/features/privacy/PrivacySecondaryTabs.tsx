import { useQuery } from '@tanstack/react-query';
import { ArrowUpRight, ChevronLeft, ChevronRight, RotateCcw } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { apiAction, apiJson } from '@web/api/client.ts';
import {
  PrivacyHistoryPayloadSchema,
  PrivacyPagesAndBlocksPayloadSchema,
  PrivacyTablesAndFilesPayloadSchema,
} from '@web/api/privacySchemas.ts';
import { Badge } from '@web/components/ui/badge.tsx';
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
import { formatLocalDateTime } from '@web/lib/formatDate.ts';
import { PrivacyTableStatusRow } from './PrivacyTableState.tsx';

const SECONDARY_PAGE_SIZE = 25;

function SimplePager({ page, total, onPage }: { page: number; total: number; onPage: (next: number) => void }) {
  const { t } = useTranslation();
  if (total <= SECONDARY_PAGE_SIZE) return null;
  const maxPage = Math.max(1, Math.ceil(total / SECONDARY_PAGE_SIZE));
  const from = (page - 1) * SECONDARY_PAGE_SIZE + 1;
  const to = Math.min(total, page * SECONDARY_PAGE_SIZE);
  return (
    <div className="flex items-center justify-between gap-2 text-xs text-[var(--fg-muted)]">
      <span className="tabular-nums">{t('privacyShowingRange', { from, to, total })}</span>
      <div className="flex items-center gap-1">
        <Button size="sm" variant="ghost" disabled={page <= 1} onClick={() => onPage(Math.max(1, page - 1))}>
          <ChevronLeft className="h-3.5 w-3.5" />
          {t('privacyPagePrev')}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={page >= maxPage}
          onClick={() => onPage(Math.min(maxPage, page + 1))}
        >
          {t('privacyPageNext')}
          <ChevronRight className="h-3.5 w-3.5" />
        </Button>
      </div>
    </div>
  );
}

function SectionTable<T>(props: {
  id?: string;
  title: string;
  empty: string;
  items: readonly T[];
  colSpan: number;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  renderRow: (item: T) => React.ReactNode;
}) {
  const [page, setPage] = useState(1);
  const maxPage = Math.max(1, Math.ceil(props.items.length / SECONDARY_PAGE_SIZE));
  const safePage = Math.min(page, maxPage);
  const start = (safePage - 1) * SECONDARY_PAGE_SIZE;
  const slice = props.items.slice(start, start + SECONDARY_PAGE_SIZE);
  return (
    <div id={props.id} className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <h3 className="m-0 text-sm font-semibold">{props.title}</h3>
        {props.items.length > 0 && (
          <Badge variant="outline" size="micro" className="tabular-nums">
            {props.items.length}
          </Badge>
        )}
      </div>
      <TableFrame>
        <Table>
          <TableBody>
            {slice.map(props.renderRow)}
            {props.items.length === 0 && (
              <PrivacyTableStatusRow
                colSpan={props.colSpan}
                loading={props.loading}
                error={props.error}
                emptyLabel={props.empty}
                onRetry={props.onRetry}
              />
            )}
          </TableBody>
        </Table>
      </TableFrame>
      <SimplePager page={safePage} total={props.items.length} onPage={setPage} />
    </div>
  );
}

type PagesAndBlocksState = {
  lockedPages: { id: string; title: string; lock: string }[];
  hiddenBlocks: { pageId: string; pageTitle: string; blockId: string; createdAt: string }[];
  phrases: { id: string; pageId: string | null; pageTitle: string | null; phrase: string }[];
  overrides: { pageId: string; pageTitle: string; userId: string; userName: string; mode: 'show' | 'hide' }[];
};

const EMPTY_PAGES_AND_BLOCKS: PagesAndBlocksState = { lockedPages: [], hiddenBlocks: [], phrases: [], overrides: [] };
const EMPTY_TABLES_AND_FILES = { secretDatabases: [], privateAssets: [] };
const EMPTY_HISTORY: { entries: HistoryEntryItem[] } = { entries: [] };

const JumpCell = ({ pageId, onOpenPage }: { pageId: string | null; onOpenPage: (id: string) => void }) => (
  <TableCell className="w-16 text-right">
    {pageId && (
      <Button size="icon-xs" variant="ghost" onClick={() => onOpenPage(pageId)}>
        <ArrowUpRight className="h-3.5 w-3.5" />
      </Button>
    )}
  </TableCell>
);

function HiddenBlocksSection({
  items,
  statusProps,
  onOpenPage,
}: {
  items: PagesAndBlocksState['hiddenBlocks'];
  statusProps: { loading: boolean; error: string | null; onRetry: () => void };
  onOpenPage: (id: string) => void;
}) {
  const { t, i18n } = useTranslation();
  return (
    <SectionTable
      id="privacy-hidden-blocks"
      title={t('privacyHiddenBlocks')}
      empty={t('privacyNoFindings')}
      items={items}
      colSpan={4}
      {...statusProps}
      renderRow={(blk) => (
        <TableRow key={`${blk.pageId}:${blk.blockId}`}>
          <TableCell className="text-xs font-medium">{blk.pageTitle}</TableCell>
          <TableCell>
            <Badge variant="outline" size="micro" className="tabular-nums">
              {blk.blockId}
            </Badge>
          </TableCell>
          <TableCell className="whitespace-nowrap text-xs text-[var(--fg-muted)]">
            {formatLocalDateTime(blk.createdAt, i18n.language)}
          </TableCell>
          <JumpCell pageId={blk.pageId} onOpenPage={onOpenPage} />
        </TableRow>
      )}
    />
  );
}

export function PrivacyPagesTab({ onOpenPage }: { onOpenPage: (id: string) => void }) {
  const { t } = useTranslation();
  const query = useQuery({
    queryKey: ['privacy', 'pages-and-blocks'],
    queryFn: ({ signal }) => apiJson('/api/privacy/pages-and-blocks', PrivacyPagesAndBlocksPayloadSchema, { signal }),
  });
  const data = query.data ?? EMPTY_PAGES_AND_BLOCKS;
  const err = query.isError ? (query.error instanceof Error ? query.error.message : String(query.error)) : null;
  const statusProps = { loading: query.isPending, error: err, onRetry: () => void query.refetch() };
  return (
    <div className="flex flex-col gap-5">
      <SectionTable
        id="privacy-locked-pages"
        title={t('privacyLockedPages')}
        empty={t('privacyNoFindings')}
        items={data.lockedPages}
        colSpan={3}
        {...statusProps}
        renderRow={(p) => (
          <TableRow key={p.id}>
            <TableCell className="text-xs font-medium">{p.title}</TableCell>
            <TableCell>
              <Badge variant="outline">{p.lock}</Badge>
            </TableCell>
            <JumpCell pageId={p.id} onOpenPage={onOpenPage} />
          </TableRow>
        )}
      />
      <HiddenBlocksSection items={data.hiddenBlocks} statusProps={statusProps} onOpenPage={onOpenPage} />
      <SectionTable
        id="privacy-local-overrides"
        title={t('privacyLocalOverridesLabel')}
        empty={t('privacyNoFindings')}
        items={data.overrides}
        colSpan={4}
        {...statusProps}
        renderRow={(ov) => (
          <TableRow key={`${ov.pageId}:${ov.userId}`}>
            <TableCell className="text-xs font-medium">{ov.userName}</TableCell>
            <TableCell className="text-xs text-[var(--fg-muted)]">{ov.pageTitle}</TableCell>
            <TableCell>
              <Badge variant={ov.mode === 'show' ? 'default' : 'destructive'}>
                {ov.mode === 'show' ? t('privacyOverrideLocalOpen') : t('privacyOverrideLocalHidden')}
              </Badge>
            </TableCell>
            <JumpCell pageId={ov.pageId} onOpenPage={onOpenPage} />
          </TableRow>
        )}
      />
      <SectionTable
        id="privacy-secret-phrases"
        title={t('privacySecretPhrases')}
        empty={t('privacyNoFindings')}
        items={data.phrases}
        colSpan={3}
        {...statusProps}
        renderRow={(ph) => (
          <TableRow key={ph.id}>
            <TableCell className="font-mono text-xs">{ph.phrase}</TableCell>
            <TableCell className="text-xs text-[var(--fg-muted)]">{ph.pageTitle ?? 'Global'}</TableCell>
            <JumpCell pageId={ph.pageId} onOpenPage={onOpenPage} />
          </TableRow>
        )}
      />
    </div>
  );
}

export function PrivacyTablesFilesTab({ onOpenPage }: { onOpenPage: (id: string) => void }) {
  const { t } = useTranslation();
  const query = useQuery({
    queryKey: ['privacy', 'tables-and-files'],
    queryFn: ({ signal }) => apiJson('/api/privacy/tables-and-files', PrivacyTablesAndFilesPayloadSchema, { signal }),
  });
  const data = query.data ?? EMPTY_TABLES_AND_FILES;
  const err = query.isError ? (query.error instanceof Error ? query.error.message : String(query.error)) : null;
  const statusProps = { loading: query.isPending, error: err, onRetry: () => void query.refetch() };
  return (
    <div className="flex flex-col gap-5">
      <SectionTable
        title={t('privacySecretDatabases')}
        empty={t('privacyNoFindings')}
        items={data.secretDatabases}
        colSpan={3}
        {...statusProps}
        renderRow={(db) => (
          <TableRow key={db.id}>
            <TableCell className="text-xs font-medium">{db.title}</TableCell>
            <TableCell className="text-xs">
              <div className="flex flex-wrap gap-1">
                {db.secretColumns.map((c) => (
                  <Badge key={c.key} variant="outline">
                    {c.name}
                  </Badge>
                ))}
              </div>
            </TableCell>
            <TableCell className="w-16 text-right">
              {db.pageId && (
                <Button size="icon-xs" variant="ghost" onClick={() => db.pageId && onOpenPage(db.pageId)}>
                  <ArrowUpRight className="h-3.5 w-3.5" />
                </Button>
              )}
            </TableCell>
          </TableRow>
        )}
      />
      <SectionTable
        title={t('privacyPrivateAssets')}
        empty={t('privacyNoFindings')}
        items={data.privateAssets}
        colSpan={4}
        {...statusProps}
        renderRow={(a) => (
          <TableRow key={a.id}>
            <TableCell className="text-xs font-medium">{a.originalName}</TableCell>
            <TableCell className="text-xs text-[var(--fg-muted)]">{a.pageTitle}</TableCell>
            <TableCell>{a.autoSecretReason && <Badge variant="outline">{a.autoSecretReason}</Badge>}</TableCell>
            <TableCell className="w-16 text-right">
              <Button size="icon-xs" variant="ghost" onClick={() => onOpenPage(a.pageId)}>
                <ArrowUpRight className="h-3.5 w-3.5" />
              </Button>
            </TableCell>
          </TableRow>
        )}
      />
    </div>
  );
}

interface HistoryEntryItem {
  id: string;
  action: string;
  targetLabel: string;
  detail: string;
  revertJson: string | null;
  pageId?: string | null;
  createdAt: string;
}

function HistoryEntryRow({
  entry: e,
  onOpenPage,
  onRevert,
}: {
  entry: HistoryEntryItem;
  onOpenPage: (id: string) => void;
  onRevert: (id: string) => void;
}) {
  const { t, i18n } = useTranslation();
  return (
    <TableRow>
      <TableCell className="whitespace-nowrap text-xs text-[var(--fg-muted)]">
        {formatLocalDateTime(e.createdAt, i18n.language)}
      </TableCell>
      <TableCell className="text-xs font-medium">
        {t(`privacyAction_${e.action}`, { defaultValue: e.action })}
      </TableCell>
      <TableCell className="text-xs">{e.targetLabel}</TableCell>
      <TableCell className="max-w-[320px] break-all font-mono text-[11px] text-[var(--fg-muted)]">{e.detail}</TableCell>
      <TableCell className="text-right">
        <div className="flex items-center justify-end gap-1 whitespace-nowrap">
          {e.pageId && (
            <Button
              size="icon-xs"
              variant="ghost"
              data-history-jump={e.pageId}
              onClick={() => onOpenPage(e.pageId ?? '')}
            >
              <ArrowUpRight className="h-3.5 w-3.5" />
            </Button>
          )}
          {e.revertJson && (
            <Button size="sm" variant="ghost" onClick={() => onRevert(e.id)}>
              <RotateCcw className="h-3.5 w-3.5" />
              {t('privacyRevert')}
            </Button>
          )}
        </div>
      </TableCell>
    </TableRow>
  );
}

export function PrivacyHistoryTab({
  onOpenPage,
  onChanged,
}: {
  onOpenPage: (id: string) => void;
  onChanged: () => Promise<unknown>;
}) {
  const { t } = useTranslation();
  const [page, setPage] = useState(1);
  const query = useQuery({
    queryKey: ['privacy', 'history'],
    queryFn: ({ signal }) => apiJson('/api/privacy/history', PrivacyHistoryPayloadSchema, { signal }),
  });
  const entries = (query.data ?? EMPTY_HISTORY).entries;
  const loadError = query.isError ? (query.error instanceof Error ? query.error.message : String(query.error)) : null;
  const loading = query.isPending;
  const load = async () => {
    await query.refetch();
  };
  const maxPage = Math.max(1, Math.ceil(entries.length / SECONDARY_PAGE_SIZE));
  const safePage = Math.min(page, maxPage);
  const visible = entries.slice((safePage - 1) * SECONDARY_PAGE_SIZE, safePage * SECONDARY_PAGE_SIZE);

  const revert = async (id: string) => {
    try {
      await apiAction(`/api/privacy/history/${encodeURIComponent(id)}/revert`, { method: 'POST' });
      toast.success(t('privacyRevertedToast'));
      await load();
      await onChanged();
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="flex flex-col gap-2">
      <TableFrame id="privacy-history-tab">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-36">{t('privacyColTime')}</TableHead>
              <TableHead>{t('privacyColKind')}</TableHead>
              <TableHead>{t('privacyColTarget')}</TableHead>
              <TableHead>{t('privacyColDetails')}</TableHead>
              <TableHead className="w-32 text-right">{t('privacyColActions')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {visible.map((e) => (
              <HistoryEntryRow key={e.id} entry={e} onOpenPage={onOpenPage} onRevert={(id) => void revert(id)} />
            ))}
            {entries.length === 0 && (
              <PrivacyTableStatusRow
                colSpan={5}
                loading={loading}
                error={loadError}
                emptyLabel={t('privacyHistoryEmpty')}
                onRetry={() => void load()}
              />
            )}
          </TableBody>
        </Table>
      </TableFrame>
      <SimplePager page={safePage} total={entries.length} onPage={setPage} />
    </div>
  );
}
