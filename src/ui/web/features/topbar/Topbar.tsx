import {
  ArrowLeft,
  ArrowRight,
  ChevronRight,
  Download,
  ExternalLink,
  Eye,
  GitCompare,
  History,
  MoreHorizontal,
  Pencil,
  RefreshCw,
  Star,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { apiAction, apiJson } from '@web/api/client.ts';
import { SyncSummarySchema } from '@web/api/endpointSchemas.ts';
import type { BreadcrumbItem, PageDetail } from '@web/api/schemas.ts';
import { Button } from '@web/components/ui/button.tsx';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@web/components/ui/dropdown-menu.tsx';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@web/components/ui/select.tsx';
import { IconTooltip } from '@web/components/ui/tooltip.tsx';
import { cn } from '@web/lib/utils.ts';
import { openExternalUrl } from '../shared/openExternal.ts';
import { PageIcon } from '../shared/PageIcon.tsx';

interface TopbarProps {
  page: PageDetail | null;
  breadcrumbs: BreadcrumbItem[];
  canGoBack: boolean;
  canGoForward: boolean;
  aiView: boolean;
  cameFromPrivacy: boolean;
  onToggleAiView: () => void;
  onReturnToPrivacy: () => void;
  onNavigateHistory: (delta: -1 | 1) => void;
  onOpenPage: (id: string) => Promise<unknown>;
  onResetFilter: () => void;
  onRefreshState: () => Promise<unknown>;
  capturePageAction: () => () => boolean;
  onOpenEdit: () => void;
  onOpenDiff: () => void;
  onOpenHistory: () => void;
  onOpenExportHtml: () => void;
  onOpenAgentHint: () => void;
}

const useTopbarActions = (props: TopbarProps) => {
  const { t } = useTranslation();
  const page = props.page;
  const runAndRefresh = async (work: () => Promise<void>) => {
    if (!page) return;
    const current = props.capturePageAction();
    try {
      await work();
      await props.onRefreshState();
      if (current()) await props.onOpenPage(page.id);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };
  const runSync = (url: string) =>
    runAndRefresh(async () => {
      const summary = await apiJson(url, SyncSummarySchema, { method: 'POST' });
      if (summary.errors > 0) toast.error(summary.details[0] || t('syncFailed'));
      else toast.success(t('pageRefreshedToast'));
    });
  const toggleExclude = () =>
    runAndRefresh(async () => {
      if (!page) return;
      if (page.isExcluded) await apiAction(`/api/exclusions/${encodeURIComponent(page.id)}`, { method: 'DELETE' });
      else {
        await apiAction('/api/exclusions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pageId: page.id }),
        });
      }
    });
  const copyLocal = async () => {
    if (!page || !navigator.clipboard) return;
    try {
      await navigator.clipboard.writeText(page.localUrl);
      toast.success(t('localLinkCopied'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };
  return {
    toggleFavorite: () =>
      runAndRefresh(async () => {
        if (page) await apiAction(`/api/pages/${encodeURIComponent(page.id)}/favorite`, { method: 'POST' });
      }),
    changeLock: (lock: string) =>
      runAndRefresh(async () => {
        if (!page) return;
        await apiAction(`/api/pages/${encodeURIComponent(page.id)}/secret-lock`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ lock }),
        });
      }),
    syncSingle: () => (page ? runSync(`/api/pages/${encodeURIComponent(page.id)}/sync`) : Promise.resolve()),
    syncBranch: () => (page ? runSync(`/api/branches/${encodeURIComponent(page.id)}/sync`) : Promise.resolve()),
    toggleExclude,
    copyLocal,
  };
};

function TopbarBreadcrumbs(props: {
  breadcrumbs: BreadcrumbItem[];
  onResetFilter: () => void;
  onOpenPage: (id: string) => Promise<unknown>;
}) {
  return (
    <div className="flex min-w-0 items-center gap-1 overflow-hidden text-xs text-[var(--fg-muted)]">
      {props.breadcrumbs.map((crumb, idx) => (
        <span key={crumb.id} className="flex min-w-0 items-center gap-1">
          {idx > 0 && <ChevronRight className="h-3 w-3 shrink-0 opacity-50" />}
          <a
            href={`/page/${encodeURIComponent(crumb.id)}`}
            className="flex min-w-0 items-center gap-1 rounded px-1 py-0.5 hover:bg-[var(--bg-hover)]"
            onClick={(e) => {
              e.preventDefault();
              props.onResetFilter();
              void props.onOpenPage(crumb.id);
            }}
          >
            <PageIcon icon={crumb.icon} iconUrl={crumb.iconUrl} />
            <span className="truncate">{crumb.title}</span>
          </a>
        </span>
      ))}
    </div>
  );
}

function TopbarMoreMenu(props: {
  page: PageDetail;
  onSyncBranch: () => void;
  onToggleExclude: () => void;
  onOpenAgentHint: () => void;
  onCopyLocal: () => void;
}) {
  const { t } = useTranslation();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button id="more-actions-btn" variant="ghost" size="icon" title={t('moreActionsTooltip')}>
          <MoreHorizontal />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onSelect={props.onSyncBranch}>
          <span className="font-medium">{t('refreshBranch')}</span>
          <span className="text-[11px] text-[var(--fg-muted)]">{t('refreshBranchDesc')}</span>
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={props.onToggleExclude}>
          <span className="font-medium">{props.page.isExcluded ? t('includeBranch') : t('excludeBranch')}</span>
          <span className="text-[11px] text-[var(--fg-muted)]">
            {props.page.isExcluded ? t('includeBranchDesc') : t('excludeBranchDesc')}
          </span>
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={props.onOpenAgentHint}>
          <span className="font-medium">{t('agentHintTitle')}</span>
          <span className="text-[11px] text-[var(--fg-muted)]">{t('agentHintPlaceholder')}</span>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={props.onCopyLocal}>
          <span className="font-medium">{t('copyLocal')}</span>
          <span className="text-[11px] text-[var(--fg-muted)]">{t('copyLocalDesc')}</span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function TopbarPageActions(props: {
  page: PageDetail;
  actions: ReturnType<typeof useTopbarActions>;
  aiView: boolean;
  onToggleAiView: () => void;
  onOpenEdit: () => void;
  onOpenDiff: () => void;
  onOpenHistory: () => void;
  onOpenExportHtml: () => void;
  onOpenAgentHint: () => void;
}) {
  const { t } = useTranslation();
  const { page, actions } = props;
  return (
    <div className="flex shrink-0 items-center gap-1">
      <Button id="ai-view-toggle" variant={props.aiView ? 'primary' : 'ghost'} onClick={props.onToggleAiView}>
        <Eye className="h-3.5 w-3.5" />
        {props.aiView ? t('privacyHumanViewBtn') : t('privacyAiViewBtn')}
      </Button>
      <IconTooltip label={t('favTooltip')}>
        <Button id="fav-btn" variant="ghost" size="icon" onClick={() => void actions.toggleFavorite()}>
          <Star className={cn('h-3.5 w-3.5', page.isFavorite && 'fill-amber-400 text-amber-500')} />
        </Button>
      </IconTooltip>
      <Select value={page.secretLock} onValueChange={(v) => void actions.changeLock(v)}>
        <SelectTrigger id="lock-select" className="w-[155px]" title={t('lockTooltip')}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="none">{t('lockNone')}</SelectItem>
          <SelectItem value="page">{t('lockPage')}</SelectItem>
          <SelectItem value="branch">{t('lockBranch')}</SelectItem>
        </SelectContent>
      </Select>
      <IconTooltip label={t(props.aiView ? 'editDisabledInAiView' : 'editTooltip')}>
        <span className="inline-flex" tabIndex={props.aiView ? 0 : undefined}>
          <Button id="edit-btn" disabled={props.aiView} onClick={props.onOpenEdit}>
            <Pencil className="h-3.5 w-3.5" />
            {t('edit')}
          </Button>
        </span>
      </IconTooltip>
      <Button id="diff-btn" title={t('diffTooltip')} onClick={props.onOpenDiff}>
        <GitCompare className="h-3.5 w-3.5" />
        {t('viewDiff')}
      </Button>
      <Button id="history-btn" title={t('historyTooltip')} onClick={props.onOpenHistory}>
        <History className="h-3.5 w-3.5" />
        {t('historyBtn')}
      </Button>
      <Button id="export-html-btn" title={t('exportHtmlTooltip')} onClick={props.onOpenExportHtml}>
        <Download className="h-3.5 w-3.5" />
        {t('exportHtmlBtn')}
      </Button>
      <Button id="sync-page-btn" title={t('refreshPageTooltip')} onClick={() => void actions.syncSingle()}>
        <RefreshCw className="h-3.5 w-3.5" />
        {t('refreshPage')}
      </Button>
      <Button
        id="open-notion-link"
        variant="ghost"
        title={t('openNotionTooltip')}
        onClick={() => void openExternalUrl(page.notionUrl)}
      >
        <ExternalLink className="h-3.5 w-3.5" />
        {t('openNotion')}
      </Button>
      <TopbarMoreMenu
        page={page}
        onSyncBranch={() => void actions.syncBranch()}
        onToggleExclude={() => void actions.toggleExclude()}
        onOpenAgentHint={props.onOpenAgentHint}
        onCopyLocal={() => void actions.copyLocal()}
      />
    </div>
  );
}

export function Topbar(props: TopbarProps) {
  const { t } = useTranslation();
  const actions = useTopbarActions(props);
  return (
    <header className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-[var(--border)] px-3">
      <div className="flex min-w-0 items-center gap-1.5">
        <IconTooltip label={t('navBack')}>
          <Button
            id="nav-back-btn"
            variant="ghost"
            size="icon"
            disabled={!props.canGoBack}
            onClick={() => props.onNavigateHistory(-1)}
          >
            <ArrowLeft className="h-3.5 w-3.5" />
          </Button>
        </IconTooltip>
        <IconTooltip label={t('navForward')}>
          <Button
            id="nav-forward-btn"
            variant="ghost"
            size="icon"
            disabled={!props.canGoForward}
            onClick={() => props.onNavigateHistory(1)}
          >
            <ArrowRight className="h-3.5 w-3.5" />
          </Button>
        </IconTooltip>
        {props.cameFromPrivacy && (
          <Button id="return-to-privacy-btn" size="sm" variant="ghost" onClick={props.onReturnToPrivacy}>
            <ArrowLeft className="h-3.5 w-3.5" />
            {t('privacyBackToHub')}
          </Button>
        )}
        <TopbarBreadcrumbs
          breadcrumbs={props.breadcrumbs}
          onResetFilter={props.onResetFilter}
          onOpenPage={props.onOpenPage}
        />
      </div>
      {props.page && (
        <TopbarPageActions
          page={props.page}
          actions={actions}
          aiView={props.aiView}
          onToggleAiView={props.onToggleAiView}
          onOpenEdit={props.onOpenEdit}
          onOpenDiff={props.onOpenDiff}
          onOpenHistory={props.onOpenHistory}
          onOpenExportHtml={props.onOpenExportHtml}
          onOpenAgentHint={props.onOpenAgentHint}
        />
      )}
    </header>
  );
}
