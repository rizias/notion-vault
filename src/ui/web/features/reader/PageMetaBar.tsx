import { BotOff, Lock, MessageSquare } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { PageDetail } from '@web/api/schemas.ts';
import { Badge } from '@web/components/ui/badge.tsx';
import { Button } from '@web/components/ui/button.tsx';
import { formatLocalDateTime } from '@web/lib/formatDate.ts';
import { StatusBadge } from '../shared/StatusBadge.tsx';

export function PageMetaBar({ page, commentCount = 0 }: { page: PageDetail; commentCount?: number }) {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  return (
    <div id="page-meta-strip" className="flex flex-wrap items-center gap-3 text-xs text-[var(--fg-muted)]">
      <StatusBadge syncStatus={page.syncStatus} isExcluded={page.isExcluded} />
      {page.isNotionLocked && (
        <Badge variant="outline">
          <Lock className="h-3 w-3" />
          {t('lockedInNotion')}
        </Badge>
      )}
      {page.isSecretLocked && (
        <Badge variant="destructive">
          <BotOff className="h-3 w-3" />
          {t('blockHiddenChip')}
        </Badge>
      )}
      {page.createdBy && (
        <span className="inline-flex items-center gap-1">
          {t('author')}: {page.createdBy}
          {page.createdBySecret && (
            <BotOff className="h-3 w-3 text-[var(--secret-fg)]" aria-label={t('blockHiddenChip')} />
          )}
        </span>
      )}
      {page.lastEditedBy && (
        <span className="inline-flex items-center gap-1">
          {t('editedBy')}: {page.lastEditedBy}
          {page.lastEditedBySecret && (
            <BotOff className="h-3 w-3 text-[var(--secret-fg)]" aria-label={t('blockHiddenChip')} />
          )}
        </span>
      )}
      {page.remoteCreatedAt && (
        <span>
          {t('created')}: {formatLocalDateTime(page.remoteCreatedAt, lang)}
        </span>
      )}
      {page.remoteEditedAt && (
        <span>
          {t('notionUpdated')}: {formatLocalDateTime(page.remoteEditedAt, lang)}
        </span>
      )}
      <span>
        {t('synced')}: {formatLocalDateTime(page.syncedAt, lang)}
      </span>
      {commentCount > 0 && (
        <Button
          variant="ghost"
          size="sm"
          className="gap-1 text-xs text-[var(--fg-muted)]"
          onClick={() =>
            (
              document.getElementById('page-discussions') ??
              document.querySelector('[data-block-comments-for]') ??
              document.getElementById('page-comments')
            )?.scrollIntoView({ behavior: 'smooth' })
          }
        >
          <MessageSquare className="h-3.5 w-3.5" />
          <span>{t('commentsCountBadge', { count: commentCount })}</span>
        </Button>
      )}
    </div>
  );
}
