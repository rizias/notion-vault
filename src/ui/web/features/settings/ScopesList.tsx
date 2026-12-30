import { BotOff, Loader2, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { apiAction } from '@web/api/client.ts';
import { DbDepthSchema, type PageSummary, type ScopeItem } from '@web/api/schemas.ts';
import { Badge } from '@web/components/ui/badge.tsx';
import { Button } from '@web/components/ui/button.tsx';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@web/components/ui/select.tsx';

interface ScopesListProps {
  scopes: ScopeItem[];
  pages: PageSummary[];
  onChanged: () => Promise<unknown>;
}

function ScopeRowItem(props: {
  scope: ScopeItem;
  root: PageSummary | undefined;
  busy: boolean;
  onChangeDepth: (next: string) => void;
  onToggleLock: () => void;
  onRemove: () => void;
}) {
  const { t } = useTranslation();
  const locked = Boolean(props.root?.isSecretLocked);
  const title = props.scope.label || props.root?.title || props.scope.rootPageId;
  return (
    <div
      data-scope-row={props.scope.id}
      className="flex items-center justify-between gap-3 rounded-md border border-[var(--border)] px-3 py-2 text-xs"
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <span className="truncate font-medium" title={title}>
          {title}
        </span>
        {locked && (
          <Badge variant="destructive" className="shrink-0">
            {t('blockHiddenChip')}
          </Badge>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {props.busy && <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--fg-muted)]" />}
        <Select value={props.scope.dbDepth} disabled={props.busy} onValueChange={props.onChangeDepth}>
          <SelectTrigger className="w-[190px]">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">{t('depthAll')}</SelectItem>
            <SelectItem value="smart">{t('depthSmart')}</SelectItem>
            <SelectItem value="recent_days">{t('depthRecent')}</SelectItem>
            <SelectItem value="table_only">{t('depthTable')}</SelectItem>
          </SelectContent>
        </Select>
        <Button size="sm" onClick={props.onToggleLock}>
          <BotOff className="h-3 w-3" />
          {locked ? t('showToAgent') : t('scopeLockBtn')}
        </Button>
        <Button size="sm" variant="ghost" onClick={props.onRemove}>
          <Trash2 className="h-3 w-3" />
          {t('removeScope')}
        </Button>
      </div>
    </div>
  );
}

export function ScopesList({ scopes, pages, onChanged }: ScopesListProps) {
  const { t } = useTranslation();
  const [updatingId, setUpdatingId] = useState<string | null>(null);
  const byId = new Map(pages.map((p) => [p.id, p]));

  const toggleScopeLock = async (rootId: string, locked: boolean) => {
    try {
      await apiAction(`/api/pages/${encodeURIComponent(rootId)}/secret-lock`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ lock: locked ? 'none' : 'branch' }),
      });
      await onChanged();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const changeScopeDepth = async (id: string, rawDepth: string) => {
    const parsed = DbDepthSchema.safeParse(rawDepth);
    if (!parsed.success) return;
    setUpdatingId(id);
    try {
      await apiAction(`/api/scopes/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dbDepth: parsed.data }),
      });
      toast.success(t('scopeDepthUpdated'));
      await onChanged();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setUpdatingId(null);
    }
  };

  const removeScope = async (id: string) => {
    try {
      await apiAction(`/api/scopes/${encodeURIComponent(id)}`, { method: 'DELETE' });
      await onChanged();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  if (scopes.length === 0) return null;

  return (
    <div className="flex flex-col gap-1.5">
      {scopes.map((scope) => {
        const root = byId.get(scope.rootPageId);
        return (
          <ScopeRowItem
            key={scope.id}
            scope={scope}
            root={root}
            busy={updatingId === scope.id}
            onChangeDepth={(next) => void changeScopeDepth(scope.id, next)}
            onToggleLock={() => void toggleScopeLock(scope.rootPageId, Boolean(root?.isSecretLocked))}
            onRemove={() => void removeScope(scope.id)}
          />
        );
      })}
    </div>
  );
}
