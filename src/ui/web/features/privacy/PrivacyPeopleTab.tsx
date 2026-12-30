import { useQuery } from '@tanstack/react-query';
import { ArrowUpRight, BotOff, ChevronLeft, ChevronRight, Eye, Plus, X } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { apiAction, apiJson } from '@web/api/client.ts';
import { PrivacyPeoplePayloadSchema, type PrivacyPersonItem } from '@web/api/privacySchemas.ts';
import { Badge } from '@web/components/ui/badge.tsx';
import { Button } from '@web/components/ui/button.tsx';
import { Card } from '@web/components/ui/card.tsx';
import { Input } from '@web/components/ui/input.tsx';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@web/components/ui/select.tsx';
import { Separator } from '@web/components/ui/separator.tsx';
import {
  Table,
  TableBody,
  TableCell,
  TableFrame,
  TableHead,
  TableHeader,
  TableRow,
} from '@web/components/ui/table.tsx';
import { PersonMentionsSection } from './PersonMentionsSection.tsx';
import { PrivacyErrorBanner, PrivacyTableStatusRow, useDebouncedValue } from './PrivacyTableState.tsx';

export interface PeopleFilterState {
  q: string;
  filter: string;
  page: number;
  pageSize: number;
}

function PersonAliasesEditor({
  person,
  onSaveAliases,
}: {
  person: PrivacyPersonItem;
  onSaveAliases: (userId: string, aliases: string[]) => void;
}) {
  const { t } = useTranslation();
  const [aliasInput, setAliasInput] = useState('');
  const addAlias = () => {
    const clean = aliasInput.trim();
    if (!clean) return;
    onSaveAliases(person.id, [...person.aliases, clean]);
    setAliasInput('');
  };
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-xs font-semibold">{t('privacyAliasesLabel')}</span>
      <div className="flex flex-wrap gap-1">
        {person.aliases.map((alias) => (
          <Badge key={alias} variant="outline" size="chip" className="gap-1 pr-0.5">
            <span>{alias}</span>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={alias}
              onClick={() =>
                onSaveAliases(
                  person.id,
                  person.aliases.filter((a) => a !== alias),
                )
              }
            >
              <X className="h-2.5 w-2.5" />
            </Button>
          </Badge>
        ))}
      </div>
      <div className="flex items-center gap-1.5">
        <Input
          id="privacy-alias-input"
          value={aliasInput}
          placeholder={t('privacyAliasPlaceholder')}
          onChange={(e) => setAliasInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') addAlias();
          }}
        />
        <Button id="privacy-alias-add" size="sm" onClick={addAlias}>
          <Plus className="h-3.5 w-3.5" />
          {t('privacyAddAlias')}
        </Button>
      </div>
    </div>
  );
}

function PersonDetailPanel(props: {
  person: PrivacyPersonItem;
  onToggleGlobal: (user: PrivacyPersonItem) => void;
  onSaveAliases: (userId: string, aliases: string[]) => void;
  onResetOverride: (pageId: string, userId: string) => void;
  onOpenPage: (pageId: string) => void;
  onOpenNamesakes: (name: string) => void;
}) {
  const { t } = useTranslation();
  const { person } = props;
  return (
    <Card id="privacy-person-detail" className="flex w-full shrink-0 flex-col gap-3 p-4 lg:w-96">
      <div className="flex flex-col gap-1">
        <div className="flex items-center justify-between gap-2">
          <strong className="truncate text-sm">{person.name || person.id}</strong>
          {person.pseudonym && <Badge variant={person.isSecret ? 'destructive' : 'outline'}>{person.pseudonym}</Badge>}
        </div>
        {person.email && <span className="truncate text-xs text-[var(--fg-muted)]">{person.email}</span>}
      </div>
      <Button
        id="privacy-person-toggle-global"
        variant={person.isSecret ? 'default' : 'primary'}
        size="md"
        onClick={() => props.onToggleGlobal(person)}
      >
        {person.isSecret ? <Eye className="h-3.5 w-3.5" /> : <BotOff className="h-3.5 w-3.5" />}
        {person.isSecret ? t('privacyGlobalShow') : t('privacyGlobalHide')}
      </Button>
      {person.hasNamesake && (
        <div
          className={
            'flex flex-col gap-1.5 rounded-md border border-[var(--c-yellow-fg)] ' +
            'bg-[var(--c-yellow-bg)] p-2.5 text-xs'
          }
        >
          <span>{t('privacyNamesakeAlert')}</span>
          <Button size="sm" variant="ghost" onClick={() => props.onOpenNamesakes(person.name)}>
            {t('privacyOpenNamesakeReview')}
          </Button>
        </div>
      )}
      <Separator />
      <PersonAliasesEditor person={person} onSaveAliases={props.onSaveAliases} />
      {person.localOverrides.length > 0 && (
        <div className="flex flex-col gap-1.5 border-t border-[var(--border)] pt-2">
          <span className="text-xs font-semibold">{t('privacyLocalOverridesLabel')}</span>
          {person.localOverrides.map((ov) => (
            <div key={ov.pageId} className="flex items-center justify-between gap-2 text-xs">
              <Button size="sm" variant="ghost" onClick={() => props.onOpenPage(ov.pageId)}>
                <span className="truncate">{ov.pageTitle}</span>
                <ArrowUpRight className="h-3 w-3" />
              </Button>
              <Button size="sm" variant="ghost" onClick={() => props.onResetOverride(ov.pageId, person.id)}>
                {t('privacyResetOverride')}
              </Button>
            </div>
          ))}
        </div>
      )}
      <PersonMentionsSection userId={person.id} totalHint={person.mentionCount} onOpenPage={props.onOpenPage} />
    </Card>
  );
}

