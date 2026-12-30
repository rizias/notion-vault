import { Code2, Columns2, ShieldAlert, Workflow } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Badge } from '@web/components/ui/badge.tsx';
import { Button } from '@web/components/ui/button.tsx';

export type MermaidViewMode = 'code' | 'split' | 'preview';

export const parseMermaidMode = (raw: string | null): MermaidViewMode | null => {
  if (raw === 'code' || raw === 'split' || raw === 'preview') return raw;
  return null;
};

let renderCounter = 0;
let renderQueue: Promise<void> = Promise.resolve();
let mermaidModulePromise: Promise<typeof import('mermaid')> | null = null;

const loadMermaid = (): Promise<typeof import('mermaid')> => {
  if (!mermaidModulePromise) mermaidModulePromise = import('mermaid');
  return mermaidModulePromise;
};

const cleanupStrayErrorNode = (renderId: string): void => {
  document.getElementById(`d${renderId}`)?.remove();
};

const allocateRenderId = (): string => {
  renderCounter += 1;
  return `nv-mermaid-${renderCounter}`;
};

const renderMermaidSvgQueued = (renderId: string, code: string, dark: boolean): Promise<string> => {
  const task = renderQueue.then(async () => {
    const mod = await loadMermaid();
    const api = mod.default;
    api.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      theme: dark ? 'dark' : 'default',
      fontFamily: 'inherit',
    });
    try {
      const result = await api.render(renderId, code);
      return result.svg;
    } catch (err) {
      cleanupStrayErrorNode(renderId);
      throw err;
    }
  });
  renderQueue = task.then(
    () => undefined,
    () => undefined,
  );
  return task;
};

const useIsDarkTheme = (): boolean => {
  const [dark, setDark] = useState(() => document.documentElement.classList.contains('dark'));
  useEffect(() => {
    const root = document.documentElement;
    const observer = new MutationObserver(() => {
      setDark(root.classList.contains('dark'));
    });
    observer.observe(root, { attributes: true, attributeFilter: ['class'] });
    return () => observer.disconnect();
  }, []);
  return dark;
};

const collectAncestorDetails = (el: Element): HTMLDetailsElement[] => {
  const list: HTMLDetailsElement[] = [];
  let current = el.parentElement;
  while (current) {
    if (current instanceof HTMLDetailsElement) list.push(current);
    current = current.parentElement;
  }
  return list;
};

const areDetailsOpen = (detailsList: readonly HTMLDetailsElement[]): boolean => detailsList.every((det) => det.open);

const readBlockMode = (block: Element | null): MermaidViewMode =>
  parseMermaidMode(block?.getAttribute('data-mermaid-mode') ?? null) ?? 'split';

const hasSecretMarks = (block: Element | null): boolean =>
  Boolean(block?.querySelector('pre.nv-mermaid-code mark.nv-secret-phrase, pre.nv-mermaid-code mark.nv-secret-person'));

const useDiagramVisibility = (host: Element): { visible: boolean; mode: MermaidViewMode } => {
  const [state, setState] = useState<{ visible: boolean; mode: MermaidViewMode }>({
    visible: false,
    mode: 'split',
  });
  useEffect(() => {
    const block = host.closest('.nv-mermaid-block');
    const detailsList = collectAncestorDetails(host);
    const check = () => {
      const mode = readBlockMode(block);
      const visible = mode !== 'code' && areDetailsOpen(detailsList) && host.getBoundingClientRect().width > 0;
      setState((prev) => (prev.visible === visible && prev.mode === mode ? prev : { visible, mode }));
    };
    check();
    const modeObserver = block ? new MutationObserver(check) : null;
    if (block && modeObserver) {
      modeObserver.observe(block, { attributes: true, attributeFilter: ['data-mermaid-mode'] });
    }
    const resizeObserver = new ResizeObserver(check);
    resizeObserver.observe(host);
    for (const det of detailsList) det.addEventListener('toggle', check);
    return () => {
      modeObserver?.disconnect();
      resizeObserver.disconnect();
      for (const det of detailsList) det.removeEventListener('toggle', check);
    };
  }, [host]);
  return state;
};

const readMermaidSource = (host: Element): string =>
  host.closest('.nv-mermaid-block')?.querySelector('pre.nv-mermaid-code code')?.textContent ?? '';

type RenderState =
  { status: 'idle' } | { status: 'loading' } | { status: 'ready'; svg: string } | { status: 'error'; message: string };

