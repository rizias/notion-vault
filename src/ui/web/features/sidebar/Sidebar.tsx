import {
  AlertCircle,
  BookOpen,
  Clock,
  FileDiff,
  Map as MapIcon,
  Moon,
  RefreshCw,
  Search,
  Settings,
  Shield,
  Star,
  Sun,
} from 'lucide-react';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import type {
  AppStatePayload,
  BackgroundSyncItem,
  PageSummary,
  SyncProgress,
  UpdateStatus,
  WorkspaceNav,
} from '@web/api/schemas.ts';
import { Badge } from '@web/components/ui/badge.tsx';
import { Button } from '@web/components/ui/button.tsx';
import { ScrollArea } from '@web/components/ui/scroll-area.tsx';
import { Separator } from '@web/components/ui/separator.tsx';
import {
  SidebarContent,
  SidebarFooter as SidebarRootFooter,
  SidebarGroup,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarRoot,
} from '@web/components/ui/sidebar.tsx';
import { IconTooltip } from '@web/components/ui/tooltip.tsx';
import { Tabs, TabsList, TabsTrigger } from '@web/components/ui/tabs.tsx';
import { formatClockTime } from '@web/lib/formatDate.ts';
import { cn } from '@web/lib/utils.ts';
import { GithubCreditLink } from '../shared/GithubCreditLink.tsx';
import type { NavigationEntry } from '../state/appRoute.ts';
import { formatUpdateBanner } from '../state/useUpdateStatus.ts';
import type { ActiveView, SidebarFilter } from '../state/useVaultApp.ts';
import { LiveSyncBox } from './LiveSyncBox.tsx';
import { getOrderedFavoritePages, PageTree } from './PageTree.tsx';
import { ProfileSwitcher } from './ProfileSwitcher.tsx';

type ActiveSidebarNav = 'library' | 'sync-map' | 'changed' | 'errors' | 'privacy' | null;

const resolveActiveSidebarNav = (view: ActiveView, entry: NavigationEntry | null): ActiveSidebarNav => {
  if (view === 'library') return 'library';
  if (view === 'privacy') return 'privacy';
  if (view !== 'sync-map') return null;
  const search =
    entry?.route.kind === 'view' && entry.route.view === 'sync-map'
      ? (entry.route.search ?? '')
      : window.location.pathname === '/sync-map'
        ? window.location.search
        : '';
  const tab = new URLSearchParams(search).get('tab');
  if (tab === 'errors' || tab === 'changed') return tab;
  return 'sync-map';
};

interface SidebarProps {
  appState: AppStatePayload | null;
  updateStatus: UpdateStatus;
  pages: PageSummary[];
  workspaceNav: WorkspaceNav;
  view: ActiveView;
  routeEntry: NavigationEntry | null;
  activePageId: string | null;
  filter: SidebarFilter;
  dark: boolean;
  progress: SyncProgress | null;
  backgroundSyncs: BackgroundSyncItem[];
  onFilterChange: (next: SidebarFilter) => void;
  onOpenLibrary: () => void;
  onOpenSyncMap: (tab?: 'errors' | 'changed') => void;
  onOpenPrivacy: () => void;
  onOpenSearch: () => void;
  onOpenSettings: () => void;
  onOpenPage: (id: string) => void;
  onToggleLanguage: () => Promise<void>;
  onToggleTheme: () => void;
  onSyncAll: () => Promise<void>;
  onStopSync: () => Promise<void>;
  onStopBackgroundSync: (profile: string) => Promise<void>;
  onRefresh: () => Promise<unknown>;
  onProfileSwitched: () => Promise<void>;
}

function SidebarNav(props: {
  activeNav: ActiveSidebarNav;
  changedCount: number;
  errorCount: number;
  findingsCount: number;
  running: boolean;
  onOpenLibrary: () => void;
  onOpenSyncMap: (tab?: 'errors' | 'changed') => void;
  onOpenPrivacy: () => void;
}) {
  const { t } = useTranslation();
  return (
    <SidebarGroup>
      <nav aria-label={t('treeTitle')}>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton id="open-library" isActive={props.activeNav === 'library'} onClick={props.onOpenLibrary}>
              <span className="flex items-center gap-2">
                <BookOpen />
                {t('navLibrary')}
              </span>
            </SidebarMenuButton>
          </SidebarMenuItem>
          <SidebarMenuItem>
            <SidebarMenuButton
              id="open-sync-map"
              isActive={props.activeNav === 'sync-map'}
              onClick={() => props.onOpenSyncMap()}
            >
              <span className="flex items-center gap-2">
                <MapIcon />
                {t('navSyncMap')}
              </span>
              {props.running && <span className="h-2 w-2 rounded-full bg-[var(--accent)] animate-pulse" />}
            </SidebarMenuButton>
          </SidebarMenuItem>
          <SidebarMenuItem>
            <SidebarMenuButton
              data-filter="changed"
              isActive={props.activeNav === 'changed'}
              onClick={() => props.onOpenSyncMap('changed')}
            >
              <span className="flex items-center gap-2">
                <FileDiff />
                {t('navChanged')}
              </span>
              <Badge id="count-changed">{props.changedCount}</Badge>
            </SidebarMenuButton>
          </SidebarMenuItem>
          <SidebarMenuItem>
            <SidebarMenuButton
              data-filter="errors"
              isActive={props.activeNav === 'errors'}
              onClick={() => props.onOpenSyncMap('errors')}
            >
              <span className="flex items-center gap-2">
                <AlertCircle />
                {t('navErrors')}
              </span>
              <Badge id="count-errors" variant={props.errorCount > 0 ? 'destructive' : 'default'}>
                {props.errorCount}
              </Badge>
            </SidebarMenuButton>
          </SidebarMenuItem>
          <SidebarMenuItem>
            <SidebarMenuButton id="open-privacy" isActive={props.activeNav === 'privacy'} onClick={props.onOpenPrivacy}>
              <span className="flex items-center gap-2">
                <Shield />
                {t('navPrivacy')}
              </span>
              {props.findingsCount > 0 && <Badge id="count-privacy">{props.findingsCount}</Badge>}
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </nav>
    </SidebarGroup>
  );
}

