import { Loader2 } from 'lucide-react';
import { Activity, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useDefaultLayout } from 'react-resizable-panels';
import { ErrorBoundary } from '@web/components/ErrorBoundary.tsx';
import { QueryErrorCard, QueryLoadingBox } from '@web/components/QueryState.tsx';
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from '@web/components/ui/resizable.tsx';
import { Toaster } from '@web/components/ui/sonner.tsx';
import { TooltipProvider } from '@web/components/ui/tooltip.tsx';
import { PageEditor } from './features/editor/PageEditor.tsx';
import { DiffDialog } from './features/modals/DiffDialog.tsx';
import { ExportHtmlDialog } from './features/modals/ExportHtmlDialog.tsx';
import { HistoryDialog } from './features/modals/HistoryDialog.tsx';
import { SearchCommandDialog } from './features/modals/SearchCommandDialog.tsx';
import { PrivacyView, type PrivacyViewState } from './features/privacy/PrivacyView.tsx';
import { PageReader } from './features/reader/PageReader.tsx';
import { SettingsDialog } from './features/settings/SettingsDialog.tsx';
import { Sidebar } from './features/sidebar/Sidebar.tsx';
import { writeNavigationState } from './features/state/appRoute.ts';
import { loadPrivacyState, savePrivacyState } from './features/state/uiPersistence.ts';
import { useVaultApp } from './features/state/useVaultApp.ts';
import { Topbar } from './features/topbar/Topbar.tsx';
import { EmptyStateView } from './features/views/EmptyStateView.tsx';
import { LibraryView } from './features/views/LibraryView.tsx';
import { SyncMapView } from './features/views/SyncMapView.tsx';

const createInitialPrivacyState = (tab: PrivacyViewState['tab'] = 'findings'): PrivacyViewState => ({
  tab,
  findings: { q: '', type: 'all', status: 'pending', groupDuplicates: true, page: 1, pageSize: 25 },
  people: { q: '', filter: 'all', page: 1, pageSize: 25 },
});

type MergeDraftState = { pageId: string; text: string; revisionStamp?: string; profile?: string } | null;

const pickActiveMergeDraft = (mergeDraft: MergeDraftState, activePageId: string | null, activeProfile?: string) =>
  mergeDraft &&
  activePageId &&
  mergeDraft.pageId === activePageId &&
  (!mergeDraft.profile || !activeProfile || mergeDraft.profile === activeProfile)
    ? { text: mergeDraft.text, revisionStamp: mergeDraft.revisionStamp, profile: mergeDraft.profile }
    : null;

function ActivePageWorkspace(props: {
  app: ReturnType<typeof useVaultApp>;
  aiView: boolean;
  hintForceOpen: boolean;
  onHintConsumed: () => void;
  mergeDraft: { text: string; revisionStamp?: string; profile?: string } | null;
  onClearMergeDraft: () => void;
}) {
  const detail = props.app.activeDetail;
  if (!detail) return null;
  if (props.app.editing && !detail.aiView && !props.aiView) {
    const editorKey = `${detail.page.id}:${props.mergeDraft !== null ? 'merge' : 'edit'}`;
    return (
      <PageEditor
        key={editorKey}
        pageId={detail.page.id}
        initialMarkdown={props.mergeDraft?.text ?? detail.page.localMarkdown}
        resolvingMerge={props.mergeDraft !== null}
        isDiverged={detail.page.syncStatus === 'diverged'}
        expectedRevisionStamp={props.mergeDraft?.revisionStamp ?? detail.revisionStamp}
        pageProfile={props.mergeDraft?.profile ?? detail.profile}
        dark={props.app.dark}
        onCancel={() => {
          props.onClearMergeDraft();
          props.app.setEditing(false);
        }}
        onSaved={async (updated) => {
          props.onClearMergeDraft();
          props.app.setActiveDetail(updated);
          props.app.setEditing(false);
          await props.app.loadStateAndTree();
        }}
      />
    );
  }
  return (
    <Activity mode={props.app.pageLoading ? 'hidden' : 'visible'}>
      <PageReader
        key={detail.page.id}
        detail={detail}
        aiView={props.aiView}
        hintForceOpen={props.hintForceOpen}
        onHintOpenedConsumed={props.onHintConsumed}
        onOpenPage={(id, hash) => props.app.openPage(id, { aiView: props.aiView, urlSuffix: hash })}
        onRefreshPage={(id) => props.app.openPage(id, { preserveHistory: true, aiView: props.aiView })}
        onRefreshState={props.app.loadStateAndTree}
      />
    </Activity>
  );
}

