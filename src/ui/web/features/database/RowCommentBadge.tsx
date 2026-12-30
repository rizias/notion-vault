import { MessageSquare } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { DatabasePayload, RowCommentCount } from '@web/api/schemas.ts';
import { Badge } from '@web/components/ui/badge.tsx';
import { cn } from '@web/lib/utils.ts';

type DbRow = DatabasePayload['rows'][number];

export function RowCommentBadge({ counts, className }: { counts?: RowCommentCount; className?: string }) {
  const { t } = useTranslation();
  if (!counts || counts.total <= 0) return null;
  const hasOpen = counts.open > 0;
  const label = hasOpen ? counts.open : counts.total;
  const tooltip = hasOpen
    ? t('rowCommentsOpenTooltip', { open: counts.open, total: counts.total })
    : t('rowCommentsResolvedTooltip', { total: counts.total });
  return (
    <Badge
      variant="outline"
      size="micro"
      title={tooltip}
      aria-label={tooltip}
      data-row-comment-count={counts.total}
      data-row-open-comments={counts.open}
      className={cn(
        'shrink-0 gap-1 px-1.5 tabular-nums',
        hasOpen ? 'text-[var(--fg)]' : 'text-[var(--fg-muted)] opacity-70',
        className,
      )}
    >
      <MessageSquare className="h-2.5 w-2.5 shrink-0" />
      <span>{label}</span>
    </Badge>
  );
}

export function RowTitleLink({
  row,
  onOpenPage,
  className,
}: {
  row: DbRow;
  onOpenPage: (id: string) => void;
  className?: string;
}) {
  return row.pageId ? (
    <a
      href={`/page/${encodeURIComponent(row.pageId)}`}
      className={cn('font-medium leading-snug text-[var(--fg)] hover:text-[var(--accent)] hover:underline', className)}
      onClick={(e) => {
        e.preventDefault();
        onOpenPage(row.pageId ?? '');
      }}
    >
      {row.title}
    </a>
  ) : (
    <span className={cn('font-medium leading-snug', className)}>{row.title}</span>
  );
}