const isSidebarFilter = (value: string): value is SidebarFilter =>
  value === 'all' || value === 'favorites' || value === 'recent';

function TreeFilterTabs(props: {
  filter: SidebarFilter;
  favCount: number;
  onFilterChange: (next: SidebarFilter) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="px-2 pb-1.5">
      <Tabs
        value={props.filter}
        onValueChange={(value) => {
          if (isSidebarFilter(value)) props.onFilterChange(value);
        }}
      >
        <TabsList className="flex w-full gap-0.5" aria-label={t('treeTitle')}>
          <TabsTrigger value="all" data-filter="all" className="min-w-0 flex-auto px-1.5 text-[11px]">
            {t('treeFilterAll')}
          </TabsTrigger>
          <TabsTrigger value="favorites" data-filter="favorites" className="min-w-0 flex-auto px-1.5 text-[11px]">
            <Star className="h-3 w-3 shrink-0" />
            <span className="truncate">{t('navFavorites')}</span>
            {props.favCount > 0 && <span id="count-favorites">{props.favCount}</span>}
          </TabsTrigger>
          <TabsTrigger value="recent" data-filter="recent" className="min-w-0 flex-auto px-1.5 text-[11px]">
            <Clock className="h-3 w-3 shrink-0" />
            <span className="truncate">{t('navRecent')}</span>
          </TabsTrigger>
        </TabsList>
      </Tabs>
    </div>
  );
}

function SidebarSyncFooter(props: {
  appVersion?: string;
  progress: SyncProgress | null;
  backgroundSyncs: BackgroundSyncItem[];
  autoMin: number;
  nextAutoSyncAt: string | null;
  updateStatus: UpdateStatus;
  onOpenPage: (id: string) => void;
  onSyncAll: () => Promise<void>;
  onStopSync: () => Promise<void>;
  onStopBackgroundSync: (profile: string) => Promise<void>;
}) {
  const { t, i18n } = useTranslation();
  const running = Boolean(props.progress?.running);
  const nextTime = formatClockTime(props.nextAutoSyncAt, i18n.language);
  const updateBanner = formatUpdateBanner(props.updateStatus, t);
  return (
    <SidebarRootFooter>
      {updateBanner !== null && (
        <div
          id="sidebar-update-banner"
          className={
            'mb-2 rounded-md border border-[var(--c-yellow-fg)] bg-[var(--c-yellow-bg)] ' +
            'px-2.5 py-1.5 text-pretty text-[11px] leading-snug text-[var(--c-yellow-fg)]'
          }
        >
          {updateBanner}
        </div>
      )}
      <LiveSyncBox
        progress={props.progress}
        backgroundSyncs={props.backgroundSyncs}
        onOpenPage={props.onOpenPage}
        onStop={props.onStopSync}
        onStopBackground={props.onStopBackgroundSync}
      />
      <Button
        id="sync-all-btn"
        variant="primary"
        size="md"
        className="w-full"
        disabled={running}
        onClick={() => void props.onSyncAll()}
      >
        <RefreshCw className={cn(running && 'animate-spin')} />
        {running ? t('syncing') : t('syncAll')}
      </Button>
      <div className="text-center text-[10px] text-[var(--fg-faint)]" title={t('autoSyncExplain')}>
        {props.autoMin > 0
          ? nextTime
            ? `${t('autoSyncEvery')} ${props.autoMin} ${t('minutesShort')} · ${t('autoSyncNextAt', { time: nextTime })}`
            : `${t('autoSyncEvery')} ${props.autoMin} ${t('minutesShort')}`
          : t('autoSyncOff')}
      </div>
      <div className="flex justify-center pt-0.5">
        <GithubCreditLink id="sidebar-github-link" compact version={props.appVersion} />
      </div>
    </SidebarRootFooter>
  );
}

