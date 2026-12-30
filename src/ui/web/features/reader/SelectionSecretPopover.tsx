import { EyeOff, Globe } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { apiAction, apiJson } from '@web/api/client.ts';
import { UndoResponseSchema } from '@web/api/endpointSchemas.ts';
import { Button } from '@web/components/ui/button.tsx';

interface SelectionState {
  text: string;
  top: number;
  left: number;
}

interface SelectionSecretPopoverProps {
  pageId: string;
  onChanged: () => Promise<void>;
}

const MAX_PHRASE_LEN = 500;

const notifyPhraseUndo = (
  label: string,
  undoId: string | null | undefined,
  onChanged: () => Promise<void>,
  undoLabel: string,
  undoneMsg: string,
) => {
  if (!undoId) {
    toast.success(label);
    return;
  }
  toast.success(label, {
    action: {
      label: undoLabel,
      onClick: () => {
        void apiAction('/api/findings/undo', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ undoId }),
        })
          .then(async () => {
            await onChanged();
            toast.success(undoneMsg);
          })
          .catch((err: unknown) => toast.error(err instanceof Error ? err.message : String(err)));
      },
    },
  });
};

const isExcludedNode = (node: Node | null): boolean => {
  const el = node instanceof Element ? node : node?.parentElement;
  if (!el || !el.closest('#page-content')) return true;
  return Boolean(el.closest('input, textarea, select, .nv-secret-inline, .nv-secret-block, .nv-db-embed'));
};

const readCurrentSelection = (): SelectionState | null => {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  if (isExcludedNode(range.startContainer) || isExcludedNode(range.endContainer)) return null;
  const text = sel.toString().trim();
  if (!text || text.length > MAX_PHRASE_LEN) return null;
  const rect = range.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return null;
  const top = Math.max(8, rect.top - 42);
  const left = Math.min(Math.max(8, rect.left + rect.width / 2 - 120), Math.max(8, window.innerWidth - 260));
  return { text, top, left };
};

const useSelectionListeners = (
  pageId: string,
  onChangedRef: React.MutableRefObject<() => Promise<void>>,
  t: (k: string) => string,
) => {
  const [selection, setSelection] = useState<SelectionState | null>(null);
  useEffect(() => {
    setSelection(null);
  }, [pageId]);
  useEffect(() => {
    const onMouseUp = (ev: MouseEvent) => {
      if (ev.target instanceof Element && ev.target.closest('#nv-selection-secret-popover')) return;
      requestAnimationFrame(() => setSelection(readCurrentSelection()));
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') setSelection(null);
    };
    const onClickMark = (ev: MouseEvent) => {
      const mark = ev.target instanceof Element ? ev.target.closest('#page-content mark.nv-secret-phrase') : null;
      if (!(mark instanceof HTMLElement)) return;
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed) return;
      const phraseId = mark.getAttribute('data-secret-phrase-id');
      if (!phraseId) return;
      ev.preventDefault();
      ev.stopPropagation();
      void apiJson(`/api/secret-phrases/${encodeURIComponent(phraseId)}`, UndoResponseSchema, { method: 'DELETE' })
        .then(async (res) => {
          await onChangedRef.current();
          notifyPhraseUndo(t('phraseRemovedToast'), res.undoId, () => onChangedRef.current(), t('undo'), t('undoDone'));
        })
        .catch((err: unknown) => toast.error(err instanceof Error ? err.message : String(err)));
    };
    document.addEventListener('mouseup', onMouseUp);
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('click', onClickMark, true);
    return () => {
      document.removeEventListener('mouseup', onMouseUp);
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('click', onClickMark, true);
    };
  }, [onChangedRef, t]);
  return { selection, setSelection };
};

export function SelectionSecretPopover({ pageId, onChanged }: SelectionSecretPopoverProps) {
  const { t } = useTranslation();
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;
  const { selection, setSelection } = useSelectionListeners(pageId, onChangedRef, t);
  if (!selection) return null;

  const hidePhrase = async (scope: 'page' | 'global') => {
    const phrase = selection.text;
    setSelection(null);
    window.getSelection()?.removeAllRanges();
    try {
      const res = await apiJson(`/api/pages/${encodeURIComponent(pageId)}/secret-phrases`, UndoResponseSchema, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phrase, scope }),
      });
      await onChanged();
      notifyPhraseUndo(t('phraseHiddenToast'), res.undoId, onChanged, t('undo'), t('undoDone'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div
      id="nv-selection-secret-popover"
      style={{ top: selection.top, left: selection.left }}
      className={
        'fixed z-50 flex items-center gap-1 rounded-md border border-[var(--border)] ' +
        'bg-[var(--bg-elev)] p-1 shadow-md'
      }
      onMouseDown={(ev) => ev.preventDefault()}
    >
      <Button id="hide-phrase-page-btn" size="sm" variant="ghost" onClick={() => void hidePhrase('page')}>
        <EyeOff />
        {t('hidePhrasePage')}
      </Button>
      <Button id="hide-phrase-global-btn" size="sm" variant="ghost" onClick={() => void hidePhrase('global')}>
        <Globe />
        {t('hidePhraseGlobal')}
      </Button>
    </div>
  );
}
