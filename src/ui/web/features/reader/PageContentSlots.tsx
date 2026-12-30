import type { TFunction } from 'i18next';
import { BotOff, Check, Copy, Download, ExternalLink, Eye, EyeOff, Lock, LockOpen, WrapText } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { apiAction, getActiveApiProfile } from '@web/api/client.ts';
import type { AssetItem } from '@web/api/schemas.ts';
import { Badge } from '@web/components/ui/badge.tsx';
import { Button } from '@web/components/ui/button.tsx';
import { Checkbox } from '@web/components/ui/checkbox.tsx';
import { cn } from '@web/lib/utils.ts';
import { MermaidModeControls, type MermaidViewMode, parseMermaidMode } from './MermaidDiagram.tsx';

export type WidgetSlot =
  | { kind: 'code'; el: Element }
  | { kind: 'mermaid'; el: Element }
  | { kind: 'secret-block'; el: Element }
  | { kind: 'secret-inline'; el: Element }
  | { kind: 'task-checkbox'; el: Element; checked: boolean }
  | { kind: 'breadcrumb'; el: Element }
  | {
      kind: 'asset';
      el: Element;
      assetId: string;
      isSecret: boolean;
      mode: 'image' | 'file';
      reason: string | null;
    }
  | { kind: 'block-ai'; el: Element; blockId: string; hidden: boolean }
  | { kind: 'block-comments'; el: Element; blockId: string; nestedBlockIds: string[] };

const useCopyFeedback = () => {
  const [copied, setCopied] = useState(false);
  const copy = (text: string) => {
    void navigator.clipboard.writeText(text).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    });
  };
  return { copied, copy };
};

const localizeAssetReason = (reason: string, t: TFunction): string => {
  if (reason === 'secret_filename') return t('assetReasonSecretFilename');
  if (reason === 'confirmed_secret') return t('assetReasonConfirmedSecret');
  if (reason.startsWith('detected:')) {
    const kind = reason.slice('detected:'.length);
    return `${t('assetReasonDetected')}: ${t(`secretKind_${kind}`, { defaultValue: kind })}`;
  }
  return reason;
};

export function CodeActionsWidget({
  host,
  onMermaidModeChange,
}: {
  host: Element;
  onMermaidModeChange?: (next: MermaidViewMode) => void;
}) {
  const { t } = useTranslation();
  const [wrapped, setWrapped] = useState(true);
  const [mermaidMode, setMermaidMode] = useState<MermaidViewMode | null>(() =>
    parseMermaidMode(host.getAttribute('data-mermaid-mode')),
  );
  const { copied, copy } = useCopyFeedback();

  useEffect(() => {
    const block = host.closest('.nv-mermaid-block');
    if (!block) return;
    const sync = () => {
      const next = parseMermaidMode(block.getAttribute('data-mermaid-mode'));
      if (next !== null) setMermaidMode(next);
    };
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(block, { attributes: true, attributeFilter: ['data-mermaid-mode'] });
    return () => observer.disconnect();
  }, [host]);

  const toggleWrap = () => {
    const block = host.closest('.nv-code-block');
    if (!block) return;
    setWrapped(!block.classList.toggle('is-nowrap'));
  };

  const changeMermaidMode = (next: MermaidViewMode) => {
    host.closest('.nv-mermaid-block')?.setAttribute('data-mermaid-mode', next);
    setMermaidMode(next);
    onMermaidModeChange?.(next);
  };

  const handleCopy = () => {
    copy(host.closest('.nv-code-block')?.querySelector('code')?.textContent ?? '');
  };

  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      {mermaidMode !== null && <MermaidModeControls mode={mermaidMode} onModeChange={changeMermaidMode} />}
      {mermaidMode !== 'preview' && (
        <Button
          variant="ghost"
          size="xs"
          className="nv-wrap-code"
          data-wrapped={wrapped ? '1' : '0'}
          onClick={toggleWrap}
        >
          <WrapText />
          {wrapped ? t('codeWrapOn') : t('codeWrapOff')}
        </Button>
      )}
      <Button variant="ghost" size="xs" className="nv-copy-code" onClick={handleCopy}>
        {copied ? <Check /> : <Copy />}
        {copied ? t('copied') : t('copy')}
      </Button>
    </span>
  );
}

export function SecretBlockActionsWidget({ host }: { host: Element }) {
  const { t } = useTranslation();
  const [masked, setMasked] = useState(true);
  const { copied, copy } = useCopyFeedback();

  const toggleMask = () => {
    const block = host.closest('[data-secret-masked]');
    if (!block) return;
    const next = !masked;
    block.setAttribute('data-secret-masked', next ? '1' : '0');
    setMasked(next);
  };

  const handleCopy = () => {
    copy(host.closest('.nv-secret-block')?.querySelector('.nv-secret-value')?.textContent ?? '');
  };

  return (
    <span className="inline-flex items-center gap-1">
      <Button variant="default" size="xs" className="nv-secret-reveal" onClick={toggleMask}>
        {masked ? <Eye /> : <EyeOff />}
        {masked ? t('reveal') : t('hide')}
      </Button>
      <Button variant="default" size="xs" className="nv-secret-copy" onClick={handleCopy}>
        {copied ? <Check /> : <Copy />}
        {copied ? t('copied') : t('copy')}
      </Button>
    </span>
  );
}

