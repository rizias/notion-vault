import { markdown } from '@codemirror/lang-markdown';
import CodeMirror, { type ReactCodeMirrorRef } from '@uiw/react-codemirror';
import { Lock, Save, X } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { apiAction, apiJson } from '@web/api/client.ts';
import { RenderMarkdownPayloadSchema } from '@web/api/endpointSchemas.ts';
import { type PageDetailPayload, PageDetailPayloadSchema } from '@web/api/schemas.ts';
import { Button } from '@web/components/ui/button.tsx';
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from '@web/components/ui/resizable.tsx';

import { hasUnresolvedConflictMarkers } from '../../../../diff/conflictMarkers.ts';
import { MermaidDiagramWidget, type MermaidViewMode } from '../reader/MermaidDiagram.tsx';
import { CodeActionsWidget } from '../reader/PageContentSlots.tsx';

interface PageEditorProps {
  pageId: string;
  initialMarkdown: string;
  resolvingMerge?: boolean;
  isDiverged?: boolean;
  expectedRevisionStamp?: string;
  pageProfile?: string;
  dark: boolean;
  onCancel: () => void;
  onSaved: (detail: PageDetailPayload) => Promise<void>;
}

const savePageEdit = async (
  pageId: string,
  value: string,
  opts: { resolvingMerge: boolean; expectedRevisionStamp?: string; pageProfile?: string },
) => {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (opts.pageProfile) headers['X-Vault-Profile'] = opts.pageProfile;
  if (opts.resolvingMerge) {
    await apiAction(`/api/pages/${encodeURIComponent(pageId)}/resolve`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        action: 'apply-merge',
        mergedMarkdown: value,
        ...(opts.expectedRevisionStamp ? { expectedRevisionStamp: opts.expectedRevisionStamp } : {}),
        ...(opts.pageProfile ? { expectedProfile: opts.pageProfile } : {}),
      }),
    });
    return apiJson(`/api/pages/${encodeURIComponent(pageId)}`, PageDetailPayloadSchema);
  }
  return apiJson(`/api/pages/${encodeURIComponent(pageId)}`, PageDetailPayloadSchema, {
    method: 'PUT',
    headers,
    body: JSON.stringify({
      localMarkdown: value,
      ...(opts.expectedRevisionStamp ? { expectedRevisionStamp: opts.expectedRevisionStamp } : {}),
      ...(opts.pageProfile ? { expectedProfile: opts.pageProfile } : {}),
    }),
  });
};

const useMarkdownPreview = (value: string) => {
  const [previewHtml, setPreviewHtml] = useState('');
  const [previewError, setPreviewError] = useState<string | null>(null);
  const seqRef = useRef(0);
  useEffect(() => {
    const seq = ++seqRef.current;
    const timer = window.setTimeout(() => {
      void apiJson('/api/render-markdown', RenderMarkdownPayloadSchema, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ markdown: value }),
      })
        .then((res) => {
          if (seq === seqRef.current) {
            setPreviewHtml(res.html);
            setPreviewError(null);
          }
        })
        .catch((err: unknown) => {
          if (seq === seqRef.current) setPreviewError(err instanceof Error ? err.message : String(err));
        });
    }, 150);
    return () => window.clearTimeout(timer);
  }, [value]);
  return { previewHtml, previewError };
};

function EditorToolbar(props: {
  saving: boolean;
  onWrapInline: () => void;
  onWrapBlock: () => void;
  onCancel: () => void;
  onSave: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex items-center gap-2 border-b border-[var(--border)] bg-[var(--bg-side)] px-4 py-2">
      <Button size="sm" onClick={props.onWrapInline}>
        <Lock className="h-3 w-3" />
        {t('markSecretInline')}
      </Button>
      <Button size="sm" onClick={props.onWrapBlock}>
        <Lock className="h-3 w-3" />
        {t('markSecretBlock')}
      </Button>
      <div className="flex-1" />
      <Button id="cancel-edit-btn" size="sm" variant="ghost" onClick={props.onCancel}>
        <X className="h-3 w-3" />
        {t('cancel')}
      </Button>
      <Button id="save-edit-btn" size="sm" variant="primary" disabled={props.saving} onClick={props.onSave}>
        <Save className="h-3 w-3" />
        {t('save')}
      </Button>
    </div>
  );
}

interface EditorCodeSlot {
  el: Element;
  mermaidIndex: number | null;
}

