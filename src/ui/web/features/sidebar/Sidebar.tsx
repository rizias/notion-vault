import {
  AlertCircle,
  BookOpen,
  Clock,
  FileDiff,
  Files,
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
import type { AppStatePayload, BackgroundSyncItem, PageSummary, SyncProgress, WorkspaceNav } from '@web/api/schemas.ts';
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
import { formatClockTime } from '@web/lib/formatDate.ts';
import { cn } from '@web/lib/utils.ts';
import { GithubCreditLink } from '../shared/GithubCreditLink.tsx';
import type { ActiveView, SidebarFilter } from '../state/useVaultApp.ts';
import { LiveSyncBox } from './LiveSyncBox.tsx';
import { getOrderedFavoritePages, PageTree } from './PageTree.tsx';
import { ProfileSwitcher } from './ProfileSwitcher.tsx';

interface SidebarProps {
  appState: AppStatePayload | null;
  pages: PageSummary[];
  workspaceNav: WorkspaceNav;
  view: ActiveView;
  activePageId: string | null;
  filter: SidebarFilter;
  dark: boolean;
  progress: SyncProgress | null;
  backgroundSyncs: BackgroundSyncItem[];
  onFilterChange: (next: SidebarFilter) => void;
  onOpenLibrary: () => void;
  onOpenSyncMap: () => void;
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
  view: ActiveView;
  filter: SidebarFilter;
  favCount: number;
  changedCount: number;
  errorCount: number;
  findingsCount: number;
  running: boolean;
  onFilterChange: (next: SidebarFilter) => void;
  onOpenLibrary: () => void;
  onOpenSyncMap: () => void;
  onOpenPrivacy: () => void;
}) {
  const { t } = useTranslation();
  const items: { id: SidebarFilter; label: string; icon: typeof Files; badge?: number; danger?: boolean }[] = [
    { id: 'all', label: t('navAll'), icon: Files },
    { id: 'favorites', label: t('navFavorites'), icon: Star, badge: props.favCount },
    { id: 'recent', label: t('navRecent'), icon: Clock },
    { id: 'changed', label: t('navChanged'), icon: FileDiff, badge: props.changedCount },
    { id: 'errors', label: t('navErrors'), icon: AlertCircle, badge: props.errorCount, danger: props.errorCount > 0 },
  ];
  return (
    <SidebarGroup>
      <nav aria-label={t('treeTitle')}>
        <SidebarMenu>
          {items.map((item) => {
            const Icon = item.icon;
            const active =
              item.id === 'all' ? props.view === 'page' && props.filter === 'all' : props.filter === item.id;
            return (
              <SidebarMenuItem key={item.id}>
                <SidebarMenuButton
                  data-filter={item.id}
                  isActive={active}
                  onClick={() => props.onFilterChange(item.id)}
                >
                  <span className="flex items-center gap-2">
                    <Icon />
                    {item.label}
                  </span>
                  {item.badge !== undefined && (
                    <Badge id={`count-${item.id}`} variant={item.danger ? 'destructive' : 'default'}>
                      {item.badge}
                    </Badge>
                  )}
                </SidebarMenuButton>
              </SidebarMenuItem>
            );
          })}
          <SidebarMenuItem>
            <SidebarMenuButton id="open-library" isActive={props.view === 'library'} onClick={props.onOpenLibrary}>
              <span className="flex items-center gap-2">
                <BookOpen />
                {t('navLibrary')}
              </span>
            </SidebarMenuButton>
          </SidebarMenuItem>
          <SidebarMenuItem>
            <SidebarMenuButton id="open-sync-map" isActive={props.view === 'sync-map'} onClick={props.onOpenSyncMap}>
              <span className="flex items-center gap-2">
                <MapIcon />
                {t('navSyncMap')}
              </span>
              {props.running && <span className="h-2 w-2 rounded-full bg-[var(--accent)] animate-pulse" />}
            </SidebarMenuButton>
          </SidebarMenuItem>
          <SidebarMenuItem>
            <SidebarMenuButton id="open-privacy" isActive={props.view === 'privacy'} onClick={props.onOpenPrivacy}>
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

function SidebarSyncFooter(props: {
  appVersion?: string;
  progress: SyncProgress | null;
  backgroundSyncs: BackgroundSyncItem[];
  pages: PageSummary[];
  autoMin: number;
  nextAutoSyncAt: string | null;
  updateAvailable: boolean;
  onOpenPage: (id: string) => void;
  onSyncAll: () => Promise<void>;
  onStopSync: () => Promise<void>;
  onStopBackgroundSync: (profile: string) => Promise<void>;
}) {
  const { t, i18n } = useTranslation();
  const running = Boolean(props.progress?.running);
  const nextTime = formatClockTime(props.nextAutoSyncAt, i18n.language);
  return (
    <SidebarRootFooter>
      {props.updateAvailable && (
        <div
          id="sidebar-update-banner"
          className={
            'mb-2 rounded-md border border-[var(--c-yellow-fg)] bg-[var(--c-yellow-bg)] ' +
            'px-2.5 py-1.5 text-[11px] leading-snug text-[var(--c-yellow-fg)]'
          }
        >
          {t('updateAvailableBanner')}
        </div>
      )}
      <LiveSyncBox
        progress={props.progress}
        backgroundSyncs={props.backgroundSyncs}
        pages={props.pages}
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
  errorCount: (appState?.counts.errors ?? 0) + (appState?.counts.inaccessible ?? 0),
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
        view={props.view}
        filter={props.filter}
        favCount={favCount}
        changedCount={changedCount}
        errorCount={errorCount}
        findingsCount={props.appState?.counts.findings ?? 0}
        running={Boolean(props.progress?.running)}
        onFilterChange={props.onFilterChange}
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
        pages={props.pages}
        autoMin={autoMin}
        nextAutoSyncAt={props.appState?.nextAutoSyncAt ?? null}
        updateAvailable={Boolean(props.appState?.updateAvailable)}
        onOpenPage={props.onOpenPage}
        onSyncAll={props.onSyncAll}
        onStopSync={props.onStopSync}
        onStopBackgroundSync={props.onStopBackgroundSync}
      />
    </SidebarRoot>
  );
}
