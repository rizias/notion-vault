import { useEffect, useRef } from 'react';
import { toast } from 'sonner';
import { apiJson, getActiveApiProfile } from '@web/api/client.ts';
import { SyncStatusPayloadSchema } from '@web/api/endpointSchemas.ts';
import {
  type AppStatePayload,
  AppStatePayloadSchema,
  type BackgroundSyncItem,
  type PageDetailPayload,
  PageDetailPayloadSchema,
  type SyncProgress,
} from '@web/api/schemas.ts';
import {
  LIVE_TREE_REFRESH_MS,
  type LiveTreeGateState,
  progressFingerprint,
  shouldRefreshLiveTree,
} from './syncRefreshGate.ts';

const shouldRefreshActivePage = (ctx: {
  startPageId: string | null;
  view: string;
  profileGenRef: React.MutableRefObject<number>;
  navGenRef: React.MutableRefObject<number>;
  startProfileGen: number;
  startNavGen: number;
}): boolean =>
  Boolean(ctx.startPageId) &&
  ctx.view === 'page' &&
  ctx.profileGenRef.current === ctx.startProfileGen &&
  ctx.navGenRef.current === ctx.startNavGen;

const isNewSyncCompletion = (
  progress: SyncProgress,
  lastSeenFinishedRef: React.MutableRefObject<string>,
  activeRunning: boolean,
): boolean => {
  const finKey = progress.finishedAt ? `${progress.runId ?? ''}:${progress.finishedAt}` : '';
  const isNew = !progress.running && finKey !== '' && finKey !== lastSeenFinishedRef.current;
  if (isNew) lastSeenFinishedRef.current = finKey;
  return isNew || (activeRunning && !progress.running);
};

export interface SyncPollingOptions {
  activeRunning: boolean;
  hasBackgroundSyncs: boolean;
  autoSyncEnabled: boolean;
  viewRef: React.MutableRefObject<string>;
  aiViewRef: React.MutableRefObject<boolean>;
  activePageIdRef: React.MutableRefObject<string | null>;
  navGenRef: React.MutableRefObject<number>;
  profileGenRef: React.MutableRefObject<number>;
  lastSeenFinishedRef: React.MutableRefObject<string>;
  setAppState: (next: AppStatePayload) => void;
  stateSeqRef: React.MutableRefObject<number>;
  setProgress: (next: SyncProgress) => void;
  setBackgroundSyncs: (next: BackgroundSyncItem[]) => void;
  setSyncTick: React.Dispatch<React.SetStateAction<number>>;
  setActiveDetail: (next: PageDetailPayload) => void;
  loadStateAndTree: () => Promise<unknown>;
  showError: (err: unknown, toastId?: string) => void;
}

const matchesExpectedProfile = (expected: string | null, actual?: string): boolean =>
  !expected || !actual || actual === expected;

const refreshActivePageAfterSync = async (
  opts: SyncPollingOptions,
  snap: { startPageId: string | null; startProfileGen: number; startNavGen: number; startAiView: boolean },
  isDisposed: () => boolean,
): Promise<void> => {
  const canRefresh = shouldRefreshActivePage({
    startPageId: snap.startPageId,
    view: opts.viewRef.current,
    profileGenRef: opts.profileGenRef,
    navGenRef: opts.navGenRef,
    startProfileGen: snap.startProfileGen,
    startNavGen: snap.startNavGen,
  });
  if (!canRefresh) return;
  const expectedProfile = getActiveApiProfile();
  const suffix = snap.startAiView ? '?view=ai' : '';
  const refreshed = await apiJson(
    `/api/pages/${encodeURIComponent(snap.startPageId ?? '')}${suffix}`,
    PageDetailPayloadSchema,
  );
  const unchanged =
    !isDisposed() &&
    opts.profileGenRef.current === snap.startProfileGen &&
    opts.navGenRef.current === snap.startNavGen &&
    opts.aiViewRef.current === snap.startAiView;
  if (unchanged && matchesExpectedProfile(expectedProfile, refreshed.profile)) {
    opts.setActiveDetail(refreshed);
  }
};

