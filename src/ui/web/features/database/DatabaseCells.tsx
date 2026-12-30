import { BotOff, CheckSquare, Square } from 'lucide-react';
import type React from 'react';
import { useTranslation } from 'react-i18next';
import type { DbSchemaCol, VaultUser } from '@web/api/schemas.ts';
import { Badge } from '@web/components/ui/badge.tsx';
import { Button } from '@web/components/ui/button.tsx';
import { cn } from '@web/lib/utils.ts';
import { openExternalUrl } from '../shared/openExternal.ts';

const ALLOWED_COLORS = new Set([
  'gray',
  'light_gray',
  'brown',
  'orange',
  'yellow',
  'green',
  'teal',
  'blue',
  'purple',
  'pink',
  'red',
]);

const userMapCache = new WeakMap<VaultUser[], { byId: Map<string, VaultUser>; byName: Map<string, VaultUser> }>();

const getUserMaps = (users: VaultUser[] | undefined) => {
  if (!users) return { byId: new Map<string, VaultUser>(), byName: new Map<string, VaultUser>() };
  const cached = userMapCache.get(users);
  if (cached) return cached;
  const next = {
    byId: new Map(users.map((u) => [u.id, u])),
    byName: new Map(users.map((u) => [u.name.trim().toLowerCase(), u])),
  };
  userMapCache.set(users, next);
  return next;
};

function PersonChips({
  raw,
  personIds,
  users,
  onToggleSecret,
}: {
  raw: string;
  personIds?: string[];
  users?: VaultUser[];
  onToggleSecret?: (user: VaultUser) => void;
}) {
  const { t } = useTranslation();
  const { byId, byName } = getUserMaps(users);
  const entries =
    personIds && personIds.length > 0
      ? personIds.map((uid) => {
          const user = byId.get(uid);
          return { key: uid, label: user?.name.trim() || uid, user };
        })
      : raw
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
          .map((name, idx) => ({ key: `${name}:${idx}`, label: name, user: byName.get(name.toLowerCase()) }));
  if (entries.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-1">
      {entries.map(({ key, label, user }) => {
        const isSecret = Boolean(user?.isSecret);
        const initial = label.charAt(0).toUpperCase();
        return (
          <Badge
            key={key}
            variant={isSecret ? 'secret' : 'neutral'}
            size="chip"
            className={cn(isSecret && 'is-secret')}
            data-person-chip={user?.id ?? label}
          >
            <span
              className={
                'inline-flex h-4 w-4 shrink-0 items-center justify-center ' +
                'rounded-full bg-[var(--bg-hover)] text-[10px] font-semibold leading-none'
              }
            >
              {initial}
            </span>
            <span className="leading-none">{label}</span>
            {isSecret && user?.pseudonym && (
              <Badge variant="destructive" size="micro" className="tabular-nums">
                {user.pseudonym}
              </Badge>
            )}
            {user && onToggleSecret && (
              <Button
                variant="ghost"
                size="icon-xs"
                data-toggle-person-secret={user.id}
                title={isSecret ? t('showPersonToAi') : t('hidePersonFromAi')}
                aria-label={isSecret ? t('showPersonToAi') : t('hidePersonFromAi')}
                onClick={() => onToggleSecret(user)}
              >
                <BotOff className={cn('h-3 w-3', isSecret ? 'text-[var(--secret-fg)]' : 'opacity-45')} />
              </Button>
            )}
          </Badge>
        );
      })}
    </div>
  );
}

function SelectPillsCell({ raw, col }: { raw: string; col?: DbSchemaCol }) {
  const colorMap = new Map(
    (col?.options ?? [])
      .filter((o) => o.name && o.color && ALLOWED_COLORS.has(o.color))
      .map((o) => [o.name, o.color ?? 'gray']),
  );
  const parts =
    col?.type === 'multi_select'
      ? raw
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : [raw];
  return (
    <div className="flex flex-wrap gap-1">
      {parts.map((part) => {
        const c = (colorMap.get(part) ?? 'gray').replaceAll('_', '-');
        return (
          <Badge key={part} size="sm" className={cn('border-0', `nv-color-${c}-background`, `nv-color-${c}`)}>
            {part}
          </Badge>
        );
      })}
    </div>
  );
}

