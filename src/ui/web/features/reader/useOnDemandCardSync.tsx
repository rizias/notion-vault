import { Loader2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { apiAction } from '@web/api/client.ts';
import type { PageDetailPayload } from '@web/api/schemas.ts';

export function OnDemandLoadingBar({ loading }: { loading: boolean }) {
  const { t } = useTranslation();
  if (!loading) return null;
  return (
    <div id="card-ondemand-loading" className="mb-4 flex items-center gap-2 text-xs text-[var(--fg-muted)]">
      <Loader2 className="h-3.5 w-3.5 animate-spin" />
      <span>{t('cardLoadingOnDemand')}</span>
    </div>
  );
}

export const useOnDemandCardSync = (
  page: PageDetailPayload['page'],
  aiView: boolean,
  onRefreshState: () => Promise<unknown>,
  onRefreshPage: (id: string) => Promise<unknown>,
) => {
  const [loading, setLoading] = useState(false);
  const autoFetchedRef = useRef<Set<string>>(new Set());
  const refreshStateRef = useRef(onRefreshState);
  const refreshPageRef = useRef(onRefreshPage);
  refreshStateRef.current = onRefreshState;
  refreshPageRef.current = onRefreshPage;
  useEffect(() => {
    if (!page.needsOnDemandSync || aiView || autoFetchedRef.current.has(page.id)) {
      setLoading(false);
      return;
    }
    autoFetchedRef.current.add(page.id);
    let cancelled = false;
    setLoading(true);
    void apiAction(`/api/pages/${encodeURIComponent(page.id)}/sync`, { method: 'POST' })
      .then(async () => {
        if (!cancelled) {
          await refreshStateRef.current();
          await refreshPageRef.current(page.id);
        }
      })
      .catch(() => void 0)
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      setLoading(false);
    };
  }, [page.id, page.needsOnDemandSync, aiView]);
  return loading;
};