const maybeRefreshLiveTree = async (
  opts: SyncPollingOptions,
  gateRef: React.MutableRefObject<LiveTreeGateState>,
  progress: SyncProgress,
  startProfileGen: number,
): Promise<void> => {
  if (gateRef.current.profileGen !== startProfileGen) {
    gateRef.current = { lastKey: '', lastRefreshAt: 0, profileGen: startProfileGen };
  }
  const now = Date.now();
  const isVisible = document.visibilityState === 'visible';
  const refreshTree = shouldRefreshLiveTree(progress, gateRef.current, now, isVisible);
  const refreshCards =
    progress.phase === 'db_rows' &&
    progress.running &&
    isVisible &&
    progressFingerprint(progress) !== gateRef.current.lastKey &&
    now - gateRef.current.lastRefreshAt >= LIVE_TREE_REFRESH_MS;
  if (!refreshTree && !refreshCards) return;
  gateRef.current = { lastKey: progressFingerprint(progress), lastRefreshAt: now, profileGen: startProfileGen };
  opts.setSyncTick((n) => n + 1);
  if (refreshTree) {
    await opts.loadStateAndTree();
    return;
  }
  const seq = opts.stateSeqRef.current;
  const state = await apiJson(opts.aiViewRef.current ? '/api/state?view=ai' : '/api/state', AppStatePayloadSchema);
  if (
    opts.profileGenRef.current === startProfileGen &&
    opts.stateSeqRef.current === seq &&
    state.profile === getActiveApiProfile()
  )
    opts.setAppState(state);
};

const runPollCycle = async (
  opts: SyncPollingOptions,
  gateRef: React.MutableRefObject<LiveTreeGateState>,
  isDisposed: () => boolean,
  fast: boolean,
): Promise<boolean> => {
  const snap = {
    startProfileGen: opts.profileGenRef.current,
    startNavGen: opts.navGenRef.current,
    startPageId: opts.activePageIdRef.current,
    startAiView: opts.aiViewRef.current,
  };
  try {
    const suffix = snap.startAiView ? '&view=ai' : '';
    const status = await apiJson('/api/sync/status?lite=1' + suffix, SyncStatusPayloadSchema);
    if (isDisposed() || opts.profileGenRef.current !== snap.startProfileGen) return true;
    opts.setProgress(status.progress);
    opts.setBackgroundSyncs(status.backgroundSyncs ?? []);
    if (!isNewSyncCompletion(status.progress, opts.lastSeenFinishedRef, opts.activeRunning)) {
      await maybeRefreshLiveTree(opts, gateRef, status.progress, snap.startProfileGen);
      return true;
    }
    gateRef.current = { lastKey: '', lastRefreshAt: Date.now(), profileGen: snap.startProfileGen };
    opts.setSyncTick((n) => n + 1);
    await opts.loadStateAndTree();
    await refreshActivePageAfterSync(opts, snap, isDisposed);
    const lastErr = status.progress.recentErrors.at(-1);
    if (lastErr) toast.error(lastErr);
    return true;
  } catch (err) {
    if (fast && !isDisposed()) opts.showError(err, 'sync-poll-error');
    return false;
  }
};

export const useSyncPolling = (opts: SyncPollingOptions): void => {
  const { activeRunning, hasBackgroundSyncs, autoSyncEnabled } = opts;
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const liveTreeGateRef = useRef<LiveTreeGateState>({ lastKey: '', lastRefreshAt: 0, profileGen: 0 });
  useEffect(() => {
    const fast = activeRunning || hasBackgroundSyncs;
    if (!fast && !autoSyncEnabled) return;
    let disposed = false;
    let timer: number | undefined;
    let errStreak = 0;
    const baseDelayMs = fast ? 1_000 : 15_000;
    const scheduleNext = () => {
      if (disposed) return;
      const delayMs = errStreak === 0 ? baseDelayMs : Math.min(30_000, baseDelayMs * 2 ** Math.min(errStreak, 5));
      timer = window.setTimeout(() => void tick(), delayMs);
    };
    const tick = async () => {
      const ok = await runPollCycle(optsRef.current, liveTreeGateRef, () => disposed, fast);
      errStreak = ok ? 0 : errStreak + 1;
      scheduleNext();
    };
    scheduleNext();
    return () => {
      disposed = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [activeRunning, hasBackgroundSyncs, autoSyncEnabled]);
};
