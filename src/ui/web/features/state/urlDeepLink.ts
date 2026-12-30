import { useCallback } from 'react';
import type React from 'react';
import { apiAction, apiJson, getActiveApiProfile, setActiveApiProfile } from '@web/api/client.ts';
import { SearchPayloadSchema, SyncSummarySchema } from '@web/api/endpointSchemas.ts';
import { queryClient } from '@web/api/queryClient.ts';

export interface ResolvedPageTarget {
  id: string;
  profile?: string;
  viewId?: string;
  blockId?: string;
}

export interface NavHistoryOptions {
  fromHistory?: boolean;
  seedHistory?: boolean;
  preserveHistory?: boolean;
  urlSuffix?: string;
}

export const isPreservedSearchNav = (opts?: NavHistoryOptions): boolean =>
  Boolean(opts?.preserveHistory || opts?.seedHistory || opts?.fromHistory || opts?.urlSuffix);

export const pushNavHistory = (
  pageId: string,
  setters: { setNavStack: (next: string[]) => void; setNavIndex: (next: number) => void },
  navStackRef: React.MutableRefObject<string[]>,
  navIndexRef: React.MutableRefObject<number>,
  opts?: NavHistoryOptions,
): void => {
  if (opts?.preserveHistory) return;
  const targetPath = `/page/${encodeURIComponent(pageId)}`;
  if (opts?.seedHistory) {
    navStackRef.current = [pageId];
    navIndexRef.current = 0;
    setters.setNavStack([pageId]);
    setters.setNavIndex(0);
    const seedUrl = `${targetPath}${opts.urlSuffix ?? `${window.location.search}${window.location.hash}`}`;
    if (`${window.location.pathname}${window.location.search}${window.location.hash}` !== seedUrl) {
      window.history.replaceState({}, '', seedUrl);
    }
    window.dispatchEvent(new Event('nvault:urlchange'));
    return;
  }
  if (!opts?.fromHistory) {
    const trimmed = navStackRef.current.slice(0, navIndexRef.current + 1);
    const nextStack = trimmed[trimmed.length - 1] === pageId ? trimmed : [...trimmed, pageId];
    const nextIdx = nextStack.length - 1;
    navStackRef.current = nextStack;
    navIndexRef.current = nextIdx;
    setters.setNavStack(nextStack);
    setters.setNavIndex(nextIdx);
    const nextUrl = `${targetPath}${opts?.urlSuffix ?? ''}`;
    if (`${window.location.pathname}${window.location.search}${window.location.hash}` !== nextUrl) {
      window.history.pushState({}, '', nextUrl);
    }
    window.dispatchEvent(new Event('nvault:urlchange'));
    return;
  }
  if (window.location.pathname !== targetPath) {
    window.history.replaceState({}, '', `${targetPath}${window.location.search}${window.location.hash}`);
  }
  window.dispatchEvent(new Event('nvault:urlchange'));
};

export const buildTargetUrlSuffix = (target?: Pick<ResolvedPageTarget, 'viewId' | 'blockId'>): string => {
  const query = target?.viewId ? `?v=${encodeURIComponent(target.viewId)}` : '';
  const hash = target?.blockId ? `#block-${encodeURIComponent(target.blockId)}` : '';
  return `${query}${hash}`;
};

export const readInitialDeepLinkParam = (): string | null => {
  const val = new URLSearchParams(window.location.search).get('url')?.trim() ?? '';
  return val !== '' ? val : null;
};

export const fetchOfflineUrlTarget = async (rawNotionUrl: string): Promise<ResolvedPageTarget | null> => {
  const res = await apiJson(`/api/search?q=${encodeURIComponent(rawNotionUrl)}`, SearchPayloadSchema);
  const direct = res.results.find((item) => item.matchedByUrl);
  if (direct) return direct;
  const unsynced = res.unsyncedUrlTarget;
  if (!unsynced?.canFetch) return null;
  const summary = await apiJson(`/api/pages/${encodeURIComponent(unsynced.id)}/sync`, SyncSummarySchema, {
    method: 'POST',
  });
  return summary.errors === 0 ? unsynced : null;
};

export const switchProfileForTarget = async (
  targetProfile: string | undefined,
  currentProfile: string | null | undefined,
): Promise<boolean> => {
  if (!targetProfile || !currentProfile || targetProfile.toLowerCase() === currentProfile.toLowerCase()) {
    return false;
  }
  await queryClient.cancelQueries();
  await apiAction('/api/profiles/switch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: targetProfile }),
  });
  setActiveApiProfile(null);
  queryClient.clear();
  return true;
};

export const useOpenResolvedTarget = (params: {
  loadStateAndTree: () => Promise<unknown>;
  openPage: (
    pageId: string,
    opts?: { seedHistory?: boolean; aiView?: boolean; urlSuffix?: string },
  ) => Promise<boolean>;
  showError: (err: unknown) => void;
  profileGenRef: React.MutableRefObject<number>;
  navGenRef: React.MutableRefObject<number>;
  aiViewRef: React.MutableRefObject<boolean>;
}) => {
  const { loadStateAndTree, openPage, showError, profileGenRef, navGenRef, aiViewRef } = params;
  return useCallback(
    async (target: ResolvedPageTarget, opts?: { seedHistory?: boolean }): Promise<boolean> => {
      try {
        const switched = await switchProfileForTarget(target.profile, getActiveApiProfile());
        if (switched) {
          profileGenRef.current += 1;
          navGenRef.current += 1;
          await loadStateAndTree();
        }
        const urlSuffix = buildTargetUrlSuffix(target);
        return await openPage(target.id, { seedHistory: opts?.seedHistory, aiView: aiViewRef.current, urlSuffix });
      } catch (err) {
        showError(err);
        return false;
      }
    },
    [loadStateAndTree, openPage, showError, profileGenRef, navGenRef, aiViewRef],
  );
};
