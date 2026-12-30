import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { apiAction, apiJson, getActiveApiProfile, setActiveApiProfile } from '@web/api/client.ts';
import { queryClient } from '@web/api/queryClient.ts';
import { SyncStatusPayloadSchema } from '@web/api/endpointSchemas.ts';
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
  clearPersistedNav,
  loadSavedView,
  persistPageSelection,
  restoreSavedPageSearch,
  saveLastView,
} from './uiPersistence.ts';
import {
  fetchOfflineUrlTarget,
  isPreservedSearchNav,
  pushNavHistory,
  readInitialDeepLinkParam,
  useOpenResolvedTarget,
} from './urlDeepLink.ts';
import { useKeyboardNav, useThemeSync } from './useShellEffects.ts';
import { useSyncPolling } from './useSyncPolling.ts';

export type ActiveView = 'empty' | 'page' | 'library' | 'sync-map' | 'privacy';
export type SidebarFilter = 'all' | 'favorites' | 'recent' | 'changed' | 'errors';

const LAST_PAGE_KEY = 'nv-last-page-id';
const EMPTY_NAV: WorkspaceNav = { favoriteIds: [], sharedRootIds: [], privateRootIds: [] };

const getInitialPageIdFromUrl = (): string | null => {
  const m = /^\/page\/([^/]+)/.exec(window.location.pathname);
  return m?.[1] ? decodeURIComponent(m[1]) : null;
};

const useVaultCoreState = () => {
  const [appState, setAppState] = useState<AppStatePayload | null>(null);
  const [pages, setPages] = useState<PageSummary[]>([]);
  const [workspaceNav, setWorkspaceNav] = useState<WorkspaceNav>(EMPTY_NAV);
  const [view, setView] = useState<ActiveView>('empty');
  const [activeDetail, setActiveDetail] = useState<PageDetailPayload | null>(null);
  const [editing, setEditing] = useState(false);
  const [filter, setFilter] = useState<SidebarFilter>('all');
  const [navStack, setNavStack] = useState<string[]>([]);
  const [navIndex, setNavIndex] = useState(-1);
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
      setNavStack,
      setNavIndex,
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
    navStack,
    navIndex,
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

const useSyncControlActions = (
  setters: VaultSetters,
  loadStateAndTree: () => Promise<unknown>,
  showError: (err: unknown) => void,
) => {
  const { t } = useTranslation();
  const startAsyncSync = useCallback(
    async (force = false) => {
      try {
        const res = await apiJson(`/api/sync?async=1${force ? '&force=1' : ''}`, SyncStatusPayloadSchema, {
          method: 'POST',
        });
        setters.setProgress(res.progress);
        setters.setBackgroundSyncs(res.backgroundSyncs ?? []);
      } catch (err) {
        showError(err);
      }
    },
    [setters, showError],
  );
  const stopSync = useCallback(async () => {
    try {
      await apiAction('/api/sync/cancel', { method: 'POST' });
      toast.info(t('syncStoppedToast'));
      await loadStateAndTree();
    } catch (err) {
      showError(err);
    }
  }, [loadStateAndTree, showError, t]);
  const stopBackgroundSync = useCallback(
    async (profileName: string) => {
      try {
        const res = await apiJson('/api/sync/cancel', SyncStatusPayloadSchema, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ profile: profileName }),
        });
        setters.setBackgroundSyncs(res.backgroundSyncs ?? []);
        toast.info(t('syncStoppedToast'));
      } catch (err) {
        showError(err);
      }
    },
    [setters, showError, t],
  );
  return { startAsyncSync, stopSync, stopBackgroundSync };
};

const useOpenPageAction = (
  setters: VaultSetters,
  showError: (err: unknown) => void,
  navGenRef: React.MutableRefObject<number>,
  profileGenRef: React.MutableRefObject<number>,
  navStackRef: React.MutableRefObject<string[]>,
  navIndexRef: React.MutableRefObject<number>,
) => {
  const { t } = useTranslation();
  return useCallback(
    async (
      pageId: string,
      opts?: {
        fromHistory?: boolean;
        seedHistory?: boolean;
        preserveHistory?: boolean;
        aiView?: boolean;
        urlSuffix?: string;
      },
    ): Promise<boolean> => {
      const startProfileGen = profileGenRef.current;
      const startNavGen = ++navGenRef.current;
      const expectedProfile = getActiveApiProfile();
      const timer = setTimeout(() => {
        if (profileGenRef.current === startProfileGen && navGenRef.current === startNavGen) {
          setters.setPageLoading(true);
        }
      }, 150);
      try {
        const suffix = opts?.aiView ? '?view=ai' : '';
        const detail = await apiJson(`/api/pages/${encodeURIComponent(pageId)}${suffix}`, PageDetailPayloadSchema);
        if (profileGenRef.current !== startProfileGen || navGenRef.current !== startNavGen) return false;
        if (expectedProfile && detail.profile && detail.profile !== expectedProfile) {
          toast.error(t('profileMismatchError'));
          return false;
        }
        const viewedAt = detail.page.viewedAt ?? new Date().toISOString();
        setters.setActiveDetail(detail);
        setters.setPages((prev) => prev.map((p) => (p.id === pageId ? { ...p, viewedAt } : p)));
        setters.setEditing(false);
        setters.setView('page');
        pushNavHistory(pageId, setters, navStackRef, navIndexRef, opts);
        persistPageSelection(pageId, isPreservedSearchNav(opts));
        return true;
      } catch (err) {
        if (profileGenRef.current === startProfileGen && navGenRef.current === startNavGen) showError(err);
        return false;
      } finally {
        clearTimeout(timer);
        if (profileGenRef.current === startProfileGen && navGenRef.current === startNavGen) {
          setters.setPageLoading(false);
        }
      }
    },
    [setters, showError, navGenRef, profileGenRef, navStackRef, navIndexRef, t],
  );
};

