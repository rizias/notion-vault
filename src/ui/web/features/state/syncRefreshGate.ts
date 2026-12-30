import type { SyncProgress } from '../../api/schemas.ts';

export const LIVE_TREE_REFRESH_MS = 5_000;

export interface LiveTreeGateState {
  lastKey: string;
  lastRefreshAt: number;
  profileGen: number;
}

export const progressFingerprint = (p: SyncProgress): string =>
  `${p.runId ?? ''}:${p.completed}:${p.synced ?? 0}:${p.diverged}:${p.errors}:${p.inaccessible ?? 0}`;

export const shouldRefreshLiveTree = (
  p: SyncProgress,
  state: Pick<LiveTreeGateState, 'lastKey' | 'lastRefreshAt'>,
  now: number,
  isVisible: boolean,
): boolean => {
  if (!p.running || !isVisible || p.completed <= 0) return false;
  if (p.phase === 'db_rows') return false;
  if (progressFingerprint(p) === state.lastKey) return false;
  return now - state.lastRefreshAt >= LIVE_TREE_REFRESH_MS;
};
