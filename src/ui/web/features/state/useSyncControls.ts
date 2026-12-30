import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { apiAction, apiJson } from '@web/api/client.ts';
import { SyncStatusPayloadSchema } from '@web/api/endpointSchemas.ts';
import type { BackgroundSyncItem, SyncProgress } from '@web/api/schemas.ts';

interface SyncControlSetters {
  setProgress: (next: SyncProgress) => void;
  setBackgroundSyncs: (next: BackgroundSyncItem[]) => void;
}

export const useSyncControlActions = (
  setters: SyncControlSetters,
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
