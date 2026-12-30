import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { apiAction, apiJson } from '@web/api/client.ts';
import { DiffApiResponseSchema, type DiffMode, DiffModeSchema } from '@web/api/endpointSchemas.ts';
import type { PageDetail } from '@web/api/schemas.ts';
import { QueryErrorBox, QueryLoadingBox } from '@web/components/QueryState.tsx';
import { Badge } from '@web/components/ui/badge.tsx';
import { Button } from '@web/components/ui/button.tsx';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@web/components/ui/dialog.tsx';
import { MergeDiffPane } from '@web/components/ui/merge-view.tsx';
import { Tabs, TabsList, TabsTrigger } from '@web/components/ui/tabs.tsx';

interface DiffDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  page: PageDetail | null;
  pageProfile?: string;
  dark: boolean;
  onResolved: () => Promise<void>;
  onResolveInEditor: (mergedDraft: string, revisionStamp?: string, profile?: string) => void;
}

interface DiffSnapshot {
  baseMarkdown: string;
  localMarkdown: string;
  remoteMarkdown: string;
  merged: string;
  hasConflicts: boolean;
  revisionStamp?: string;
  profile?: string;
}

const useDiffMergeState = (open: boolean, page: PageDetail | null, pageProfile?: string) => {
  const { t } = useTranslation();
  const query = useQuery<DiffSnapshot>({
    queryKey: ['page', 'diff', page?.id ?? null, pageProfile ?? null],
    enabled: open && Boolean(page),
    queryFn: async ({ signal }) => {
      if (!page) throw new Error('missing page');
      const headers = pageProfile ? { 'X-Vault-Profile': pageProfile } : undefined;
      const res = await apiJson(`/api/pages/${encodeURIComponent(page.id)}/diff`, DiffApiResponseSchema, {
        signal,
        ...(headers ? { headers } : {}),
      });
      if (pageProfile && res.profile && res.profile !== pageProfile) {
        throw new Error(t('diffProfileChangedError'));
      }
      return {
        baseMarkdown: res.baseMarkdown ?? page.baseMarkdown,
        localMarkdown: res.localMarkdown ?? page.localMarkdown,
        remoteMarkdown: res.remoteMarkdown ?? page.remoteMarkdown,
        merged: res.merge.merged,
        hasConflicts: res.merge.hasConflicts,
        revisionStamp: res.revisionStamp,
        profile: pageProfile ?? res.profile,
      };
    },
  });
  return {
    snapshot: query.data ?? null,
    loading: query.isPending && open && Boolean(page),
    error: query.isError ? (query.error instanceof Error ? query.error.message : String(query.error)) : null,
    retry: () => void query.refetch(),
  };
};

const diffLegendKey = (mode: DiffMode): string =>
  mode === 'local-remote'
    ? 'diffLegendLocalRemote'
    : mode === 'base-local'
      ? 'diffLegendBaseLocal'
      : 'diffLegendBaseRemote';

const resolveDiffAction = async (params: {
  page: PageDetail;
  action: 'keep-local' | 'reset-remote' | 'apply-merge';
  snapshot: DiffSnapshot;
  onSuccess: () => Promise<void>;
  onClose: () => void;
  successMsg: string;
}) => {
  const targetProfile = params.snapshot.profile;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (targetProfile) headers['X-Vault-Profile'] = targetProfile;
  await apiAction(`/api/pages/${encodeURIComponent(params.page.id)}/resolve`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      action: params.action,
      ...(params.snapshot.revisionStamp ? { expectedRevisionStamp: params.snapshot.revisionStamp } : {}),
      ...(targetProfile ? { expectedProfile: targetProfile } : {}),
      ...(params.action === 'apply-merge' ? { mergedMarkdown: params.snapshot.merged } : {}),
    }),
  });
  toast.success(params.successMsg);
  params.onClose();
  await params.onSuccess();
};

