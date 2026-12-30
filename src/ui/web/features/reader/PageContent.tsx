import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { apiJson } from '@web/api/client.ts';
import { SyncSummarySchema } from '@web/api/endpointSchemas.ts';
import type { AssetItem, BreadcrumbItem, PageDiscussionItem } from '@web/api/schemas.ts';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@web/components/ui/dialog.tsx';
import { DatabaseEmbed } from '../database/DatabaseEmbed.tsx';
import { isOfflineError, openExternalUrl } from '../shared/openExternal.ts';
import { assignDiscussionsToBlockSlots } from './commentAnchoring.ts';
import { collectWidgetSlots, PageContentWidgets, type WidgetSlot } from './PageContentWidgets.tsx';

interface ClickDeps {
  target: HTMLElement;
  event: MouseEvent;
  t: (k: string) => string;
  onOpenPage: (id: string, hash?: string) => Promise<unknown>;
  onLightbox: (src: string) => void;
}

const handleInternalPageLink = (link: HTMLAnchorElement, deps: ClickDeps): void => {
  deps.event.preventDefault();
  const targetId = link.getAttribute('data-page-id');
  const status = link.getAttribute('data-link-status');
  if (!targetId) return;
  const hash = link.getAttribute('data-page-hash') ?? undefined;
  if (status === 'inaccessible') {
    toast.info(deps.t('linkInaccessible'));
    return;
  }
  if (status === 'unsynced') {
    toast.info(deps.t('linkUnsyncedPrompt'));
    void apiJson(`/api/pages/${encodeURIComponent(targetId)}/sync`, SyncSummarySchema, { method: 'POST' })
      .then((summary) => {
        if (summary.errors > 0) {
          toast.error(summary.details[0] || deps.t('linkInaccessible'));
          return;
        }
        return deps.onOpenPage(targetId, hash);
      })
      .catch((err: unknown) => {
        if (isOfflineError(err)) toast.error(deps.t('serverOffline'));
        else toast.info(deps.t('linkInaccessible'));
      });
    return;
  }
  void deps.onOpenPage(targetId, hash);
};