function MainWorkspace(props: {
  app: ReturnType<typeof useVaultApp>;
  aiView: boolean;
  onOpenPlainPage: (id: string) => void;
  privacyState: PrivacyViewState;
  onPrivacyStateChange: (next: PrivacyViewState) => void;
  onOpenPageFromPrivacy: (id: string) => void;
  hintForceOpen: boolean;
  onHintConsumed: () => void;
  mergeDraft: { text: string; revisionStamp?: string; profile?: string } | null;
  onClearMergeDraft: () => void;
}) {
  const { app } = props;
  if (app.bootLoading && !app.appState) return <QueryLoadingBox className="flex-1 p-8" />;
  if (app.bootError && !app.appState) {
    return (
      <div className="flex flex-1 items-center justify-center p-8">
        <QueryErrorCard message={app.bootError} onRetry={app.retryBoot} className="max-w-md p-6" />
      </div>
    );
  }
  if (app.view === 'empty' && app.appState) {
    return (
      <EmptyStateView
        appState={app.appState}
        settingsOpen={app.settingsOpen}
        onOpenSettings={() => app.setSettingsOpen(true)}
        onStartSync={() => app.startAsyncSync(false)}
        onRefreshState={app.loadStateAndTree}
      />
    );
  }
  if (app.view === 'library') {
    return (
      <LibraryView
        pages={app.pages}
        workspaceNav={app.workspaceNav}
        onOpenPage={props.onOpenPlainPage}
        onRefreshState={app.loadStateAndTree}
      />
    );
  }
  if (app.view === 'sync-map') {
    return (
      <SyncMapView
        syncTick={app.syncTick}
        liveProgress={app.progress}
        onOpenPage={props.onOpenPlainPage}
        onStartSync={(force) => app.startAsyncSync(force)}
        onStopSync={app.stopSync}
        onRefreshState={app.loadStateAndTree}
      />
    );
  }
  if (app.view === 'privacy') {
    return (
      <PrivacyView
        state={props.privacyState}
        onStateChange={props.onPrivacyStateChange}
        onOpenPage={props.onOpenPageFromPrivacy}
        onChanged={app.loadStateAndTree}
      />
    );
  }
  if (app.view !== 'page') return null;
  return (
    <ActivePageWorkspace
      app={app}
      aiView={props.aiView}
      hintForceOpen={props.hintForceOpen}
      onHintConsumed={props.onHintConsumed}
      mergeDraft={props.mergeDraft}
      onClearMergeDraft={props.onClearMergeDraft}
    />
  );
}

function AppDialogs(props: {
  app: ReturnType<typeof useVaultApp>;
  activePage: NonNullable<ReturnType<typeof useVaultApp>['activeDetail']>['page'] | null;
  exportHtmlOpen: boolean;
  onExportHtmlOpenChange: (open: boolean) => void;
  onResolveInEditor: (draft: string, revisionStamp?: string, profile?: string) => void;
  onOpenPrivacy: () => void;
}) {
  const { app, activePage } = props;
  return (
    <>
      <SearchCommandDialog
        open={app.searchOpen}
        activeProfile={app.appState?.profile}
        onOpenChange={app.setSearchOpen}
        onSelectResult={(item) => void app.openResolvedTarget(item)}
        onRefreshState={app.loadStateAndTree}
      />
      <DiffDialog
        open={app.diffOpen}
        onOpenChange={app.setDiffOpen}
        page={activePage}
        pageProfile={app.activeDetail?.profile}
        dark={app.dark}
        onResolveInEditor={props.onResolveInEditor}
        onResolved={async () => {
          await app.loadStateAndTree();
          if (activePage) await app.openPage(activePage.id);
        }}
      />
      <HistoryDialog
        open={app.historyOpen}
        onOpenChange={app.setHistoryOpen}
        pageId={activePage?.id ?? null}
        dark={app.dark}
      />
      <ExportHtmlDialog
        open={props.exportHtmlOpen}
        onOpenChange={props.onExportHtmlOpenChange}
        page={activePage}
        pageProfile={app.activeDetail?.profile}
      />
      <SettingsDialog
        open={app.settingsOpen}
        onOpenChange={app.setSettingsOpen}
        appState={app.appState}
        pages={app.pages}
        onChanged={app.loadStateAndTree}
        onStartSync={() => app.startAsyncSync(false)}
        onOpenPrivacy={props.onOpenPrivacy}
      />
      <Toaster theme={app.dark ? 'dark' : 'light'} />
    </>
  );
}

