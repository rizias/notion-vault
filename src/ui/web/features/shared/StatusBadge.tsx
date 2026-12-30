import { useTranslation } from 'react-i18next';
import { Badge } from '@web/components/ui/badge.tsx';

const STATUS_KEYS: Record<string, string> = {
  deleted: 'statusDeleted',
  pending: 'statusPending',
  saved: 'statusSaved',
  synced: 'statusSynced',
  edited: 'statusEdited',
  diverged: 'statusDiverged',
  error: 'statusError',
  inaccessible: 'statusInaccessible',
};

const variantFor = (status: string) => {
  if (status === 'synced' || status === 'saved') return 'success';
  if (status === 'pending' || status === 'edited' || status === 'diverged') return 'warning';
  if (status === 'error' || status === 'inaccessible') return 'destructive';
  return 'default';
};

interface StatusBadgeProps {
  syncStatus: string;
  isExcluded?: boolean;
}

export function StatusBadge({ syncStatus, isExcluded }: StatusBadgeProps) {
  const { t } = useTranslation();
  const key = STATUS_KEYS[syncStatus];
  return (
    <>
      <Badge variant={variantFor(syncStatus)}>{key ? t(key) : syncStatus}</Badge>
      {isExcluded && <Badge>{t('statusExcluded')}</Badge>}
    </>
  );
}
