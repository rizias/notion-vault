import { useTranslation } from 'react-i18next';
import { Button } from '@web/components/ui/button.tsx';
import { Card } from '@web/components/ui/card.tsx';

export function QueryLoadingBox({ className = '' }: { className?: string }) {
  const { t } = useTranslation();
  return (
    <div className={`flex items-center justify-center text-xs text-[var(--fg-muted)] ${className}`}>
      {t('privacyLoading')}
    </div>
  );
}

export function QueryErrorBox({
  message,
  onRetry,
  className = '',
}: {
  message?: string | null;
  onRetry: () => void;
  className?: string;
}) {
  const { t } = useTranslation();
  return (
    <div className={`flex flex-col items-center justify-center gap-2 text-xs text-[var(--fg-muted)] ${className}`}>
      <span>{t('privacyLoadError')}</span>
      {message && <span className="max-w-md break-all font-mono text-[11px]">{message}</span>}
      <Button size="sm" variant="ghost" onClick={onRetry}>
        {t('privacyRetry')}
      </Button>
    </div>
  );
}

export function QueryLoadingCard({ className = '' }: { className?: string }) {
  const { t } = useTranslation();
  return <Card className={`p-4 text-center text-xs text-[var(--fg-muted)] ${className}`}>{t('privacyLoading')}</Card>;
}

export function QueryErrorCard({
  message,
  onRetry,
  className = '',
}: {
  message?: string | null;
  onRetry: () => void;
  className?: string;
}) {
  return (
    <Card className={`p-4 ${className}`}>
      <QueryErrorBox message={message} onRetry={onRetry} />
    </Card>
  );
}
