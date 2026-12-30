import { BotOff, Database } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { apiAction } from '@web/api/client.ts';
import type { PageRowProperties, VaultUser } from '@web/api/schemas.ts';
import { Badge } from '@web/components/ui/badge.tsx';
import { DbCellValue } from '../database/DatabaseCells.tsx';

function PropertyValueRow({
  col,
  raw,
  isSecretCol,
  personIds,
  users,
  onToggleUserSecret,
  onOpenPage,
}: {
  col: PageRowProperties['schema'][string];
  raw: string;
  isSecretCol: boolean;
  personIds?: string[];
  users: VaultUser[];
  onToggleUserSecret?: (user: VaultUser) => void;
  onOpenPage: (id: string) => void;
}) {
  return (
    <div className="flex flex-col gap-1 py-0.5 sm:flex-row sm:items-start sm:gap-3">
      <div className="flex min-h-6 w-40 shrink-0 items-center gap-1.5 text-xs text-[var(--fg-muted)]">
        <span className="truncate" title={col.name}>
          {col.name}
        </span>
        {isSecretCol && (
          <Badge variant="destructive" className="px-1 py-0 text-[10px]">
            <BotOff className="h-2.5 w-2.5" />
          </Badge>
        )}
      </div>
      <div className="flex min-h-6 min-w-0 flex-1 items-center">
        <DbCellValue
          raw={raw}
          col={col}
          personIds={personIds}
          users={users}
          onToggleUserSecret={onToggleUserSecret}
          onOpenPage={onOpenPage}
          wrap
        />
      </div>
    </div>
  );
}

export function PagePropertiesPanel({
  rowProperties,
  aiView,
  onOpenPage,
  onRefresh,
}: {
  rowProperties: PageRowProperties;
  aiView: boolean;
  onOpenPage: (id: string) => Promise<unknown>;
  onRefresh: () => Promise<unknown>;
}) {
  const { t } = useTranslation();
  const secretSet = new Set(rowProperties.secretColumns);
  const entries = Object.entries(rowProperties.schema)
    .filter(([key, col]) => col.type !== 'title' && (rowProperties.properties[key] ?? '').trim() !== '')
    .map(([key, col]) => ({
      key,
      col,
      raw: rowProperties.properties[key] ?? '',
      isSecretCol: secretSet.has(key),
    }));
  if (entries.length === 0 && !rowProperties.databasePageId) return null;
  const toggleUserSecret = async (user: VaultUser) => {
    try {
      await apiAction(`/api/users/${encodeURIComponent(user.id)}/secret`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isSecret: !user.isSecret }),
      });
      await onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };
  return (
    <section
      id="page-properties"
      className="mb-5 flex flex-col gap-1.5 border-b border-[var(--border)] pb-4 text-[13px]"
    >
      {rowProperties.databasePageId && (
        <div className="mb-1 flex items-center gap-1.5 text-xs text-[var(--fg-muted)]">
          <Database className="h-3.5 w-3.5 shrink-0" />
          <a
            href={`/page/${encodeURIComponent(rowProperties.databasePageId)}`}
            className="hover:text-[var(--fg)] hover:underline"
            onClick={(e) => {
              e.preventDefault();
              void onOpenPage(rowProperties.databasePageId ?? '');
            }}
          >
            {rowProperties.databaseTitle}
          </a>
        </div>
      )}
      {entries.map((entry) => (
        <PropertyValueRow
          key={entry.key}
          col={entry.col}
          raw={entry.raw}
          isSecretCol={entry.isSecretCol}
          personIds={rowProperties.personIds[entry.key]}
          users={rowProperties.users}
          onToggleUserSecret={aiView ? undefined : (user) => void toggleUserSecret(user)}
          onOpenPage={(id) => void onOpenPage(id)}
        />
      ))}
      {entries.length === 0 && <div className="text-xs text-[var(--fg-muted)]">{t('dbEmptyRows')}</div>}
    </section>
  );
}