const usePeopleActions = (load: () => Promise<void>, onChanged: () => Promise<unknown>) => {
  const run = async (work: () => Promise<void>) => {
    try {
      await work();
      await load();
      await onChanged();
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };
  return {
    toggleGlobal: (user: PrivacyPersonItem) =>
      run(() =>
        apiAction(`/api/users/${encodeURIComponent(user.id)}/secret`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ isSecret: !user.isSecret }),
        }),
      ),
    saveAliases: (userId: string, aliases: string[]) =>
      run(() =>
        apiAction(`/api/users/${encodeURIComponent(userId)}/aliases`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ aliases }),
        }),
      ),
    resetOverride: (pageId: string, userId: string) =>
      run(() =>
        apiAction(`/api/pages/${encodeURIComponent(pageId)}/user-override`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ userId, mode: 'inherit' }),
        }),
      ),
  };
};

function PeopleTable(props: {
  users: PrivacyPersonItem[];
  loading: boolean;
  error: string | null;
  selectedId: string | null;
  onRetry: () => void;
  onSelect: (id: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <TableFrame className="min-w-0 flex-1">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>{t('privacyTabPeople')}</TableHead>
            <TableHead className="w-28">ID</TableHead>
            <TableHead className="w-20 text-right">{t('privacyPagesMentioning')}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {props.users.map((u) => (
            <TableRow
              key={u.id}
              data-person-row={u.id}
              className={props.selectedId === u.id ? 'cursor-pointer bg-[var(--bg-hover)]' : 'cursor-pointer'}
              onClick={() => props.onSelect(u.id)}
            >
              <TableCell className="text-xs">
                <div className="flex flex-col gap-0.5">
                  <span className="font-medium">{u.name || u.id}</span>
                  {u.email && <span className="text-[11px] text-[var(--fg-muted)]">{u.email}</span>}
                </div>
              </TableCell>
              <TableCell>
                {u.isSecret && <Badge variant="destructive">{u.pseudonym ?? 'PERSON'}</Badge>}
                {!u.isSecret && u.hasNamesake && <Badge variant="outline">!</Badge>}
              </TableCell>
              <TableCell className="text-right text-xs text-[var(--fg-muted)]">{u.mentionCount}</TableCell>
            </TableRow>
          ))}
          {props.users.length === 0 && (
            <PrivacyTableStatusRow
              colSpan={3}
              loading={props.loading}
              error={props.error}
              emptyLabel={t('privacyNoPeople')}
              onRetry={props.onRetry}
            />
          )}
        </TableBody>
      </Table>
    </TableFrame>
  );
}

function PeoplePager(props: {
  filter: PeopleFilterState;
  total: number;
  loading: boolean;
  error: boolean;
  onFilterChange: (next: PeopleFilterState) => void;
}) {
  const { t } = useTranslation();
  const { filter, total, loading, error } = props;
  const from = total === 0 ? 0 : (filter.page - 1) * filter.pageSize + 1;
  const to = Math.min(total, filter.page * filter.pageSize);
  const maxPage = Math.max(1, Math.ceil(total / filter.pageSize));
  const summary =
    loading && total === 0
      ? t('privacyLoading')
      : error && total === 0
        ? t('privacyLoadError')
        : t('privacyShowingRange', { from, to, total });
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--fg-muted)]">
      <span>{summary}</span>
      <div className="flex items-center gap-2">
        <Button
          size="sm"
          variant="ghost"
          disabled={filter.page <= 1}
          onClick={() => props.onFilterChange({ ...filter, page: Math.max(1, filter.page - 1) })}
        >
          <ChevronLeft className="h-3.5 w-3.5" />
          {t('privacyPagePrev')}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={filter.page >= maxPage}
          onClick={() => props.onFilterChange({ ...filter, page: Math.min(maxPage, filter.page + 1) })}
        >
          {t('privacyPageNext')}
          <ChevronRight className="h-3.5 w-3.5" />
        </Button>
      </div>
    </div>
  );
}

