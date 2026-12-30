import { useVirtualizer } from '@tanstack/react-virtual';
import { ArrowLeft, BotOff, ChevronDown, ChevronRight, Lock } from 'lucide-react';
import { memo, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { apiAction } from '@web/api/client.ts';
import type { PageSummary, WorkspaceNav } from '@web/api/schemas.ts';
import { Button } from '@web/components/ui/button.tsx';
import { IconTooltip } from '@web/components/ui/tooltip.tsx';
import { cn } from '@web/lib/utils.ts';
import { PageIcon } from '../shared/PageIcon.tsx';
import type { SidebarFilter } from '../state/useVaultApp.ts';

export const orderPagesByIds = (items: PageSummary[], orderedIds?: string[]): PageSummary[] => {
  if (!orderedIds || orderedIds.length === 0) return items;
  const rank = new Map(orderedIds.map((id, idx) => [id, idx]));
  return [...items].sort((a, b) => {
    const ra = rank.get(a.id) ?? Number.MAX_SAFE_INTEGER;
    const rb = rank.get(b.id) ?? Number.MAX_SAFE_INTEGER;
    return ra !== rb ? ra - rb : a.title.localeCompare(b.title);
  });
};

export const getOrderedFavoritePages = (pages: PageSummary[], nav: WorkspaceNav): PageSummary[] => {
  const byId = new Map(pages.map((p) => [p.id, p]));
  const result: PageSummary[] = [];
  const seen = new Set<string>();
  for (const id of nav.favoriteIds) {
    const p = byId.get(id);
    if (p && !seen.has(id)) {
      seen.add(id);
      result.push(p);
    }
  }
  for (const p of pages) {
    if (p.isFavorite && !seen.has(p.id)) {
      seen.add(p.id);
      result.push(p);
    }
  }
  return result;
};

interface PageTreeProps {
  pages: PageSummary[];
  workspaceNav: WorkspaceNav;
  filter: SidebarFilter;
  activePageId: string | null;
  onResetFilter: () => void;
  onOpenPage: (id: string) => void;
  onRefresh: () => Promise<unknown>;
  onOpenLibrary: () => void;
}

const matchesFilter = (p: PageSummary, filter: SidebarFilter): boolean => {
  if (filter === 'favorites') return p.isFavorite;
  if (filter === 'recent') return Boolean(p.viewedAt);
  if (filter === 'changed') return p.syncStatus === 'edited' || p.syncStatus === 'diverged';
  if (filter === 'errors') return p.syncStatus === 'error' || p.syncStatus === 'inaccessible';
  return true;
};

const filterLabelKey = (filter: Exclude<SidebarFilter, 'all'>): string =>
  filter === 'favorites'
    ? 'navFavorites'
    : filter === 'recent'
      ? 'navRecent'
      : filter === 'changed'
        ? 'navChanged'
        : 'navErrors';

interface FlatTreeItem {
  key: string;
  page: PageSummary;
  depth: number;
  hasKids: boolean;
  isOpen: boolean;
}

const flattenBranch = (
  items: PageSummary[],
  depth: number,
  keyPrefix: string,
  childrenByParent: Map<string, PageSummary[]>,
  expanded: Set<string>,
  out: FlatTreeItem[],
): void => {
  for (const page of items) {
    const kids = childrenByParent.get(page.id) ?? [];
    const hasKids = kids.length > 0;
    const isOpen = hasKids && expanded.has(page.id);
    const key = `${keyPrefix}-${page.id}`;
    out.push({ key, page, depth, hasKids, isOpen });
    if (isOpen) flattenBranch(kids, depth + 1, `${keyPrefix}-c`, childrenByParent, expanded, out);
  }
};

function TreeItemRow({
  item,
  activePageId,
  onToggleExpand,
  onOpenPage,
  onToggleNoAi,
}: {
  item: FlatTreeItem;
  activePageId: string | null;
  onToggleExpand: (id: string) => void;
  onOpenPage: (id: string) => void;
  onToggleNoAi: (page: PageSummary, hasChildren: boolean) => void;
}) {
  const { t } = useTranslation();
  const { page, depth, hasKids, isOpen } = item;
  const active = page.id === activePageId;
  const chevron = isOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />;
  const rowCls = cn(
    'group flex min-h-[28px] items-center rounded-md pr-1 text-xs',
    active ? 'bg-[var(--bg-active)] font-medium text-[var(--fg)]' : 'hover:bg-[var(--bg-hover)]',
    page.isExcluded && 'opacity-50 line-through',
  );
  return (
    <div data-page-row={page.id} className={rowCls} style={{ paddingLeft: `${depth * 14 + 2}px` }}>
      <Button
        variant="ghost"
        size="icon-xs"
        disabled={!hasKids}
        aria-label={isOpen ? t('collapse') : t('expand')}
        className="shrink-0 text-[var(--fg-faint)]"
        onClick={() => onToggleExpand(page.id)}
      >
        {hasKids ? chevron : null}
      </Button>
      <a
        href={`/page/${encodeURIComponent(page.id)}`}
        className="flex min-w-0 flex-1 items-center gap-1.5 py-1 text-left no-underline"
        onClick={(e) => {
          e.preventDefault();
          onOpenPage(page.id);
        }}
      >
        <PageIcon icon={page.icon} iconUrl={page.iconUrl} />
        <span className="min-w-0 flex-1 truncate">{page.title}</span>
        {page.isNotionLocked && <Lock className="h-3 w-3 shrink-0 text-[var(--fg-faint)]" />}
        {page.isSecretLocked && <BotOff className="h-3 w-3 shrink-0 text-[var(--secret-fg)]" />}
      </a>
      <IconTooltip label={hasKids ? t('quickNoAiBranchTooltip') : t('quickNoAiTooltip')}>
        <Button
          variant="ghost"
          size="icon-xs"
          data-quick-no-ai={page.id}
          className="shrink-0 opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
          onClick={() => onToggleNoAi(page, hasKids)}
        >
          <BotOff className={cn('h-3 w-3', page.isSecretLocked && 'text-[var(--secret-fg)]')} />
        </Button>
      </IconTooltip>
    </div>
  );
}

const VIRTUAL_TREE_THRESHOLD = 80;

function VirtualTreeRows(props: {
  items: FlatTreeItem[];
  activePageId: string | null;
  onToggleExpand: (id: string) => void;
  onOpenPage: (id: string) => void;
  onToggleNoAi: (page: PageSummary, hasChildren: boolean) => void;
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const virtualizer = useVirtualizer({
    count: props.items.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 28,
    overscan: 15,
    useFlushSync: false,
  });
  return (
    <div ref={scrollRef} className="max-h-[60vh] overflow-y-auto">
      <div className="relative w-full" style={{ height: `${virtualizer.getTotalSize()}px` }}>
        {virtualizer.getVirtualItems().map((vItem) => {
          const item = props.items[vItem.index];
          if (!item) return null;
          return (
            <div
              key={item.key}
              className="absolute left-0 right-0 top-0"
              style={{ transform: `translateY(${vItem.start}px)` }}
            >
              <TreeItemRow
                item={item}
                activePageId={props.activePageId}
                onToggleExpand={props.onToggleExpand}
                onOpenPage={props.onOpenPage}
                onToggleNoAi={props.onToggleNoAi}
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}

const partitionRootGroups = (
  rawRoots: PageSummary[],
  childrenByParent: Map<string, PageSummary[]>,
  workspaceNav: WorkspaceNav,
): { sharedRoots: PageSummary[]; privateRoots: PageSummary[] } => {
  const visibleRoots = rawRoots.filter(
    (p) => p.syncStatus !== 'inaccessible' || (childrenByParent.get(p.id)?.length ?? 0) > 0,
  );
  const privateSet = new Set(workspaceNav.privateRootIds);
  const privateRoots = orderPagesByIds(
    visibleRoots.filter((p) => privateSet.has(p.id)),
    workspaceNav.privateRootIds,
  );
  const sharedRoots = orderPagesByIds(
    visibleRoots.filter((p) => !privateSet.has(p.id)),
    workspaceNav.sharedRootIds,
  );
  return { sharedRoots, privateRoots };
};

const useTreeGroups = (pages: PageSummary[], workspaceNav: WorkspaceNav) =>
  useMemo(() => {
    const map = new Map(pages.map((p) => [p.id, p]));
    const kids = new Map<string, PageSummary[]>();
    const rawRoots: PageSummary[] = [];
    for (const p of pages) {
      if (p.parentId && map.has(p.parentId)) {
        const list = kids.get(p.parentId) ?? [];
        list.push(p);
        kids.set(p.parentId, list);
      } else {
        rawRoots.push(p);
      }
    }
    const { sharedRoots, privateRoots } = partitionRootGroups(rawRoots, kids, workspaceNav);
    return {
      byId: map,
      childrenByParent: kids,
      sharedRoots,
      privateRoots,
      favorites: getOrderedFavoritePages(pages, workspaceNav),
    };
  }, [pages, workspaceNav]);

const useTreeActions = (props: PageTreeProps) => {
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const toggleExpand = (id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const toggleNoAi = (page: PageSummary, hasChildren: boolean) => {
    const nextLock = page.isSecretLocked ? 'none' : hasChildren ? 'branch' : 'page';
    void apiAction(`/api/pages/${encodeURIComponent(page.id)}/secret-lock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lock: nextLock }),
    })
      .then(async () => {
        await props.onRefresh();
        if (props.activePageId && (props.activePageId === page.id || hasChildren)) props.onOpenPage(props.activePageId);
      })
      .catch((err: unknown) => toast.error(err instanceof Error ? err.message : String(err)));
  };
  return { expanded, toggleExpand, toggleNoAi };
};

const SEC_TITLE_CLS = 'px-2 text-[10px] font-semibold uppercase tracking-wider text-[var(--fg-faint)]';

function TreeSection(props: {
  label: string;
  groupId: string;
  keyPrefix: string;
  pages: PageSummary[];
  childrenByParent: Map<string, PageSummary[]>;
  expanded: Set<string>;
  activePageId: string | null;
  onToggleExpand: (id: string) => void;
  onOpenPage: (id: string) => void;
  onToggleNoAi: (page: PageSummary, hasChildren: boolean) => void;
}) {
  const flatItems = useMemo(() => {
    const out: FlatTreeItem[] = [];
    flattenBranch(props.pages, 0, props.keyPrefix, props.childrenByParent, props.expanded, out);
    return out;
  }, [props.pages, props.keyPrefix, props.childrenByParent, props.expanded]);
  if (props.pages.length === 0) return null;
  return (
    <div className="flex flex-col gap-0.5" data-tree-group={props.groupId}>
      <div className={SEC_TITLE_CLS}>{props.label}</div>
      {flatItems.length > VIRTUAL_TREE_THRESHOLD ? (
        <VirtualTreeRows
          items={flatItems}
          activePageId={props.activePageId}
          onToggleExpand={props.onToggleExpand}
          onOpenPage={props.onOpenPage}
          onToggleNoAi={props.onToggleNoAi}
        />
      ) : (
        flatItems.map((item) => (
          <TreeItemRow
            key={item.key}
            item={item}
            activePageId={props.activePageId}
            onToggleExpand={props.onToggleExpand}
            onOpenPage={props.onOpenPage}
            onToggleNoAi={props.onToggleNoAi}
          />
        ))
      )}
    </div>
  );
}

function FilteredTreeList(props: {
  pages: PageSummary[];
  filter: Exclude<SidebarFilter, 'all'>;
  childrenByParent: Map<string, PageSummary[]>;
  expanded: Set<string>;
  activePageId: string | null;
  onToggleExpand: (id: string) => void;
  onOpenPage: (id: string) => void;
  onToggleNoAi: (page: PageSummary, hasChildren: boolean) => void;
  onResetFilter: () => void;
}) {
  const { t } = useTranslation();
  const flatItems = useMemo(() => {
    const raw = props.pages.filter((p) => matchesFilter(p, props.filter));
    const filtered =
      props.filter === 'recent' ? [...raw].sort((a, b) => (b.viewedAt ?? '').localeCompare(a.viewedAt ?? '')) : raw;
    const out: FlatTreeItem[] = [];
    flattenBranch(filtered, 0, 'f', props.childrenByParent, props.expanded, out);
    return out;
  }, [props.pages, props.filter, props.childrenByParent, props.expanded]);
  const hdrCls =
    'mb-1 flex items-center justify-between gap-2 rounded-md bg-[var(--bg-hover)] ' +
    'px-2 py-1 text-[11px] font-medium text-[var(--fg-muted)]';
  return (
    <div id="page-tree" className="flex flex-col gap-0.5 px-2 pb-2">
      <div className={hdrCls}>
        <span className="truncate">{t(filterLabelKey(props.filter))}</span>
        <Button type="button" variant="link" size="sm" onClick={props.onResetFilter}>
          <ArrowLeft className="h-3 w-3" />
          {t('backToAllPages')}
        </Button>
      </div>
      {flatItems.length > VIRTUAL_TREE_THRESHOLD ? (
        <VirtualTreeRows
          items={flatItems}
          activePageId={props.activePageId}
          onToggleExpand={props.onToggleExpand}
          onOpenPage={props.onOpenPage}
          onToggleNoAi={props.onToggleNoAi}
        />
      ) : (
        flatItems.map((item) => (
          <TreeItemRow
            key={item.key}
            item={item}
            activePageId={props.activePageId}
            onToggleExpand={props.onToggleExpand}
            onOpenPage={props.onOpenPage}
            onToggleNoAi={props.onToggleNoAi}
          />
        ))
      )}
      {flatItems.length === 0 && <div className="px-2 py-3 text-xs text-[var(--fg-faint)]">{t('noMatchingPages')}</div>}
    </div>
  );
}

export const PageTree = memo(function PageTree(props: PageTreeProps) {
  const { t } = useTranslation();
  const [showAllFavorites, setShowAllFavorites] = useState(false);
  const { byId, childrenByParent, sharedRoots, privateRoots, favorites } = useTreeGroups(
    props.pages,
    props.workspaceNav,
  );
  const { expanded, toggleExpand, toggleNoAi } = useTreeActions(props);
  const shared = {
    childrenByParent,
    expanded,
    activePageId: props.activePageId,
    onToggleExpand: toggleExpand,
    onOpenPage: props.onOpenPage,
    onToggleNoAi: toggleNoAi,
  };
  if (props.filter !== 'all') {
    return (
      <FilteredTreeList pages={props.pages} filter={props.filter} {...shared} onResetFilter={props.onResetFilter} />
    );
  }
  const shownFavorites = showAllFavorites ? favorites : favorites.slice(0, 8);
  return (
    <div id="page-tree" className="flex flex-col gap-2 px-2 pb-2">
      {byId.size > 0 && (
        <div className="flex flex-col gap-0.5">
          <TreeSection
            label={t('sidebarFavorites')}
            groupId="favorites"
            keyPrefix="fav"
            pages={shownFavorites}
            {...shared}
          />
          {favorites.length > 8 && (
            <Button
              id="toggle-all-favorites"
              type="button"
              variant="ghost"
              size="sm"
              className="justify-start px-2 text-[var(--fg-muted)]"
              onClick={() => setShowAllFavorites((prev) => !prev)}
            >
              {showAllFavorites
                ? t('sidebarShowLessFavorites')
                : t('sidebarShowAllFavorites', { count: favorites.length })}
            </Button>
          )}
        </div>
      )}
      <TreeSection label={t('sidebarShared')} groupId="shared" keyPrefix="root" pages={sharedRoots} {...shared} />
      <TreeSection label={t('sidebarPrivate')} groupId="private" keyPrefix="priv" pages={privateRoots} {...shared} />
      {props.pages.length > 0 && (
        <Button type="button" variant="ghost" size="sm" className="justify-start px-2" onClick={props.onOpenLibrary}>
          {t('sidebarViewAll')}
        </Button>
      )}
    </div>
  );
});
