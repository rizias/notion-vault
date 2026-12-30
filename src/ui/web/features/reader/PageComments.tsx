import { format, isValid, parseISO } from 'date-fns';
import { enUS, ru } from 'date-fns/locale';
import { CheckCircle2, ChevronDown, ChevronRight, MessageSquare, Quote } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { PageCommentItem, PageDiscussionItem } from '@web/api/schemas.ts';
import { Badge } from '@web/components/ui/badge.tsx';
import { Button } from '@web/components/ui/button.tsx';
import { Card } from '@web/components/ui/card.tsx';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@web/components/ui/collapsible.tsx';
import { Separator } from '@web/components/ui/separator.tsx';
import { Tabs, TabsList, TabsTrigger } from '@web/components/ui/tabs.tsx';
import { cn } from '@web/lib/utils.ts';

const formatCommentTime = (iso: string | null, lang: string): string => {
  if (!iso) return '';
  const parsed = parseISO(iso);
  if (!isValid(parsed)) return '';
  return format(parsed, 'd MMM yyyy, HH:mm', { locale: lang === 'ru' ? ru : enUS });
};

const isEditedComment = (comment: PageCommentItem): boolean => {
  if (!comment.createdAt || !comment.editedAt) return false;
  return Date.parse(comment.editedAt) > Date.parse(comment.createdAt) + 1000;
};

function CommentEntry({ comment }: { comment: PageCommentItem }) {
  const { t, i18n } = useTranslation();
  const displayName = comment.authorName?.trim() || t('unknownAuthor');
  const initial = displayName.charAt(0).toUpperCase();
  const isSecret = Boolean(comment.authorSecret);
  const timeText = formatCommentTime(comment.createdAt, i18n.language);
  return (
    <div className="flex gap-2.5">
      <span
        className={cn(
          'mt-0.5 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold',
          isSecret ? 'bg-[var(--secret-bg)] text-[var(--secret-fg)]' : 'bg-[var(--bg-hover)] text-[var(--fg)]',
        )}
      >
        {initial}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          <span className={cn('font-medium', isSecret && 'text-[var(--secret-fg)]')}>{displayName}</span>
          {isSecret && comment.authorPseudonym && (
            <Badge variant="destructive" size="micro" className="tabular-nums">
              {comment.authorPseudonym}
            </Badge>
          )}
          {timeText && <span className="text-[var(--fg-muted)]">{timeText}</span>}
          {isEditedComment(comment) && (
            <span className="text-[11px] text-[var(--fg-faint)]">({t('commentsEdited')})</span>
          )}
        </div>
        <div
          className="nv-prose prose prose-sm mt-1 max-w-none leading-relaxed [&>p]:my-0.5 [&>p]:p-0 [&>p]:text-[13.5px]"
          dangerouslySetInnerHTML={{ __html: comment.html }}
        />
      </div>
    </div>
  );
}

export function DiscussionThreadCard({ discussion }: { discussion: PageDiscussionItem }) {
  const { t } = useTranslation();
  return (
    <Card className="flex flex-col gap-3 p-3.5" data-discussion-id={discussion.id}>
      {discussion.context && (
        <div
          className={
            'flex items-start gap-2 rounded-sm border-l-2 border-[var(--c-yellow-fg)] ' +
            'bg-[var(--c-yellow-bg)] px-2.5 py-1.5 text-xs text-[var(--fg)]'
          }
        >
          <Quote className="mt-0.5 h-3 w-3 shrink-0 text-[var(--c-yellow-fg)]" />
          <span className="italic">{discussion.context}</span>
        </div>
      )}
      {discussion.resolved && (
        <div className="flex items-center gap-1 text-[11px] font-medium text-[var(--c-green-fg)]">
          <CheckCircle2 className="h-3.5 w-3.5" />
          {t('commentsResolvedBadge')}
        </div>
      )}
      <div className="flex flex-col gap-3">
        {discussion.comments.map((comment, idx) => (
          <div key={comment.id} className="flex flex-col gap-3">
            {idx > 0 && <Separator />}
            <CommentEntry comment={comment} />
          </div>
        ))}
      </div>
    </Card>
  );
}