function DiffActionButtons(props: {
  ready: boolean;
  hasConflicts: boolean;
  onResolve: (action: 'keep-local' | 'reset-remote' | 'apply-merge') => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-wrap justify-end gap-2">
      <Button disabled={!props.ready} onClick={() => props.onResolve('keep-local')}>
        {t('keepLocal')}
      </Button>
      <Button disabled={!props.ready} onClick={() => props.onResolve('reset-remote')}>
        {t('resetRemote')}
      </Button>
      <Button variant="primary" disabled={!props.ready} onClick={() => props.onResolve('apply-merge')}>
        {props.hasConflicts ? t('openMergeInEditor') : t('applyMerge')}
      </Button>
      <Button variant="ghost" onClick={props.onClose}>
        {t('close')}
      </Button>
    </div>
  );
}

export function DiffDialog(props: DiffDialogProps) {
  const { open, onOpenChange, page, pageProfile, dark, onResolved, onResolveInEditor } = props;
  const { t } = useTranslation();
  const [mode, setMode] = useState<DiffMode>('local-remote');
  const { snapshot, loading, error, retry } = useDiffMergeState(open, page, pageProfile);
  const ready = snapshot !== null;
  const hasConflicts = snapshot?.hasConflicts ?? false;

  const resolve = async (action: 'keep-local' | 'reset-remote' | 'apply-merge') => {
    if (!page || !snapshot) return;
    if (action === 'apply-merge' && snapshot.hasConflicts) {
      onOpenChange(false);
      onResolveInEditor(snapshot.merged, snapshot.revisionStamp, snapshot.profile);
      return;
    }
    try {
      await resolveDiffAction({
        page,
        action,
        snapshot,
        onSuccess: onResolved,
        onClose: () => onOpenChange(false),
        successMsg: t('diffResolvedToast'),
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const original = snapshot ? (mode === 'local-remote' ? snapshot.remoteMarkdown : snapshot.baseMarkdown) : '';
  const modified = snapshot ? (mode === 'base-remote' ? snapshot.remoteMarkdown : snapshot.localMarkdown) : '';

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent id="diff-modal" className="w-[min(920px,95vw)]">
        <div className="flex flex-wrap items-center justify-between gap-2 pr-6">
          <div className="flex items-center gap-2">
            <DialogTitle>{t('diffTitle')}</DialogTitle>
            {hasConflicts && <Badge variant="warning">{t('diffConflictsWarn')}</Badge>}
          </div>
          <DialogDescription className="sr-only">{t('diffTooltip')}</DialogDescription>
          <Tabs
            value={mode}
            onValueChange={(v) => {
              const parsed = DiffModeSchema.safeParse(v);
              if (parsed.success) setMode(parsed.data);
            }}
          >
            <TabsList>
              <TabsTrigger value="local-remote">{t('diffLocalRemote')}</TabsTrigger>
              <TabsTrigger value="base-local">{t('diffBaseLocal')}</TabsTrigger>
              <TabsTrigger value="base-remote">{t('diffBaseRemote')}</TabsTrigger>
            </TabsList>
          </Tabs>
        </div>
        <div className="text-[11px] text-[var(--fg-muted)]" data-diff-legend>
          {t(diffLegendKey(mode))}
        </div>
        {loading && <QueryLoadingBox className="h-[52vh] rounded-md border border-[var(--border)]" />}
        {!loading && error !== null && (
          <QueryErrorBox
            message={error}
            onRetry={retry}
            className="h-[52vh] rounded-md border border-[var(--border)]"
          />
        )}
        {!loading && error === null && <MergeDiffPane original={original} modified={modified} dark={dark} />}
        <DiffActionButtons
          ready={ready}
          hasConflicts={hasConflicts}
          onResolve={(a) => void resolve(a)}
          onClose={() => onOpenChange(false)}
        />
      </DialogContent>
    </Dialog>
  );
}
