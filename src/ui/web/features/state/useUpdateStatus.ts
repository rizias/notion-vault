import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { TFunction } from 'i18next';
import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { apiJson } from '@web/api/client.ts';
import { type UpdateStatus, UpdateStatusPayloadSchema } from '@web/api/schemas.ts';

const QUERY_KEY = ['app', 'update-status'];
const TOAST_ID = 'update-status';

export function formatUpdateBanner(status: UpdateStatus, t: TFunction): string | null {
  switch (status.kind) {
    case 'none':
      return null;
    case 'local-build-newer':
      return t('localBuildNewerBanner');
    case 'npm-release':
      return t('npmReleaseBanner', status);
    default: {
      const _exhaustive: never = status;
      return _exhaustive;
    }
  }
}

function useUpdateToast(status: UpdateStatus): void {
  const { t } = useTranslation();
  const previous = useRef<string | null>(null);
  const key =
    status.kind === 'npm-release' ? `npm-release:${status.currentVersion}->${status.latestVersion}` : status.kind;
  const message = formatUpdateBanner(status, t);
  useEffect(() => {
    if (message === null) {
      previous.current = null;
      toast.dismiss(TOAST_ID);
      return;
    }
    if (previous.current === key && !toast.getToasts().some((item) => item.id === TOAST_ID)) return;
    previous.current = key;
    toast.info(message, { id: TOAST_ID, classNames: { title: 'text-pretty' } });
  }, [key, message]);
}

export function useUpdateStatus(initialStatus: UpdateStatus | undefined): UpdateStatus {
  const queryClient = useQueryClient();
  const { data } = useQuery({
    queryKey: QUERY_KEY,
    queryFn: () => apiJson('/api/state?updates=1', UpdateStatusPayloadSchema),
    refetchInterval: 60_000,
    refetchOnWindowFocus: true,
    enabled: initialStatus !== undefined,
  });
  useEffect(() => {
    if (initialStatus !== undefined) queryClient.setQueryData(QUERY_KEY, { updateStatus: initialStatus });
  }, [initialStatus, queryClient]);
  const status: UpdateStatus = data?.updateStatus ?? initialStatus ?? { kind: 'none' };
  useUpdateToast(status);
  return status;
}
