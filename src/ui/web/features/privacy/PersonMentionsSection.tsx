import { useQuery } from '@tanstack/react-query';
import { ArrowUpRight, ChevronLeft, ChevronRight } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { apiJson } from '@web/api/client.ts';
import { type PersonMentionRole, PrivacyPersonPagesPayloadSchema } from '@web/api/privacySchemas.ts';
import { Badge } from '@web/components/ui/badge.tsx';
import { Button } from '@web/components/ui/button.tsx';
import { Input } from '@web/components/ui/input.tsx';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@web/components/ui/select.tsx';
import { useDebouncedValue } from './PrivacyTableState.tsx';

const PAGE_SIZE = 20;

const ROLE_LABEL_KEYS: Record<PersonMentionRole, string> = {
  text: 'privacyMentionRoleText',
  email: 'privacyMentionRoleEmail',
  table: 'privacyMentionRoleTable',
  author: 'privacyMentionRoleAuthor',
};

const parseRoleFilter = (raw: string): 'all' | PersonMentionRole =>
  raw === 'text' || raw === 'email' || raw === 'table' || raw === 'author' ? raw : 'all';

function MentionsPager(props: { page: number; total: number; onPageChange: (next: number) => void }) {
  const { t } = useTranslation();
  const maxPage = Math.max(1, Math.ceil(props.total / PAGE_SIZE));
  const from = props.total === 0 ? 0 : (props.page - 1) * PAGE_SIZE + 1;
  const to = Math.min(props.total, props.page * PAGE_SIZE);
  return (
    <div className="flex items-center justify-between gap-2 pt-1 text-[11px] text-[var(--fg-muted)]">
      <span className="tabular-nums">{t('privacyShowingRange', { from, to, total: props.total })}</span>
      {maxPage > 1 && (
        <div className="flex items-center gap-1">
          <Button
            size="icon-xs"
            variant="ghost"
            disabled={props.page <= 1}
            aria-label={t('privacyPagePrev')}
            onClick={() => props.onPageChange(Math.max(1, props.page - 1))}
          >
            <ChevronLeft className="h-3.5 w-3.5" />
          </Button>
          <span className="tabular-nums">
            {props.page}/{maxPage}
          </span>
          <Button
            size="icon-xs"
            variant="ghost"
            disabled={props.page >= maxPage}
            aria-label={t('privacyPageNext')}
            onClick={() => props.onPageChange(Math.min(maxPage, props.page + 1))}
          >
            <ChevronRight className="h-3.5 w-3.5" />
          </Button>
        </div>
      )}
    </div>
  );
}

function MentionsFiltersBar(props: {
  q: string;
  role: 'all' | PersonMentionRole;
  onQChange: (next: string) => void;
  onRoleChange: (next: 'all' | PersonMentionRole) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex items-center gap-1.5">
      <Input
        id="privacy-person-pages-search"
        value={props.q}
        placeholder={t('privacySearchPersonPages')}
        onChange={(e) => props.onQChange(e.target.value)}
      />
      <Select value={props.role} onValueChange={(v) => props.onRoleChange(parseRoleFilter(v))}>
        <SelectTrigger id="privacy-person-pages-role" className="w-28 shrink-0">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="all">{t('privacyMentionRoleAll')}</SelectItem>
          <SelectItem value="text">{t('privacyMentionRoleText')}</SelectItem>
          <SelectItem value="email">{t('privacyMentionRoleEmail')}</SelectItem>
          <SelectItem value="table">{t('privacyMentionRoleTable')}</SelectItem>
          <SelectItem value="author">{t('privacyMentionRoleAuthor')}</SelectItem>
        </SelectContent>
      </Select>
    </div>
  );
}

function MentionsListRows({
  items,
  onOpenPage,
}: {
  items: { id: string; title: string; roles: PersonMentionRole[] }[];
  onOpenPage: (id: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col gap-0.5">
      {items.map((p) => (
        <Button key={p.id} size="sm" variant="ghost" className="justify-between gap-2" onClick={() => onOpenPage(p.id)}>
          <span className="truncate">{p.title}</span>
          <span className="flex shrink-0 items-center gap-1">
            {p.roles.map((r) => (
              <Badge key={r} variant={r === 'email' ? 'warning' : 'outline'} size="micro">
                {t(ROLE_LABEL_KEYS[r])}
              </Badge>
            ))}
            <ArrowUpRight className="h-3 w-3 shrink-0" />
          </span>
        </Button>
      ))}
    </div>
  );
}

export function PersonMentionsSection({
  userId,
  totalHint,
  onOpenPage,
}: {
  userId: string;
  totalHint: number;
  onOpenPage: (pageId: string) => void;
}) {
  const { t } = useTranslation();
  const [q, setQ] = useState('');
  const [role, setRole] = useState<'all' | PersonMentionRole>('all');
  const [page, setPage] = useState(1);
  const debouncedQ = useDebouncedValue(q, 200);
  useEffect(() => {
    setQ('');
    setRole('all');
    setPage(1);
  }, [userId]);
  useEffect(() => {
    setPage(1);
  }, [debouncedQ, role]);
  const query = useQuery({
    queryKey: ['privacy', 'person-pages', userId, debouncedQ, role, page],
    queryFn: ({ signal }) => {
      const qs = new URLSearchParams({ q: debouncedQ, role, page: String(page), pageSize: String(PAGE_SIZE) });
      return apiJson(
        `/api/privacy/people/${encodeURIComponent(userId)}/pages?${qs.toString()}`,
        PrivacyPersonPagesPayloadSchema,
        { signal },
      );
    },
  });
  const items = query.data?.items ?? [];
  const total = query.data?.total ?? totalHint;
  if (totalHint === 0 && !query.data) return null;
  return (
    <div id="privacy-person-mentions" className="flex flex-col gap-2 border-t border-[var(--border)] pt-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-semibold">{t('privacyPagesMentioning')}</span>
        <Badge variant="outline" size="micro" className="tabular-nums">
          {total}
        </Badge>
      </div>
      <MentionsFiltersBar q={q} role={role} onQChange={setQ} onRoleChange={setRole} />
      {query.isPending && <div className="py-2 text-center text-xs text-[var(--fg-muted)]">{t('privacyLoading')}</div>}
      {query.isError && (
        <div className="flex items-center justify-between gap-2 text-xs text-[var(--c-red-fg)]">
          <span>{t('privacyLoadError')}</span>
          <Button size="sm" variant="ghost" onClick={() => void query.refetch()}>
            {t('privacyRetry')}
          </Button>
        </div>
      )}
      {!query.isPending && !query.isError && items.length === 0 && (
        <div className="py-2 text-center text-xs text-[var(--fg-muted)]">{t('privacyNoPersonPages')}</div>
      )}
      <MentionsListRows items={items} onOpenPage={onOpenPage} />
      <MentionsPager page={page} total={total} onPageChange={setPage} />
    </div>
  );
}
