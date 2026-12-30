import { Shield } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@web/components/ui/tabs.tsx';
import { type FindingsFilterState, PrivacyFindingsTab } from './PrivacyFindingsTab.tsx';
import { type PeopleFilterState, PrivacyPeopleTab } from './PrivacyPeopleTab.tsx';
import { PrivacyHistoryTab, PrivacyPagesTab, PrivacyTablesFilesTab } from './PrivacySecondaryTabs.tsx';

export type PrivacyTabKey = 'findings' | 'people' | 'pages' | 'tables' | 'history';

export interface PrivacyViewState {
  tab: PrivacyTabKey;
  findings: FindingsFilterState;
  people: PeopleFilterState;
}

export function PrivacyView({
  state,
  onStateChange,
  onOpenPage,
  onChanged,
}: {
  state: PrivacyViewState;
  onStateChange: (next: PrivacyViewState) => void;
  onOpenPage: (pageId: string) => void;
  onChanged: () => Promise<unknown>;
}) {
  const { t } = useTranslation();

  return (
    <div id="privacy-view" className="min-h-0 flex-1 overflow-y-auto px-8 py-6">
      <div className="mx-auto flex max-w-6xl flex-col gap-5">
        <div className="flex flex-col gap-1">
          <div className="flex items-center gap-2">
            <Shield className="h-5 w-5 text-[var(--fg-muted)]" />
            <h1 className="m-0 text-2xl font-bold tracking-tight">{t('privacyTitle')}</h1>
          </div>
          <p className="m-0 text-xs text-[var(--fg-muted)]">{t('privacySubtitle')}</p>
        </div>

        <Tabs
          value={state.tab}
          onValueChange={(v) =>
            onStateChange({
              ...state,
              tab: v === 'people' || v === 'pages' || v === 'tables' || v === 'history' ? v : 'findings',
            })
          }
        >
          <TabsList>
            <TabsTrigger value="findings">{t('privacyTabPending')}</TabsTrigger>
            <TabsTrigger value="people">{t('privacyTabPeople')}</TabsTrigger>
            <TabsTrigger value="pages">{t('privacyTabPages')}</TabsTrigger>
            <TabsTrigger value="tables">{t('privacyTabTables')}</TabsTrigger>
            <TabsTrigger value="history">{t('privacyTabHistory')}</TabsTrigger>
          </TabsList>
          <TabsContent value="findings" className="mt-4">
            <PrivacyFindingsTab
              filter={state.findings}
              onFilterChange={(findings) => onStateChange({ ...state, findings })}
              onOpenPage={onOpenPage}
              onChanged={onChanged}
            />
          </TabsContent>
          <TabsContent value="people" className="mt-4">
            <PrivacyPeopleTab
              filter={state.people}
              onFilterChange={(people) => onStateChange({ ...state, people })}
              onOpenPage={onOpenPage}
              onOpenNamesakes={(name) =>
                onStateChange({
                  ...state,
                  tab: 'findings',
                  findings: { ...state.findings, type: 'namesake', q: name, page: 1 },
                })
              }
              onChanged={onChanged}
            />
          </TabsContent>
          <TabsContent value="pages" className="mt-4">
            <PrivacyPagesTab onOpenPage={onOpenPage} />
          </TabsContent>
          <TabsContent value="tables" className="mt-4">
            <PrivacyTablesFilesTab onOpenPage={onOpenPage} />
          </TabsContent>
          <TabsContent value="history" className="mt-4">
            <PrivacyHistoryTab onOpenPage={onOpenPage} onChanged={onChanged} />
          </TabsContent>
        </Tabs>
      </div>
    </div>
  );
}
