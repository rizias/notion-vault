import { ChevronDown, Crosshair } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { apiAction, apiJson } from '@web/api/client.ts';
import { UndoResponseSchema } from '@web/api/endpointSchemas.ts';
import type { FindingItem, SecretPhraseItem } from '@web/api/schemas.ts';
import { Badge } from '@web/components/ui/badge.tsx';
import { Button } from '@web/components/ui/button.tsx';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@web/components/ui/collapsible.tsx';
import type { LocateRequest } from './locateSnippet.ts';

interface SecretsBannersProps {
  pageId: string;
  findings: FindingItem[];
  secretPhrases?: SecretPhraseItem[];
  onLocateSnippet?: (target: LocateRequest) => void;
  onChanged: () => Promise<void>;
}

function FindingLineSnippet({ finding }: { finding: FindingItem }) {
  const { t } = useTranslation();
  const kindLabel = t(`secretKind_${finding.kind}`, { defaultValue: finding.kind });
  const line = finding.lineContext;
  const start = finding.lineMatchStart ?? 0;
  const end = finding.lineMatchEnd ?? 0;
  const hasLine = typeof line === 'string' && line.length > 0 && end > start;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-[11px]">
      <Badge variant="outline" className="shrink-0">
        {kindLabel}
      </Badge>
      {finding.lineNumber !== undefined && (
        <span className="shrink-0 text-[var(--fg-faint)]">{t('lineNumberLabel', { line: finding.lineNumber })}</span>
      )}
      {hasLine ? (
        <code className="break-all rounded bg-[var(--bg-hover)] px-1.5 py-0.5 font-mono text-[11px]">
          <span className="text-[var(--fg-muted)]">{line.slice(0, start)}</span>
          <mark className="rounded bg-[var(--secret-bg)] px-0.5 text-[var(--secret-fg)]">{line.slice(start, end)}</mark>
          <span className="text-[var(--fg-muted)]">{line.slice(end)}</span>
        </code>
      ) : (
        <code className="break-all rounded bg-[var(--bg-hover)] px-1.5 py-0.5 font-mono text-[11px]">
          {line || finding.preview}
        </code>
      )}
    </div>
  );
}

const getLocateRequest = (f: FindingItem): LocateRequest => {
  if (f.locate) return { ...f.locate, preview: f.preview };
  const line = f.lineContext ?? '';
  const start = f.lineMatchStart ?? 0;
  const end = f.lineMatchEnd ?? 0;
  const span = end > start ? line.slice(start, end) : '';
  return { line, match: span, rawMatch: span, preview: f.preview, matchOffsetInLine: end > start ? start : -1 };
};

const useSecretBannerActions = (pageId: string, onChanged: () => Promise<void>) => {
  const { t } = useTranslation();
  const notifyWithUndo = (label: string, undoId?: string | null) => {
    if (!undoId) {
      toast.success(label);
      return;
    }
    toast.success(label, {
      action: {
        label: t('undo'),
        onClick: () => {
          void apiAction('/api/findings/undo', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ undoId }),
          })
            .then(async () => {
              await onChanged();
              toast.success(t('undoDone'));
            })
            .catch((err: unknown) => toast.error(err instanceof Error ? err.message : String(err)));
        },
      },
    });
  };
  const runUndoPost = async (url: string, opts: RequestInit, label: string) => {
    try {
      const res = await apiJson(url, UndoResponseSchema, opts);
      await onChanged();
      notifyWithUndo(label, res.undoId);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };
  const jsonPost = (body: unknown): RequestInit => ({
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return {
    removePhrase: (id: string) =>
      runUndoPost(`/api/secret-phrases/${encodeURIComponent(id)}`, { method: 'DELETE' }, t('phraseRemovedToast')),
    decideOne: (id: string, action: 'confirm' | 'allow' | 'reset', scope: 'page' | 'global') =>
      runUndoPost(
        `/api/findings/${encodeURIComponent(id)}`,
        jsonPost({ action, scope }),
        action === 'reset' ? t('secretResetDone') : scope === 'global' ? t('secretGlobalDone') : t('secretPageDone'),
      ),
    decideBulk: (action: 'confirm' | 'allow', scope: 'page' | 'global') =>
      runUndoPost(
        `/api/pages/${encodeURIComponent(pageId)}/findings/bulk`,
        jsonPost({ action, scope }),
        scope === 'global' ? t('secretGlobalDone') : t('secretPageDone'),
      ),
  };
};

function PendingFindingsBanner(props: {
  pending: FindingItem[];
  onLocate?: (target: LocateRequest) => void;
  onDecideOne: (id: string, action: 'confirm' | 'allow' | 'reset', scope: 'page' | 'global') => void;
  onDecideBulk: (action: 'confirm' | 'allow', scope: 'page' | 'global') => void;
}) {
  const { t } = useTranslation();
  if (props.pending.length === 0) return null;
  return (
    <div
      id="findings-banner"
      className={
        'flex flex-col gap-2 border-b border-[var(--border)] bg-[var(--warn-bg)] ' +
        'px-5 py-2.5 text-xs text-[var(--warn-fg)]'
      }
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong>{t('secretDetected')}</strong>
        <div className="flex flex-wrap gap-1.5">
          <Button size="sm" onClick={() => props.onDecideBulk('confirm', 'page')}>
            {t('confirmAllPage')}
          </Button>
          <Button size="sm" onClick={() => props.onDecideBulk('confirm', 'global')}>
            {t('confirmAllGlobal')}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => props.onDecideBulk('allow', 'page')}>
            {t('allowAllPage')}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => props.onDecideBulk('allow', 'global')}>
            {t('allowAllGlobal')}
          </Button>
        </div>
      </div>
      {props.pending.map((f) => (
        <div key={f.id} data-finding-row={f.id} className="flex flex-wrap items-center justify-between gap-2">
          <FindingLineSnippet finding={f} />
          <div className="flex flex-wrap gap-1">
            {props.onLocate && (
              <Button size="sm" variant="ghost" onClick={() => props.onLocate?.(getLocateRequest(f))}>
                <Crosshair className="h-3 w-3" />
                {t('locateInPage')}
              </Button>
            )}
            <Button size="sm" onClick={() => props.onDecideOne(f.id, 'confirm', 'page')}>
              {t('confirmSecret')}
            </Button>
            <Button size="sm" onClick={() => props.onDecideOne(f.id, 'confirm', 'global')}>
              {t('confirmSecretGlobal')}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => props.onDecideOne(f.id, 'allow', 'page')}>
              {t('allowSecret')}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => props.onDecideOne(f.id, 'allow', 'global')}>
              {t('allowSecretGlobal')}
            </Button>
          </div>
        </div>
      ))}
    </div>
  );
}

