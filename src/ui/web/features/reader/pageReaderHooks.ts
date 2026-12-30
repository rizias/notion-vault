import { useCallback, useEffect, useRef, useState } from 'react';
import type { PageDetailPayload } from '@web/api/schemas.ts';
import {
  loadPageScrollTop,
  loadPageWideOverride,
  savePageScrollTop,
  savePageWideOverride,
} from '../state/uiPersistence.ts';

const sameIdSet = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean => {
  if (a.size !== b.size) return false;
  for (const id of a) {
    if (!b.has(id)) return false;
  }
  return true;
};

export const useUnattachedInlineComments = (
  pageId: string,
  hasBody: boolean,
  html: string,
  inline: PageDetailPayload['discussions'],
) => {
  const [attached, setAttached] = useState<{ pageId: string; ids: ReadonlySet<string> }>({
    pageId: '',
    ids: new Set(),
  });
  const onAttachedIds = useCallback(
    (ids: ReadonlySet<string>) =>
      setAttached((prev) => (prev.pageId === pageId && sameIdSet(prev.ids, ids) ? prev : { pageId, ids })),
    [pageId],
  );
  const ready = !hasBody || !html.includes('data-slot-comments-block-id=') || attached.pageId === pageId;
  const unattached = ready ? (inline ?? []).filter((d) => !attached.ids.has(d.id)) : [];
  return { unattached, onAttachedIds };
};

export const usePageWideMode = (pageId: string, defaultWide: boolean, isFullPageDb: boolean) => {
  const [wideOverride, setWideOverride] = useState<boolean | null>(() => loadPageWideOverride(pageId));
  useEffect(() => setWideOverride(loadPageWideOverride(pageId)), [pageId]);
  const isWide = isFullPageDb || (wideOverride ?? defaultWide);
  const toggleWide = useCallback(() => {
    const next = !(wideOverride ?? defaultWide);
    setWideOverride(next);
    savePageWideOverride(pageId, next);
  }, [pageId, defaultWide, wideOverride]);
  return { isWide, toggleWide };
};

const extractBlockAnchorFromHash = (): string | null => {
  const raw = window.location.hash.replace(/^#/, '').trim();
  if (!raw) return null;
  const decoded = decodeURIComponent(raw);
  if (decoded.toLowerCase().startsWith('block-')) return decoded.slice(6).trim() || null;
  return /^(?:[a-f0-9]{32}|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/i.test(decoded)
    ? decoded
    : null;
};

const findMatchingBlockElement = (anchor: string): HTMLElement | null => {
  const compact = anchor.replaceAll('-', '').toLowerCase();
  const root = document.getElementById('page-content');
  if (!root) return null;
  const blocks = root.querySelectorAll<HTMLElement>('[data-block-id]');
  for (const el of blocks) {
    const id = el.getAttribute('data-block-id') ?? '';
    if (id === anchor || id.replaceAll('-', '').toLowerCase() === compact) return el;
    const nested = (el.getAttribute('data-nested-block-ids') ?? '').split(',').filter(Boolean);
    if (nested.some((n) => n === anchor || n.replaceAll('-', '').toLowerCase() === compact)) return el;
  }
  return null;
};

export const useBlockHashHighlight = (pageId: string, html: string) => {
  const [hashTarget, setHashTarget] = useState(() => ({ anchor: extractBlockAnchorFromHash(), seq: 0 }));
  useEffect(() => {
    const syncHash = () => setHashTarget((prev) => ({ anchor: extractBlockAnchorFromHash(), seq: prev.seq + 1 }));
    window.addEventListener('nvault:urlchange', syncHash);
    window.addEventListener('hashchange', syncHash);
    window.addEventListener('popstate', syncHash);
    return () => {
      window.removeEventListener('nvault:urlchange', syncHash);
      window.removeEventListener('hashchange', syncHash);
      window.removeEventListener('popstate', syncHash);
    };
  }, []);
  useEffect(() => {
    const anchor = hashTarget.anchor ?? extractBlockAnchorFromHash();
    if (!anchor) return;
    let flashTimer: number | null = null;
    const frame = requestAnimationFrame(() => {
      const root = document.getElementById('page-content');
      for (const prevEl of root?.querySelectorAll<HTMLElement>('.nv-locate-flash') ?? []) {
        prevEl.classList.remove('nv-locate-flash');
      }
      const target = findMatchingBlockElement(anchor);
      if (!target) return;
      target.scrollIntoView({ behavior: 'smooth', block: 'center' });
      target.classList.add('nv-locate-flash');
      flashTimer = window.setTimeout(() => target.classList.remove('nv-locate-flash'), 2200);
    });
    return () => {
      cancelAnimationFrame(frame);
      if (flashTimer !== null) window.clearTimeout(flashTimer);
    };
  }, [pageId, html, hashTarget.anchor, hashTarget.seq]);
};

export const usePageScrollMemory = (pageId: string) => {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const scrollTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (extractBlockAnchorFromHash()) return;
    const el = scrollRef.current;
    if (!el) return;
    const saved = loadPageScrollTop(pageId);
    if (saved > 0) {
      requestAnimationFrame(() => {
        if (scrollRef.current) scrollRef.current.scrollTop = saved;
      });
    } else {
      el.scrollTop = 0;
    }
  }, [pageId]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    if (scrollTimerRef.current !== null) window.clearTimeout(scrollTimerRef.current);
    const top = el.scrollTop;
    scrollTimerRef.current = window.setTimeout(() => {
      savePageScrollTop(pageId, top);
      scrollTimerRef.current = null;
    }, 150);
  };

  return { scrollRef, handleScroll };
};
