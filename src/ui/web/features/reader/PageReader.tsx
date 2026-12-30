import { ChevronDown, Eye, RefreshCw } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { apiAction, apiJson } from '@web/api/client.ts';
import { SyncSummarySchema } from '@web/api/endpointSchemas.ts';
import type { NamesakeWarningItem, PageUserItem } from '@web/api/privacySchemas.ts';
import type { PageDetailPayload } from '@web/api/schemas.ts';
import { Badge } from '@web/components/ui/badge.tsx';
import { Button } from '@web/components/ui/button.tsx';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@web/components/ui/collapsible.tsx';
import { Input } from '@web/components/ui/input.tsx';
import { Separator } from '@web/components/ui/separator.tsx';
import { cn } from '@web/lib/utils.ts';
import { PageIcon } from '../shared/PageIcon.tsx';
import {
  useBlockHashHighlight,
  usePageScrollMemory,
  usePageWideMode,
  useUnattachedInlineComments,
} from './pageReaderHooks.ts';
import { AssetsAndBacklinks } from './AssetsAndBacklinks.tsx';
import { partitionPageDiscussions } from './commentAnchoring.ts';
import { locateSnippetInContent } from './locateSnippet.ts';
import { PageComments } from './PageComments.tsx';
import { PageContent } from './PageContent.tsx';
import { PageMetaBar } from './PageMetaBar.tsx';
import { PagePropertiesPanel } from './PagePropertiesPanel.tsx';
import { OnDemandLoadingBar, useOnDemandCardSync } from './useOnDemandCardSync.tsx';
import { SecretsBanners } from './SecretsBanners.tsx';
import { SelectionSecretPopover } from './SelectionSecretPopover.tsx';

interface PageReaderProps {
  detail: PageDetailPayload;
  aiView: boolean;
  hintForceOpen: boolean;
  onHintOpenedConsumed: () => void;
  onOpenPage: (id: string, hash?: string) => Promise<unknown>;
  onRefreshPage: (id: string) => Promise<unknown>;
  onRefreshState: () => Promise<unknown>;
}