const useVaultActions = (
  setters: VaultSetters,
  showError: (err: unknown) => void,
  refs: {
    activePageIdRef: React.MutableRefObject<string | null>;
    aiViewRef: React.MutableRefObject<boolean>;
    navGenRef: React.MutableRefObject<number>;
    profileGenRef: React.MutableRefObject<number>;
    stateSeqRef: React.MutableRefObject<number>;
    navStackRef: React.MutableRefObject<string[]>;
    navIndexRef: React.MutableRefObject<number>;
  },
) => {
  const { activePageIdRef, aiViewRef, navGenRef, profileGenRef, stateSeqRef, navStackRef, navIndexRef } = refs;
  const { i18n } = useTranslation();
  const loadStateAndTree = useCallback(async () => {
    const startProfileGen = profileGenRef.current;
    const seq = ++stateSeqRef.current;
    const st = await apiJson('/api/state', AppStatePayloadSchema);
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
    if (st.updateAvailable) toast.info(i18n.t('updateAvailableBanner'), { id: 'update-available' });
    return { st, pages: tree.pages };
  }, [i18n, setters, profileGenRef, stateSeqRef]);

  const openPage = useOpenPageAction(setters, showError, navGenRef, profileGenRef, navStackRef, navIndexRef);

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
          profileGenRef.current === startProfileGen &&
          navGenRef.current === startNavGen &&
          aiViewRef.current === startAiView &&
          (!expectedProfile || !refreshed.profile || refreshed.profile === expectedProfile)
        ) {
          setters.setActiveDetail(refreshed);
        }
      }
    } catch (err) {
      showError(err);
    }
  }, [i18n, loadStateAndTree, activePageIdRef, aiViewRef, navGenRef, profileGenRef, setters, showError]);

  const syncActions = useSyncControlActions(setters, loadStateAndTree, showError);
  const openResolvedTarget = useOpenResolvedTarget({ ...refs, loadStateAndTree, openPage, showError });
  return { loadStateAndTree, openPage, openResolvedTarget, toggleLanguage, ...syncActions };
};

const tryBootDeepLink = async (
  actions: ReturnType<typeof useVaultActions>,
  notifyMissing: () => void,
): Promise<boolean> => {
  const deepUrl = readInitialDeepLinkParam();
  if (!deepUrl) return false;
  const hit = await fetchOfflineUrlTarget(deepUrl);
  if (hit && (await actions.openResolvedTarget(hit, { seedHistory: true }))) return true;
  notifyMissing();
  window.history.replaceState({}, '', '/');
  return false;
};

const useBootEffect = (
  setters: VaultSetters,
  actions: ReturnType<typeof useVaultActions>,
  showError: (err: unknown) => void,
) => {
  const { t } = useTranslation();
  const runBoot = useCallback(() => {
    setters.setBootLoading(true);
    setters.setBootError(null);
    void actions
      .loadStateAndTree()
      .then(async ({ pages: loaded }) => {
        if (await tryBootDeepLink(actions, () => toast.error(t('notionUrlNotFoundOffline')))) return;
        const urlId = getInitialPageIdFromUrl();
        const savedId = localStorage.getItem(LAST_PAGE_KEY);
        const savedView = loadSavedView();
        const match = (id: string | null) => (id && loaded.some((p) => p.id === id) ? id : null);
        if (urlId) {
          if (await actions.openPage(urlId, { seedHistory: true })) return;
          window.history.replaceState({}, '', '/');
        }
        if (loaded.length > 0 && (savedView === 'library' || savedView === 'privacy' || savedView === 'sync-map')) {
          setters.setView(savedView);
          return;
        }
        const targetId = match(savedId);
        if (targetId) {
          restoreSavedPageSearch(targetId);
          if (await actions.openPage(targetId, { seedHistory: true })) return;
        }
        setters.setView(loaded.length > 0 ? 'library' : 'empty');
      })
      .catch((err: unknown) => {
        setters.setBootError(err instanceof Error ? err.message : String(err));
        showError(err);
      })
      .finally(() => setters.setBootLoading(false));
  }, [actions, setters, showError, t]);
  const bootedRef = useRef(false);
  useEffect(() => {
    if (bootedRef.current) return;
    bootedRef.current = true;
    runBoot();
  }, [runBoot]);
  return runBoot;
};