const useMermaidRender = (host: Element, dark: boolean, visible: boolean, aiView?: boolean): RenderState => {
  const renderIdRef = useRef<string | null>(null);
  const lastRenderedRef = useRef<{ key: string; svg: string } | null>(null);
  const [state, setState] = useState<RenderState>({ status: 'idle' });

  useEffect(() => {
    if (!visible) return;
    const code = readMermaidSource(host).trim();
    if (code === '') return;
    const key = `${dark ? 'dark' : 'light'}\0${code}`;
    if (lastRenderedRef.current?.key === key) {
      setState({ status: 'ready', svg: lastRenderedRef.current.svg });
      return;
    }
    if (!renderIdRef.current) renderIdRef.current = allocateRenderId();
    const renderId = renderIdRef.current;
    let cancelled = false;
    setState({ status: 'loading' });
    void renderMermaidSvgQueued(renderId, code, dark).then(
      (svg) => {
        lastRenderedRef.current = { key, svg };
        if (!cancelled) setState({ status: 'ready', svg });
      },
      (err: unknown) => {
        if (!cancelled) {
          const message = err instanceof Error ? err.message : String(err);
          setState({ status: 'error', message });
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [host, dark, visible]);

  useEffect(() => {
    const block = host.closest('.nv-mermaid-block');
    if (!block) return;
    const isFallback = state.status === 'error' && Boolean(aiView);
    block.classList.toggle('is-diagram-fallback', isFallback);
    return () => {
      block.classList.remove('is-diagram-fallback');
    };
  }, [host, state.status, aiView]);

  return state;
};

export function MermaidDiagramWidget({ host, aiView }: { host: Element; aiView?: boolean }) {
  const { t } = useTranslation();
  const dark = useIsDarkTheme();
  const { visible, mode } = useDiagramVisibility(host);
  const state = useMermaidRender(host, dark, visible, aiView);
  const svgRef = useRef<HTMLDivElement | null>(null);
  const [hasSecrets, setHasSecrets] = useState(false);

  useEffect(() => {
    setHasSecrets(!aiView && hasSecretMarks(host.closest('.nv-mermaid-block')));
  }, [host, aiView, visible, mode]);

  useEffect(() => {
    if (state.status !== 'ready' || !svgRef.current) return;
    svgRef.current.innerHTML = state.svg;
  }, [state]);

  const showSource = () => {
    host.closest('.nv-mermaid-block')?.setAttribute('data-mermaid-mode', 'split');
  };

  if (state.status === 'idle') return null;
  if (state.status === 'loading') {
    return <div className="nv-mermaid-status text-xs text-[var(--fg-muted)]">{t('mermaidRendering')}</div>;
  }
  if (state.status === 'error') {
    if (aiView) {
      return (
        <div className="nv-mermaid-ai-fallback" role="status">
          <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
          <span>{t('mermaidAiFallback')}</span>
        </div>
      );
    }
    return (
      <div className="nv-mermaid-error" role="alert">
        <strong>{t('mermaidRenderError')}</strong>
        <div>{state.message}</div>
      </div>
    );
  }
  return (
    <>
      {hasSecrets && (
        <div className="nv-mermaid-secret-bar">
          <Badge variant="warning" size="sm">
            {t('mermaidHasSecrets')}
          </Badge>
          {mode === 'preview' && (
            <Button variant="ghost" size="xs" data-mermaid-show-secrets="1" onClick={showSource}>
              {t('mermaidShowCode')}
            </Button>
          )}
        </div>
      )}
      <div ref={svgRef} className="nv-mermaid-svg" />
    </>
  );
}

const MODE_OPTIONS: { mode: MermaidViewMode; labelKey: string; Icon: typeof Code2 }[] = [
  { mode: 'code', labelKey: 'mermaidModeCode', Icon: Code2 },
  { mode: 'split', labelKey: 'mermaidModeSplit', Icon: Columns2 },
  { mode: 'preview', labelKey: 'mermaidModePreview', Icon: Workflow },
];

export function MermaidModeControls({
  mode,
  onModeChange,
}: {
  mode: MermaidViewMode;
  onModeChange: (next: MermaidViewMode) => void;
}) {
  const { t } = useTranslation();
  return (
    <span role="group" className="inline-flex items-center gap-0.5">
      {MODE_OPTIONS.map(({ mode: itemMode, labelKey, Icon }) => (
        <Button
          key={itemMode}
          variant={mode === itemMode ? 'default' : 'ghost'}
          size="xs"
          aria-pressed={mode === itemMode}
          data-mermaid-select={itemMode}
          onClick={() => onModeChange(itemMode)}
        >
          <Icon />
          {t(labelKey)}
        </Button>
      ))}
    </span>
  );
}