export function BlockCommentsWidget({
  blockId,
  discussions,
}: {
  blockId: string;
  discussions: readonly PageDiscussionItem[];
}) {
  const { t } = useTranslation();
  const [resolvedOpen, setResolvedOpen] = useState(false);
  if (discussions.length === 0) return null;
  const openThreads = discussions.filter((d) => !d.resolved);
  const resolvedThreads = discussions.filter((d) => d.resolved);
  return (
    <div
      className="my-2 flex flex-col gap-2 border-l-2 border-[var(--border-strong)] pl-3"
      data-block-comments-for={blockId}
    >
      {openThreads.map((discussion) => (
        <DiscussionThreadCard key={discussion.id} discussion={discussion} />
      ))}
      {openThreads.length === 0 &&
        resolvedThreads.map((discussion) => <DiscussionThreadCard key={discussion.id} discussion={discussion} />)}
      {openThreads.length > 0 && resolvedThreads.length > 0 && (
        <Collapsible open={resolvedOpen} onOpenChange={setResolvedOpen}>
          <CollapsibleTrigger asChild>
            <Button variant="ghost" size="sm" className="gap-1.5 text-[var(--fg-muted)]">
              {resolvedOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
              <span>
                {t('commentsTabResolved')} ({resolvedThreads.length})
              </span>
            </Button>
          </CollapsibleTrigger>
          <CollapsibleContent className="mt-2 flex flex-col gap-2">
            {resolvedThreads.map((discussion) => (
              <DiscussionThreadCard key={discussion.id} discussion={discussion} />
            ))}
          </CollapsibleContent>
        </Collapsible>
      )}
    </div>
  );
}

export function PageComments({
  discussions,
  variant = 'bottom',
}: {
  discussions: readonly PageDiscussionItem[];
  variant?: 'top' | 'bottom';
}) {
  const { t } = useTranslation();
  const openThreads = discussions.filter((d) => !d.resolved);
  const resolvedThreads = discussions.filter((d) => d.resolved);
  const defaultTab = openThreads.length > 0 ? 'open' : 'resolved';
  const [tab, setTab] = useState<'open' | 'resolved'>(defaultTab);
  if (discussions.length === 0) return null;
  const effectiveTab =
    tab === 'open' && openThreads.length === 0
      ? 'resolved'
      : tab === 'resolved' && resolvedThreads.length === 0
        ? 'open'
        : tab;
  const shown = effectiveTab === 'open' ? openThreads : resolvedThreads;
  const totalComments = discussions.reduce((sum, d) => sum + d.comments.length, 0);
  const isTop = variant === 'top';
  const sectionCls = isTop ? 'mb-6 border-b border-[var(--border)] pb-5' : 'mt-10 border-t border-[var(--border)] pt-6';
  const heading = isTop ? t('commentsDiscussionsTitle') : t('commentsTitle');
  return (
    <section id={isTop ? 'page-discussions' : 'page-comments'} className={sectionCls}>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs font-semibold text-[var(--fg-muted)]">
          <MessageSquare className="h-3.5 w-3.5" />
          <span>{heading}</span>
          <Badge variant="outline">{totalComments}</Badge>
        </div>
        {resolvedThreads.length > 0 && (
          <Tabs value={effectiveTab} onValueChange={(v) => setTab(v === 'resolved' ? 'resolved' : 'open')}>
            <TabsList>
              <TabsTrigger value="open">
                {t('commentsTabOpen')} ({openThreads.length})
              </TabsTrigger>
              <TabsTrigger value="resolved">
                {t('commentsTabResolved')} ({resolvedThreads.length})
              </TabsTrigger>
            </TabsList>
          </Tabs>
        )}
      </div>
      <div className="flex flex-col gap-3">
        {shown.map((discussion) => (
          <DiscussionThreadCard key={discussion.id} discussion={discussion} />
        ))}
      </div>
    </section>
  );
}