function EditorPreviewPane({ html }: { html: string }) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const modeOverridesRef = useRef(new Map<number, MermaidViewMode>());
  const [codeSlots, setCodeSlots] = useState<EditorCodeSlot[]>([]);
  const [mermaidSlots, setMermaidSlots] = useState<Element[]>([]);
  useLayoutEffect(() => {
    const root = containerRef.current;
    if (!root) return;
    const mermaidBlocks = [...root.querySelectorAll('.nv-mermaid-block')];
    const indexByBlock = new Map<Element, number>();
    mermaidBlocks.forEach((block, idx) => {
      indexByBlock.set(block, idx);
      const override = modeOverridesRef.current.get(idx);
      if (override) {
        block.setAttribute('data-mermaid-mode', override);
        block.querySelector('.nv-slot-code-actions')?.setAttribute('data-mermaid-mode', override);
      }
    });
    const nextCodeSlots: EditorCodeSlot[] = [...root.querySelectorAll('.nv-slot-code-actions')].map((el) => {
      const parentMermaid = el.closest('.nv-mermaid-block');
      const mermaidIndex = parentMermaid ? (indexByBlock.get(parentMermaid) ?? null) : null;
      return { el, mermaidIndex };
    });
    setCodeSlots(nextCodeSlots);
    setMermaidSlots([...root.querySelectorAll('.nv-slot-mermaid-diagram')]);
  }, [html]);
  return (
    <>
      <div
        ref={containerRef}
        className="prose prose-neutral dark:prose-invert max-w-none nv-prose flex-1 px-8 py-6"
        dangerouslySetInnerHTML={{ __html: html }}
      />
      {codeSlots.map(({ el, mermaidIndex }, idx) =>
        createPortal(
          <CodeActionsWidget
            key={`ec-${idx}`}
            host={el}
            onMermaidModeChange={
              mermaidIndex !== null ? (next) => modeOverridesRef.current.set(mermaidIndex, next) : undefined
            }
          />,
          el,
        ),
      )}
      {mermaidSlots.map((el, idx) => createPortal(<MermaidDiagramWidget key={`em-${idx}`} host={el} />, el))}
    </>
  );
}

function EditorSplitPanes(props: {
  editorRef: React.MutableRefObject<ReactCodeMirrorRef | null>;
  value: string;
  dark: boolean;
  previewHtml: string;
  previewError: string | null;
  onChange: (next: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="min-h-0 flex-1">
      <ResizablePanelGroup orientation="horizontal">
        <ResizablePanel defaultSize="50" minSize="25">
          <div className="h-full overflow-auto">
            <CodeMirror
              ref={props.editorRef}
              value={props.value}
              height="100%"
              theme={props.dark ? 'dark' : 'light'}
              extensions={[markdown()]}
              onChange={props.onChange}
              basicSetup={{ lineNumbers: true, foldGutter: true }}
              className="h-full text-sm"
            />
          </div>
        </ResizablePanel>
        <ResizableHandle />
        <ResizablePanel defaultSize="50" minSize="25">
          <div className="flex h-full flex-col overflow-y-auto">
            {props.previewError !== null && (
              <div className="border-b border-[var(--border)] bg-[var(--c-red-bg)] px-4 py-2 text-xs">
                {t('privacyLoadError')} {props.previewError}
              </div>
            )}
            <EditorPreviewPane html={props.previewHtml} />
          </div>
        </ResizablePanel>
      </ResizablePanelGroup>
    </div>
  );
}

export function PageEditor({
  pageId,
  initialMarkdown,
  resolvingMerge = false,
  isDiverged = false,
  expectedRevisionStamp,
  pageProfile,
  dark,
  onCancel,
  onSaved,
}: PageEditorProps) {
  const { t } = useTranslation();
  const [value, setValue] = useState(initialMarkdown);
  const { previewHtml, previewError } = useMarkdownPreview(value);
  const [saving, setSaving] = useState(false);
  const editorRef = useRef<ReactCodeMirrorRef | null>(null);
  const pinnedRevisionRef = useRef(expectedRevisionStamp);
  const pinnedProfileRef = useRef(pageProfile);

  const wrapSelection = (before: string, after: string) => {
    const view = editorRef.current?.view;
    if (!view) return;
    const { from, to } = view.state.selection.main;
    const selected = view.state.sliceDoc(from, to);
    view.dispatch({
      changes: { from, to, insert: `${before}${selected}${after}` },
      selection: { anchor: from + before.length, head: from + before.length + selected.length },
    });
    view.focus();
  };

  const handleSave = async () => {
    if (hasUnresolvedConflictMarkers(value, resolvingMerge || isDiverged)) {
      toast.error(t('diffUnresolvedMarkersError'));
      return;
    }
    setSaving(true);
    try {
      const saved = await savePageEdit(pageId, value, {
        resolvingMerge,
        expectedRevisionStamp: pinnedRevisionRef.current,
        pageProfile: pinnedProfileRef.current,
      });
      await onSaved(saved);
      toast.success(t(resolvingMerge ? 'diffResolvedToast' : 'pageSavedToast'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div id="editor-layout" className="flex min-h-0 flex-1 flex-col">
      {resolvingMerge && (
        <div
          id="merge-conflict-banner"
          className="border-b border-[var(--border)] bg-[var(--warn-bg)] px-4 py-2 text-xs text-[var(--warn-fg)]"
        >
          {t('diffConflictEditorWarn')}
        </div>
      )}
      <EditorToolbar
        saving={saving}
        onWrapInline={() => wrapSelection('{{secret:', '}}')}
        onWrapBlock={() => wrapSelection('\n:::secret\n', '\n:::\n')}
        onCancel={onCancel}
        onSave={() => void handleSave()}
      />
      <EditorSplitPanes
        editorRef={editorRef}
        value={value}
        dark={dark}
        previewHtml={previewHtml}
        previewError={previewError}
        onChange={setValue}
      />
    </div>
  );
}