function usePrivacyState({ entry }: ReturnType<typeof useVaultApp>) {
  const filters = useRef(new Map<string, PrivacyViewState>());
  const key = `${entry?.profile}:${entry?.session}:${entry?.index}`;
  const privacyState =
    filters.current.get(key) ??
    (entry?.route.kind === 'view' && entry.route.view === 'privacy' ? loadPrivacyState(key) : null) ??
    createInitialPrivacyState(entry?.privacyTab);
  const setPrivacyState = (next: PrivacyViewState) => {
    if (entry?.route.kind !== 'view' || entry.route.view !== 'privacy') return;
    filters.current.set(key, next);
    savePrivacyState(key, next);
    writeNavigationState({ ...entry, privacyTab: next.tab }, 'replace');
  };
  return { privacyState, setPrivacyState };
}

const useAppShellHandlers = (app: ReturnType<typeof useVaultApp>) => {
  const [hintForceOpen, setHintForceOpen] = useState(false);
  const [exportHtmlOpen, setExportHtmlOpen] = useState(false);
  const [mergeDraft, setMergeDraft] = useState<MergeDraftState>(null);
  const { privacyState, setPrivacyState } = usePrivacyState(app);
  const { aiView, entry, openPage } = app;
  const activePage = app.activeDetail?.page ?? null;
  const openPlainPage = useCallback((id: string) => void openPage(id, { aiView }), [openPage, aiView]);
  useEffect(() => {
    setHintForceOpen(false);
    setExportHtmlOpen(false);
    setMergeDraft(null);
  }, [entry?.session, entry?.index, aiView]);
  return {
    hintForceOpen,
    setHintForceOpen,
    exportHtmlOpen,
    setExportHtmlOpen,
    mergeDraft,
    setMergeDraft,
    privacyState,
    setPrivacyState,
    cameFromPrivacy: Boolean(entry?.cameFromPrivacy),
    aiView,
    activePage,
    openPlainPage,
    openPrivacyHub: app.openPrivacy,
    openPageFromPrivacy: (id: string) => void openPage(id, { cameFromPrivacy: true, aiView }),
    toggleAiView: () => {
      if (activePage) void openPage(activePage.id, { preserveHistory: true, aiView: !aiView });
    },
    onProfileSwitched: () => {
      setMergeDraft(null);
      return app.resetAfterProfileSwitch();
    },
    onResolveInEditor: (draft: string, revisionStamp?: string, profile?: string) => {
      if (!activePage || aiView) return;
      setMergeDraft({ pageId: activePage.id, text: draft, revisionStamp, profile });
      app.setEditing(true);
    },
    onOpenEdit: () => {
      if (aiView) return;
      setMergeDraft(null);
      app.setEditing(true);
    },
  };
};

function AppSidebarPane({
  app,
  s,
}: {
  app: ReturnType<typeof useVaultApp>;
  s: ReturnType<typeof useAppShellHandlers>;
}) {
  return (
    <Sidebar
      updateStatus={app.updateStatus}
      appState={app.appState}
      pages={app.pages}
      workspaceNav={app.workspaceNav}
      view={app.view}
      routeEntry={app.entry}
      activePageId={s.activePage?.id ?? null}
      filter={app.filter}
      dark={app.dark}
      progress={app.progress}
      backgroundSyncs={app.backgroundSyncs}
      onFilterChange={app.setFilter}
      onOpenLibrary={app.openLibrary}
      onOpenSyncMap={app.openSyncMap}
      onOpenPrivacy={s.openPrivacyHub}
      onOpenSearch={() => app.setSearchOpen(true)}
      onOpenSettings={() => app.setSettingsOpen(true)}
      onOpenPage={s.openPlainPage}
      onToggleLanguage={app.toggleLanguage}
      onToggleTheme={app.toggleTheme}
      onSyncAll={() => app.startAsyncSync(false)}
      onStopSync={app.stopSync}
      onStopBackgroundSync={app.stopBackgroundSync}
      onRefresh={app.loadStateAndTree}
      onProfileSwitched={s.onProfileSwitched}
    />
  );
}

