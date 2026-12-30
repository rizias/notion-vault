import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { apiAction, apiJson, getActiveApiProfile, setActiveApiProfile } from '@web/api/client.ts';
import { queryClient } from '@web/api/queryClient.ts';
import {
  type AppStatePayload,
  AppStatePayloadSchema,
  type BackgroundSyncItem,
  type PageDetailPayload,
  PageDetailPayloadSchema,
  type PageSummary,
  type SyncProgress,
  TreePayloadSchema,
  type WorkspaceNav,
} from '@web/api/schemas.ts';
import {
  type AppRoute,
  clearNavigation,
  commitRoute,
  currentLocation,
  matchesSkipTarget,
  type NavigationEntry,
  pageRoute,
  restoreDraftHistoryPosition,
  syncMapNavTarget,
  viewForPreview,
} from './appRoute.ts';
import { loadSavedPrivacyTab, loadSavedRoute } from './uiPersistence.ts';
import {
  fetchOfflineUrlTarget,
  type NavHistoryOptions,
  readInitialDeepLinkParam,
  useOpenResolvedTarget,
} from './urlDeepLink.ts';
import { useKeyboardNav, useRouteHistory, useThemeSync } from './useShellEffects.ts';
import { useUpdateStatus } from './useUpdateStatus.ts';
import { useSyncControlActions } from './useSyncControls.ts';
import { useSyncPolling } from './useSyncPolling.ts';

export type ActiveView = 'empty' | 'page' | 'library' | 'sync-map' | 'privacy';
export type SidebarFilter = 'all' | 'favorites' | 'recent';

const EMPTY_NAV: WorkspaceNav = { favoriteIds: [], sharedRootIds: [], privateRootIds: [] };