const TRIGGER_CLS = 'flex items-center gap-1.5 text-xs font-medium text-[var(--fg-muted)] cursor-pointer';

function ReviewedFindingsBar(props: {
  reviewed: FindingItem[];
  onLocate?: (target: LocateRequest) => void;
  onReset: (id: string, scope: 'page' | 'global') => void;
}) {
  const { t } = useTranslation();
  if (props.reviewed.length === 0) return null;
  return (
    <Collapsible
      id="reviewed-findings"
      defaultOpen
      className="border-b border-[var(--border)] bg-[var(--bg-side)] px-5 py-1.5"
    >
      <CollapsibleTrigger className={TRIGGER_CLS}>
        <ChevronDown className="h-3.5 w-3.5" />
        {t('reviewedSecretsTitle')} ({props.reviewed.length})
      </CollapsibleTrigger>
      <CollapsibleContent className="mt-2 flex flex-col gap-1.5 pb-1">
        {props.reviewed.map((f) => (
          <div
            key={f.id}
            data-reviewed-row={f.id}
            className="flex flex-wrap items-center justify-between gap-2 text-xs"
          >
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <Badge variant={f.status === 'confirmed' ? 'destructive' : 'success'}>
                {f.status === 'confirmed' ? t('statusSecret') : t('statusAllowed')}
              </Badge>
              {f.isGlobal && <Badge variant="outline">{t('scopeGlobalTag')}</Badge>}
              <FindingLineSnippet finding={f} />
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {props.onLocate && (
                <Button size="sm" variant="ghost" onClick={() => props.onLocate?.(getLocateRequest(f))}>
                  <Crosshair className="h-3 w-3" />
                  {t('locateInPage')}
                </Button>
              )}
              <Button size="sm" variant="ghost" onClick={() => props.onReset(f.id, f.isGlobal ? 'global' : 'page')}>
                {t('resetDecision')}
              </Button>
            </div>
          </div>
        ))}
      </CollapsibleContent>
    </Collapsible>
  );
}

function HiddenPhrasesBar(props: { phrases: SecretPhraseItem[]; onRemove: (id: string) => void }) {
  const { t } = useTranslation();
  if (props.phrases.length === 0) return null;
  return (
    <Collapsible id="hidden-phrases-bar" className="border-b border-[var(--border)] bg-[var(--bg-side)] px-5 py-1.5">
      <CollapsibleTrigger className={TRIGGER_CLS}>
        <ChevronDown className="h-3.5 w-3.5" />
        {t('hiddenPhrasesTitle')} ({props.phrases.length})
      </CollapsibleTrigger>
      <CollapsibleContent className="mt-2 flex flex-wrap gap-1.5 pb-1">
        {props.phrases.map((item) => (
          <div
            key={item.id}
            data-phrase-row={item.id}
            className={
              'flex items-center gap-1.5 rounded-md border border-[var(--border)] ' +
              'bg-[var(--bg-elev)] px-2 py-0.5 text-xs'
            }
          >
            <Badge variant="outline">{item.pageId === null ? t('phraseGlobalTag') : t('phrasePageTag')}</Badge>
            <span className="max-w-[240px] truncate">{item.phrase}</span>
            <Button size="sm" variant="ghost" onClick={() => props.onRemove(item.id)}>
              {t('showPhraseToAi')}
            </Button>
          </div>
        ))}
      </CollapsibleContent>
    </Collapsible>
  );
}

export function SecretsBanners({
  pageId,
  findings,
  secretPhrases = [],
  onLocateSnippet,
  onChanged,
}: SecretsBannersProps) {
  const actions = useSecretBannerActions(pageId, onChanged);
  const pending = findings.filter((f) => f.status === 'pending');
  const reviewed = findings.filter((f) => f.status !== 'pending');
  return (
    <>
      <PendingFindingsBanner
        pending={pending}
        onLocate={onLocateSnippet}
        onDecideOne={(id, action, scope) => void actions.decideOne(id, action, scope)}
        onDecideBulk={(action, scope) => void actions.decideBulk(action, scope)}
      />
      <ReviewedFindingsBar
        reviewed={reviewed}
        onLocate={onLocateSnippet}
        onReset={(id, scope) => void actions.decideOne(id, 'reset', scope)}
      />
      <HiddenPhrasesBar phrases={secretPhrases} onRemove={(id) => void actions.removePhrase(id)} />
    </>
  );
}
