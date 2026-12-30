import i18next from 'i18next';
import { toast } from 'sonner';
import { apiAction } from '@web/api/client.ts';

export async function openExternalUrl(url: string): Promise<void> {
  try {
    await apiAction('/api/open-external', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
    });
  } catch (err) {
    toast.error(err instanceof Error ? err.message : i18next.t('openUrlFailed'));
  }
}

export function isOfflineError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && 'isOffline' in err && err.isOffline === true);
}
