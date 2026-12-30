import { Square } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { BackgroundSyncItem, SyncProgress } from '@web/api/schemas.ts';
import { Button } from '@web/components/ui/button.tsx';
import { Card } from '@web/components/ui/card.tsx';
import { Progress } from '@web/components/ui/progress.tsx';
import { formatElapsed, formatSyncRateAndEta } from '@web/lib/formatDate.ts';

interface LiveSyncBoxProps {
  progress: SyncProgress | null;
  backgroundSyncs?: BackgroundSyncItem[];
  onOpenPage: (id: string) => void;
  onStop: () => Promise<void>;
  onStopBackground?: (profile: string) => Promise<void>;
}

function ActiveSyncCard(props: {
  progress: SyncProgress;
  onOpenPage: (id: string) => void;
  onStop: () => Promise<void>;
}) {
  const { t, i18n } = useTranslation();
  const { progress } = props;
  const total = Math.max(progress.totalQueued, 0);
  const pct = total > 0 ? Math.min(100, Math.round((progress.completed / total) * 100)) : 0;
  const etaDone = progress.phaseStartedAt ? (progress.phaseCompleted ?? progress.completed) : progress.completed;
  const etaStart = progress.phaseStartedAt ?? progress.startedAt;
  const actualRemaining = Math.max(0, total - progress.completed);
  const { ratePerMin, etaLabel } = formatSyncRateAndEta(etaDone, etaDone + actualRemaining, etaStart, i18n.language);
  const remaining = actualRemaining;
  const phaseLabel = progress.phase === 'db_rows' ? t('syncPhaseDbRows') : t('syncPhasePages');
  const syncedCount = progress.synced ?? Math.max(0, progress.completed - progress.skipped - progress.errors);
  const currentExists = progress.currentPageExists;
  const label = progress.currentPageTitle || progress.currentPageId || '';

  return (
    <Card id="live-sync-box" className="mb-2 flex flex-col gap-1.5 p-2 text-[11px]">
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-[var(--fg)]">
          {progress.completed}/{total} ({pct}%) · {formatElapsed(progress.startedAt, i18n.language)}
        </span>
        <Button size="xs" variant="destructive" onClick={() => void props.onStop()}>
          <Square className="fill-current" />
          {t('stopSyncBtn')}
        </Button>
      </div>
      <Progress value={pct} />
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10px] text-[var(--fg-muted)]">
        <span>{phaseLabel}</span>
        <span>
          {t('remaining')}: {remaining}
        </span>
        <span>
          {t('syncSyncedShort')}: {syncedCount}
        </span>
        <span>
          {t('skipped')}: {progress.skipped}
        </span>
        {ratePerMin !== null && <span>{t('syncRatePerMin', { rate: ratePerMin })}</span>}
        {etaLabel && <span>{t('syncEta', { eta: etaLabel })}</span>}
      </div>
      {label && (
        <div className="truncate text-[var(--fg-muted)]">
          {t('currentlySyncing')}{' '}
          {currentExists && progress.currentPageId ? (
            <a
              href={`/page/${encodeURIComponent(progress.currentPageId)}`}
              className="text-[var(--accent)] hover:underline"
              onClick={(e) => {
                e.preventDefault();
                props.onOpenPage(progress.currentPageId ?? '');
              }}
            >
              {label}
            </a>
          ) : (
            <span>
              {label}
              {currentExists === false && ` (${t('newPageBadge')})`}
            </span>
          )}
        </div>
      )}
    </Card>
  );
}

export function LiveSyncBox({
  progress,
  backgroundSyncs = [],
  onOpenPage,
  onStop,
  onStopBackground,
}: LiveSyncBoxProps) {
  const { t } = useTranslation();
  const hasActive = Boolean(progress?.running);
  if (!hasActive && backgroundSyncs.length === 0) return null;

  return (
    <div className="flex flex-col gap-1.5">
      {hasActive && progress && <ActiveSyncCard progress={progress} onOpenPage={onOpenPage} onStop={onStop} />}
      {backgroundSyncs.length > 0 && (
        <Card id="background-syncs-box" className="mb-2 flex flex-col gap-1.5 p-2 text-[11px]">
          {backgroundSyncs.map((item) => {
            const total = Math.max(item.progress.totalQueued, 0);
            const pct = total > 0 ? Math.min(100, Math.round((item.progress.completed / total) * 100)) : 0;
            return (
              <div key={item.profile} data-bg-sync-profile={item.profile} className="flex flex-col gap-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate font-medium text-[var(--fg)]">
                    {t('backgroundSyncLabel')}: {item.profile} ({item.progress.completed}/{total})
                  </span>
                  {onStopBackground && (
                    <Button size="xs" variant="destructive" onClick={() => void onStopBackground(item.profile)}>
                      <Square className="fill-current" />
                      {t('stopSyncBtn')}
                    </Button>
                  )}
                </div>
                <Progress value={pct} />
              </div>
            );
          })}
        </Card>
      )}
    </div>
  );
}