const usePopstateNav = (
  setters: VaultSetters,
  pagesCountRef: React.MutableRefObject<number>,
  openPage: ReturnType<typeof useVaultActions>['openPage'],
  navStackRef: React.MutableRefObject<string[]>,
  navIndexRef: React.MutableRefObject<number>,
) => {
  useEffect(() => {
    const onPop = () => {
      const pageId = getInitialPageIdFromUrl();
      if (!pageId) {
        setters.setEditing(false);
        setters.setView(pagesCountRef.current > 0 ? 'library' : 'empty');
        return;
      }
      const existingIdx = navStackRef.current.indexOf(pageId);
      if (existingIdx !== -1) {
        navIndexRef.current = existingIdx;
        setters.setNavIndex(existingIdx);
      }
      void openPage(pageId, { fromHistory: true });
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, [openPage, setters, pagesCountRef, navStackRef, navIndexRef]);
};

const useResetAfterSwitch = (
  setters: VaultSetters,
  loadStateAndTree: ReturnType<typeof useVaultActions>['loadStateAndTree'],
  refs: {
    profileGenRef: React.MutableRefObject<number>;
    navGenRef: React.MutableRefObject<number>;
    lastSeenFinishedRef: React.MutableRefObject<string>;
    navStackRef: React.MutableRefObject<string[]>;
    navIndexRef: React.MutableRefObject<number>;
  },
) =>
  useCallback(async () => {
    refs.profileGenRef.current += 1;
    refs.navGenRef.current += 1;
    refs.lastSeenFinishedRef.current = '';
    refs.navStackRef.current = [];
    refs.navIndexRef.current = -1;
    setActiveApiProfile(null);
    await queryClient.cancelQueries();
    queryClient.clear();
    toast.dismiss();
    localStorage.removeItem(LAST_PAGE_KEY);
    clearPersistedNav();
    setters.setActiveDetail(null);
    setters.setEditing(false);
    setters.setDiffOpen(false);
    setters.setHistoryOpen(false);
    setters.setSearchOpen(false);
    setters.setNavStack([]);
    setters.setNavIndex(-1);
    setters.setFilter('all');
    const { pages: nextPages } = await loadStateAndTree();
    window.history.replaceState({}, '', '/');
    setters.setView(nextPages.length > 0 ? 'library' : 'empty');
    if (nextPages.length === 0) setters.setSettingsOpen(true);
  }, [loadStateAndTree, setters, refs]);

const useVaultRefs = () => ({
  activePageIdRef: useRef<string | null>(null),
  aiViewRef: useRef(false),
  viewRef: useRef<string>('empty'),
  pagesCountRef: useRef(0),
  navGenRef: useRef(0),
  profileGenRef: useRef(0),
  stateSeqRef: useRef(0),
  lastSeenFinishedRef: useRef(''),
  navStackRef: useRef<string[]>([]),
  navIndexRef: useRef(-1),
});

export function useVaultApp() {
  const { t } = useTranslation();
  const state = useVaultCoreState();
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
  const navigateHistory = useCallback(
    (delta: -1 | 1) => {
      const nextIdx = refs.navIndexRef.current + delta;
      const targetId = refs.navStackRef.current[nextIdx];
      if (!targetId) return;
      refs.navIndexRef.current = nextIdx;
      setters.setNavIndex(nextIdx);
      void actions.openPage(targetId, { fromHistory: true, aiView: refs.aiViewRef.current });
    },
    [setters, actions.openPage, refs],
  );

  const retryBoot = useBootEffect(setters, actions, showError);
  usePopstateNav(setters, refs.pagesCountRef, actions.openPage, refs.navStackRef, refs.navIndexRef);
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
    setProgress: setters.setProgress,
    setBackgroundSyncs: setters.setBackgroundSyncs,
    setSyncTick: setters.setSyncTick,
    setActiveDetail: setters.setActiveDetail,
    loadStateAndTree: actions.loadStateAndTree,
    showError,
  });
  useKeyboardNav(setters.setSearchOpen, navigateHistory);
  const resetAfterProfileSwitch = useResetAfterSwitch(setters, actions.loadStateAndTree, refs);

  const openTopView = (next: 'library' | 'sync-map' | 'privacy') => {
    refs.navGenRef.current += 1;
    state.setEditing(false);
    saveLastView(next);
    if (window.location.pathname !== '/') window.history.replaceState({}, '', '/');
    state.setView(next);
  };

  return {
    ...state,
    ...actions,
    aiViewRef: refs.aiViewRef,
    retryBoot,
    dark,
    toggleTheme,
    canGoBack: state.navIndex > 0,
    canGoForward: state.navIndex >= 0 && state.navIndex < state.navStack.length - 1,
    navigateHistory,
    openLibrary: () => openTopView('library'),
    openSyncMap: () => openTopView('sync-map'),
    openPrivacy: () => openTopView('privacy'),
    showError,
    resetAfterProfileSwitch,
  };
}