const useVaultCoreState = () => {
  const [appState, setAppState] = useState<AppStatePayload | null>(null);
  const [pages, setPages] = useState<PageSummary[]>([]);
  const [workspaceNav, setWorkspaceNav] = useState<WorkspaceNav>(EMPTY_NAV);
  const [view, setView] = useState<ActiveView>('empty');
  const [activeDetail, setActiveDetail] = useState<PageDetailPayload | null>(null);
  const [editing, setEditing] = useState(false);
  const [filter, setFilter] = useState<SidebarFilter>('all');
  const [progress, setProgress] = useState<SyncProgress | null>(null);
  const [backgroundSyncs, setBackgroundSyncs] = useState<BackgroundSyncItem[]>([]);
  const [searchOpen, setSearchOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [diffOpen, setDiffOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [syncTick, setSyncTick] = useState(0);
  const [pageLoading, setPageLoading] = useState(false);
  const [bootLoading, setBootLoading] = useState(true);
  const [bootError, setBootError] = useState<string | null>(null);
  const setters = useMemo(
    () => ({
      setAppState,
      setPages,
      setWorkspaceNav,
      setView,
      setActiveDetail,
      setEditing,
      setFilter,
      setProgress,
      setBackgroundSyncs,
      setSearchOpen,
      setSettingsOpen,
      setDiffOpen,
      setHistoryOpen,
      setSyncTick,
      setPageLoading,
      setBootLoading,
      setBootError,
    }),
    [],
  );
  return {
    appState,
    pages,
    workspaceNav,
    view,
    activeDetail,
    editing,
    filter,
    progress,
    backgroundSyncs,
    searchOpen,
    settingsOpen,
    diffOpen,
    historyOpen,
    syncTick,
    pageLoading,
    bootLoading,
    bootError,
    ...setters,
    setters,
  };
};

type VaultSetters = ReturnType<typeof useVaultCoreState>['setters'];

type VaultRefs = ReturnType<typeof useVaultRefs>;

function closePageTools(setters: VaultSetters) {
  setters.setEditing(false);
  setters.setDiffOpen(false);
  setters.setHistoryOpen(false);
  setters.setSettingsOpen(false);
}

function startNavigation(setters: VaultSetters, refs: VaultRefs, pendingPage = false) {
  refs.navGenRef.current += 1;
  setters.setPageLoading(false);
  setters.setSearchOpen(false);
  if (!pendingPage) closePageTools(setters);
  return refs.navGenRef.current;
}

function capturePageAction(refs: VaultRefs) {
  const generation = refs.navGenRef.current;
  const profile = getActiveApiProfile();
  const pageId = refs.activePageIdRef.current;
  const aiView = refs.aiViewRef.current;
  return () =>
    refs.navGenRef.current === generation &&
    getActiveApiProfile() === profile &&
    refs.activePageIdRef.current === pageId &&
    refs.aiViewRef.current === aiView;
}

function openView(
  route: Extract<AppRoute, { kind: 'view' }>,
  setters: VaultSetters,
  refs: VaultRefs,
  replace = false,
  reset = false,
) {
  const profile = getActiveApiProfile();
  if (!profile) return;
  startNavigation(setters, refs);
  setters.setActiveDetail(null);
  setters.setView(route.view);
  const tab =
    route.view === 'privacy' ? (currentLocation(profile).entry?.privacyTab ?? loadSavedPrivacyTab(profile)) : undefined;
  commitRoute(profile, viewForPreview(route, refs.aiViewRef.current), {
    replace,
    reset,
    privacyTab: tab,
    aiView: refs.aiViewRef.current,
  });
}

function openDefault(setters: VaultSetters, refs: VaultRefs, count: number, reset = false) {
  if (count) return openView({ kind: 'view', view: 'library' }, setters, refs, true, reset);
  startNavigation(setters, refs);
  setters.setActiveDetail(null);
  setters.setView('empty');
  clearNavigation();
}

function detailMatches(detail: PageDetailPayload, profile: string, aiView: boolean) {
  return (!detail.profile || detail.profile === profile) && Boolean(detail.aiView) === aiView;
}

const useOpenPageAction = (setters: VaultSetters, showError: (err: unknown) => void, refs: VaultRefs) => {
  const { t } = useTranslation();
  const { navGenRef, aiViewRef, activePageIdRef } = refs;
  return useCallback(
    async (pageId: string, opts: NavHistoryOptions = {}): Promise<boolean> => {
      const profile = getActiveApiProfile();
      if (!profile) return false;
      if (opts.preserveHistory && activePageIdRef.current !== pageId) return false;
      const generation = startNavigation(setters, refs, true);
      const current = () => navGenRef.current === generation && getActiveApiProfile() === profile;
      const aiView = opts.aiView ?? aiViewRef.current;
      if (aiView !== aiViewRef.current) setters.setPageLoading(true);
      const timer = setTimeout(() => {
        if (current()) setters.setPageLoading(true);
      }, 150);
      try {
        const route = pageRoute(pageId, aiView, opts.urlSuffix);
        const suffix = aiView ? '?view=ai' : '';
        const detail = await apiJson(`/api/pages/${encodeURIComponent(pageId)}${suffix}`, PageDetailPayloadSchema);
        if (!current()) return false;
        if (!detailMatches(detail, profile, aiView)) {
          throw new Error(t('profileMismatchError'));
        }
        closePageTools(setters);
        commitRoute(profile, route, {
          replace: opts.seedHistory ?? opts.preserveHistory,
          cameFromPrivacy: opts.cameFromPrivacy,
        });
        aiViewRef.current = aiView;
        const viewedAt = detail.page.viewedAt ?? new Date().toISOString();
        setters.setActiveDetail(detail);
        setters.setPages((prev) => prev.map((p) => (p.id === pageId ? { ...p, viewedAt } : p)));
        setters.setView('page');
        return true;
      } catch (err) {
        if (current()) showError(err);
        return false;
      } finally {
        clearTimeout(timer);
        if (current()) setters.setPageLoading(false);
      }
    },
    [setters, showError, refs, navGenRef, aiViewRef, activePageIdRef, t],
  );
};

const useVaultActions = (setters: VaultSetters, showError: (err: unknown) => void, refs: VaultRefs) => {
  const { activePageIdRef, aiViewRef, navGenRef, profileGenRef, stateSeqRef } = refs;
  const { i18n } = useTranslation();
  const loadStateAndTree = useCallback(async () => {
    const startProfileGen = profileGenRef.current;
    const seq = ++stateSeqRef.current;
    const st = await apiJson(aiViewRef.current ? '/api/state?view=ai' : '/api/state', AppStatePayloadSchema);
    if (profileGenRef.current !== startProfileGen || stateSeqRef.current !== seq) return { st, pages: [] };
    setActiveApiProfile(st.profile);
    const tree = await apiJson('/api/tree', TreePayloadSchema);
    if (profileGenRef.current !== startProfileGen || stateSeqRef.current !== seq) return { st, pages: tree.pages };
    setters.setAppState(st);
    setters.setProgress(st.progress);
    setters.setBackgroundSyncs(st.backgroundSyncs ?? []);
    setters.setPages(tree.pages);
    setters.setWorkspaceNav(tree.workspaceNav ?? EMPTY_NAV);
    const nextLang = st.language === 'ru' ? 'ru' : 'en';
    if (i18n.language !== nextLang) await i18n.changeLanguage(nextLang);
    document.documentElement.lang = nextLang;
    return { st, pages: tree.pages };
  }, [i18n, setters, profileGenRef, stateSeqRef, aiViewRef]);

  const openPage = useOpenPageAction(setters, showError, refs);

  const toggleLanguage = useCallback(async () => {
    const startProfileGen = profileGenRef.current;
    const startNavGen = navGenRef.current;
    const startAiView = aiViewRef.current;
    const next = i18n.language === 'ru' ? 'en' : 'ru';
    try {
      await apiAction('/api/settings/language', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ language: next }),
      });
      if (profileGenRef.current !== startProfileGen) return;
      await i18n.changeLanguage(next);
      document.documentElement.lang = next;
      await loadStateAndTree();
      const expectedProfile = getActiveApiProfile();
      if (activePageIdRef.current && navGenRef.current === startNavGen) {
        const suffix = startAiView ? '?view=ai' : '';
        const refreshed = await apiJson(
          `/api/pages/${encodeURIComponent(activePageIdRef.current)}${suffix}`,
          PageDetailPayloadSchema,
        );
        if (
          expectedProfile &&
          profileGenRef.current === startProfileGen &&
          navGenRef.current === startNavGen &&
          aiViewRef.current === startAiView &&
          detailMatches(refreshed, expectedProfile, startAiView)
        ) {
          setters.setActiveDetail(refreshed);
        }
      }
    } catch (err) {
      showError(err);
    }
  }, [i18n, loadStateAndTree, activePageIdRef, aiViewRef, navGenRef, profileGenRef, setters, showError]);

  const syncActions = useSyncControlActions(setters, loadStateAndTree, showError);
  const resetAfterProfileSwitch = useResetAfterSwitch(setters, loadStateAndTree, refs);
  const openResolvedTarget = useOpenResolvedTarget({ resetAfterProfileSwitch, openPage, aiViewRef, showError });
  return { loadStateAndTree, openPage, openResolvedTarget, resetAfterProfileSwitch, toggleLanguage, ...syncActions };
};