function PageLoadingStrip({ visible }: { visible: boolean }) {
  const { t } = useTranslation();
  if (!visible) return null;
  return (
    <div
      data-page-loading="1"
      className={
        'flex items-center gap-2 border-b border-[var(--border)] bg-[var(--bg-side)] ' +
        'px-4 py-1 text-xs text-[var(--fg-muted)]'
      }
    >
      <Loader2 className="h-3.5 w-3.5 animate-spin" />
      <span>{t('privacyLoading')}</span>
    </div>
  );
}

export function App() {
  const app = useVaultApp();
  const s = useAppShellHandlers(app);
  const isPage = app.view === 'page';
  const showBackToPrivacy = isPage && s.cameFromPrivacy;
  const activeMergeDraft = pickActiveMergeDraft(s.mergeDraft, s.activePage?.id ?? null, app.activeDetail?.profile);
  const { defaultLayout, onLayoutChanged } = useDefaultLayout({ id: 'nv-main-layout', storage: localStorage });
  return (
    <TooltipProvider delayDuration={250}>
      <div id="app" className="flex h-full w-full flex-col overflow-hidden bg-[var(--bg)] text-[var(--fg)]">
        <ResizablePanelGroup
          orientation="horizontal"
          defaultLayout={defaultLayout}
          onLayoutChanged={onLayoutChanged}
          className="min-h-0 flex-1"
        >
          <ResizablePanel id="sidebar" defaultSize="260px" minSize="180px" maxSize="460px" collapsible>
            <AppSidebarPane app={app} s={s} />
          </ResizablePanel>
          <ResizableHandle id="sidebar-resizer" />
          <ResizablePanel id="main" minSize="360px">
            <main className="flex h-full min-w-0 flex-col overflow-hidden bg-[var(--bg)]">
              <Topbar
                page={isPage && !app.pageLoading ? s.activePage : null}
                breadcrumbs={isPage ? (app.activeDetail?.breadcrumbs ?? []) : []}
                canGoBack={app.canGoBack}
                canGoForward={app.canGoForward}
                aiView={s.aiView}
                cameFromPrivacy={showBackToPrivacy}
                onToggleAiView={s.toggleAiView}
                onReturnToPrivacy={() => (app.canGoBack ? app.navigateHistory(-1) : app.openPrivacy())}
                onNavigateHistory={app.navigateHistory}
                onOpenPage={(id) => app.openPage(id, { aiView: s.aiView })}
                capturePageAction={app.capturePageAction}
                onResetFilter={() => app.setFilter('all')}
                onRefreshState={app.loadStateAndTree}
                onOpenEdit={s.onOpenEdit}
                onOpenDiff={() => app.setDiffOpen(true)}
                onOpenHistory={() => app.setHistoryOpen(true)}
                onOpenExportHtml={() => s.setExportHtmlOpen(true)}
                onOpenAgentHint={() => s.setHintForceOpen(true)}
              />
              <PageLoadingStrip visible={app.pageLoading} />
              <ErrorBoundary resetKey={`${app.view}:${app.activeDetail?.page.id ?? ''}`}>
                <MainWorkspace
                  app={app}
                  aiView={s.aiView}
                  onOpenPlainPage={s.openPlainPage}
                  privacyState={s.privacyState}
                  onPrivacyStateChange={s.setPrivacyState}
                  onOpenPageFromPrivacy={s.openPageFromPrivacy}
                  hintForceOpen={s.hintForceOpen}
                  onHintConsumed={() => s.setHintForceOpen(false)}
                  mergeDraft={activeMergeDraft}
                  onClearMergeDraft={() => s.setMergeDraft(null)}
                />
              </ErrorBoundary>
            </main>
          </ResizablePanel>
        </ResizablePanelGroup>
      </div>
      <AppDialogs
        app={app}
        activePage={s.activePage}
        exportHtmlOpen={s.exportHtmlOpen}
        onExportHtmlOpenChange={s.setExportHtmlOpen}
        onResolveInEditor={s.onResolveInEditor}
        onOpenPrivacy={s.openPrivacyHub}
      />
    </TooltipProvider>
  );
}
