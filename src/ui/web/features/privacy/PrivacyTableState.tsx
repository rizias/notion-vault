import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { FindingBoundaryMode, PrivacyFindingItem } from '@web/api/privacySchemas.ts';
import { Button } from '@web/components/ui/button.tsx';
import { TableCell, TableRow } from '@web/components/ui/table.tsx';

const BOUNDARY_KEYS: Record<FindingBoundaryMode, string> = {
  credentials: 'privacyBoundaryCredentials',
  full_url: 'privacyBoundaryFullUrl',
  full_value: 'privacyBoundaryFullValue',
  secret_only: 'privacyBoundarySecretOnly',
};

export const boundaryLabel = (t: (k: string) => string, mode: FindingBoundaryMode): string => t(BOUNDARY_KEYS[mode]);

export const FINDING_STATUS_META: Record<
  PrivacyFindingItem['status'],
  { variant: 'destructive' | 'success' | 'outline'; labelKey: string }
> = {
  confirmed: { variant: 'destructive', labelKey: 'privacyStatusBadgeHidden' },
  allowed: { variant: 'success', labelKey: 'privacyStatusBadgeAllowed' },
  pending: { variant: 'outline', labelKey: 'privacyStatusBadgePending' },
};

export const useDebouncedValue = <T,>(value: T, delayMs: number): T => {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(value), delayMs);
    return () => window.clearTimeout(timer);
  }, [value, delayMs]);
  return debounced;
};

export function PrivacyErrorBanner({ error, onRetry }: { error: string; onRetry: () => void }) {
  const { t } = useTranslation();
  return (
    <div
      className={
        'flex flex-wrap items-center justify-between gap-2 rounded-md border ' +
        'border-[var(--border)] bg-[var(--c-red-bg)] px-3 py-2 text-xs'
      }
    >
      <span className="break-all">
        {t('privacyLoadError')} {error}
      </span>
      <Button size="sm" variant="ghost" onClick={onRetry}>
        {t('privacyRetry')}
      </Button>
    </div>
  );
}

export function PrivacyTableStatusRow({
  colSpan,
  loading,
  error,
  emptyLabel,
  onRetry,
}: {
  colSpan: number;
  loading: boolean;
  error: string | null;
  emptyLabel: string;
  onRetry: () => void;
}) {
  const { t } = useTranslation();
  if (loading) {
    return (
      <TableRow>
        <TableCell colSpan={colSpan} className="py-6 text-center text-xs text-[var(--fg-muted)]">
          {t('privacyLoading')}
        </TableCell>
      </TableRow>
    );
  }
  if (error !== null) {
    return (
      <TableRow>
        <TableCell colSpan={colSpan} className="py-6 text-center text-xs text-[var(--fg-muted)]">
          <div className="flex flex-col items-center gap-2">
            <span>{t('privacyLoadError')}</span>
            <span className="max-w-md break-all font-mono text-[11px]">{error}</span>
            <Button size="sm" variant="ghost" onClick={onRetry}>
              {t('privacyRetry')}
            </Button>
          </div>
        </TableCell>
      </TableRow>
    );
  }
  return (
    <TableRow>
      <TableCell colSpan={colSpan} className="py-6 text-center text-xs text-[var(--fg-muted)]">
        {emptyLabel}
      </TableCell>
    </TableRow>
  );
}