type VaultActions = ReturnType<typeof useVaultActions>;

function hasAiPreview(route: AppRoute, entry: ReturnType<typeof currentLocation>['entry']) {
  return entry?.aiView === true || ('search' in route && new URLSearchParams(route.search).get('view') === 'ai');
}

async function restoreLocation(
  setters: VaultSetters,
  actions: VaultActions,
  refs: VaultRefs,
  boot: boolean,
  draftEntry?: NavigationEntry,
) {
  const profile = getActiveApiProfile();
  if (!profile) return;
  const { route: explicit, entry, rejected } = currentLocation(profile);
  const saved = boot && !rejected && window.location.pathname === '/' ? loadSavedRoute(profile) : null;
  const route = explicit ?? saved;
  const count = refs.pagesCountRef.current;
  if (!route) return openDefault(setters, refs, count, rejected);
  const aiView = refs.aiViewRef.current || hasAiPreview(route, entry);
  if (route.kind === 'view') {
    refs.aiViewRef.current = aiView;
    openView(route, setters, refs, true);
    return;
  }
  if (!draftEntry) setters.setActiveDetail(null);
  const pending = actions.openPage(route.id, {
    seedHistory: true,
    aiView,
    urlSuffix: (route.search ?? '') + (route.hash ?? ''),
  });
  const generation = refs.navGenRef.current;
  if ((await pending) || generation !== refs.navGenRef.current) return;
  if (draftEntry) refs.skipPopTargetRef.current = restoreDraftHistoryPosition(profile, draftEntry);
  else openDefault(setters, refs, count);
}

