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
  seedHistory?: boolean;
  preserveHistory?: boolean;
  urlSuffix?: string;
  aiView?: boolean;
  cameFromPrivacy?: boolean;
}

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
  return true;
};

export const useOpenResolvedTarget = (params: {
  resetAfterProfileSwitch: () => Promise<void>;
  openPage: (pageId: string, opts?: NavHistoryOptions) => Promise<boolean>;
  showError: (err: unknown) => void;
  aiViewRef: React.MutableRefObject<boolean>;
}) => {
  const { resetAfterProfileSwitch, openPage, showError, aiViewRef } = params;
  return useCallback(
    async (target: ResolvedPageTarget, opts?: { seedHistory?: boolean }): Promise<boolean> => {
      try {
        const aiView = aiViewRef.current;
        const switched = await switchProfileForTarget(target.profile, getActiveApiProfile());
        if (switched) await resetAfterProfileSwitch();
        if (target.profile && target.profile.toLowerCase() !== getActiveApiProfile()?.toLowerCase()) return false;
        const urlSuffix = buildTargetUrlSuffix(target);
        return await openPage(target.id, {
          seedHistory: switched || opts?.seedHistory,
          aiView,
          urlSuffix,
        });
      } catch (err) {
        showError(err);
        return false;
      }
    },
    [resetAfterProfileSwitch, openPage, showError, aiViewRef],
  );
};