const handleContentClick = (deps: ClickDeps): void => {
  const img = deps.target.closest('.nv-media-card img[data-full-src]');
  const fullSrc = img instanceof HTMLImageElement ? img.getAttribute('data-full-src') : null;
  if (fullSrc) {
    deps.onLightbox(fullSrc);
    return;
  }
  const tocLink = deps.target.closest('a.nv-inline-toc-link');
  if (tocLink instanceof HTMLAnchorElement) {
    const href = tocLink.getAttribute('href') || '';
    const dest = href.startsWith('#') ? document.getElementById(href.slice(1)) : null;
    if (dest) {
      deps.event.preventDefault();
      dest.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    return;
  }
  const pageLink = deps.target.closest('a[data-page-id]');
  if (pageLink instanceof HTMLAnchorElement) {
    handleInternalPageLink(pageLink, deps);
    return;
  }
  const extLink = deps.target.closest('a[href]');
  if (
    extLink instanceof HTMLAnchorElement &&
    !deps.event.metaKey &&
    !deps.event.ctrlKey &&
    !deps.event.shiftKey &&
    deps.event.button === 0
  ) {
    const href = extLink.getAttribute('href') || '';
    if (/^https?:\/\//i.test(href)) {
      deps.event.preventDefault();
      void openExternalUrl(href);
    }
  }
};

const hashHtml = (text: string): string => {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193);
    h2 = Math.imul(h2 ^ ch, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(36)}-${(h2 >>> 0).toString(36)}`;
};

interface PageHtmlBodyProps {
  pageId: string;
  html: string;
  assetsById: ReadonlyMap<string, AssetItem>;
  aiView?: boolean;
  refreshKey?: string;
  isFullPageDb?: boolean;
  isExpandedWidth?: boolean;
  onToggleExpandedWidth?: () => void;
  breadcrumbs: BreadcrumbItem[];
  inlineDiscussions?: readonly PageDiscussionItem[];
  onAttachedDiscussionIds?: (ids: ReadonlySet<string>) => void;
  onOpenPage: (id: string, hash?: string) => Promise<unknown>;
  onRefreshPage: () => Promise<unknown>;
  onLightbox: (src: string) => void;
}

const usePageBodySlots = (containerRef: { current: HTMLDivElement | null }, html: string) => {
  const [dbSlots, setDbSlots] = useState<{ el: Element; dbId: string }[]>([]);
  const [widgetSlots, setWidgetSlots] = useState<WidgetSlot[]>([]);
  useLayoutEffect(() => {
    const root = containerRef.current;
    if (!root) return;
    const dbs: { el: Element; dbId: string }[] = [];
    for (const el of root.querySelectorAll('.nv-db-embed[data-db-id]')) {
      const dbId = el.getAttribute('data-db-id');
      if (dbId) dbs.push({ el, dbId });
    }
    setDbSlots(dbs);
    setWidgetSlots(collectWidgetSlots(root));
  }, [containerRef, html]);
  return { dbSlots, widgetSlots };
};

const useCommentAnchoring = (
  pageId: string,
  widgetSlots: readonly WidgetSlot[],
  inlineDiscussions: readonly PageDiscussionItem[] | undefined,
  onAttachedRef: { current: ((ids: ReadonlySet<string>) => void) | undefined },
) => {
  const assignment = useMemo(() => {
    const blockSlots = widgetSlots.filter(
      (s): s is Extract<WidgetSlot, { kind: 'block-comments' }> => s.kind === 'block-comments',
    );
    return assignDiscussionsToBlockSlots(inlineDiscussions ?? [], blockSlots);
  }, [inlineDiscussions, widgetSlots]);
  const attachedKey = useMemo(() => [...assignment.attachedIds].sort().join(','), [assignment]);
  const lastRef = useRef<{ pageId: string; key: string } | null>(null);
  useEffect(() => {
    const prev = lastRef.current;
    if (prev && prev.pageId === pageId && prev.key === attachedKey) return;
    lastRef.current = { pageId, key: attachedKey };
    onAttachedRef.current?.(assignment.attachedIds);
  }, [pageId, attachedKey, assignment.attachedIds, onAttachedRef]);
  return assignment;
};

function PageHtmlBody({
  pageId,
  html,
  assetsById,
  aiView,
  refreshKey,
  isFullPageDb,
  isExpandedWidth,
  onToggleExpandedWidth,
  breadcrumbs,
  inlineDiscussions,
  onAttachedDiscussionIds,
  onOpenPage,
  onRefreshPage,
  onLightbox,
}: PageHtmlBodyProps) {
  const { t } = useTranslation();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const depsRef = useRef({ onOpenPage, onRefreshPage, onLightbox, t });
  depsRef.current = { onOpenPage, onRefreshPage, onLightbox, t };
  const attachedCbRef = useRef(onAttachedDiscussionIds);
  attachedCbRef.current = onAttachedDiscussionIds;
  const { dbSlots, widgetSlots } = usePageBodySlots(containerRef, html);
  const stableOpenPage = useCallback((id: string) => depsRef.current.onOpenPage(id), []);
  const stableRefreshPage = useCallback(() => depsRef.current.onRefreshPage(), []);
  const commentAssignment = useCommentAnchoring(pageId, widgetSlots, inlineDiscussions, attachedCbRef);
  useEffect(() => {
    const root = containerRef.current;
    if (!root) return;
    const onClick = (event: MouseEvent) => {
      if (!(event.target instanceof HTMLElement)) return;
      const cur = depsRef.current;
      handleContentClick({
        target: event.target,
        event,
        t: cur.t,
        onOpenPage: cur.onOpenPage,
        onLightbox: cur.onLightbox,
      });
    };
    root.addEventListener('click', onClick);
    return () => root.removeEventListener('click', onClick);
  }, [html]);
  return (
    <>
      <div
        id="page-content"
        ref={containerRef}
        className="prose prose-neutral dark:prose-invert max-w-none nv-prose"
        dangerouslySetInnerHTML={{ __html: html }}
      />
      {dbSlots.map(({ el, dbId }, idx) =>
        createPortal(
          <DatabaseEmbed
            key={`db-${idx}-${dbId}`}
            dbId={dbId}
            aiView={aiView}
            refreshKey={refreshKey}
            isFullPageDb={isFullPageDb}
            isExpandedWidth={isExpandedWidth}
            onToggleExpandedWidth={onToggleExpandedWidth}
            onOpenPage={(id) => void stableOpenPage(id)}
            onRefreshPage={stableRefreshPage}
          />,
          el,
        ),
      )}
      <PageContentWidgets
        pageId={pageId}
        slots={widgetSlots}
        aiView={aiView}
        assetsById={assetsById}
        breadcrumbs={breadcrumbs}
        discussionsByBlock={commentAssignment.byBlockId}
        onOpenPage={stableOpenPage}
        onRefreshPage={stableRefreshPage}
      />
    </>
  );
}

interface PageContentProps {
  pageId: string;
  html: string;
  assetsById: ReadonlyMap<string, AssetItem>;
  aiView?: boolean;
  refreshKey?: string;
  isFullPageDb?: boolean;
  isExpandedWidth?: boolean;
  onToggleExpandedWidth?: () => void;
  breadcrumbs: BreadcrumbItem[];
  inlineDiscussions?: readonly PageDiscussionItem[];
  onAttachedDiscussionIds?: (ids: ReadonlySet<string>) => void;
  onOpenPage: (id: string, hash?: string) => Promise<unknown>;
  onRefreshPage: () => Promise<unknown>;
}

export function PageContent({
  pageId,
  html,
  assetsById,
  aiView,
  refreshKey,
  isFullPageDb,
  isExpandedWidth,
  onToggleExpandedWidth,
  breadcrumbs,
  inlineDiscussions,
  onAttachedDiscussionIds,
  onOpenPage,
  onRefreshPage,
}: PageContentProps) {
  const { t } = useTranslation();
  const [lightboxSrc, setLightboxSrc] = useState<string | null>(null);
  const bodyKey = useMemo(() => `${pageId}:${html.length}:${hashHtml(html)}`, [pageId, html]);

  return (
    <>
      <PageHtmlBody
        key={bodyKey}
        pageId={pageId}
        html={html}
        assetsById={assetsById}
        aiView={aiView}
        refreshKey={refreshKey}
        isFullPageDb={isFullPageDb}
        isExpandedWidth={isExpandedWidth}
        onToggleExpandedWidth={onToggleExpandedWidth}
        breadcrumbs={breadcrumbs}
        inlineDiscussions={inlineDiscussions}
        onAttachedDiscussionIds={onAttachedDiscussionIds}
        onOpenPage={onOpenPage}
        onRefreshPage={onRefreshPage}
        onLightbox={setLightboxSrc}
      />
      <Dialog open={Boolean(lightboxSrc)} onOpenChange={(open) => !open && setLightboxSrc(null)}>
        <DialogContent className="w-auto max-w-[92vw] border-0 bg-transparent p-0 shadow-none" hideClose>
          <DialogTitle className="sr-only">{t('previewLabel')}</DialogTitle>
          <DialogDescription className="sr-only">{t('previewLabel')}</DialogDescription>
          {lightboxSrc && (
            <img
              src={lightboxSrc}
              alt=""
              className="max-h-[88vh] max-w-[90vw] rounded-lg object-contain cursor-zoom-out"
              onClick={() => setLightboxSrc(null)}
            />
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