const useBootEffect = (
  setters: VaultSetters,
  actions: VaultActions,
  refs: VaultRefs,
  showError: (err: unknown) => void,
  draftEntry?: NavigationEntry,
) => {
  const { t } = useTranslation();
  const runBoot = useCallback(() => {
    setters.setBootLoading(true);
    setters.setBootError(null);
    const generation = refs.navGenRef.current;
    void actions
      .loadStateAndTree()
      .then(async ({ pages }) => {
        if (generation !== refs.navGenRef.current) return;
        refs.pagesCountRef.current = pages.length;
        const deepUrl = readInitialDeepLinkParam();
        if (deepUrl) {
          const hit = await fetchOfflineUrlTarget(deepUrl);
          if (generation !== refs.navGenRef.current) return;
          if (hit && (await actions.openResolvedTarget(hit, { seedHistory: true }))) return;
          toast.error(t('notionUrlNotFoundOffline'));
        }
        await restoreLocation(setters, actions, refs, true);
      })
      .catch((err: unknown) => {
        setters.setBootError(err instanceof Error ? err.message : String(err));
        showError(err);
      })
      .finally(() => setters.setBootLoading(false));
  }, [actions, setters, refs, showError, t]);
  const bootedRef = useRef(false);
  useEffect(() => {
    if (bootedRef.current) return;
    bootedRef.current = true;
    runBoot();
  }, [runBoot]);
  useEffect(() => {
    const onPop = () => {
      const skip = refs.skipPopTargetRef.current;
      refs.skipPopTargetRef.current = null;
      if (matchesSkipTarget(getActiveApiProfile() ?? '', skip)) return;
      void restoreLocation(setters, actions, refs, false, draftEntry);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, [setters, actions, refs, draftEntry]);
  return runBoot;
};

const useResetAfterSwitch = (
  setters: VaultSetters,
  loadStateAndTree: () => Promise<{ pages: PageSummary[] }>,
  refs: VaultRefs,
) =>
  useCallback(async () => {
    const profileGeneration = ++refs.profileGenRef.current;
    refs.lastSeenFinishedRef.current = '';
    refs.aiViewRef.current = false;
    startNavigation(setters, refs);
    setActiveApiProfile(null);
    setters.setActiveDetail(null);
    setters.setFilter('all');
    setters.setView('empty');
    await queryClient.cancelQueries();
    queryClient.clear();
    toast.dismiss();
    const { pages } = await loadStateAndTree();
    if (profileGeneration !== refs.profileGenRef.current) return;
    openDefault(setters, refs, pages.length, true);
    if (!pages.length) setters.setSettingsOpen(true);
  }, [loadStateAndTree, setters, refs]);

const useVaultRefs = () => ({
  activePageIdRef: useRef<string | null>(null),
  aiViewRef: useRef(new URLSearchParams(window.location.search).get('view') === 'ai'),
  viewRef: useRef<string>('empty'),
  pagesCountRef: useRef(0),
  navGenRef: useRef(0),
  profileGenRef: useRef(0),
  stateSeqRef: useRef(0),
  lastSeenFinishedRef: useRef(''),
  skipPopTargetRef: useRef<{ session: string; index: number } | null>(null),
});

export function useVaultApp() {
  const { t } = useTranslation();
  const state = useVaultCoreState();
  const updateStatus = useUpdateStatus(state.appState?.updateStatus);
  const { setters } = state;
  const { dark, toggleTheme } = useThemeSync();
  const refs = useVaultRefs();
  refs.activePageIdRef.current = state.activeDetail?.page.id ?? null;
  refs.pagesCountRef.current = state.pages.length;
  refs.viewRef.current = state.view;

  const showError = useCallback(
    (err: unknown, toastId?: string) => {
      const offline = Boolean(err && typeof err === 'object' && 'isOffline' in err && err.isOffline);
      toast.error(
        offline ? t('serverOffline') : err instanceof Error ? err.message : String(err),
        toastId ? { id: toastId } : undefined,
      );
    },
    [t],
  );

  const actions = useVaultActions(setters, showError, refs);
  const history = useRouteHistory(refs.navGenRef, setters.setPageLoading);
  const refreshDetail = (next: PageDetailPayload) => {
    const profile = getActiveApiProfile();
    if (
      profile &&
      next.page.id === refs.activePageIdRef.current &&
      detailMatches(next, profile, refs.aiViewRef.current)
    ) {
      setters.setActiveDetail(next);
    }
  };
  const retryBoot = useBootEffect(
    setters,
    actions,
    refs,
    showError,
    state.editing ? (history.entry ?? undefined) : undefined,
  );
  useSyncPolling({
    activeRunning: Boolean(state.progress?.running),
    hasBackgroundSyncs: state.backgroundSyncs.length > 0,
    autoSyncEnabled: (state.appState?.autoSyncMinutes ?? 0) > 0,
    viewRef: refs.viewRef,
    aiViewRef: refs.aiViewRef,
    activePageIdRef: refs.activePageIdRef,
    navGenRef: refs.navGenRef,
    profileGenRef: refs.profileGenRef,
    lastSeenFinishedRef: refs.lastSeenFinishedRef,
    setAppState: setters.setAppState,
    stateSeqRef: refs.stateSeqRef,
    setProgress: setters.setProgress,
    setBackgroundSyncs: setters.setBackgroundSyncs,
    setSyncTick: setters.setSyncTick,
    setActiveDetail: refreshDetail,
    loadStateAndTree: actions.loadStateAndTree,
    showError,
  });
  useKeyboardNav(setters.setSearchOpen, history.navigateHistory);

  const openTopView = (view: 'library' | 'privacy') => openView({ kind: 'view', view }, setters, refs, false);
  const openSyncMap = (tab?: 'errors' | 'changed') =>
    (({ route, replace }) => openView(route, setters, refs, replace))(syncMapNavTarget(state.view, history.entry, tab));

  return {
    ...state,
    ...actions,
    ...history,
    capturePageAction: () => capturePageAction(refs),
    updateStatus,
    setActiveDetail: refreshDetail,
    aiView: state.activeDetail?.aiView ?? refs.aiViewRef.current,
    retryBoot,
    dark,
    toggleTheme,
    openLibrary: () => openTopView('library'),
    openSyncMap,
    openPrivacy: () => openTopView('privacy'),
    showError,
  };
}
