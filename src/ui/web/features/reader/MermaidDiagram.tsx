import { Code2, Columns2, Workflow } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@web/components/ui/button.tsx';

export type MermaidViewMode = 'code' | 'split' | 'preview';

export const parseMermaidMode = (raw: string | null): MermaidViewMode | null => {
  if (raw === 'code' || raw === 'split' || raw === 'preview') return raw;
  return null;
};

interface CachedDiagram {
  svg: string;
}

const svgCache = new Map<string, CachedDiagram>();
const MAX_CACHE_ENTRIES = 100;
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

const cacheSvg = (key: string, svg: string): void => {
  if (svgCache.size >= MAX_CACHE_ENTRIES) svgCache.clear();
  svgCache.set(key, { svg });
};

const renderMermaidSvgQueued = (code: string, dark: boolean): Promise<string> => {
  const cacheKey = `${dark ? 'dark' : 'light'}\0${code}`;
  const cached = svgCache.get(cacheKey);
  if (cached) return Promise.resolve(cached.svg);

  const task = renderQueue.then(async () => {
    const again = svgCache.get(cacheKey);
    if (again) return again.svg;
    const mod = await loadMermaid();
    const api = mod.default;
    api.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      theme: dark ? 'dark' : 'default',
      fontFamily: 'inherit',
    });
    renderCounter += 1;
    const renderId = `nv-mermaid-${renderCounter}`;
    try {
      const result = await api.render(renderId, code);
      cacheSvg(cacheKey, result.svg);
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

const useDiagramVisible = (host: Element): boolean => {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const block = host.closest('.nv-mermaid-block');
    const check = () => {
      const mode = parseMermaidMode(block?.getAttribute('data-mermaid-mode') ?? null) ?? 'split';
      const hasWidth = host.getBoundingClientRect().width > 0;
      setVisible(mode !== 'code' && hasWidth);
    };
    check();
    const modeObserver = block ? new MutationObserver(check) : null;
    if (block && modeObserver) {
      modeObserver.observe(block, { attributes: true, attributeFilter: ['data-mermaid-mode'] });
    }
    const resizeObserver = new ResizeObserver(check);
    resizeObserver.observe(host);
    const detailsList = collectAncestorDetails(host);
    for (const det of detailsList) det.addEventListener('toggle', check);
    return () => {
      modeObserver?.disconnect();
      resizeObserver.disconnect();
      for (const det of detailsList) det.removeEventListener('toggle', check);
    };
  }, [host]);
  return visible;
};

const readMermaidSource = (host: Element): string =>
  host.closest('.nv-mermaid-block')?.querySelector('pre.nv-mermaid-code code')?.textContent ?? '';

type RenderState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; svg: string }
  | {
      status: 'error';
      message: string;
    };

export function MermaidDiagramWidget({ host }: { host: Element }) {
  const { t } = useTranslation();
  const dark = useIsDarkTheme();
  const visible = useDiagramVisible(host);
  const svgRef = useRef<HTMLDivElement | null>(null);
  const [state, setState] = useState<RenderState>({ status: 'idle' });

  useEffect(() => {
    if (!visible) return;
    const code = readMermaidSource(host).trim();
    if (code === '') return;
    const cacheKey = `${dark ? 'dark' : 'light'}\0${code}`;
    const cached = svgCache.get(cacheKey);
    if (cached) {
      setState({ status: 'ready', svg: cached.svg });
      return;
    }
    let cancelled = false;
    setState({ status: 'loading' });
    void renderMermaidSvgQueued(code, dark).then(
      (svg) => {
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
    if (state.status !== 'ready' || !svgRef.current) return;
    svgRef.current.innerHTML = state.svg;
  }, [state]);

  if (state.status === 'idle') return null;
  if (state.status === 'loading') {
    return <div className="nv-mermaid-status text-xs text-[var(--fg-muted)]">{t('mermaidRendering')}</div>;
  }
  if (state.status === 'error') {
    return (
      <div className="nv-mermaid-error" role="alert">
        <strong>{t('mermaidRenderError')}</strong>
        <div>{state.message}</div>
      </div>
    );
  }
  return <div ref={svgRef} className="nv-mermaid-svg" />;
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