function PeopleToolbar(props: { filter: PeopleFilterState; onFilterChange: (next: PeopleFilterState) => void }) {
  const { t } = useTranslation();
  const { filter } = props;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Input
        id="privacy-people-search"
        className="max-w-xs"
        value={filter.q}
        placeholder={t('privacySearchPeople')}
        onChange={(e) => props.onFilterChange({ ...filter, q: e.target.value, page: 1 })}
      />
      <Select value={filter.filter} onValueChange={(v) => props.onFilterChange({ ...filter, filter: v, page: 1 })}>
        <SelectTrigger id="privacy-people-filter" className="w-40">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="all">{t('privacyPeopleFilterAll')}</SelectItem>
          <SelectItem value="hidden">{t('privacyPeopleFilterHidden')}</SelectItem>
          <SelectItem value="mentioned">{t('privacyPeopleFilterMentioned')}</SelectItem>
        </SelectContent>
      </Select>
    </div>
  );
}

export function PrivacyPeopleTab({
  filter,
  onFilterChange,
  onOpenPage,
  onOpenNamesakes,
  onChanged,
}: {
  filter: PeopleFilterState;
  onFilterChange: (next: PeopleFilterState) => void;
  onOpenPage: (pageId: string) => void;
  onOpenNamesakes: (name: string) => void;
  onChanged: () => Promise<unknown>;
}) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const debouncedQ = useDebouncedValue(filter.q, 250);
  const query = useQuery({
    queryKey: ['privacy', 'people', debouncedQ, filter.filter, filter.page, filter.pageSize],
    queryFn: ({ signal }) => {
      const qs = new URLSearchParams({
        q: debouncedQ,
        filter: filter.filter,
        page: String(filter.page),
        pageSize: String(filter.pageSize),
      });
      return apiJson(`/api/privacy/people?${qs.toString()}`, PrivacyPeoplePayloadSchema, { signal });
    },
  });
  const users = query.data?.users ?? [];
  const total = query.data?.total ?? 0;
  const errorMsg = query.isError ? (query.error instanceof Error ? query.error.message : String(query.error)) : null;
  const reload = async () => {
    await query.refetch();
  };
  const actions = usePeopleActions(reload, onChanged);
  const selected = users.find((u) => u.id === selectedId) ?? null;
  return (
    <div id="privacy-people-tab" className="flex flex-col gap-3">
      <PeopleToolbar filter={filter} onFilterChange={onFilterChange} />
      {errorMsg !== null && users.length > 0 && <PrivacyErrorBanner error={errorMsg} onRetry={() => void reload()} />}
      <div className="flex flex-col gap-4 lg:flex-row lg:items-start">
        <PeopleTable
          users={users}
          loading={query.isPending}
          error={errorMsg}
          selectedId={selectedId}
          onRetry={() => void reload()}
          onSelect={setSelectedId}
        />
        {selected && (
          <PersonDetailPanel
            person={selected}
            onToggleGlobal={(u) => void actions.toggleGlobal(u)}
            onSaveAliases={(id, aliases) => void actions.saveAliases(id, aliases)}
            onResetOverride={(pid, uid) => void actions.resetOverride(pid, uid)}
            onOpenPage={onOpenPage}
            onOpenNamesakes={onOpenNamesakes}
          />
        )}
      </div>
      <PeoplePager
        filter={filter}
        total={total}
        loading={query.isPending}
        error={query.isError}
        onFilterChange={onFilterChange}
      />
    </div>
  );
}
