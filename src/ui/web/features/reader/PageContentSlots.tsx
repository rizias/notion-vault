import type { TFunction } from 'i18next';
import { BotOff, Check, Copy, Download, ExternalLink, Eye, EyeOff, Lock, LockOpen, WrapText } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { apiAction, getActiveApiProfile } from '@web/api/client.ts';
import { Badge } from '@web/components/ui/badge.tsx';
import { Button } from '@web/components/ui/button.tsx';
import { Checkbox } from '@web/components/ui/checkbox.tsx';
import { cn } from '@web/lib/utils.ts';

export type WidgetSlot =
  | { kind: 'code'; el: Element }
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

export function CodeActionsWidget({ host }: { host: Element }) {
  const { t } = useTranslation();
  const [wrapped, setWrapped] = useState(true);
  const { copied, copy } = useCopyFeedback();

  const toggleWrap = () => {
    const block = host.closest('.nv-code-block');
    if (!block) return;
    setWrapped(!block.classList.toggle('is-nowrap'));
  };

  const handleCopy = () => {
    copy(host.closest('.nv-code-block')?.querySelector('code')?.textContent ?? '');
  };

  return (
    <span className="inline-flex items-center gap-1">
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

export function AssetControlsWidget({
  slot,
  onRefreshPage,
}: {
  slot: Extract<WidgetSlot, { kind: 'asset' }>;
  onRefreshPage: () => Promise<void>;
}) {
  const { t } = useTranslation();
  const profile = getActiveApiProfile();
  const profileQuery = profile ? `?profile=${encodeURIComponent(profile)}` : '';
  const href = `/api/assets/${encodeURIComponent(slot.assetId)}${profileQuery}`;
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
    <span className="inline-flex items-center gap-1">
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
