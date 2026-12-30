import { BotOff, Download, Eye } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { apiAction, getActiveApiProfile } from '@web/api/client.ts';
import type { AssetItem } from '@web/api/schemas.ts';
import { Badge } from '@web/components/ui/badge.tsx';
import { Button } from '@web/components/ui/button.tsx';
import { Separator } from '@web/components/ui/separator.tsx';

interface AssetsAndBacklinksProps {
  orphanAssets: AssetItem[];
  backlinks: { id: string; title: string }[];
  onOpenPage: (id: string) => void;
  onRefreshPage: () => Promise<void>;
}

function BacklinksSection({
  backlinks,
  onOpenPage,
}: {
  backlinks: { id: string; title: string }[];
  onOpenPage: (id: string) => void;
}) {
  const { t } = useTranslation();
  if (backlinks.length === 0) return null;
  return (
    <section>
      <Separator className="mb-4" />
      <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-[var(--fg-faint)]">{t('backlinks')}</h3>
      <div className="flex flex-col gap-1">
        {backlinks.map((b) => (
          <a
            key={b.id}
            href={`/page/${encodeURIComponent(b.id)}`}
            className="rounded px-2 py-1 text-xs text-[var(--accent)] hover:bg-[var(--bg-hover)]"
            onClick={(e) => {
              e.preventDefault();
              onOpenPage(b.id);
            }}
          >
            {b.title}
          </a>
        ))}
      </div>
    </section>
  );
}

export function AssetsAndBacklinks({ orphanAssets, backlinks, onOpenPage, onRefreshPage }: AssetsAndBacklinksProps) {
  const { t } = useTranslation();
  const profile = getActiveApiProfile();
  const profileSuffix = profile ? `?profile=${encodeURIComponent(profile)}` : '';
  if (orphanAssets.length === 0 && backlinks.length === 0) return null;

  const toggleAssetSecret = async (asset: AssetItem) => {
    try {
      await apiAction(`/api/assets/${encodeURIComponent(asset.id)}/secret`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isSecret: !asset.isSecret }),
      });
      await onRefreshPage();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="mt-8 flex flex-col gap-5">
      {orphanAssets.length > 0 && (
        <section>
          <Separator className="mb-4" />
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-[var(--fg-faint)]">{t('assets')}</h3>
          <div className="flex flex-col gap-1.5">
            {orphanAssets.map((a) => (
              <div
                key={a.id}
                className={
                  'flex flex-wrap items-center justify-between gap-2 rounded-md border ' +
                  'border-[var(--border)] px-3 py-1.5 text-xs'
                }
              >
                <div className="flex items-center gap-2 min-w-0">
                  <span className="truncate font-medium">{a.originalName || a.id}</span>
                  {a.isSecret && <Badge variant="destructive">{t('blockHiddenChip')}</Badge>}
                </div>
                <div className="flex items-center gap-1.5">
                  <Button size="sm" variant="ghost" asChild>
                    <a
                      href={`/api/assets/${encodeURIComponent(a.id)}${profileSuffix}`}
                      download={a.originalName || a.id}
                    >
                      <Download className="h-3 w-3" />
                      {t('download')}
                    </a>
                  </Button>
                  <Button size="sm" onClick={() => void toggleAssetSecret(a)}>
                    {a.isSecret ? <Eye className="h-3 w-3" /> : <BotOff className="h-3 w-3" />}
                    {a.isSecret ? t('showToAgent') : t('hideFromAgent')}
                  </Button>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}
      <BacklinksSection backlinks={backlinks} onOpenPage={onOpenPage} />
    </div>
  );
}