export function SecretInlineToggleWidget({ host }: { host: Element }) {
  const { t } = useTranslation();
  const [masked, setMasked] = useState(true);

  const toggleMask = () => {
    const wrap = host.closest('[data-secret-masked]');
    if (!wrap) return;
    const next = !masked;
    wrap.setAttribute('data-secret-masked', next ? '1' : '0');
    setMasked(next);
  };

  return (
    <Button
      variant="ghost"
      size="icon-xs"
      className="nv-secret-reveal-mini"
      aria-label={masked ? t('reveal') : t('hide')}
      onClick={toggleMask}
    >
      {masked ? <Lock /> : <LockOpen />}
    </Button>
  );
}

export function TaskCheckboxWidget({ checked }: { checked: boolean }) {
  return <Checkbox checked={checked} disabled className="pointer-events-none disabled:opacity-100" />;
}

export function AssetStatusChip({ asset, aiView }: { asset: AssetItem; aiView?: boolean }) {
  const { t } = useTranslation();
  if (aiView && asset.isSecret) return <Badge variant="secret">{t('assetRedacted')}</Badge>;
  if (asset.status === 'saved') return null;
  const failed = asset.status === 'error';
  const error = asset.lastError === 'Sync failed' ? t('syncFailed') : asset.lastError;
  return (
    <span className="inline-flex min-w-0 flex-wrap items-center gap-1.5 text-xs" role="status">
      <Badge
        size="sm"
        variant={failed ? 'destructive' : 'warning'}
        data-asset-status={asset.status}
        data-asset-error-badge={failed ? asset.id : undefined}
      >
        {t(failed ? 'assetStatusError' : 'assetStatusPending')}
      </Badge>
      <span className="min-w-0 text-[var(--fg-muted)] [overflow-wrap:anywhere]">
        {failed ? error : t('assetPendingHint')}
      </span>
    </span>
  );
}

export function assetUrl(id: string, profile?: string | null, aiView?: boolean, thumb = false): string {
  const params = new URLSearchParams();
  if (thumb) params.set('thumb', '1');
  if (profile) params.set('profile', profile);
  if (aiView) params.set('view', 'ai');
  return `/api/assets/${encodeURIComponent(id)}${params.size ? '?' + params.toString() : ''}`;
}

export function AssetControlsWidget({
  slot,
  asset,
  aiView,
  onRefreshPage,
}: {
  slot: Extract<WidgetSlot, { kind: 'asset' }>;
  asset?: AssetItem;
  aiView?: boolean;
  onRefreshPage: () => Promise<void>;
}) {
  const { t } = useTranslation();
  if (aiView && (slot.isSecret || asset?.isSecret !== false)) {
    return <Badge variant="secret">{t('assetRedacted')}</Badge>;
  }
  const href = assetUrl(slot.assetId, getActiveApiProfile(), aiView);
  const lockLabel = slot.isSecret ? t('showToAgent') : t('hideFromAgent');
  const title = slot.isSecret && slot.reason ? `${lockLabel} (${localizeAssetReason(slot.reason, t)})` : lockLabel;

  const toggleSecret = () => {
    void apiAction(`/api/assets/${encodeURIComponent(slot.assetId)}/secret`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ isSecret: !slot.isSecret }),
    })
      .then(() => onRefreshPage())
      .catch((err: unknown) => toast.error(err instanceof Error ? err.message : String(err)));
  };

  return (
    <span className="inline-flex max-w-full flex-wrap items-center gap-2">
      {asset && <AssetStatusChip asset={asset} aiView={aiView} />}
      {(!asset || asset.status === 'saved') && (
        <Button variant="default" size="xs" asChild>
          {slot.mode === 'image' ? (
            <a href={href} target="_blank" rel="noopener noreferrer" className="no-underline">
              <ExternalLink />
              {t('openFile')}
            </a>
          ) : (
            <a href={href} download className="no-underline">
              <Download />
              {t('download')}
            </a>
          )}
        </Button>
      )}
      <Button
        variant={slot.isSecret ? 'destructive' : 'default'}
        size="xs"
        data-toggle-asset-secret={slot.assetId}
        data-is-secret={slot.isSecret ? '1' : '0'}
        title={title}
        onClick={toggleSecret}
      >
        <BotOff />
        {lockLabel}
      </Button>
    </span>
  );
}

export function BlockAiWidget({
  pageId,
  slot,
  onRefreshPage,
}: {
  pageId: string;
  slot: Extract<WidgetSlot, { kind: 'block-ai' }>;
  onRefreshPage: () => Promise<void>;
}) {
  const { t } = useTranslation();
  const title = slot.hidden ? t('blockShowToAi') : t('blockHideFromAi');

  const toggle = () => {
    void apiAction(`/api/pages/${encodeURIComponent(pageId)}/hidden-blocks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ blockId: slot.blockId, hidden: !slot.hidden }),
    })
      .then(() => onRefreshPage())
      .catch((err: unknown) => toast.error(err instanceof Error ? err.message : String(err)));
  };

  return (
    <>
      <Button
        variant="ghost"
        size="icon-xs"
        className={cn('nv-block-ai-btn', slot.hidden && 'is-active text-[var(--secret-fg)]')}
        data-toggle-block-ai={slot.blockId}
        data-hidden={slot.hidden ? '1' : '0'}
        title={title}
        aria-label={title}
        onClick={toggle}
      >
        <BotOff />
      </Button>
      {slot.hidden && (
        <Badge variant="destructive" className="mb-1 inline-flex items-center gap-1">
          <BotOff className="h-3 w-3" />
          {t('blockHiddenChip')}
        </Badge>
      )}
    </>
  );
}
