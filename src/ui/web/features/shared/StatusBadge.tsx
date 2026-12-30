import { useTranslation } from 'react-i18next';
import { Badge } from '@web/components/ui/badge.tsx';

const STATUS_KEYS: Record<string, string> = {
  synced: 'statusSynced',
  edited: 'statusEdited',
  diverged: 'statusDiverged',
  error: 'statusError',
  inaccessible: 'statusInaccessible',
};

const variantFor = (status: string, excluded?: boolean) => {
  if (excluded) return 'default';
  if (status === 'synced') return 'success';
  if (status === 'edited' || status === 'diverged') return 'warning';
  if (status === 'error' || status === 'inaccessible') return 'destructive';
  return 'default';
};

interface StatusBadgeProps {
  syncStatus: string;
  isExcluded?: boolean;
}

export function StatusBadge({ syncStatus, isExcluded }: StatusBadgeProps) {
  const { t } = useTranslation();
  const key = isExcluded ? 'statusExcluded' : STATUS_KEYS[syncStatus];
  return <Badge variant={variantFor(syncStatus, isExcluded)}>{key ? t(key) : syncStatus}</Badge>;
}