const computeCounts = (appState: AppStatePayload | null, pages: PageSummary[], nav: WorkspaceNav) => ({
  favCount: getOrderedFavoritePages(pages, nav).length,
  changedCount: (appState?.counts.edited ?? 0) + (appState?.counts.diverged ?? 0),
  errorCount: appState?.tabCounts?.errors ?? 0,
  autoMin: appState?.autoSyncMinutes ?? 0,
});

function SidebarTopControls(props: {
  activeProfile: string;
  backgroundSyncCount: number;
  dark: boolean;
  onProfileSwitched: () => Promise<void>;
  onToggleLanguage: () => Promise<void>;
  onToggleTheme: () => void;
  onOpenSearch: () => void;
}) {
  const { t, i18n } = useTranslation();
  return (
    <SidebarHeader>
      <div className="flex items-center justify-between gap-1">
        <ProfileSwitcher
          activeProfile={props.activeProfile}
          backgroundSyncCount={props.backgroundSyncCount}
          onSwitched={props.onProfileSwitched}
        />
        <div className="flex items-center gap-0.5">
          <Button id="lang-toggle" variant="ghost" onClick={() => void props.onToggleLanguage()}>
            {i18n.language.toUpperCase()}
          </Button>
          <IconTooltip label={t('toggleTheme')}>
            <Button id="theme-toggle" variant="ghost" size="icon" onClick={props.onToggleTheme}>
              {props.dark ? <Sun /> : <Moon />}
            </Button>
          </IconTooltip>
        </div>
      </div>
      <Button
        id="search-trigger"
        variant="default"
        size="md"
        className="w-full justify-between text-[var(--fg-muted)]"
        onClick={props.onOpenSearch}
      >
        <span className="flex items-center gap-1.5 truncate">
          <Search />
          {t('searchPlaceholder')}
        </span>
        <kbd className="rounded border border-[var(--border)] bg-[var(--bg-side)] px-1 text-[10px]">Ctrl+K</kbd>
      </Button>
    </SidebarHeader>
  );
}

export function Sidebar(props: SidebarProps) {
  const { t } = useTranslation();
  const { favCount, changedCount, errorCount, autoMin } = useMemo(
    () => computeCounts(props.appState, props.pages, props.workspaceNav),
    [props.appState, props.pages, props.workspaceNav],
  );

  const activeNav = resolveActiveSidebarNav(props.view, props.routeEntry);

  return (
    <SidebarRoot>
      <SidebarTopControls
        activeProfile={props.appState?.profile ?? 'default'}
        backgroundSyncCount={props.backgroundSyncs.length}
        dark={props.dark}
        onProfileSwitched={props.onProfileSwitched}
        onToggleLanguage={props.onToggleLanguage}
        onToggleTheme={props.onToggleTheme}
        onOpenSearch={props.onOpenSearch}
      />

      <SidebarNav
        activeNav={activeNav}
        changedCount={changedCount}
        errorCount={errorCount}
        findingsCount={props.appState?.counts.findings ?? 0}
        running={Boolean(props.progress?.running)}
        onOpenLibrary={props.onOpenLibrary}
        onOpenSyncMap={props.onOpenSyncMap}
        onOpenPrivacy={props.onOpenPrivacy}
      />
      <Separator />

      <SidebarContent>
        <div className="flex items-center justify-between px-3 py-1.5">
          <SidebarGroupLabel>{t('treeTitle')}</SidebarGroupLabel>
          <Button id="open-settings" variant="ghost" onClick={props.onOpenSettings}>
            <Settings />
            {t('settings')}
          </Button>
        </div>

        <TreeFilterTabs filter={props.filter} favCount={favCount} onFilterChange={props.onFilterChange} />

        <ScrollArea className="min-h-0 flex-1">
          <PageTree
            pages={props.pages}
            workspaceNav={props.workspaceNav}
            filter={props.filter}
            activePageId={props.activePageId}
            onResetFilter={() => props.onFilterChange('all')}
            onOpenPage={props.onOpenPage}
            onRefresh={props.onRefresh}
            onOpenLibrary={props.onOpenLibrary}
          />
        </ScrollArea>
      </SidebarContent>
      <Separator />

      <SidebarSyncFooter
        appVersion={props.appState?.version}
        progress={props.progress}
        backgroundSyncs={props.backgroundSyncs}
        autoMin={autoMin}
        nextAutoSyncAt={props.appState?.nextAutoSyncAt ?? null}
        updateStatus={props.updateStatus}
        onOpenPage={props.onOpenPage}
        onSyncAll={props.onSyncAll}
        onStopSync={props.onStopSync}
        onStopBackgroundSync={props.onStopBackgroundSync}
      />
    </SidebarRoot>
  );
}