const UrlCellValue = ({ raw, wrap }: { raw: string; wrap: boolean }) => (
  <a
    href={raw}
    title={raw}
    className={
      wrap
        ? 'text-[var(--accent)] hover:underline break-all'
        : 'block w-full truncate whitespace-nowrap text-[var(--accent)] hover:underline'
    }
    onClick={(e) => {
      e.preventDefault();
      void openExternalUrl(raw);
    }}
  >
    {raw}
  </a>
);

const INLINE_LINK_RE = /\[([^\]]+)\]\(((?:notion-page:|https?:\/\/)[^)\s]+)\)/g;

const INLINE_LINK_CLS =
  'text-[var(--accent)] underline decoration-[var(--accent)]/40 underline-offset-2 hover:decoration-current';

function RichTextCellValue({
  raw,
  wrap,
  onOpenPage,
}: {
  raw: string;
  wrap: boolean;
  onOpenPage?: (id: string) => void;
}) {
  const textCls = wrap ? 'block w-full whitespace-pre-wrap break-words' : 'block w-full truncate whitespace-nowrap';
  if (!raw.includes('](')) {
    return (
      <span className={textCls} title={!wrap ? raw : undefined}>
        {raw}
      </span>
    );
  }
  const nodes: React.ReactNode[] = [];
  let cursor = 0;
  for (const match of raw.matchAll(INLINE_LINK_RE)) {
    const start = match.index ?? 0;
    if (start > cursor) nodes.push(raw.slice(cursor, start));
    const label = match[1] ?? '';
    const href = match[2] ?? '';
    if (href.startsWith('notion-page:')) {
      const targetId = href.slice('notion-page:'.length);
      nodes.push(
        <a
          key={`${start}:${targetId}`}
          href={`/page/${encodeURIComponent(targetId)}`}
          className={INLINE_LINK_CLS}
          onClick={(e) => {
            e.preventDefault();
            onOpenPage?.(targetId);
          }}
        >
          {label}
        </a>,
      );
    } else {
      nodes.push(
        <a
          key={`${start}:${href}`}
          href={href}
          className={INLINE_LINK_CLS}
          onClick={(e) => {
            e.preventDefault();
            void openExternalUrl(href);
          }}
        >
          {label}
        </a>,
      );
    }
    cursor = start + match[0].length;
  }
  if (cursor < raw.length) nodes.push(raw.slice(cursor));
  return <span className={textCls}>{nodes}</span>;
}

const isPillColumn = (type: string): boolean => type === 'select' || type === 'status' || type === 'multi_select';

export function DbCellValue({
  raw,
  col,
  personIds,
  users,
  onToggleUserSecret,
  onOpenPage,
  wrap = true,
}: {
  raw: string;
  col?: DbSchemaCol;
  personIds?: string[];
  users?: VaultUser[];
  onToggleUserSecret?: (user: VaultUser) => void;
  onOpenPage?: (id: string) => void;
  wrap?: boolean;
}) {
  const type = col?.type ?? 'text';
  if (type === 'person' || type === 'people') {
    return <PersonChips raw={raw} personIds={personIds} users={users} onToggleSecret={onToggleUserSecret} />;
  }
  if (type === 'checkbox') {
    const checked = raw === 'true' || raw === 'Yes';
    return checked ? (
      <CheckSquare className="h-3.5 w-3.5 text-[var(--accent)]" />
    ) : (
      <Square className="h-3.5 w-3.5 text-[var(--fg-faint)]" />
    );
  }
  if (isPillColumn(type) && raw) return <SelectPillsCell raw={raw} col={col} />;
  if (type === 'url' && /^https?:\/\//i.test(raw)) return <UrlCellValue raw={raw} wrap={wrap} />;
  return <RichTextCellValue raw={raw} wrap={wrap} onOpenPage={onOpenPage} />;
}