function PagePeopleAndAiBar(props: {
  pageId: string;
  aiView: boolean;
  pageUsers: PageUserItem[];
  onRefresh: () => Promise<unknown>;
}) {
  const { t } = useTranslation();
  if (!props.aiView && props.pageUsers.length === 0) return null;
  const setOverride = async (userId: string, mode: 'show' | 'hide' | 'inherit') => {
    try {
      await apiAction(`/api/pages/${encodeURIComponent(props.pageId)}/user-override`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId, mode }),
      });
      await props.onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };
  return (
    <div
      id="ai-view-bar"
      className={
        'mb-4 flex flex-wrap items-center justify-between gap-2 rounded-md border ' +
        'border-[var(--border)] bg-[var(--bg-side)] px-3 py-2 text-xs'
      }
    >
      {props.aiView && (
        <span className="flex items-center gap-1.5 font-medium">
          <Eye className="h-3.5 w-3.5" />
          {t('privacyAiViewBanner')}
        </span>
      )}
      {props.pageUsers.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[var(--fg-muted)]">{t('privacyPagePeopleLabel')}</span>
          {props.pageUsers.map((u) => (
            <div key={u.id} className="flex items-center gap-1 rounded-md border border-[var(--border)] px-1.5 py-0.5">
              <span>{u.name}</span>
              {u.effectiveSecret && u.pseudonym && (
                <Badge variant="destructive" size="micro" className="tabular-nums">
                  {u.pseudonym}
                </Badge>
              )}
              {u.localOverride === 'show' && <Badge variant="outline">{t('privacyOverrideLocalOpen')}</Badge>}
              {u.localOverride === 'hide' && <Badge variant="destructive">{t('privacyOverrideLocalHidden')}</Badge>}
              <Button
                size="sm"
                variant="ghost"
                data-page-user-override={u.id}
                onClick={() => void setOverride(u.id, u.effectiveSecret ? 'show' : 'hide')}
              >
                {u.effectiveSecret ? t('privacyOpenOnPage') : t('privacyHideOnPage')}
              </Button>
              {u.localOverride && (
                <Button size="sm" variant="ghost" onClick={() => void setOverride(u.id, 'inherit')}>
                  {t('privacyResetOverride')}
                </Button>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function NamesakeWarningBar(props: {
  pageId: string;
  warnings: NamesakeWarningItem[];
  onRefresh: () => Promise<unknown>;
}) {
  const { t } = useTranslation();
  if (props.warnings.length === 0) return null;
  const decide = async (w: NamesakeWarningItem, decision: 'hide' | 'allow') => {
    try {
      await apiAction('/api/privacy/namesakes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pageId: props.pageId, mentionText: w.mentionText, userId: w.userId, decision }),
      });
      await props.onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };
  return (
    <div id="namesake-warning-bar" className="mb-3 flex flex-col gap-1.5">
      {props.warnings.map((w) => (
        <div
          key={`${w.userId}:${w.mentionText}`}
          className={
            'flex flex-wrap items-center justify-between gap-2 rounded-md border ' +
            'border-[var(--c-yellow-fg)] bg-[var(--c-yellow-bg)] px-3 py-2 text-xs'
          }
        >
          <span>
            <strong>{t('privacyNamesakeBannerTitle')}:</strong> {w.mentionText} ({w.count})
          </span>
          <div className="flex items-center gap-1.5">
            <Button size="sm" onClick={() => void decide(w, 'hide')}>
              {t('privacyHideAsPseudonym', { pseudonym: w.pseudonym })}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => void decide(w, 'allow')}>
              {t('privacyKeepVisible')}
            </Button>
          </div>
        </div>
      ))}
    </div>
  );
}

function PageErrorBar(props: {
  page: PageDetailPayload['page'];
  onOpenPage: (id: string) => Promise<unknown>;
  onRefreshState: () => Promise<unknown>;
}) {
  const { t } = useTranslation();
  const { page } = props;
  if (page.syncStatus !== 'error' || !page.lastError) return null;

  const retrySync = async () => {
    try {
      const summary = await apiJson(`/api/pages/${encodeURIComponent(page.id)}/sync`, SyncSummarySchema, {
        method: 'POST',
      });
      await props.onRefreshState();
      await props.onOpenPage(page.id);
      if (summary.errors > 0) toast.error(summary.details[0] || t('syncFailed'));
      else toast.success(t('pageRefreshedToast'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const toggleExclude = async () => {
    try {
      if (page.isExcluded) await apiAction(`/api/exclusions/${encodeURIComponent(page.id)}`, { method: 'DELETE' });
      else {
        await apiAction('/api/exclusions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pageId: page.id }),
        });
      }
      await props.onRefreshState();
      await props.onOpenPage(page.id);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div
      id="page-error-bar"
      className={
        'mb-4 flex flex-wrap items-center justify-between gap-2 rounded-md border ' +
        'border-[var(--c-red-fg)] bg-[var(--c-red-bg)] px-3 py-2 text-xs text-[var(--c-red-fg)]'
      }
    >
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <strong>{t('pageSyncErrorTitle')}</strong>
        <span>{page.lastError}</span>
      </div>
      <div className="flex flex-wrap gap-1.5">
        <Button size="sm" onClick={() => void retrySync()}>
          <RefreshCw className="h-3 w-3" />
          {t('retrySyncPage')}
        </Button>
        <Button size="sm" variant="ghost" onClick={() => void toggleExclude()}>
          {page.isExcluded ? t('includeInSyncShort') : t('excludeThisPage')}
        </Button>
      </div>
    </div>
  );
}

function AgentHintBar(props: {
  page: PageDetailPayload['page'];
  open: boolean;
  onOpenChange: (next: boolean) => void;
  onOpenPage: (id: string) => Promise<unknown>;
}) {
  const { t } = useTranslation();
  const [value, setValue] = useState(props.page.agentHint);
  useEffect(() => {
    setValue(props.page.agentHint);
  }, [props.page.id, props.page.agentHint]);

  if (!props.page.isSecretLocked && !props.page.agentHint && !props.open) return null;

  const saveHint = async () => {
    try {
      await apiAction(`/api/pages/${encodeURIComponent(props.page.id)}/agent-hint`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentHint: value }),
      });
      await props.onOpenPage(props.page.id);
      toast.success(t('agentHintSaved'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <Collapsible
      id="agent-hint-bar"
      open={props.open}
      onOpenChange={props.onOpenChange}
      className="mb-4 rounded-md border border-[var(--border)] bg-[var(--bg-side)] px-3 py-2 text-xs"
    >
      <CollapsibleTrigger className="flex items-center gap-1.5 font-semibold cursor-pointer">
        <ChevronDown className="h-3.5 w-3.5" />
        {t('agentHintTitle')}
      </CollapsibleTrigger>
      <CollapsibleContent className="mt-2 flex items-center gap-2">
        <Input
          id="agent-hint-input"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder={t('agentHintPlaceholder')}
        />
        <Button id="agent-hint-save" size="md" onClick={() => void saveHint()}>
          {t('save')}
        </Button>
      </CollapsibleContent>
    </Collapsible>
  );
}

function ReaderTocPane({ toc }: { toc: PageDetailPayload['toc'] }) {
  const { t } = useTranslation();
  if (toc.length === 0) return null;
  return (
    <aside
      id="toc-pane"
      className="hidden w-52 shrink-0 overflow-y-auto border-l border-[var(--border)] px-3.5 py-6 lg:block"
    >
      <h3 className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-[var(--fg-faint)]">
        {t('tocTitle')}
      </h3>
      <div className="flex flex-col gap-0.5">
        {toc.map((item) => (
          <a
            key={item.anchor}
            href={`#${item.anchor}`}
            className="truncate rounded px-1 py-0.5 text-xs text-[var(--fg-muted)] hover:bg-[var(--bg-hover)]"
            style={{ paddingLeft: `${(item.level - 1) * 10 + 4}px` }}
            onClick={(e) => {
              e.preventDefault();
              document.getElementById(item.anchor)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
            }}
          >
            {item.text}
          </a>
        ))}
      </div>
    </aside>
  );
}

function PageTitleHeader({ page }: { page: PageDetailPayload['page'] }) {
  return (
    <div className="mb-5 flex flex-col items-start gap-2.5">
      {(page.iconUrl || page.icon) && (
        <div id="page-icon">
          <PageIcon icon={page.icon} iconUrl={page.iconUrl} size="lg" />
        </div>
      )}
      <h1 id="page-title" className="m-0 text-[32px] font-bold leading-tight tracking-tight">
        {page.title}
      </h1>
    </div>
  );
}

function PageArticleBody(props: {
  detail: PageDetailPayload;
  aiView: boolean;
  onDemandLoading: boolean;
  hintOpen: boolean;
  onHintOpenChange: (next: boolean) => void;
  onOpenPage: (id: string, hash?: string) => Promise<unknown>;
  onRefreshPage: (id: string) => Promise<unknown>;
  onRefreshState: () => Promise<unknown>;
}) {
  const { page, html, breadcrumbs, backlinks, pageUsers = [], namesakeWarnings = [], orphanAssets } = props.detail;
  const { assets } = props.detail;
  const assetsById = useMemo(() => new Map(assets.map((a) => [a.id, a])), [assets]);
  const disc = useMemo(
    () => partitionPageDiscussions(props.detail.discussions, page.id),
    [props.detail.discussions, page.id],
  );
  const hasBody = Boolean(page.localMarkdown.trim() || html.trim());
  const { unattached, onAttachedIds } = useUnattachedInlineComments(page.id, hasBody, html, disc.inline);
  const isFullPageDb = page.pageType === 'collection_view_page';
  const { isWide, toggleWide } = usePageWideMode(page.id, Boolean(page.isFullWidth), isFullPageDb);
  const refreshBoth = async () => {
    await props.onRefreshState();
    await props.onRefreshPage(page.id);
  };
  const articleCls = cn('mx-auto w-full pb-24 pt-6', isWide ? 'max-w-none px-6' : 'max-w-[900px] px-14');
  return (
    <article className={articleCls} data-page-width-mode={isWide ? 'wide' : 'standard'}>
      <PageMetaBar page={page} commentCount={disc.total} />
      <Separator className="my-4" />
      <PagePeopleAndAiBar pageId={page.id} aiView={props.aiView} pageUsers={pageUsers} onRefresh={refreshBoth} />
      {!props.aiView && <NamesakeWarningBar pageId={page.id} warnings={namesakeWarnings} onRefresh={refreshBoth} />}
      <PageErrorBar page={page} onOpenPage={props.onOpenPage} onRefreshState={props.onRefreshState} />
      <AgentHintBar
        page={page}
        open={props.hintOpen}
        onOpenChange={props.onHintOpenChange}
        onOpenPage={props.onOpenPage}
      />
      <PageTitleHeader page={page} />
      {props.detail.rowProperties && (
        <PagePropertiesPanel
          rowProperties={props.detail.rowProperties}
          aiView={props.aiView}
          onOpenPage={props.onOpenPage}
          onRefresh={refreshBoth}
        />
      )}
      <OnDemandLoadingBar loading={props.onDemandLoading} />
      <PageComments key={`${page.id}:top`} discussions={disc.top} variant="top" />
      {hasBody && (
        <PageContent
          pageId={page.id}
          html={html}
          assetsById={assetsById}
          aiView={props.aiView}
          refreshKey={page.syncedAt ?? props.detail.revisionStamp ?? ''}
          isFullPageDb={isFullPageDb}
          isExpandedWidth={isWide}
          onToggleExpandedWidth={!isFullPageDb ? toggleWide : undefined}
          breadcrumbs={breadcrumbs}
          inlineDiscussions={disc.inline}
          onAttachedDiscussionIds={onAttachedIds}
          onOpenPage={props.onOpenPage}
          onRefreshPage={() => props.onRefreshPage(page.id)}
        />
      )}
      <AssetsAndBacklinks
        aiView={props.aiView}
        orphanAssets={orphanAssets}
        backlinks={backlinks}
        onOpenPage={(id) => void props.onOpenPage(id)}
        onRefreshPage={async () => {
          await props.onRefreshPage(page.id);
        }}
      />
      <PageComments key={`${page.id}:bottom`} discussions={unattached} variant="bottom" />
    </article>
  );
}

export function PageReader({
  detail,
  aiView,
  hintForceOpen,
  onHintOpenedConsumed,
  onOpenPage,
  onRefreshPage,
  onRefreshState,
}: PageReaderProps) {
  const { t } = useTranslation();
  const { page, toc, findings, secretPhrases = [] } = detail;
  const [hintOpen, setHintOpen] = useState(page.isSecretLocked || Boolean(page.agentHint));
  const onDemandLoading = useOnDemandCardSync(page, aiView, onRefreshState, onRefreshPage);
  const { scrollRef, handleScroll } = usePageScrollMemory(page.id);
  useBlockHashHighlight(page.id, detail.html);

  useEffect(() => {
    setHintOpen(page.isSecretLocked || Boolean(page.agentHint));
  }, [page.id, page.agentHint, page.isSecretLocked]);

  useEffect(() => {
    if (hintForceOpen) {
      setHintOpen(true);
      onHintOpenedConsumed();
    }
  }, [hintForceOpen, onHintOpenedConsumed]);

  const refreshAfterSecret = async () => {
    await onRefreshState();
    await onRefreshPage(page.id);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <SecretsBanners
        pageId={page.id}
        findings={findings}
        secretPhrases={secretPhrases}
        onLocateSnippet={(target) => {
          if (!locateSnippetInContent(target)) toast.info(t('snippetNotFound'));
        }}
        onChanged={refreshAfterSecret}
      />
      <SelectionSecretPopover pageId={page.id} onChanged={refreshAfterSecret} />
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <div ref={scrollRef} onScroll={handleScroll} className="min-w-0 flex-1 overflow-y-auto">
          {page.coverUrl && (
            <div id="page-cover" className="h-56 w-full overflow-hidden bg-[var(--bg-side)]">
              <img src={page.coverUrl} alt="" className="h-full w-full object-cover" />
            </div>
          )}
          <PageArticleBody
            detail={detail}
            aiView={aiView}
            onDemandLoading={onDemandLoading}
            hintOpen={hintOpen}
            onHintOpenChange={setHintOpen}
            onOpenPage={onOpenPage}
            onRefreshPage={onRefreshPage}
            onRefreshState={onRefreshState}
          />
        </div>
        <ReaderTocPane toc={toc} />
      </div>
    </div>
  );
}
